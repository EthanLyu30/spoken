from typing import Literal

from pydantic import BaseModel, Field

from app.schemas.word import Word


Rating = Literal["familiar", "uncertain", "forgot", "unavailable", "reinforced"]


class StartRetest(BaseModel):
    include_scene: bool = False
    replace_id: str | None = Field(default=None, max_length=36)
    spaced: bool = False


class RetestRating(BaseModel):
    rating: Rating
    followup: bool = False
    spaced: bool = False


class RetestItem(BaseModel):
    position: int
    word: Word
    phase: Literal["assessment", "reinforcement"] = "assessment"


class RetestRound(BaseModel):
    id: str
    words: int = 0
    sentences: int = 0
    familiar: int = 0
    uncertain: int = 0
    forgot: int = 0
    skipped: int = 0
    reinforcement_remaining: int = 0
    reinforcement_deferred: int = 0
    next_item: RetestItem | None = None
    confirmed_rating: Rating | None = None


class RetestState(BaseModel):
    words: int
    sentences: int
    unadded_scene: int
    round: RetestRound | None = None
