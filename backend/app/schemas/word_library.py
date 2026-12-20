"""Bounded word-bag reads. Cursors are positions, never proof of ownership."""
from datetime import datetime, timezone
from typing import Annotated, Literal

from pydantic import BaseModel, Field, PositiveInt, field_validator, model_validator

from app.schemas.word import Word


def utc(value: datetime) -> datetime:
    return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value


Mode = Literal["translate", "cloze", "flip"]
WordId = Annotated[PositiveInt, Field(le=2**31 - 1)]


class Cursor(BaseModel):
    stamp: datetime
    id: WordId

    _utc = field_validator("stamp")(utc)


class Filters(BaseModel):
    topic: str = Field("", max_length=48)
    kind: Literal["", "all", "word", "sentence"] = "all"
    familiarity: Literal["", "new", "uncertain", "forgot", "familiar"] = ""
    query: str = Field("", max_length=240)
    mode: Mode | None = None


class PageQuery(Filters):
    limit: int = Field(30, ge=1, le=100)
    after: Cursor | None = None
    before: Cursor | None = None
    locate: WordId | None = None

    @model_validator(mode="after")
    def single_position(self):
        if sum(p is not None for p in (self.after, self.before, self.locate)) > 1:
            raise ValueError("Choose a single page position")
        return self


class StudyQuery(Filters):
    activity: Literal["learn", "due", "early"]
    size: int = Field(10, ge=1, le=20)
    after: Cursor | None = None
    as_of: datetime | None = None

    @model_validator(mode="after")
    def snapshot(self):
        if self.as_of:
            self.as_of = utc(self.as_of)
        if self.after and not self.as_of:
            raise ValueError("A continuation requires the original study time")
        return self


class Lookup(BaseModel):
    texts: list[Annotated[str, Field(max_length=4096)]] = Field(default_factory=list, max_length=64)
    ids: list[WordId] = Field(default_factory=list, max_length=64)
    insensitive: bool = False


class TopicCount(BaseModel):
    name: str
    count: int
    inferred: bool


class WordPage(BaseModel):
    items: list[Word]
    total: int
    filtered: int
    word_count: int
    offset: int
    after: Cursor | None
    before: Cursor | None
    topics: list[TopicCount]
    scene_id: str | None
    learn: int
    due: int
    early: int
    next_due_at: datetime | None
    mode: Mode
    recall_count: int


class StudyPage(BaseModel):
    items: list[Word]
    after: Cursor | None
    as_of: datetime
    next_count: int
