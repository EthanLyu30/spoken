"""Regression coverage for an idle connection closed outside SQLAlchemy."""
from concurrent.futures import ThreadPoolExecutor
from socket import socket
from threading import Event
from time import perf_counter
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.orm import Session
from sqlalchemy.pool import QueuePool

import app.db as database
from app.main import app
from app.migrate import upgrade


def test_ready_probe_round_trips_to_the_database():
    response = TestClient(app).get("/api/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "app": "Spoken", "database": "ok"}
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("scheme", ["postgresql", "postgresql+psycopg", "postgresql+psycopg2"])
def test_ready_closes_a_stalled_postgres_connection_and_probes_again(monkeypatch, scheme):
    from app.api import health

    probe_app = FastAPI()
    probe_app.include_router(health.router, prefix="/api")

    async def wait_for_timed_out_probe():
        assert not await probe_app.state.readiness_probe

    monkeypatch.setattr(health, "_READY_DEADLINE_SECONDS", 0.2)
    with socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        listener.settimeout(1)
        port = listener.getsockname()[1]
        engine = create_engine(f"{scheme}://probe:probe@127.0.0.1:{port}/probe?sslmode=disable")
        monkeypatch.setattr(database, "engine", engine)
        try:
            with TestClient(probe_app) as client:
                for _ in range(2):
                    response = client.get("/api/ready")
                    assert response.status_code == 503
                    assert response.headers["cache-control"] == "no-store"
                    stalled, _ = listener.accept()
                    with stalled:
                        stalled.settimeout(1)
                        assert stalled.recv(4096)  # Startup request. Never acknowledge it.
                        assert stalled.recv(4096) == b""
                    client.portal.call(wait_for_timed_out_probe)
                assert client.get("/api/health").status_code == 200
        finally:
            engine.dispose()


@pytest.mark.skipif(database.engine.dialect.name != "postgresql", reason="requires PostgreSQL")
def test_ready_closes_connection_on_postgres_query_timeout_and_recovers(monkeypatch, caplog):
    from psycopg import AsyncConnection

    from app.api import health

    probe_app = FastAPI()
    probe_app.include_router(health.router, prefix="/api")
    connections = []
    execute = AsyncConnection.execute

    async def delay_first_query(connection, statement):
        connections.append(connection)
        return await execute(connection, "SELECT pg_sleep(3)" if len(connections) == 1 else statement)

    async def wait_for_timed_out_probe():
        assert not await probe_app.state.readiness_probe

    monkeypatch.setattr(AsyncConnection, "execute", delay_first_query)
    monkeypatch.setattr(health, "_READY_DEADLINE_SECONDS", 0.7)
    with TestClient(probe_app) as client:
        assert client.get("/api/ready").status_code == 503
        client.portal.call(wait_for_timed_out_probe)
        assert "Readiness probe deadline exceeded phase=query" in caplog.text
        assert len(connections) == 1 and connections[0].closed
        assert client.get("/api/health").status_code == 200
        response = client.get("/api/ready")
        assert response.status_code == 200 and response.json()["database"] == "ok"
        assert len(connections) == 2 and connections[1].closed


def test_ready_has_a_deadline_and_shares_a_blocked_database_probe(monkeypatch, caplog):
    from app.api import health

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False},
                           poolclass=QueuePool, pool_size=1, max_overflow=0, pool_timeout=2)
    probe_app = FastAPI()
    probe_app.include_router(health.router, prefix="/api")
    attempts = []
    returned_connection = Event()

    class ProbeSession(Session):
        def close(self):
            super().close()
            returned_connection.set()

    def new_session():
        attempts.append(1)
        return ProbeSession(engine)

    monkeypatch.setattr(health, "SessionLocal", new_session)
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(health, "_READY_DEADLINE_SECONDS", 0.1)
    try:
        with TestClient(probe_app) as client:
            with engine.connect():
                start = perf_counter()
                response = client.get("/api/ready")
                assert perf_counter() - start < 1.0
                assert response.status_code == 503
                assert response.headers["cache-control"] == "no-store"
                assert client.get("/api/ready").status_code == 503
                assert client.get("/api/health").status_code == 200
                assert len(attempts) == 1
                assert caplog.text.count("Readiness probe deadline exceeded") == 1
            assert returned_connection.wait(timeout=1)
            response = client.get("/api/ready")
            assert response.status_code == 200 and response.json()["database"] == "ok"
    finally:
        engine.dispose()


@pytest.mark.parametrize("blocked_queries", [1, 2])
def test_ready_rechecks_an_overdue_driver_call_with_bounded_parallelism(monkeypatch, blocked_queries):
    from app.api import health

    engine = create_engine("sqlite://", connect_args={"check_same_thread": False},
                           poolclass=QueuePool, pool_size=3, max_overflow=0)
    release_queries = Event()
    started = []

    @event.listens_for(engine, "before_cursor_execute")
    def pause_queries(*_args):
        started.append(1)
        if len(started) <= blocked_queries:
            release_queries.wait(timeout=5)

    probe_app = FastAPI()
    probe_app.include_router(health.router, prefix="/api")
    monkeypatch.setattr(health, "SessionLocal", lambda: Session(engine))
    monkeypatch.setattr(database, "engine", engine)
    monkeypatch.setattr(health, "_READY_DEADLINE_SECONDS", 0.2)
    try:
        with TestClient(probe_app) as client:
            try:
                assert client.get("/api/ready").status_code == 503
                assert len(started) == 1
                monkeypatch.setattr(health, "_READY_RECHECK_SECONDS", 0)
                expected = 200 if blocked_queries == 1 else 503
                assert client.get("/api/ready").status_code == expected
                if blocked_queries == 2:
                    assert client.get("/api/ready").status_code == 503
                assert len(started) == 2
            finally:
                release_queries.set()
    finally:
        engine.dispose()


def test_closed_idle_connection_is_replaced_before_business_query():
    database.engine.dispose()
    with database.engine.connect() as connection:
        connection.exec_driver_sql("SELECT 1")
        raw = connection.connection.dbapi_connection
    # Simulates the server terminating an idle connection in the pool.
    raw.close()
    with database.engine.connect() as connection:
        assert connection.exec_driver_sql("SELECT 42").scalar_one() == 42
        assert connection.connection.dbapi_connection is not raw


@pytest.mark.parametrize("operation", ["execute", "flush", "commit"])
def test_exhausted_pool_records_a_connection_acquisition_timeout(operation):
    from app.core.observability import TraceContext
    from app.core.performance import MeasuredSession
    from app.models.user import User

    engine = create_engine("sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0, pool_timeout=0)
    trace = TraceContext("GET /api/words")
    try:
        with engine.connect(), MeasuredSession(bind=engine) as session:
            with pytest.raises(PoolTimeout), trace:
                if operation == "execute":
                    session.execute(text("SELECT 1"))
                else:
                    session.add(User(email="pool-test@example.com"))
                    getattr(session, operation)()
        assert trace.performance.get("db_pool_timeouts") == 1
        assert "db_query" not in trace.performance
    finally:
        engine.dispose()


def test_legacy_telemetry_migration_preserves_rows_and_is_repeatable(tmp_path):
    legacy = create_engine(f"sqlite:///{tmp_path / 'legacy.db'}")
    try:
        with legacy.begin() as connection:
            connection.exec_driver_sql("""CREATE TABLE telemetry_records (
                id INTEGER PRIMARY KEY, trace_id TEXT, interaction_id TEXT, started_at TIMESTAMP,
                operation TEXT, source TEXT, outcome TEXT, duration_ms FLOAT, http_status INTEGER,
                ttft_ms FLOAT, model TEXT, input_tokens INTEGER, output_tokens INTEGER,
                release TEXT, spans_json TEXT)""")
            connection.exec_driver_sql("INSERT INTO telemetry_records (id, trace_id) VALUES (1, 'legacy-trace')")
        upgrade(legacy)
        upgrade(legacy)
        columns = {column['name'] for column in inspect(legacy).get_columns('telemetry_records')}
        assert {'error_type', 'error_cause_type', 'received_at', 'is_replay'} <= columns
        with legacy.connect() as connection:
            assert connection.exec_driver_sql(
                "SELECT trace_id, error_type, error_cause_type, received_at, is_replay FROM telemetry_records"
            ).one() == ('legacy-trace', None, None, None, None)
    finally:
        legacy.dispose()


def test_legacy_word_bag_migration_preserves_scheduling_and_scenario():
    legacy = create_engine("sqlite://")
    try:
        with legacy.begin() as connection:
            connection.exec_driver_sql("""CREATE TABLE words (
                id INTEGER PRIMARY KEY, text TEXT, scenario_id TEXT, created_at DATETIME,
                due_at DATETIME, box INTEGER, topic VARCHAR(48), familiarity VARCHAR(16),
                meaning TEXT, example TEXT, kind TEXT, mastered BOOLEAN
            )""")
            connection.exec_driver_sql("""INSERT INTO words VALUES
                (1, 'sign the contract', 'negotiation', '2026-11-20', '2026-11-28', 3, '签约', 'familiar',
                 '', '', 'phrase', FALSE)""")
        upgrade(legacy)
        upgrade(legacy)
        with legacy.connect() as connection:
            assert connection.exec_driver_sql(
                "SELECT scenario_id, due_at, box, topic, familiarity, source, review_translation, learning_pending FROM words"
            ).one() == ("negotiation", "2026-11-28", 3, "签约", "familiar", None, None, False)
    finally:
        legacy.dispose()


@pytest.mark.skipif(database.engine.dialect.name != "postgresql", reason="requires PostgreSQL word-bag DDL")
def test_postgres_word_source_migration_preserves_legacy_rows_on_concurrent_upgrade():
    from app.models.word import WordEntry

    test_engine = database.engine
    schema = f"word_source_migration_{uuid4().hex}"
    with test_engine.begin() as connection:
        connection.exec_driver_sql(f"CREATE SCHEMA {schema}")
    legacy = create_engine(test_engine.url, connect_args={"options": f"-c search_path={schema}"})
    try:
        with legacy.begin() as connection:
            connection.exec_driver_sql("""CREATE TABLE words (
                id SERIAL PRIMARY KEY, text VARCHAR(128), scenario_id VARCHAR(64),
                due_at TIMESTAMP, box INTEGER, topic VARCHAR(48), familiarity VARCHAR(16),
                created_at TIMESTAMP, meaning TEXT, example TEXT, kind TEXT, mastered BOOLEAN
            )""")
            connection.exec_driver_sql("""CREATE TABLE learning_events (
                event_key VARCHAR(80) PRIMARY KEY, client_id VARCHAR(64), event_type VARCHAR(24),
                source_id INTEGER, client_session_id VARCHAR(64), occurred_at TIMESTAMP,
                scenario_id VARCHAR(64), kind VARCHAR(24), score FLOAT, word_text VARCHAR(128))""")
            connection.exec_driver_sql("""INSERT INTO words VALUES (DEFAULT, 'sign the contract',
                'negotiation', '2026-11-28 09:00:00', 3, '签约', 'familiar',
                '2026-11-20', '', '', 'phrase', FALSE)""")
        with ThreadPoolExecutor(max_workers=2) as workers:
            runs = [workers.submit(upgrade, legacy) for _ in range(2)]
            for run in runs:
                run.result(timeout=20)
        inspector = inspect(legacy)
        words = {column["name"]: column["type"] for column in inspector.get_columns("words")}
        events = {column["name"]: column["type"] for column in inspector.get_columns("learning_events")}
        assert words["text"].length == events["word_text"].length == 600
        with legacy.begin() as connection:
            assert connection.exec_driver_sql("""SELECT scenario_id, due_at::text, box, topic, familiarity, source,
                review_translation, learning_pending FROM words WHERE id = 1""").one() == (
                    "negotiation", "2026-11-28 09:00:00", 3, "签约", "familiar", None, None, False,
                )
            connection.exec_driver_sql("""UPDATE words SET source = '{"key":"negotiation"}' WHERE id = 1""")
            assert connection.exec_driver_sql("SELECT source FROM words WHERE id = 1").scalar_one() == {"key": "negotiation"}
        with Session(legacy) as session:
            added = WordEntry(text="review", client_id="legacy-owner")
            session.add(added)
            session.commit()
            assert added.id == 2
    finally:
        legacy.dispose()
        with test_engine.begin() as connection:
            connection.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
