"""Word-bag endpoints: save, organize, review and check collected words."""

from asyncio import wait_for
from datetime import datetime
from json import JSONDecodeError

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.api.chat import get_client
from app.core.deps import authenticated_user, get_client_id, get_optional_client_id, get_timezone
from app.db import get_db
from app.models.word import WordEntry
from app.schemas.word import (
    Word, WordCreate, WordReview, WordTopicChange, WordTopicCreate, WordTranslation, WordTranslationGrade,
    WordTranslationPrompt, WordTranslationPromptRequest, WordUpdate,
)
from app.schemas.word_retest import RetestRating, RetestRound, RetestState, StartRetest
from app.schemas.word_library import Cursor, Lookup, PageQuery, StudyPage, StudyQuery, WordPage
from app.services import words as repo
from app.services import word_library, word_retest
from app.services.deepseek import DeepSeekClient, DeepSeekError
from app.services.request_receipts import RequestConflict
from app.services.users import GuestAlreadyClaimed

router = APIRouter(tags=["words"])


def _word_learning_view(request: Request, response: Response) -> bool:
    response.headers["Cache-Control"] = "private, no-store"
    response.headers.add_vary_header("X-Word-Learning")
    return request.headers.get("X-Word-Learning") == "1"


def _word_view(entry: WordEntry | Word, learning_aware: bool) -> Word:
    word = Word.model_validate(entry)
    if word.learning_pending and not learning_aware:
        # Older clients infer membership from these scheduling fields.
        return word.model_copy(update={"familiarity": None, "last_reviewed": None, "box": 0})
    return word


def _snapshot(db: Session, entry: WordEntry | None) -> Word | None:
    # Keep only plain data across provider calls, and release the connection.
    try:
        return Word.model_validate(entry) if entry is not None else None
    finally:
        db.rollback()


def _saved_word(db: Session, owner: str, word_id: int, created_at: str | None) -> Word | None:
    if not owner:
        raise HTTPException(400, "A device identifier or login is required")
    entry = repo.get_word(db, owner, word_id, created_at=created_at)
    if entry is not None and created_at is None:
        try:
            repo.require_word_identity(db, entry, created_at)
        except repo.WordChanged as exc:
            raise _word_changed(str(exc)) from exc
    return _snapshot(db, entry)


def _revalidate_account(db: Session, owner: str, request: Request) -> None:
    if owner.startswith("u:"):
        user = authenticated_user(db, request.headers.get("authorization"), lock_progress=True)
        if owner != f"u:{user.id}":
            raise HTTPException(401, "未登录或登录已过期")


def _word_changed(message: str) -> HTTPException:
    return HTTPException(409, detail={"code": "word_changed", "message": message})


@router.post("/words", response_model=Word, status_code=201)
async def add_word(
    payload: WordCreate,
    request: Request,
    db: Session = Depends(get_db),
    client: DeepSeekClient = Depends(get_client),
    client_id: str = Depends(get_client_id),
    timezone: str = Depends(get_timezone),
    learning_aware: bool = Depends(_word_learning_view),
) -> Word:
    text = payload.text.strip()
    claim_aware = request.headers.get("X-Claim-Protocol") == "1" and not client_id.startswith("u:")

    def lookup() -> Word | None:
        return _snapshot(db, repo.find_by_text(db, client_id, text))

    # Idempotent: collecting the same text twice returns the existing entry.
    existing = await run_in_threadpool(lookup)
    if existing is not None and not claim_aware:
        return _word_view(existing, learning_aware)

    meaning = payload.meaning.strip()
    example = payload.example.strip()
    if existing is not None:
        meaning = meaning or existing.meaning
        example = example or existing.example
    elif not payload.defer_definition and (not meaning or not example):
        m, e = await repo.define_word(text, client)
        meaning = meaning or m
        example = example or e

    def save() -> Word:
        _revalidate_account(db, client_id, request)
        entry = repo.create_word(
            db, client_id, text, payload.scenario_id, meaning, example, payload.kind, timezone,
            claim_aware=claim_aware, topic=payload.topic, source=payload.source, require_topic=payload.require_topic,
        )
        return _word_view(entry, learning_aware)

    try:
        return await run_in_threadpool(save)
    except GuestAlreadyClaimed as exc:
        raise HTTPException(status_code=409, detail="guest_data_claimed") from exc
    except repo.WordTopicChanged as exc:
        raise HTTPException(status_code=409, detail={"code": "word_topic_changed", "message": str(exc)}) from exc


@router.get("/words", response_model=WordPage | list[Word])
def list_words(limit: int | None = Query(None, ge=1, le=100), before_time: datetime | None = None,
               before_id: int | None = Query(None, ge=1, le=2**31 - 1),
               db: Session = Depends(get_db), client_id: str = Depends(get_client_id),
               learning_aware: bool = Depends(_word_learning_view)) -> WordPage | list[Word]:
    if (before_id is None) != (before_time is None):
        raise HTTPException(422, "Incomplete page cursor")
    if limit or before_id:
        after = Cursor(stamp=before_time, id=before_id) if before_id else None
        return query_words(PageQuery(limit=limit or 30, after=after), db, client_id, learning_aware)
    return [_word_view(word, learning_aware) for word in repo.list_words(db, client_id)]


def _reader(owner: str = Depends(get_optional_client_id)) -> str:
    if not owner:
        raise HTTPException(400, "A device identifier or login is required")
    return owner


@router.post("/words/query")
def query_words(body: PageQuery, db: Session = Depends(get_db), owner: str = Depends(_reader),
                learning_aware: bool = Depends(_word_learning_view)) -> WordPage:
    page = word_library.page(db, owner, body)
    if not learning_aware:
        page.items = [_word_view(word, False) for word in page.items]
    return page


@router.post("/words/study")
def study_words(body: StudyQuery, db: Session = Depends(get_db), owner: str = Depends(_reader),
                learning_aware: bool = Depends(_word_learning_view)) -> StudyPage:
    page = word_library.study(db, owner, body)
    if not learning_aware:
        page.items = [_word_view(word, False) for word in page.items]
    return page


@router.post("/words/lookup")
def lookup_words(body: Lookup, db: Session = Depends(get_db), owner: str = Depends(_reader),
                 learning_aware: bool = Depends(_word_learning_view)) -> list[Word]:
    return [_word_view(w, learning_aware) for w in word_library.lookup(db, owner, body)]


@router.get("/words/due", response_model=list[Word])
def list_due_words(
    kind: str | None = None, db: Session = Depends(get_db), client_id: str = Depends(get_client_id),
    learning_aware: bool = Depends(_word_learning_view),
) -> list[Word]:
    return [_word_view(word, learning_aware) for word in repo.list_due(db, client_id, kind)]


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
                               followup=body.followup, spaced=body.spaced, learning_snapshot=body.learning_snapshot,
                               recall=body.recall)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    except word_retest.RetestWordChanged as exc:
        raise HTTPException(409, detail={"code": "retest_word_changed", "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.patch("/words/topics")
def update_topic_group(payload: WordTopicChange, db: Session = Depends(get_db),
                       owner: str = Depends(get_client_id),
                       learning_aware: bool = Depends(_word_learning_view)) -> list[Word] | dict[str, int]:
    if not payload.source.strip():
        raise HTTPException(422, "请选择一个话题。")
    words = repo.change_topic(db, owner, payload.source.strip(), (payload.target or "").strip() or None,
                              compact=payload.compact)
    if payload.compact:
        return words
    return [_word_view(word, learning_aware) for word in words]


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


@router.delete("/words/topics")
def remove_topic(payload: WordTopicChange, db: Session = Depends(get_db),
                 owner: str = Depends(get_client_id),
                 learning_aware: bool = Depends(_word_learning_view)) -> list[Word] | dict[str, int]:
    try:
        words = repo.remove_topic(db, owner, payload.source.strip(), (payload.target or "").strip() or None,
                                  compact=payload.compact)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return words if payload.compact else [_word_view(word, learning_aware) for word in words]


@router.post("/words/{word_id}/definition", response_model=Word)
async def define_saved_word(word_id: int, payload: WordTranslationPromptRequest, request: Request,
                            db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                            client: DeepSeekClient = Depends(get_client),
                            learning_aware: bool = Depends(_word_learning_view)) -> Word:
    entry = await run_in_threadpool(_saved_word, db, owner, word_id, payload.created_at)
    if entry is None:
        raise HTTPException(status_code=404, detail="Word not found")
    missing_meaning, missing_example = not entry.meaning, not entry.example
    if not missing_meaning and not missing_example:
        return _word_view(entry, learning_aware)
    try:
        meaning, example = await wait_for(repo.define_word(entry.text, client), timeout=12)
    except TimeoutError:
        meaning, example = "", ""
    meaning = meaning if missing_meaning else ""
    example = example if missing_example else ""
    if not meaning and not example:
        raise HTTPException(status_code=503, detail="暂时无法补全释义和例句。")

    def save() -> Word:
        _revalidate_account(db, owner, request)
        saved = repo.save_definition(db, owner, entry, meaning, example)
        return _word_view(saved, learning_aware)

    try:
        return await run_in_threadpool(save)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc


@router.post("/words/{word_id}/translation", response_model=WordTranslationGrade)
async def check_translation(word_id: int, payload: WordTranslation, request: Request, response: Response,
                            db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                            client: DeepSeekClient = Depends(get_client)) -> WordTranslationGrade:
    response.headers["Cache-Control"] = "private, no-store"
    word = await run_in_threadpool(_saved_word, db, owner, word_id, payload.created_at)
    if word is None:
        raise HTTPException(404, "Word not found")
    meaning = (word.review_translation or word.meaning).strip()[:1200].rstrip()
    answer = payload.answer.strip()
    if payload.expected_prompt is not None and payload.expected_prompt.strip() != meaning:
        raise _word_changed("题面已更新，请重新打开这条收藏。")
    if not meaning or not answer:
        raise HTTPException(422, "缺少中文题面或英文作答。")
    try:
        grade = await repo.grade_translation(meaning, word.text, answer, client)
    except (DeepSeekError, ValidationError, JSONDecodeError) as exc:
        raise HTTPException(503, "暂时无法检查答案，请稍后重试。") from exc

    def validate() -> None:
        _revalidate_account(db, owner, request)
        repo.validate_translation_grade(db, owner, word)

    try:
        await run_in_threadpool(validate)
    except repo.WordChanged as exc:
        raise _word_changed(str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(404, "Word not found") from exc
    return grade


@router.post("/words/{word_id}/translation-prompt", response_model=WordTranslationPrompt)
async def prepare_translation(word_id: int, payload: WordTranslationPromptRequest, request: Request, response: Response,
                              db: Session = Depends(get_db), owner: str = Depends(get_optional_client_id),
                              client: DeepSeekClient = Depends(get_client)) -> WordTranslationPrompt:
    response.headers["Cache-Control"] = "private, no-store"
    word = await run_in_threadpool(_saved_word, db, owner, word_id, payload.created_at)
    if word is None or word.review_translation is not None:
        return WordTranslationPrompt(translation=word.review_translation if word is not None else None)
    translation = await repo.prepare_review_translation(word.text, word.meaning, client)

    def save(candidate: str) -> str | None:
        _revalidate_account(db, owner, request)
        return repo.save_review_translation(db, owner, word, candidate)

    if translation is not None:
        translation = await run_in_threadpool(save, translation)
    return WordTranslationPrompt(translation=translation)


@router.post("/words/{word_id}/review", response_model=Word)
def review_word(
    word_id: int,
    payload: WordReview,
    db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
    timezone: str = Depends(get_timezone),
    learning_aware: bool = Depends(_word_learning_view),
) -> Word:
    try:
        entry = repo.review_word_by_id(
            db, client_id, word_id, payload.remembered, timezone,
            payload.client_request_id, uncertain=payload.uncertain, created_at=payload.created_at,
            activity=payload.activity, recall=payload.recall,
        )
    except repo.WordChanged as exc:
        raise _word_changed(str(exc)) from exc
    except RequestConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc
    return _word_view(entry, learning_aware or payload.activity == "learn_confirm")


@router.patch("/words/{word_id}", response_model=Word)
def update_word(
    word_id: int,
    payload: WordUpdate,
    db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
    learning_aware: bool = Depends(_word_learning_view),
) -> Word:
    try:
        entry = repo.update_word_by_id(db, client_id, word_id, payload.model_dump(exclude_unset=True))
    except repo.WordChanged as exc:
        raise _word_changed(str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc
    return _word_view(entry, learning_aware)


@router.delete("/words/{word_id}", status_code=204)
def remove_word(
    word_id: int, created_at: str | None = Query(default=None, min_length=1, max_length=40),
    db: Session = Depends(get_db), client_id: str = Depends(get_client_id),
) -> None:
    try:
        repo.delete_word_by_id(db, client_id, word_id, created_at)
    except repo.WordChanged as exc:
        raise _word_changed(str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Word not found") from exc
