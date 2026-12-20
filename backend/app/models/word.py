"""ORM model for the learner's word bag (生词本)."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, SmallInteger, String, Text, event, false, inspect
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


def _utcnow() -> datetime:
    return datetime.utcnow()


def _initial_review_mask(context) -> int:
    # A column default also runs for SQLAlchemy Core and bulk inserts.
    from app.services.word_index import REVIEW_FIELDS, compute_review_mask

    try:
        values = context.get_current_parameters()
    except KeyError:
        # ORM insert(WordEntry).values(rows) may look up "words.text_m0"
        # instead of the actual "text_m0" bind. Select this row's binds only.
        params = context.get_current_parameters(isolate_multiinsert_groups=False)
        suffix = context.current_column.key.removeprefix("review_mask") or "_m0"
        if "text" + suffix not in params:
            raise
        values = {name: params.get(name + suffix) for name in REVIEW_FIELDS}
    return compute_review_mask(values)


class WordEntry(Base):
    __tablename__ = "words"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[str] = mapped_column(String(64), default="anon", index=True)
    text: Mapped[str] = mapped_column(String(600), index=True)
    meaning: Mapped[str] = mapped_column(Text, default="")
    review_translation: Mapped[str | None] = mapped_column(Text, nullable=True)
    review_mask: Mapped[int | None] = mapped_column(SmallInteger, default=_initial_review_mask)
    example: Mapped[str] = mapped_column(Text, default="")
    scenario_id: Mapped[str] = mapped_column(String(64), default="")
    source: Mapped[dict | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    topic: Mapped[str | None] = mapped_column(String(48), nullable=True)
    familiarity: Mapped[str | None] = mapped_column(String(16), nullable=True)
    kind: Mapped[str] = mapped_column(String(16), default="word", index=True)  # word | phrase | sentence
    mastered: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow, index=True)
    # --- spaced repetition (Leitner) ---
    learning_pending: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    box: Mapped[int] = mapped_column(Integer, default=0)
    due_at: Mapped[datetime] = mapped_column(DateTime, default=_utcnow, index=True)
    last_reviewed: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


@event.listens_for(WordEntry, "before_update")
def _refresh_review_mask(mapper, connection, entry: WordEntry) -> None:
    from app.services.word_index import REVIEW_FIELDS, compute_review_mask

    fields = inspect(entry).attrs
    if any(fields[name].history.has_changes() for name in REVIEW_FIELDS):
        entry.review_mask = compute_review_mask({name: getattr(entry, name) for name in REVIEW_FIELDS})


class WordTopic(Base):
    """A user-created group, including groups with no saved expressions yet."""
    __tablename__ = "word_topics"

    client_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(48), primary_key=True)
