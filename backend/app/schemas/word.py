"""Schemas for the word bag."""

from datetime import datetime
import re
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

from app.data.scenarios import get_scenario
from app.schemas.session import SessionScene


def _assignable_topic(value: str) -> str:
    if value.strip() == "全部收藏":
        raise ValueError("全部收藏是固定入口，请选择另一个话题名称。")
    return value


TopicAssignment = Annotated[str, Field(max_length=48), AfterValidator(_assignable_topic)]


class WordSource(BaseModel):
    key: str = Field(pattern=r"^(?:[a-z0-9_-]{1,64}|custom-[0-9a-f]{64})$")
    title: str = Field(default="", max_length=80)
    previous_partner_message: str = Field(default="", max_length=800)


class WordCreate(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    scenario_id: str = ""
    meaning: str = ""
    example: str = ""
    kind: str = "word"  # word | phrase | sentence
    topic: TopicAssignment | None = None
    source: WordSource | None = None
    custom_scene: SessionScene | None = None
    previous_partner_message: str = Field(default="", max_length=800)
    defer_definition: bool = False
    require_topic: bool = False

    @model_validator(mode="after")
    def keep_source_snapshot(self):
        previous = self.previous_partner_message.strip()
        if self.custom_scene is not None:
            if self.scenario_id != "custom" or self.source is not None:
                raise ValueError("A custom scene must have a single source")
            custom = self.custom_scene
            self.source = WordSource(key=f"custom-{custom.identity()}",
                                     title=custom.title_zh.strip() or custom.title.strip(),
                                     previous_partner_message=previous)
        elif self.source is not None:
            key = self.source.key
            if self.scenario_id == "custom":
                valid = re.fullmatch(r"custom-[0-9a-f]{64}", key) and self.source.title.strip()
            else:
                valid = (key == "daily" and not self.scenario_id) or (key == self.scenario_id and get_scenario(key) is not None)
            if not valid or previous:
                raise ValueError("Word source does not match the collection context")
        elif previous and get_scenario(self.scenario_id) is not None:
            self.source = WordSource(key=self.scenario_id, previous_partner_message=previous)
        return self


class WordUpdate(BaseModel):
    mastered: bool | None = None
    topic: TopicAssignment | None = None
    meaning: str | None = Field(default=None, max_length=1200)
    example: str | None = Field(default=None, max_length=1200)
    created_at: str | None = Field(default=None, min_length=1, max_length=40)

    @model_validator(mode="after")
    def require_definition_identity(self):
        if {"meaning", "example"} & self.model_fields_set and self.created_at is None:
            raise ValueError("Editing a definition requires the collection creation time")
        return self


class WordTopicChange(BaseModel):
    compact: bool = False
    source: str = Field(min_length=1, max_length=48)
    target: TopicAssignment | None


class WordTopicCreate(BaseModel):
    name: str = Field(min_length=1, max_length=48)


class WordTranslation(BaseModel):
    answer: str = Field(min_length=1, max_length=1200)
    created_at: str | None = Field(default=None, min_length=1, max_length=40)
    expected_prompt: str | None = Field(default=None, min_length=1, max_length=1200)


class WordTranslationPromptRequest(BaseModel):
    created_at: str = Field(min_length=1, max_length=40)


class WordTranslationPrompt(BaseModel):
    translation: str | None = Field(max_length=1200)


class WordTranslationGrade(BaseModel):
    verdict: Literal["equivalent", "partial", "different"]
    feedback: str = Field(min_length=1, max_length=160)


WordReviewActivity = Literal["learn", "learn_confirm", "due", "early"]
WordRecall = Literal["first", "second", "guided", "missed", "skipped"]


class WordReview(BaseModel):
    remembered: bool
    uncertain: bool = False
    activity: WordReviewActivity | None = None
    recall: WordRecall | None = None
    client_request_id: str | None = Field(default=None, min_length=1, max_length=80)
    # Echo the canonical timestamp from the card, without dropping precision.
    created_at: str | None = Field(default=None, min_length=1, max_length=40)


class Word(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    text: str
    meaning: str
    review_translation: str | None = None
    example: str
    scenario_id: str
    source: WordSource | None = None
    topic: str | None = None
    familiarity: Literal["familiar", "uncertain", "forgot"] | None = None
    kind: str
    mastered: bool
    created_at: datetime
    learning_pending: bool = False
    box: int = 0
    due_at: datetime | None = None
    last_reviewed: datetime | None = None

    @model_validator(mode="after")
    def hide_pending_schedule(self):
        if self.learning_pending:
            self.due_at = None
        return self
