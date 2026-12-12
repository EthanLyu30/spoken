"""Persistence + aggregation for practice records and learner stats."""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import DateTime, case, delete, desc, func, select, tuple_
from sqlalchemy.orm import Session, selectinload
import json

from app.core.performance import measure
from app.models.practice import PracticeRecord
from app.models.session import PracticeSession
from app.schemas.practice import PracticeCreate, PracticeRecordOut
from app.services import progress, request_receipts

TODAY_GOAL = 3
XP_PER_LEVEL = 250
# Keep storage bounded: only retain the most recent N practice records.
PRACTICE_KEEP = 1000
# How many recent sessions feed the cross-session ability analysis.
INSIGHTS_RECENT = 8


def _sqlite_history_timestamp(value: str | None) -> str | None:
    # Fast path for SQLAlchemy's UTC format. SQLite's date functions round to
    # milliseconds, losing the ordering of records only a microsecond apart.
    if value is None or (len(value) == 26 and value[10] == " " and value[19] == "." and value[20:].isdigit()):
        return value
    stamp = datetime.fromisoformat(value)
    if stamp.tzinfo is not None:
        stamp = stamp.astimezone(timezone.utc).replace(tzinfo=None)
    return stamp.isoformat(sep=" ", timespec="microseconds")


def history_timestamp(db: Session, column):
    """Compare legacy SQLite ISO strings as UTC instants without rewriting stored identities."""
    if db.get_bind().dialect.name != "sqlite":
        return column
    connection = db.connection()
    if not connection.info.get("spoken_history_timestamp_registered"):
        connection.connection.dbapi_connection.create_function(
            "spoken_history_timestamp", 1, _sqlite_history_timestamp, deterministic=True)
        connection.info["spoken_history_timestamp_registered"] = True
    return func.spoken_history_timestamp(column, type_=DateTime)


def create_record(db: Session, client_id: str, payload: PracticeCreate,
                  timezone: str | None = None) -> PracticeRecord | PracticeRecordOut:
    fingerprint = request_receipts.payload_hash(payload.model_dump(exclude={"client_request_id"}))
    try:
        progress.lock_owner(db, client_id)
        previous = request_receipts.find(db, client_id, "practice", payload.client_request_id, fingerprint)
        if previous is not None:
            result = PracticeRecordOut.model_validate(json.loads(previous.response_metadata))
            db.commit()
            return result
    except Exception:
        db.rollback()
        raise
    record = PracticeRecord(
        client_id=client_id,
        kind=payload.kind,
        score=payload.score,
        title=payload.title,
        detail=payload.detail,
    )
    db.add(record)
    try:
        db.flush()
        event = progress.record_event(db, client_id, "practice", source_id=record.id,
                              occurred_at=record.created_at, kind=record.kind, score=record.score)
        request_receipts.remember(db, client_id, "practice", payload.client_request_id,
            fingerprint, event, PracticeRecordOut.model_validate(record).model_dump(mode="json"))
        progress.stats_and_awards(db, client_id, timezone)
        _prune_records(db, client_id, PRACTICE_KEEP)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return record


def prune_records(db: Session, client_id: str, keep: int = PRACTICE_KEEP) -> None:
    """Delete this client's practice records older than its most recent ``keep``."""
    progress.lock_owner(db, client_id)
    _prune_records(db, client_id, keep)
    db.commit()


def _prune_records(db: Session, client_id: str, keep: int) -> None:
    stale_ids = list(
        db.scalars(
            select(PracticeRecord.id)
            .where(PracticeRecord.client_id == client_id)
            .order_by(desc(history_timestamp(db, PracticeRecord.created_at)), desc(PracticeRecord.id))
            .offset(keep)
        )
    )
    if stale_ids:
        db.execute(delete(PracticeRecord).where(PracticeRecord.client_id == client_id,
                                               PracticeRecord.id.in_(stale_ids)))


def list_records(
    db: Session, client_id: str, kind: str | None = None, limit: int = 100,
    *, before: tuple[datetime, int] | None = None,
) -> list[PracticeRecordOut]:
    # Only interview metadata needs its stored rubric body to infer score_max.
    # Keep parsing in the existing model property, including malformed legacy JSON.
    stmt = select(PracticeRecord.id, PracticeRecord.kind, PracticeRecord.score,
                  PracticeRecord.title, PracticeRecord.created_at,
                  case((PracticeRecord.kind == "interview", PracticeRecord.detail),
                       else_="").label("detail")).where(PracticeRecord.client_id == client_id)
    if kind:
        stmt = stmt.where(PracticeRecord.kind == kind)
    created = history_timestamp(db, PracticeRecord.created_at)
    if before is not None:
        stmt = stmt.where(tuple_(created, PracticeRecord.id) < before)
    stmt = stmt.order_by(desc(created), desc(PracticeRecord.id)).limit(limit)
    return [PracticeRecordOut.model_validate(PracticeRecord(**row._mapping)) for row in db.execute(stmt)]


def compute_stats(db: Session, client_id: str, timezone: str | None = None) -> dict:
    try:
        # Read-only unless a badge threshold was crossed; the award path commits
        # inside progress.read_stats.
        return progress.read_stats(db, client_id, timezone)
    except Exception:
        db.rollback()
        raise


def compute_insights(db: Session, client_id: str, recent: int = INSIGHTS_RECENT) -> dict:
    """Aggregate the learner's recent sessions into per-skill averages and a
    short-term trend, so the UI can point at the weakest dimension to focus on
    and show whether things are improving.

    The trend (``delta``) compares the later half of each skill's recent score
    series against its earlier half: positive means the learner is climbing.
    """
    sessions = list(
        db.scalars(
            select(PracticeSession)
            .options(selectinload(PracticeSession.scores))
            .where(PracticeSession.client_id == client_id)
            .order_by(desc(history_timestamp(db, PracticeSession.created_at)), desc(PracticeSession.id))
            .limit(recent)
        )
    )
    return insights_from_scores([session.scores for session in sessions])


def insights_from_scores(session_scores) -> dict:
    """Shared insight algorithm; input is newest-first, including unscored sessions."""
    with measure("insights_cpu", cpu=True):

        series: dict[str, dict] = {}
        for scores in reversed(session_scores):  # oldest -> newest
            for sc in scores:
                entry = series.setdefault(
                    sc.key,
                    {"label_zh": sc.label_zh, "label_en": sc.label_en, "scores": []},
                )
                entry["scores"].append(sc.score)

        if not series:
            return {
                "available": False,
                "sessions": len(session_scores),
                "overall_delta": 0,
                "weakest": None,
                "strongest": None,
                "skills": [],
            }

        skills: list[dict] = []
        for key, entry in series.items():
            scores = entry["scores"]
            avg = round(sum(scores) / len(scores))
            if len(scores) >= 2:
                half = len(scores) // 2
                earlier, later = scores[:half], scores[half:]
                delta = round(sum(later) / len(later) - sum(earlier) / len(earlier))
            else:
                delta = 0
            skills.append(
                {
                    "key": key,
                    "label_zh": entry["label_zh"],
                    "label_en": entry["label_en"],
                    "avg": avg,
                    "delta": delta,
                    "samples": len(scores),
                }
            )

        skills.sort(key=lambda x: x["avg"])  # weakest first
        overall_delta = round(sum(x["delta"] for x in skills) / len(skills))
        return {
            "available": True,
            "sessions": len(session_scores),
            "overall_delta": overall_delta,
            "weakest": skills[0],
            "strongest": skills[-1],
            "skills": skills,
        }
