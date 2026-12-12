"""Practice history and personal coaching endpoints."""

import asyncio
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from sqlalchemy.orm import Session

from app.api.chat import get_client
from app.core.deps import get_client_id, get_timezone, history_cursor
from app.core.observability import trace_classify
from app.db import get_db
from app.models.session import PracticeSession
from app.schemas.chat import ChatMessage
from app.schemas.coaching import CoachingPlan, CoachingSnapshot, GrammarStatistics
from app.schemas.feedback import Correction, SkillScore
from app.schemas.session import CorrectionPracticeSelection, CustomSceneLookup, ExpiredSessionReceipt, ProgressSessions, SaveSessionRequest, SessionDetail, SessionSummary
from app.services import sessions as repo
from app.services import study
from app.services.coaching import UnsupportedPracticeTarget, coaching_snapshot, generate_plan, select_plan_targets
from app.services.corrections import read_corrections
from app.services.deepseek import DeepSeekClient, DeepSeekError
from app.services.grammar_statistics import grammar_statistics
from app.services.history_deletion import HistoryRecordChanged, delete_record
from app.services.request_receipts import DeletedPracticeRecord

router = APIRouter(tags=["sessions"])


def _detail(session: PracticeSession) -> SessionDetail:
    return SessionDetail(
        id=session.id,
        scenario_id=session.scenario_id,
        overall=session.reported_score,
        client_session_id=session.client_session_id if not session.scored else None,
        created_at=session.created_at,
        summary=session.summary,
        tip=session.tip,
        scores=[
            SkillScore(key=s.key, label_en=s.label_en, label_zh=s.label_zh, score=s.score)
            for s in session.scores
        ],
        messages=[ChatMessage(role=t.role, content=t.content) for t in session.turns],
        corrections=read_corrections(session.corrections, session.id),
        custom=session.custom,
    )


@router.post("/sessions", response_model=SessionDetail | ExpiredSessionReceipt, status_code=201)
def save_session(
    payload: SaveSessionRequest,
    db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
    timezone: str = Depends(get_timezone),
) -> SessionDetail | ExpiredSessionReceipt:
    try:
        saved = repo.create_session(db, client_id, payload, timezone)
    except DeletedPracticeRecord as exc:
        raise HTTPException(status_code=409, detail=exc.detail) from exc
    return saved if isinstance(saved, ExpiredSessionReceipt) else _detail(saved)


@router.get("/sessions", response_model=list[SessionSummary])
def list_sessions(
    response: Response, db: Session = Depends(get_db), client_id: str = Depends(get_client_id),
    limit: int = Query(50, ge=1, le=100), before: tuple[datetime, int] | None = Depends(history_cursor),
) -> list[SessionSummary]:
    response.headers["Cache-Control"] = "no-store"
    return [SessionSummary.model_validate(s) for s in repo.list_sessions(db, client_id, limit, before=before)]


@router.get("/sessions/{session_id}", response_model=SessionDetail)
def get_session(
    session_id: int, response: Response, created_at: datetime | None = None,
    db: Session = Depends(get_db), client_id: str = Depends(get_client_id),
) -> SessionDetail:
    session = repo.get_session_detail(db, client_id, session_id, created_at)
    if session is None:
        raise HTTPException(status_code=404, detail="Session not found", headers={"Cache-Control": "no-store"})
    response.headers["Cache-Control"] = "no-store"
    return _detail(session)


@router.delete("/sessions/{session_id}", status_code=204)
def delete_session(
    session_id: int, created_at: datetime, db: Session = Depends(get_db),
    client_id: str = Depends(get_client_id),
) -> Response:
    try:
        deleted = delete_record(db, client_id, PracticeSession, session_id, created_at)
    except HistoryRecordChanged as exc:
        raise HTTPException(status_code=409, detail=exc.detail) from exc
    if not deleted:
        raise HTTPException(status_code=404, detail="Session not found")
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.patch("/sessions/{session_id}/corrections/practice", response_model=list[Correction])
def select_correction(session_id: int, body: CorrectionPracticeSelection,
                      db: Session = Depends(get_db), client_id: str = Depends(get_client_id)) -> list[Correction]:
    try:
        corrections = repo.select_correction(db, client_id, session_id, body)
    except repo.CorrectionSelectionConflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if corrections is None:
        raise HTTPException(status_code=404, detail="Session not found")
    return corrections


@router.get("/progress/sessions", response_model=ProgressSessions)
def progress_sessions(
    response: Response, db: Session = Depends(get_db), client_id: str = Depends(get_client_id)
) -> ProgressSessions:
    response.headers["Cache-Control"] = "no-store"
    return ProgressSessions.model_validate(repo.progress_sessions(db, client_id))


@router.get("/progress/study")
def study_plan(response: Response, db: Session = Depends(get_db), client_id: str = Depends(get_client_id)):
    response.headers["Cache-Control"] = "private, no-store"
    return study.study_plan(db, client_id)


@router.get("/progress/outcomes")
def learning_outcomes(response: Response, db: Session = Depends(get_db), client_id: str = Depends(get_client_id)):
    response.headers["Cache-Control"] = "private, no-store"
    return study.learning_outcomes(db, client_id)


@router.get("/progress/coaching", response_model=CoachingSnapshot)
def get_coaching(response: Response, scene: str | None = Query(default=None, max_length=64),
                 db: Session = Depends(get_db), client_id: str = Depends(get_client_id)) -> CoachingSnapshot:
    response.headers["Cache-Control"] = "no-store"
    snapshot = coaching_snapshot(db, client_id, scene)
    if scene:
        snapshot.practice_expression = study.practice_expression(db, client_id, scene)
    _, targets = select_plan_targets(snapshot)
    snapshot.can_generate_plan = bool(targets)
    return snapshot


@router.post("/progress/coaching/custom/lookup", response_model=CoachingSnapshot)
def get_custom_coaching(body: CustomSceneLookup, response: Response, db: Session = Depends(get_db),
                        client_id: str = Depends(get_client_id)) -> CoachingSnapshot:
    response.headers["Cache-Control"] = "private, no-store"
    snapshot = coaching_snapshot(db, client_id, custom=body.custom)
    snapshot.practice_expression = study.practice_expression(db, client_id, "custom", f"custom-{body.custom.identity()}")
    return snapshot


@router.get("/progress/grammar", response_model=GrammarStatistics)
def get_grammar_statistics(response: Response, db: Session = Depends(get_db),
                           client_id: str = Depends(get_client_id)) -> GrammarStatistics:
    response.headers["Cache-Control"] = "no-store"
    return grammar_statistics(db, client_id)


@router.post("/progress/coaching/plan", response_model=CoachingPlan)
async def create_coaching_plan(response: Response, db: Session = Depends(get_db),
                               client_id: str = Depends(get_client_id),
                               client: DeepSeekClient = Depends(get_client),
                               revision: str = Query(pattern=r"^[a-f0-9]{64}$")) -> CoachingPlan:
    snapshot = await asyncio.to_thread(coaching_snapshot, db, client_id)
    db.rollback()  # Release the owner lock before waiting for the coach.
    if revision != snapshot.revision:
        raise HTTPException(status_code=409, detail="练习记录已更新，请重新生成训练计划。")
    if not snapshot.plan_examples:
        raise HTTPException(status_code=400, detail="完成一次有纠错记录的练习后，就能生成训练计划。")
    response.headers["Cache-Control"] = "no-store"
    try:
        async with asyncio.timeout(25):
            plan = await generate_plan(snapshot, client)
    except UnsupportedPracticeTarget as exc:
        trace_classify(type(exc).__name__, "unverifiable_target")
        raise HTTPException(status_code=422, detail={
            "code": "coaching_target_unsupported",
            "message": "这条错句暂时无法生成专项题，可以先重说原句。",
        }) from exc
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail="训练计划生成超时，请重试。") from exc
    except DeepSeekError as exc:
        raise HTTPException(status_code=503, detail="训练计划暂时无法生成，请稍后再试。") from exc
    current = await asyncio.to_thread(coaching_snapshot, db, client_id)
    if current.revision != snapshot.revision:
        raise HTTPException(status_code=409, detail="练习记录已更新，请重新生成训练计划。")
    return plan
