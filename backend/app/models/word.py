"""ORM model for the learner's word bag (生词本)."""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, String, Text, false
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


def _utcnow() -> datetime:
    return datetime.utcnow()


class WordEntry(Base):
    __tablename__ = "words"

    id: Mapped[int] = mapped_column(primary_key=True)
    client_id: Mapped[str] = mapped_column(String(64), default="anon", index=True)
    text: Mapped[str] = mapped_column(String(600), index=True)
    meaning: Mapped[str] = mapped_column(Text, default="")
    review_translation: Mapped[str | None] = mapped_column(Text, nullable=True)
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


class WordTopic(Base):
    """A user-created group, including groups with no saved expressions yet."""
    __tablename__ = "word_topics"

    client_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(48), primary_key=True)
