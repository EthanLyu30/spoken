"""FastAPI application entrypoint.

Run locally with:
    python -m app.migrate upgrade
    uvicorn app.main:app --reload
"""

from contextlib import AsyncExitStack, asynccontextmanager, suppress
from collections import deque
import asyncio
import logging

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from app.core.middleware import SelectiveGZipMiddleware
from app.core.ratelimit import bucket_for, limiter, limit_for
from app.core.observability import TelemetryMiddleware, record_rate_limit
from app.services.telemetry import TelemetrySink, RetentionWorker, configured_bootstrap_admin
from app.services.feedback_notifications import recover_notifications
from app.services.deepseek import DeepSeekClient, create_http_client
from app.api import account, admin, product_feedback, rewards, telemetry
from app.api import (
    asr,
    auth,
    chat,
    correction_practice,
    custom,
    daily,
    dictionary,
    feedback,
    health,
    hint,
    interview,
    practice,
    pronunciation,
    scene_cues,
    scenarios,
    sessions,
    tts,
    turn_correction,
    words,
)
from app.core.config import get_settings
from app import db
from app.db import SessionLocal
from app.migrate import check as check_schema

settings = get_settings()

# Managed Postgres (Neon/Supabase) can suspend an idle compute. Every request
# then pays a 1-1.6 s reconnect before its first query. A tiny in-process probe
# keeps the pool and the database warm while the web service is running; the
# external keepalive remains responsible for waking the web service itself.
_DB_WARMUP_SECONDS = 240.0


def _ping_database() -> None:
    from sqlalchemy import text

    with SessionLocal() as db:
        db.execute(text("SELECT 1"))


async def _warm_database() -> None:
    while True:
        try:
            await asyncio.to_thread(_ping_database)
        except Exception as exc:  # a probe must never bring down the app
            logging.getLogger(__name__).warning(
                "Database warm-up failed: %s", type(exc).__name__
            )
        await asyncio.sleep(_DB_WARMUP_SECONDS)


async def _warm_daily_scene(application) -> None:
    """Generate the day's cached pickup before a first visitor asks for it."""
    if not settings.deepseek_api_key:
        return
    await asyncio.sleep(0.5)
    try:
        client = DeepSeekClient(http_client=application.state.deepseek_http)
        await custom.scenario_suggestion(fresh=False, client=client)
    except Exception as exc:  # warming is best-effort
        logging.getLogger(__name__).info(
            "Daily scene warm-up skipped: %s", type(exc).__name__
        )


async def _sample_loop_lag(samples: deque[float]) -> None:
    loop = asyncio.get_running_loop()
    while True:
        start = loop.time()
        await asyncio.sleep(1)
        samples.append(max(0, (loop.time() - start - 1) * 1000))


async def _stop_warmer(task: asyncio.Task) -> None:
    task.cancel()
    with suppress(asyncio.CancelledError):
        await task


@asynccontextmanager
async def lifespan(application):
    try:
        # Refuse traffic before starting any background jobs on an old schema.
        await asyncio.to_thread(check_schema, db.engine)
        async with AsyncExitStack() as resources:
            application.state.deepseek_http = await resources.enter_async_context(create_http_client())
            await asyncio.to_thread(configured_bootstrap_admin)
            sink = TelemetrySink() if get_settings().telemetry_enabled else None
            application.state.telemetry_sink = sink
            application.state.loop_lag = deque(maxlen=60)
            if sink:
                resources.push_async_callback(sink.close)
                sampler = asyncio.create_task(_sample_loop_lag(application.state.loop_lag))
                resources.push_async_callback(_stop_warmer, sampler)
            retention = RetentionWorker()
            application.state.telemetry_retention = retention
            resources.push_async_callback(retention.close)
            await retention.start()
            if get_settings().resend_api_key or get_settings().feedback_ai_enabled:
                feedback_client = DeepSeekClient(http_client=application.state.deepseek_http)
                feedback_recovery = asyncio.create_task(recover_notifications(feedback_client))
                resources.push_async_callback(_stop_warmer, feedback_recovery)
            if not get_settings().database_url.startswith("sqlite"):
                if len(get_settings().jwt_secret) < 32:
                    logging.getLogger(__name__).warning(
                        "JWT_SECRET is shorter than 32 characters; rotate it to a "
                        "random secret before exposing accounts to the public."
                    )
                warmer = asyncio.create_task(_warm_database())
                resources.push_async_callback(_stop_warmer, warmer)
                daily = asyncio.create_task(_warm_daily_scene(application))
                resources.push_async_callback(_stop_warmer, daily)
            yield
    finally:
        application.state.deepseek_http = None
        application.state.telemetry_sink = None
        application.state.telemetry_retention = None

app = FastAPI(
    title=f"{settings.app_name} API",
    description="Backend for the Spoken AI English speaking-practice tool.",
    version="0.1.0",
    lifespan=lifespan,
)

# Compress JSON API payloads (Render serves them uncompressed). Added before
# CORS so CORS stays the outermost middleware. Streaming chat and binary audio
# are excluded so token-by-token replies and already-compressed audio pass
# through untouched.
app.add_middleware(
    SelectiveGZipMiddleware,
    exclude_prefixes=("/api/chat/stream", "/api/tts"),
    minimum_size=500,
)
app.add_middleware(TelemetryMiddleware)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Trace-Id", "Server-Timing", "Retry-After", "X-Telemetry-Stored", "X-Spoken-Release"],
    max_age=86_400,
)


@app.middleware("http")
async def protect_costly_endpoints(request: Request, call_next):
    # Keep tests and local SQLite development frictionless. Production uses
    # Postgres, where this in-process guard protects the shared provider quota.
    if request.method != "OPTIONS" and not settings.database_url.startswith("sqlite"):
        rule = limit_for(request.url.path)
        if rule is not None:
            limit, window = rule
            client = request.client.host if request.client else "unknown"
            key = f"{client}:{bucket_for(request.url.path)}"
            if not limiter.allow(key, limit=limit, window_seconds=window):
                origin = request.headers.get("origin")
                headers = {"Retry-After": str(window)}
                trace_id = record_rate_limit(request)
                if trace_id:
                    headers["X-Trace-Id"] = trace_id
                if origin in settings.cors_origin_list:
                    headers.update({
                        "Access-Control-Allow-Origin": origin,
                        "Access-Control-Allow-Credentials": "true",
                        "Access-Control-Expose-Headers": "Retry-After, X-Trace-Id",
                        "Vary": "Origin",
                    })
                return JSONResponse(
                    status_code=429,
                    content={"detail": "请求过于频繁，请稍后再试。"},
                    headers=headers,
                )
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(self), geolocation=()")
    if request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    return response


# API routes are mounted under /api
app.include_router(health.router, prefix="/api")
app.include_router(auth.router, prefix="/api")
app.include_router(account.router, prefix="/api")
app.include_router(scenarios.router, prefix="/api")
app.include_router(scene_cues.router, prefix="/api")
app.include_router(chat.router, prefix="/api")
app.include_router(feedback.router, prefix="/api")
app.include_router(turn_correction.router, prefix="/api")
app.include_router(correction_practice.router, prefix="/api")
app.include_router(dictionary.router, prefix="/api")
app.include_router(sessions.router, prefix="/api")
app.include_router(tts.router, prefix="/api")
app.include_router(asr.router, prefix="/api")
app.include_router(pronunciation.router, prefix="/api")
app.include_router(hint.router, prefix="/api")
app.include_router(words.router, prefix="/api")
app.include_router(rewards.router, prefix="/api")
app.include_router(daily.router, prefix="/api")
app.include_router(custom.router, prefix="/api")
app.include_router(interview.router, prefix="/api")
app.include_router(practice.router, prefix="/api")
app.include_router(admin.router, prefix="/api")
app.include_router(telemetry.router, prefix="/api")
app.include_router(product_feedback.router, prefix="/api")
app.include_router(product_feedback.admin, prefix="/api")


@app.get("/")
def root() -> dict:
    return {
        "name": settings.app_name,
        "docs": "/docs",
        "health": "/api/health",
        "scenarios": "/api/scenarios",
    }
