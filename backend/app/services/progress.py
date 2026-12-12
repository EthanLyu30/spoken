"""Durable progress, transactional awards, and one-time surviving-data import.

All activity writers take the same owner lock before changing source rows. This
serializes badge thresholds/receipts across workers without read-modify-write
counters. Helpers never commit: the caller owns the activity transaction.
"""

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from itertools import islice
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import Date, and_, case, cast, delete, func, inspect, literal, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session

from app.core.performance import measure
from app.models.practice import PracticeRecord
from app.data.scenarios import SCENARIOS
from app.models.progress import DELETED_HISTORY_EVENTS, DELETED_SESSION_EVENT, EarnedBadge, LearningEvent, ProgressMigration, ProgressOwner
from app.models.session import PracticeSession
from app.models.word import WordEntry

DAILY_PRACTICE_GOAL = 3
REWARD_ACHIEVEMENT_TARGETS = {"seven-days": 7, "five-scenes": 5}
REWARD_ACHIEVEMENT_BADGES = {key: f"reward:{key}" for key in REWARD_ACHIEVEMENT_TARGETS}


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def timezone_name(value: str | None) -> str:
    try:
        return ZoneInfo(value or "UTC").key
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        return "UTC"


def _insert(db: Session, model, values: dict) -> None:
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    db.execute(insert(model).values(**values).on_conflict_do_nothing())


def _insert_many(db: Session, model, rows) -> None:
    """Real multirow SQL, bounded below SQLite's historical 999-bind limit.

    Passing rows to execute() would use executemany, which can still issue one
    server operation per row. VALUES batches bound both memory and round trips.
    """
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    batch_size = 900 // len(model.__table__.columns)
    rows = iter(rows)
    while batch := list(islice(rows, batch_size)):
        db.execute(insert(model).values(batch).on_conflict_do_nothing())


def lock_owner(db: Session, client_id: str) -> None:
    # Conflict UPDATE takes the same row/writer lock as an ordinary UPDATE,
    # including when the owner already exists, in a single round trip.
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    db.execute(insert(ProgressOwner).values(client_id=client_id).on_conflict_do_update(
        index_elements=[ProgressOwner.client_id], set_={"client_id": client_id}))


@dataclass(frozen=True)
class ProgressSnapshot:
    has_events: bool
    badges: frozenset[str]
    words_count: int


def read_snapshot(db: Session, client_id: str, *, include_events: bool = False) -> ProgressSnapshot:
    """One portable read, including for owners without any permanent badges.

    The scalar seed always returns one row; its outer join yields every badge
    without JSON aggregation or a separate vocabulary count round trip.
    """
    has_events = (select(LearningEvent.event_key).where(LearningEvent.client_id == client_id,
                   LearningEvent.event_type.not_in(DELETED_HISTORY_EVENTS)).exists()
                  if include_events else literal(False))
    seed = select(has_events.label("has_events"),
        select(func.count(WordEntry.id)).where(WordEntry.client_id == client_id)
        .scalar_subquery().label("words_count")).subquery()
    rows = db.execute(select(seed.c.has_events, seed.c.words_count, EarnedBadge.badge_key)
        .select_from(seed.outerjoin(EarnedBadge, and_(EarnedBadge.client_id == client_id,
            EarnedBadge.badge_key.not_in(REWARD_ACHIEVEMENT_BADGES.values()))))).all()
    return ProgressSnapshot(bool(rows[0].has_events),
        frozenset(row.badge_key for row in rows if row.badge_key is not None), rows[0].words_count)


def record_event(db: Session, client_id: str, event_type: str, **metadata) -> LearningEvent:
    event = LearningEvent(event_key=str(uuid4()), client_id=client_id,
                          event_type=event_type, **metadata)
    db.add(event)
    db.flush()
    return event


def reward_achievement_counts(dialect: str):
    occurred = LearningEvent.occurred_at
    beijing_day = (cast(func.timezone("Asia/Shanghai", func.timezone("UTC", occurred)), Date)
                   if dialect == "postgresql" else func.date(occurred, "+8 hours"))
    speaking = LearningEvent.event_type.in_(("session", "practice"))
    from_scene = (LearningEvent.event_type == "session") & LearningEvent.scenario_id.in_(
        [scene.id for scene in SCENARIOS])
    return (func.count(case((speaking, beijing_day)).distinct()),
            func.count(case((from_scene, LearningEvent.scenario_id)).distinct()))


def preserve_reward_achievements(db: Session, client_id: str) -> None:
    """Preserve earned reward achievements before activity can be removed."""
    counts = db.execute(select(*reward_achievement_counts(db.get_bind().dialect.name)).where(
        LearningEvent.client_id == client_id, LearningEvent.event_type.in_(("session", "practice")),
        LearningEvent.occurred_at.is_not(None))).one()
    earned = (REWARD_ACHIEVEMENT_BADGES[key]
              for (key, target), count in zip(REWARD_ACHIEVEMENT_TARGETS.items(), counts, strict=True)
              if count >= target)
    _insert_many(db, EarnedBadge, ({"client_id": client_id, "badge_key": badge, "earned_at": utcnow()}
                                 for badge in earned))


def _local_date(timestamp: datetime, zone: ZoneInfo):
    if timestamp.tzinfo is None:
        timestamp = timestamp.replace(tzinfo=timezone.utc)
    return timestamp.astimezone(zone).date()


@dataclass(frozen=True)
class ActivitySummary:
    sessions: int
    practices: int
    collected: int
    reviewed: int
    interviews: int
    conversation_max: float
    pronunciation_max: float
    scenarios: int
    days: set[date]
    today_count: int


@lru_cache(maxsize=4096)
def _sqlite_local_date(timestamp: str | None, zone_name: str) -> str | None:
    # Cache only this pure conversion, bounded independently of event volume.
    # Full timestamp and zone form the key; never cache a user's stats or now.
    if timestamp is None:
        return None
    return _local_date(datetime.fromisoformat(timestamp), ZoneInfo(zone_name)).isoformat()


def _activity_query(client_id: str, zone_name: str, dialect: str):
    # Stored timestamps are UTC-naive. Explicitly attach UTC before converting
    # on Postgres, independently of its connection/session timezone.
    local_day = (cast(func.timezone(zone_name, func.timezone("UTC", LearningEvent.occurred_at)), Date)
                 if dialect == "postgresql" else
                 func.spoken_local_date(LearningEvent.occurred_at, zone_name, type_=Date))
    events = select(LearningEvent.event_type, LearningEvent.word_text, LearningEvent.kind,
        LearningEvent.score, LearningEvent.scenario_id, local_day.label("local_day"))\
        .where(LearningEvent.client_id == client_id,
               LearningEvent.event_type.not_in(DELETED_HISTORY_EVENTS)).cte("owner_events")
    e = events.c
    conversation = e.event_type == "session"
    practice = e.event_type == "practice"
    metrics = {
        "sessions": func.count(case((conversation, 1))),
        "practices": func.count(case((practice, 1))),
        "collected": func.count(case((e.event_type == "word_collected", e.word_text)).distinct()),
        "reviewed": func.count(case((e.event_type == "word_reviewed", e.word_text)).distinct()),
        "interviews": func.count(case((and_(practice, e.kind == "interview"), 1))),
        "conversation_max": func.coalesce(func.max(case((conversation, e.score))), 0),
        "pronunciation_max": func.coalesce(func.max(case((and_(practice, e.kind == "pronunciation"), e.score))), 0),
        "scenarios": func.count(case((and_(conversation, e.scenario_id != ""), e.scenario_id)).distinct()),
    }
    # One totals row and one row per distinct local day, never per event. UNION
    # keeps totals off daily rows and avoids a separate remote round trip.
    totals = select(cast(literal(None), Date).label("local_day"),
        *(value.label(name) for name, value in metrics.items()), literal(0).label("speaking_count"))
    days = select(e.local_day, *(literal(0).label(name) for name in metrics),
        func.sum(case((e.event_type.in_(["session", "practice"]), 1), else_=0)).label("speaking_count"))\
        .where(e.local_day.is_not(None)).group_by(e.local_day)
    return totals.union_all(days)


def _sql_activity(db: Session, client_id: str, zone_name: str, today: date) -> ActivitySummary:
    connection = db.connection()
    dialect = connection.dialect.name
    if dialect == "sqlite" and not connection.info.get("spoken_local_date_registered"):
        # Register once per pooled DBAPI connection, also covering test/custom
        # engines and backfill connections created before this module imports.
        connection.connection.dbapi_connection.create_function(
            "spoken_local_date", 2, _sqlite_local_date, deterministic=True)
        connection.info["spoken_local_date_registered"] = True
    days, totals, today_count = set(), {}, 0
    for row in db.execute(_activity_query(client_id, zone_name, dialect)):
        if row.local_day is None:
            totals = {key: value for key, value in row._mapping.items()
                      if key not in {"local_day", "speaking_count"}}
        else:
            days.add(row.local_day)
            if row.local_day == today:
                today_count = row.speaking_count
    return ActivitySummary(**totals, days=days, today_count=today_count)


def _supplied_activity(events: list[LearningEvent], zone: ZoneInfo, today: date) -> ActivitySummary:
    conversations = [e for e in events if e.event_type == "session"]
    practices = [e for e in events if e.event_type == "practice"]
    return ActivitySummary(
        sessions=len(conversations), practices=len(practices),
        collected=len({e.word_text for e in events if e.event_type == "word_collected" and e.word_text is not None}),
        reviewed=len({e.word_text for e in events if e.event_type == "word_reviewed" and e.word_text is not None}),
        interviews=sum(e.kind == "interview" for e in practices),
        conversation_max=max((e.score for e in conversations if e.score is not None), default=0),
        pronunciation_max=max((e.score or 0 for e in practices if e.kind == "pronunciation"), default=0),
        scenarios=len({e.scenario_id for e in conversations if e.scenario_id}),
        days={_local_date(e.occurred_at, zone) for e in events if e.occurred_at is not None
              and e.event_type not in DELETED_HISTORY_EVENTS},
        today_count=sum(e.occurred_at is not None and _local_date(e.occurred_at, zone) == today
                        for e in conversations + practices))


def _empty_activity() -> ActivitySummary:
    return ActivitySummary(0, 0, 0, 0, 0, 0, 0, 0, set(), 0)


def _achievement_values(activity: ActivitySummary, today: date):
    with measure("stats_cpu", cpu=True):
        days = activity.days
        streak = 0
        cursor = today if today in days else today - timedelta(days=1)
        while cursor in days:
            streak += 1
            cursor -= timedelta(days=1)
        longest = run = 0
        previous = None
        for day in sorted(days):
            run = run + 1 if previous is not None and day == previous + timedelta(days=1) else 1
            longest = max(longest, run)
            previous = day
        xp_total = activity.sessions * 40 + activity.practices * 15 + activity.collected * 5
        level = 1 + xp_total // 250
        achievements = {
            "first_conversation": activity.sessions >= 1,
            "streak_3": longest >= 3,
            "streak_7": longest >= 7,
            "conversations_10": activity.sessions >= 10,
            "words_10": activity.collected >= 10,
            "words_50": activity.collected >= 50,
            "reviewed_words_10": activity.reviewed >= 10,
            "pronunciation_90": activity.pronunciation_max >= 90,
            "interviews_3": activity.interviews >= 3,
            "conversation_90": activity.conversation_max >= 90,
            "scenarios_5": activity.scenarios >= 5,
            "level_3": level >= 3,
        }
    return streak, xp_total, level, achievements


def _stats_payload(activity: ActivitySummary, snapshot: ProgressSnapshot,
                   zone_name: str, today: date, streak: int, xp_total: int,
                   level: int, badges) -> dict:
    return {
        "streak_days": streak,
        "today_count": activity.today_count,
        "today_goal": DAILY_PRACTICE_GOAL,
        "level": level,
        "xp": xp_total % 250,
        "xp_to_next": 250,
        "total_sessions": activity.sessions,
        "total_practice": activity.practices,
        "words_count": snapshot.words_count,
        "earned_badges": sorted(badges),
        "timezone": zone_name,
        "local_date": today.isoformat(),
    }


def stats_and_awards(db: Session, client_id: str, timezone_value: str | None = None,
                     *, events: list[LearningEvent] | None = None,
                     snapshot: ProgressSnapshot | None = None) -> dict:
    """Compute from the journal and persist newly proven badges without committing."""
    zone_name = timezone_name(timezone_value)
    zone = ZoneInfo(zone_name)
    today = _local_date(utcnow(), zone)
    activity = _sql_activity(db, client_id, zone_name, today) if events is None else None
    if activity is None:
        activity = _supplied_activity(events, zone, today)
    streak, xp_total, level, achievements = _achievement_values(activity, today)
    if snapshot is None:
        snapshot = read_snapshot(db, client_id)
    badges = snapshot.badges
    newly_earned = {key for key, earned in achievements.items() if earned} - badges
    _insert_many(db, EarnedBadge, ({"client_id": client_id, "badge_key": key, "earned_at": utcnow()}
                                 for key in sorted(newly_earned)))
    return _stats_payload(activity, snapshot, zone_name, today, streak, xp_total, level,
                          badges | newly_earned)


def award_word_review(db: Session, event: LearningEvent, timezone_value: str | None) -> None:
    """Check only new evidence under the caller's owner lock.

    A review adds a local activity day and a distinct reviewed expression. It
    cannot change XP or speaking achievements. Keep the full calculation for
    the first review in a day/zone and whenever a new expression might earn a
    badge. The checkpoint commits or rolls back with the event and its awards.
    """
    owner = event.client_id
    zone = timezone_name(timezone_value)
    window = f"{_local_date(event.occurred_at, ZoneInfo(zone))}:{zone}"
    earned = select(EarnedBadge.badge_key).where(
        EarnedBadge.client_id == owner, EarnedBadge.badge_key == "reviewed_words_10",
    ).exists()
    # Recycled IDs can name a different expression. Restrict by source for an
    # indexed lookup and check the exact text before treating it as a repeat.
    repeated = select(LearningEvent.event_key).where(
        LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed",
        LearningEvent.source_id == event.source_id, LearningEvent.word_text == event.word_text,
        LearningEvent.event_key != event.event_key,
    ).exists()
    previous, covered = db.execute(select(ProgressOwner.review_awards_window, or_(earned, repeated))
                                   .where(ProgressOwner.client_id == owner)).one()
    if previous == window and covered:
        return
    stats_and_awards(db, owner, zone)
    if previous != window:
        db.execute(update(ProgressOwner).where(ProgressOwner.client_id == owner).values(review_awards_window=window))


def read_stats(db: Session, client_id: str, timezone_value: str | None = None) -> dict:
    """Read-only fast path; award only when a badge threshold was crossed.

    Ordinary dashboard reads used to take the owner lock and commit even when no
    badge changed. On a remote database that cost two extra round trips per page.
    """
    zone_name = timezone_name(timezone_value)
    zone = ZoneInfo(zone_name)
    today = _local_date(utcnow(), zone)
    snapshot = read_snapshot(db, client_id, include_events=True)
    activity = (
        _sql_activity(db, client_id, zone_name, today)
        if snapshot.has_events else _empty_activity()
    )
    streak, xp_total, level, achievements = _achievement_values(activity, today)
    newly_earned = {key for key, earned in achievements.items() if earned} - snapshot.badges
    if not newly_earned:
        return _stats_payload(activity, snapshot, zone_name, today, streak, xp_total, level,
                              snapshot.badges)
    # Rare path: serialize with writers and re-read the badge/word snapshot under
    # the lock. The activity summary already proves the threshold; a racing
    # writer owns its own awards, so a second activity query is unnecessary.
    try:
        lock_owner(db, client_id)
        latest = read_snapshot(db, client_id)
        new_badges = {key for key, earned in achievements.items() if earned} - latest.badges
        _insert_many(db, EarnedBadge, ({"client_id": client_id, "badge_key": key,
                                        "earned_at": utcnow()}
                                       for key in sorted(new_badges)))
        db.commit()
        return _stats_payload(activity, latest, zone_name, today, streak, xp_total, level,
                              latest.badges | new_badges)
    except Exception:
        db.rollback()
        raise


def _legacy_events(db: Session):
    # Every row has the same nullable column shape, including batches crossing
    # source types. Unknown legacy dates stay NULL; source text is never loaded.
    empty = {column.name: None for column in LearningEvent.__table__.columns}
    session_columns = {column["name"] for column in inspect(db.connection()).get_columns("sessions")}
    session_score = (case((PracticeSession.scored, PracticeSession.overall))
                     if "scored" in session_columns else PracticeSession.overall)
    for row in db.execute(select(PracticeSession.id, PracticeSession.client_id,
            PracticeSession.client_session_id, PracticeSession.created_at,
            PracticeSession.scenario_id, session_score.label("score")).execution_options(yield_per=90)):
        yield empty | dict(event_key=f"legacy:session:{row.id}", client_id=row.client_id,
            event_type="session", source_id=row.id, client_session_id=row.client_session_id,
            occurred_at=row.created_at, scenario_id=row.scenario_id, score=row.score)
    for row in db.execute(select(PracticeRecord.id, PracticeRecord.client_id,
            PracticeRecord.created_at, PracticeRecord.kind, PracticeRecord.score).execution_options(yield_per=90)):
        yield empty | dict(event_key=f"legacy:practice:{row.id}", client_id=row.client_id,
            event_type="practice", source_id=row.id, occurred_at=row.created_at,
            kind=row.kind, score=row.score)
    for row in db.execute(select(WordEntry.id, WordEntry.client_id, WordEntry.created_at,
            WordEntry.text, WordEntry.last_reviewed, WordEntry.box).execution_options(yield_per=90)):
        yield empty | dict(event_key=f"legacy:word:{row.id}", client_id=row.client_id,
            event_type="word_collected", source_id=row.id, occurred_at=row.created_at,
            word_text=row.text.strip())
        if row.last_reviewed is not None or (row.box or 0) > 0:
            yield empty | dict(event_key=f"legacy:review:{row.id}", client_id=row.client_id,
                event_type="word_reviewed", source_id=row.id, occurred_at=row.last_reviewed,
                word_text=row.text.strip())


def _backfill_connection(conn: Connection) -> None:
    # The caller's transaction encompasses the lock, imports, awards and marker.
    if conn.dialect.name == "postgresql":
        conn.exec_driver_sql("SELECT pg_advisory_xact_lock(783461902)")
    with Session(bind=conn) as db:
        # A reserved mutex also serializes concurrent migrations on SQLite.
        lock_owner(db, "__progress_migration_v1__")
        if db.get(ProgressMigration, 1) is not None:
            return
        _insert_many(db, LearningEvent, _legacy_events(db))
        for owner in db.scalars(select(LearningEvent.client_id).distinct()):
            stats_and_awards(db, owner)
        db.add(ProgressMigration(version=1))
        db.flush()


def backfill_progress(bind: Engine | Connection) -> None:
    """Import surviving rows exactly once, using only the supplied connection.

    A Connection caller owns its existing transaction. An Engine caller gets one
    atomic transaction here; a failed import leaves neither events nor a marker.
    """
    if isinstance(bind, Engine):
        with bind.begin() as conn:
            _backfill_connection(conn)
    else:
        _backfill_connection(bind)


def claim_progress(db: Session, device_id: str, owner_id: str) -> None:
    """Merge receipts/badges inside the caller's locked claim transaction.

    When both owners have the same client session key, the account's receipt is
    canonical. Discard the redundant guest source and event before owner rewrite.
    """
    # A merged history can prove a streak in a zone different from the claim's.
    db.execute(update(ProgressOwner).where(ProgressOwner.client_id.in_((device_id, owner_id)))
               .values(review_awards_window=None))
    account_keys = set(db.scalars(select(LearningEvent.client_session_id).where(
        LearningEvent.client_id == owner_id, LearningEvent.client_session_id.is_not(None))))
    duplicates = list(db.scalars(select(LearningEvent).where(
        LearningEvent.client_id == device_id, LearningEvent.client_session_id.in_(account_keys))))
    for event in duplicates:
        if event.event_type == DELETED_SESSION_EVENT:
            # Keep the exact delete receipt without taking the account's stable key.
            event.client_session_id = None
            continue
        source = db.scalar(select(PracticeSession).where(
            PracticeSession.client_id == device_id,
            PracticeSession.client_session_id == event.client_session_id))
        if source is not None:
            db.delete(source)
        db.delete(event)
    db.flush()
    db.execute(update(LearningEvent).where(LearningEvent.client_id == device_id).values(client_id=owner_id))
    for badge in db.scalars(select(EarnedBadge).where(EarnedBadge.client_id == device_id)):
        _insert(db, EarnedBadge, {"client_id": owner_id, "badge_key": badge.badge_key,
                                 "earned_at": badge.earned_at})
    db.execute(delete(EarnedBadge).where(EarnedBadge.client_id == device_id))
