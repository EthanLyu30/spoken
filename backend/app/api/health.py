"""Health-check endpoints: liveness and database readiness.

``/health`` stays a pure liveness probe so a database outage cannot make the
host restart the process. ``/ready`` deliberately touches the database: external
keepalive jobs can probe it without waking the service for every request.
"""

import asyncio
import logging
import sys
from time import perf_counter

import psycopg
from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy import text

from app import db as database
from app.core.config import get_settings
from app.core.observability import current_release
from app.db import SessionLocal

router = APIRouter(tags=["health"])
logger = logging.getLogger(__name__)
_READY_DEADLINE_SECONDS = 3.0
_SLOW_PROBE_SECONDS = 1.5
_READY_RECHECK_SECONDS = 15.0


@router.get("/health")
def health() -> dict:
    settings = get_settings()
    return {
        "status": "ok",
        "app": settings.app_name,
    }


def _check_sqlite() -> bool:
    start = perf_counter()
    acquired = None
    try:
        with SessionLocal() as db:
            connection = db.connection()
            acquired = perf_counter()
            connection.execute(text("SELECT 1"))
            queried = perf_counter()
    except Exception as exc:
        logger.warning("Readiness database check failed phase=%s elapsed_ms=%.0f error=%s",
                       "acquire" if acquired is None else "query_or_release",
                       (perf_counter() - start) * 1000, type(exc).__name__)
        return False
    elapsed = perf_counter() - start
    if elapsed >= _SLOW_PROBE_SECONDS:
        logger.warning("Readiness database check slow acquire_ms=%.0f query_ms=%.0f total_ms=%.0f",
                       (acquired - start) * 1000, (queried - acquired) * 1000, elapsed * 1000)
    return True


async def _check_postgres(deadline: float) -> bool:
    started = perf_counter()
    acquired = None
    connection = None
    query = None
    try:
        async with asyncio.timeout(max(0, deadline - started)):
            # Use the same PostgreSQL host, credentials and libpq options as the
            # business engine. A stalled pool checkout or pre-ping cannot pin this probe.
            engine = database.engine
            args, options = engine.dialect.create_connect_args(engine.url)
            connection = await psycopg.AsyncConnection.connect(*args, **options, autocommit=True)
            acquired = perf_counter()
            query = asyncio.create_task(connection.execute("SELECT 1"))
            # Closing the dedicated connection releases the socket immediately.
            # Cancelling execute first lets Psycopg wait on a second network request.
            cursor = await asyncio.shield(query)
            return await cursor.fetchone() == (1,)
    except TimeoutError:
        logger.warning("Readiness probe deadline exceeded phase=%s after %.1fs",
                       "connect" if acquired is None else "query", perf_counter() - started)
        return False
    except Exception as exc:
        logger.warning("Readiness database check failed phase=%s elapsed_ms=%.0f error=%s",
                       "connect" if acquired is None else "query",
                       (perf_counter() - started) * 1000, type(exc).__name__)
        return False
    finally:
        if connection is not None:
            if query is not None and not query.done() and not connection.closed:
                # Unregister the pending I/O before closing its socket. Windows
                # selector loops reject a closed descriptor still in their set.
                loop = asyncio.get_running_loop()
                loop.remove_reader(connection.pgconn.socket)
                loop.remove_writer(connection.pgconn.socket)
            await connection.close()
        if query is not None:
            query.cancel()
            await asyncio.gather(query, return_exceptions=True)
        elapsed = perf_counter() - started
        if elapsed >= _SLOW_PROBE_SECONDS and acquired is not None:
            logger.warning("Readiness database check slow acquire_ms=%.0f query_ms=%.0f total_ms=%.0f",
                           (acquired - started) * 1000, (elapsed - (acquired - started)) * 1000,
                           elapsed * 1000)


def _check_postgres_in_selector_loop(deadline: float) -> bool:
    # Psycopg requires a selector loop on Windows. Keep it local to the probe.
    loop = asyncio.SelectorEventLoop()
    try:
        return loop.run_until_complete(_check_postgres(deadline))
    finally:
        loop.close()


async def _check_database(deadline: float, postgres: bool) -> bool:
    if not postgres:
        return await asyncio.to_thread(_check_sqlite)
    if sys.platform == "win32" and isinstance(asyncio.get_running_loop(), asyncio.ProactorEventLoop):
        return await asyncio.to_thread(_check_postgres_in_selector_loop, deadline)
    return await _check_postgres(deadline)


@router.get("/ready")
async def ready(request: Request, response: Response) -> dict:
    """Run a real database round trip within the host's health-check deadline."""
    headers = {"Cache-Control": "no-store", "X-Spoken-Release": current_release()}
    response.headers.update(headers)
    state = request.app.state
    probe = getattr(state, "readiness_probe", None)
    previous = getattr(state, "overdue_readiness_probe", None)
    postgres = database.engine.dialect.name == "postgresql"
    if (not postgres and probe is not None and not probe.done()
            and perf_counter() - state.readiness_probe_started >= _READY_RECHECK_SECONDS
            and (previous is None or previous.done())):
        # SQLite uses synchronous calls. Allow at most one replacement while
        # an overdue call holds its connection.
        state.overdue_readiness_probe = probe
        probe = None
        logger.warning("Readiness database probe still running; starting a replacement")
    if probe is None or probe.done():
        state.readiness_probe_started = perf_counter()
        deadline = state.readiness_probe_started + _READY_DEADLINE_SECONDS
        probe = state.readiness_probe = asyncio.create_task(_check_database(deadline, postgres))
        state.readiness_timeout_logged = False
    try:
        # Share an in-flight probe across callers, including after a caller disconnects.
        reachable = await asyncio.wait_for(asyncio.shield(probe), timeout=_READY_DEADLINE_SECONDS)
    except TimeoutError:
        if not postgres and state.readiness_probe is probe and not state.readiness_timeout_logged:
            logger.warning("Readiness probe deadline exceeded after %.1fs", _READY_DEADLINE_SECONDS)
            state.readiness_timeout_logged = True
        reachable = False
    if not reachable:
        raise HTTPException(status_code=503, detail="database unavailable", headers=headers)
    return {
        "status": "ok",
        "app": get_settings().app_name,
        "database": "ok",
    }
