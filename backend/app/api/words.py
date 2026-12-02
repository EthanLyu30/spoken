"""Word-bag endpoints: save, organize, review and check collected words."""

from asyncio import wait_for
from json import JSONDecodeError
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.api.chat import get_client
from app.core.deps import authenticated_user, get_client_id, get_optional_client_id, get_timezone
from app.db import get_db
from app.schemas.word import (
    Word, WordCreate, WordReview, WordTopicChange, WordTopicCreate, WordTranslation, WordTranslationGrade,
    WordTranslationPrompt, WordTranslationPromptRequest, WordUpdate,
)
from app.schemas.word_retest import RetestRating, RetestRound, RetestState, StartRetest
from app.services import words as repo
from app.services import word_retest
from app.services.deepseek import DeepSeekClient, DeepSeekError
from app.services.request_receipts import RequestConflict
from app.services.users import GuestAlreadyClaimed

router = APIRouter(tags=["words"])


@router.post("/words", response_model=Word, status_code=201)
async def add_word(
    payload: WordCreate,
    request: Request,
    db: Session = Depends(get_db),
    client: DeepSeekClient = Depends(get_client),
    client_id: str = Depends(get_client_id),
    timezone: str = Depends(get_timezone),
) -> Word:
    text = payload.text.strip()
    claim_aware = request.headers.get("X-Claim-Protocol") == "1" and not client_id.startswith("u:")
    # Idempotent: collecting the same text twice returns the existing entry.
    existing = repo.find_by_text(db, client_id, text)
    if existing is not None and not claim_aware:
        return Word.model_validate(existing)

    meaning = payload.meaning.strip()
    example = payload.example.strip()
    if existing is not None:
        meaning = meaning or existing.meaning
        example = example or existing.example
    elif not payload.defer_definition and (not meaning or not example):
        m, e = await repo.define_word(text, client)
        meaning = meaning or m
        example = example or e
    if client_id.startswith("u:"):
        authenticated_user(db, request.headers.get("authorization"), lock_progress=True)
    try:
        entry = repo.create_word(
            db, client_id, text, payload.scenario_id, meaning, example, payload.kind, timezone,
            claim_aware=claim_aware, topic=payload.topic, source=payload.source, require_topic=payload.require_topic,
        )
    except GuestAlreadyClaimed as exc:
        raise HTTPException(status_code=409, detail="guest_data_claimed") from exc
    except repo.WordTopicChanged as exc:
        raise HTTPException(status_code=409, detail={"code": "word_topic_changed", "message": str(exc)}) from exc
    return Word.model_validate(entry)


@router.get("/words", response_model=list[Word])
def list_words(db: Session = Depends(get_db), client_id: str = Depends(get_client_id)) -> list[Word]:
    return [Word.model_validate(w) for w in repo.list_words(db, client_id)]


@router.get("/words/due", response_model=list[Word])
def list_due_words(
    kind: str | None = None, db: Session = Depends(get_db), client_id: str = Depends(get_client_id)
) -> list[Word]:
    return [Word.model_validate(w) for w in repo.list_due(db, client_id, kind)]


@router.get("/words/retest", response_model=RetestState)
def retest_state(response: Response, spaced: bool = False, db: Session = Depends(get_db),
                 owner: str = Depends(get_client_id)) -> RetestState:
    response.headers["Cache-Control"] = "private, no-store"
    return word_retest.read(db, owner, spaced=spaced)


@router.post("/words/retest", response_model=RetestRound)
def start_retest(body: StartRetest, db: Session = Depends(get_db), owner: str = Depends(get_client_id),
                 timezone: str = Depends(get_timezone)) -> RetestRound:
    try:
        return word_retest.begin(db, owner, body, timezone)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.patch("/words/retest/{retest_id}/items/{position}", response_model=RetestRound)
def rate_retest(retest_id: str, position: int, body: RetestRating, db: Session = Depends(get_db),
                owner: str = Depends(get_client_id), timezone: str = Depends(get_timezone)) -> RetestRound:
    try:
        return word_retest.rate(db, owner, retest_id, position, body.rating, timezone,
                               followup=body.followup, spaced=body.spaced)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.patch("/words/topics", response_model=list[Word])
def update_topic_group(payload: WordTopicChange, response: Response, db: Session = Depends(get_db),
                       owner: str = Depends(get_client_id)) -> list[Word]:
    response.headers["Cache-Control"] = "private, no-store"
    if not payload.source.strip():
        raise HTTPException(422, "请选择一个话题。")
    return repo.change_topic(db, owner, payload.source.strip(), (payload.target or "").strip() or None)


@router.get("/words/topics", response_model=list[str])
def list_topics(response: Response, db: Session = Depends(get_db), owner: str = Depends(get_client_id)) -> list[str]:
    response.headers["Cache-Control"] = "private, no-store"
    return repo.list_topics(db, owner)


@router.post("/words/topics", response_model=str, status_code=201)
def create_topic(payload: WordTopicCreate, db: Session = Depends(get_db), owner: str = Depends(get_client_id)) -> str:
    name = payload.name.strip()
    if not name or name in {"全部收藏", "未分类"}:
        raise HTTPException(status_code=422, detail="请填写一个自定义话题名称。")
    return repo.create_topic(db, owner, name)


@router.delete("/words/topics", response_model=list[Word])
def remove_topic(payload: WordTopicChange, db: Session = Depends(get_db),
                 owner: str = Depends(get_client_id)) -> list[Word]:
    try:
        return repo.remove_topic(db, owner, payload.source.strip(), (payload.target or "").strip() or None)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/words/{word_id}/definition", response_model=Word)
async def define_saved_word(word_id: int, payload: WordTranslationPromptRequest, request: Request,
                            db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                            client: DeepSeekClient = Depends(get_client)) -> Word:
    if not owner:
        raise HTTPException(status_code=400, detail="A device identifier or login is required")
    entry = repo.get_word(db, owner, word_id, created_at=payload.created_at)
    if entry is None:
        raise HTTPException(status_code=404, detail="Word not found")
    missing_meaning, missing_example = not entry.meaning, not entry.example
    if not missing_meaning and not missing_example:
        return Word.model_validate(entry)
    text = entry.text
    db.rollback()
    try:
        meaning, example = await wait_for(repo.define_word(text, client), timeout=12)
    except TimeoutError:
        meaning, example = "", ""
    meaning = meaning if missing_meaning else ""
    example = example if missing_example else ""
    if not meaning and not example:
        raise HTTPException(status_code=503, detail="暂时无法补全释义和例句。")
    if owner.startswith("u:"):
        authenticated_user(db, request.headers.get("authorization"), lock_progress=True)
    try:
        return Word.model_validate(repo.save_definition(db, owner, word_id, payload.created_at, meaning, example))
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc


@router.post("/words/{word_id}/translation", response_model=WordTranslationGrade)
async def check_translation(word_id: int, payload: WordTranslation, response: Response,
                            db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                            client: DeepSeekClient = Depends(get_client)) -> WordTranslationGrade:
    response.headers["Cache-Control"] = "private, no-store"
    if not owner:
        raise HTTPException(400, "A device identifier or login is required")
    word = repo.get_word(db, owner, word_id, created_at=payload.created_at)
    if word is None:
        raise HTTPException(404, "Word not found")
    meaning, reference, answer = (word.review_translation or word.meaning).strip(), word.text, payload.answer.strip()
    created_at = word.created_at.isoformat()
    db.rollback()  # Release the read transaction before waiting on DeepSeek.
    if not meaning or not answer:
        raise HTTPException(422, "缺少中文题面或英文作答。")
    try:
        grade = await repo.grade_translation(meaning[:1200], reference, answer, client)
    except (DeepSeekError, ValidationError, JSONDecodeError) as exc:
        raise HTTPException(503, "暂时无法检查答案，请稍后重试。") from exc
    if repo.get_word(db, owner, word_id, created_at=created_at) is None:
        raise HTTPException(404, "Word not found")
    return grade


@router.post("/words/{word_id}/translation-prompt", response_model=WordTranslationPrompt)
async def prepare_translation(word_id: int, payload: WordTranslationPromptRequest, response: Response,
                              db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                              client: DeepSeekClient = Depends(get_client)) -> WordTranslationPrompt:
    response.headers["Cache-Control"] = "private, no-store"
    if not owner:
        raise HTTPException(400, "A device identifier or login is required")
    word = repo.get_word(db, owner, word_id, created_at=payload.created_at)
    if word is None or word.review_translation is not None:
        return WordTranslationPrompt(translation=word.review_translation if word is not None else None)
    reference, saved_meaning = word.text, word.meaning
    db.rollback()  # Release the read transaction before both provider calls.
    translation = await repo.prepare_review_translation(reference, saved_meaning, client)
    if translation is not None:
        translation = repo.save_review_translation(db, owner, word_id, payload.created_at, reference, translation)
    return WordTranslationPrompt(translation=translation)


@router.post("/words/{word_id}/review", response_model=Word)
def review_word(
    word_id: int,
    payload: WordReview,
    db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
    timezone: str = Depends(get_timezone),
) -> Word:
    try:
        return Word.model_validate(repo.review_word_by_id(
            db, client_id, word_id, payload.remembered, timezone,
            payload.client_request_id, uncertain=payload.uncertain, created_at=payload.created_at,
            activity=payload.activity,
        ))
    except repo.WordChanged as exc:
        raise HTTPException(status_code=409, detail={"code": "word_changed", "message": str(exc)}) from exc
    except RequestConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc


@router.patch("/words/{word_id}", response_model=Word)
def update_word(
    word_id: int,
    payload: WordUpdate,
    db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
) -> Word:
    entry = repo.get_word(db, client_id, word_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="Word not found")
    try:
        return Word.model_validate(repo.update_word(db, entry, payload.model_dump(exclude_unset=True)))
    except repo.WordChanged as exc:
        raise HTTPException(status_code=409, detail={"code": "word_changed", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc


@router.delete("/words/{word_id}", status_code=204)
def remove_word(
    word_id: int, db: Session = Depends(get_db), client_id: str = Depends(get_client_id)
) -> None:
    entry = repo.get_word(db, client_id, word_id)
    if entry is None:
        raise HTTPException(status_code=404, detail="Word not found")
    try:
        repo.delete_word(db, entry)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc
