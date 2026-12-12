"""Small, owner-scoped study queues and on-demand evidence about recall."""

from collections import Counter
from datetime import timedelta
import re
from unicodedata import normalize

from pydantic import ValidationError
from sqlalchemy import DateTime, and_, func, or_, select
from sqlalchemy.orm import Session

from app.data.scenarios import SCENARIOS
from app.models.progress import LearningEvent
from app.models.session import PracticeSession, Turn
from app.models.word import WordEntry
from app.schemas.session import SessionScene
from app.services import progress
from app.services.corrections import read_corrections, repeated_focus
from app.services.practice import history_timestamp

_BUILT_INS = {scene.id for scene in SCENARIOS}
_REVIEWED = ("first", "second", "guided", "missed")


def _learned(owner: str):
    return and_(WordEntry.client_id == owner, WordEntry.learning_pending.is_(False),
                WordEntry.mastered.is_(False), WordEntry.familiarity == "familiar",
                func.length(WordEntry.text).between(2, 180))


def practice_expression(db: Session, owner: str, scene: str, custom_key: str | None = None) -> str | None:
    if scene not in _BUILT_INS and not (scene == "custom" and custom_key):
        return None
    query = select(WordEntry.text).where(_learned(owner), WordEntry.scenario_id == scene)
    if scene == "custom":
        query = query.where(WordEntry.source["key"].as_string() == custom_key)
    reviewed = history_timestamp(db, WordEntry.last_reviewed)
    return db.scalar(query.order_by(reviewed.desc().nullslast(), WordEntry.id.desc()).limit(1))


def study_plan(db: Session, owner: str) -> dict:
    now = progress.utcnow()
    learning = or_(WordEntry.learning_pending.is_(True),
                   and_(WordEntry.last_reviewed.is_(None), WordEntry.familiarity.is_(None), WordEntry.box == 0))
    due = and_(~learning, or_(WordEntry.due_at.is_(None), history_timestamp(db, WordEntry.due_at) <= now))
    reviewed = history_timestamp(db, WordEntry.last_reviewed)
    scene = (select(WordEntry.scenario_id).where(_learned(owner), WordEntry.scenario_id.in_(_BUILT_INS))
             .order_by(reviewed.desc().nullslast(), WordEntry.id.desc()).limit(1).scalar_subquery())
    learn_count, due_count, scene_id = db.execute(select(
        func.count().filter(learning), func.count().filter(due), scene,
    ).where(WordEntry.client_id == owner, WordEntry.mastered.is_(False))).one()
    history = db.execute(select(PracticeSession.scenario_id, PracticeSession.corrections)
                         .where(PracticeSession.client_id == owner, PracticeSession.scenario_id.in_(_BUILT_INS))
                         .order_by(history_timestamp(db, PracticeSession.created_at).desc(), PracticeSession.id.desc()).limit(20))
    focuses = repeated_focus(history, _BUILT_INS)
    focus = focuses[0] if focuses else None
    return {"learn": learn_count, "due": due_count, "scene": focus.scenario_id if focus else scene_id,
            "focus": focus.category if focus else None}


def _tokens(text: str) -> str:
    return " " + " ".join(re.findall(r"[a-z0-9]+(?:'[a-z]+)?", normalize("NFKC", text).casefold().replace("’", "'"))) + " "


def _applied_expressions(db: Session, owner: str, sessions) -> tuple[int, int]:
    if not sessions:
        return 0, 0
    contexts = {}
    for row in sessions:
        key = row.scenario_id
        if key == "custom":
            try:
                key = "custom-" + SessionScene.model_validate(row.custom).identity()
            except ValidationError:
                continue
        elif key not in _BUILT_INS:
            continue
        contexts[row.id] = (key, row.created_at)
    if not contexts:
        return 0, 0
    keys = {key for key, _ in contexts.values()}
    custom = and_(WordEntry.scenario_id == "custom", WordEntry.source["key"].as_string().in_(keys))
    created = history_timestamp(db, WordEntry.created_at)
    saved = db.execute(select(WordEntry.text, WordEntry.scenario_id, created.label("created_at"), WordEntry.source)
                       .where(WordEntry.client_id == owner, or_(WordEntry.scenario_id.in_(keys & _BUILT_INS), custom))
                       .order_by(created.desc(), WordEntry.id.desc()).limit(50))
    candidates = [(row.source["key"] if row.scenario_id == "custom" else row.scenario_id,
                   row.created_at, _tokens(row.text)) for row in saved]
    hits, eligible = set(), set()
    turns = db.execute(select(Turn.session_id, Turn.content).join(PracticeSession)
                       .where(PracticeSession.client_id == owner, Turn.session_id.in_(contexts), Turn.role == "user"))
    for session_id, text in turns:
        scene_key, started = contexts[session_id]
        spoken = _tokens(text)
        for key, collected, phrase in candidates:
            if key != scene_key or collected >= started or not phrase.strip():
                continue
            eligible.add(phrase)
            if phrase in spoken:
                hits.add(phrase)
    return len(hits), len(eligible)


def learning_outcomes(db: Session, owner: str) -> dict:
    now = progress.utcnow()
    event = LearningEvent
    # Keep prior attempts from before the window for the first follow-up. A
    # new collection resets the baseline if SQLite later reuses a numeric ID.
    occurred = history_timestamp(db, event.occurred_at)
    window = dict(partition_by=(event.source_id, event.word_text), order_by=(occurred, event.event_key))
    timeline = select(event.kind, event.event_type, occurred.label("occurred_at"),
                      func.lag(occurred, type_=DateTime).over(**window).label("previous"),
                      func.lag(event.event_type).over(**window).label("prior_type")).where(
        event.client_id == owner, event.source_id.is_not(None), occurred <= now,
        event.event_type.in_(("word_reviewed", "word_collected"))).subquery()
    reviews = db.execute(select(timeline).where(timeline.c.event_type == "word_reviewed",
                         timeline.c.occurred_at >= now - timedelta(days=30), timeline.c.kind.in_(_REVIEWED)))
    counts = Counter()
    retention = {days: {"first": 0, "attempts": 0} for days in (7, 30)}
    for row in reviews:
        counts[row.kind] += 1
        if row.prior_type == "word_reviewed" and row.previous is not None:
            for days, result in retention.items():
                if row.occurred_at - row.previous >= timedelta(days=days):
                    result["attempts"] += 1
                    result["first"] += int(row.kind == "first")

    created = history_timestamp(db, PracticeSession.created_at)
    sessions = db.execute(select(PracticeSession.id, PracticeSession.scenario_id, created.label("created_at"),
                                 PracticeSession.corrections, PracticeSession.custom).where(PracticeSession.client_id == owner,
                                 created.between(now - timedelta(days=30), now))
                          .order_by(created.desc(), PracticeSession.id.desc()).limit(30)).all()
    categories = Counter()
    for row in sessions:
        categories.update({fix.category for fix in read_corrections(row.corrections) if fix.category and not fix.self_marked})
    used, expressions = _applied_expressions(db, owner, sessions)
    return {"first": counts["first"], "second": counts["second"], "guided": counts["guided"],
            "attempts": sum(counts.values()), "retention_7": retention[7], "retention_30": retention[30],
            "used": used, "expressions": expressions, "recurring": sum(n > 1 for n in categories.values()),
            "categories": len(categories), "sessions": len(sessions)}
