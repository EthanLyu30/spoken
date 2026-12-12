"""Request / response models for the dialogue (chat) endpoint."""

from typing import Literal

from pydantic import BaseModel, Field

from app.schemas.custom import CustomScene

Role = Literal["user", "assistant"]


class ChatMessage(BaseModel):
    role: Role
    content: str = Field(min_length=1, max_length=2000)


class ChatRequest(BaseModel):
    scenario_id: str = Field(min_length=1)
    practice_expression: str | None = Field(default=None, min_length=1, max_length=180)
    # Conversation so far, oldest first. May be empty to request the opener.
    messages: list[ChatMessage] = Field(default_factory=list, max_length=1000)
    # When present, role-play this user-defined scene instead of a catalogue one.
    custom: CustomScene | None = None


class ChatResponse(BaseModel):
    scenario_id: str
    reply: str
    # True when the reply is the scripted scene opener (no model call was made).
    opening: bool = False
