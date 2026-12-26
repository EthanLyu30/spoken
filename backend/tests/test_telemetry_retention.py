"""Retention and delivery receipts on the same SQLite/PostgreSQL paths as the app."""
import asyncio
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
from threading import Barrier, Event
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, delete, event, select
from sqlalchemy.orm import sessionmaker

from app.api import telemetry as api
from app.core.config import get_settings
from app.db import engine
from app.main import app
from app.models.monitoring import MonitoringState, SiteVisit
from app.models.telemetry import TelemetryRecord
from app.services import telemetry


def row(**fields):
    return {"source": "browser", "trace_id": uuid.uuid4().hex, "operation": "asr.finalize",
            "started_at": datetime.now(timezone.utc).replace(tzinfo=None), "outcome": "error",
            "duration_ms": 100, **fields}


@pytest.fixture
def isolated(monkeypatch):
    # The worker and each verification query use this connection sequentially.
    # Roll back the entire test, including changes to the small capacity fixture.
    with engine.connect() as connection, connection.begin() as transaction:
        connection.execute(delete(TelemetryRecord))
        monkeypatch.setattr(telemetry, "SessionLocal",
                            sessionmaker(bind=connection, join_transaction_mode="create_savepoint"))
        monkeypatch.setattr(get_settings(), "telemetry_max_records", 100)
        monkeypatch.setattr(api, "_rates", OrderedDict())
        yield connection
        transaction.rollback()


@pytest.fixture
def postgres_writers(monkeypatch):
    """Use real commits on separate connections without pruning other tests' data."""
    if engine.dialect.name != "postgresql":
        pytest.skip("requires PostgreSQL transaction locks")
    schema = f"telemetry_{uuid.uuid4().hex}"
    with engine.begin() as conn:
        conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
    writers = create_engine(engine.url, connect_args={"options": f"-c search_path={schema} -c lock_timeout=5000"})
    try:
        for model in (TelemetryRecord, MonitoringState, SiteVisit):
            model.__table__.create(writers)
        monkeypatch.setattr(telemetry, "SessionLocal", sessionmaker(bind=writers))
        monkeypatch.setattr(get_settings(), "telemetry_max_records", 100)
        yield writers
    finally:
        writers.dispose()
        with engine.begin() as conn:
            conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")


def test_replay_cannot_block_an_older_worker_from_pruning_its_pending_insert(postgres_writers):
    original, other = row(), row(source="server")
    inserting = Event()
    with ThreadPoolExecutor(max_workers=1) as pool:
        with postgres_writers.begin() as legacy:
            # Previous releases insert before taking the shared retention lock.
            legacy.execute(TelemetryRecord.__table__.insert(), original)

            @event.listens_for(postgres_writers, "before_execute")
            def observe_insert(_conn, statement, *_args):
                if getattr(statement, "is_insert", False):
                    inserting.set()

            replay = pool.submit(telemetry.persist_batch, [original | {"is_replay": True}, other])
            assert inserting.wait(timeout=10)
            # The replay needs our uncommitted key. Check without waiting for
            # the deadlock detector to pick a transaction to abort.
            assert legacy.exec_driver_sql("SELECT pg_try_advisory_xact_lock(783461903)").scalar_one()
        assert replay.result(timeout=10) == ["stored", "stored"]
    with postgres_writers.connect() as conn:
        traces = select(TelemetryRecord.trace_id, TelemetryRecord.is_replay).order_by(TelemetryRecord.id)
        assert conn.execute(traces).all() == [(original["trace_id"], None), (other["trace_id"], None)]


def test_concurrent_reversed_replays_and_cleanup_share_one_browser_budget(postgres_writers):
    history = [row() for _ in range(24)]
    telemetry.persist_batch([*history, row(test_run_id="qa")])
    first, second, left, right = (row() for _ in range(4))
    start = Barrier(3, timeout=10)

    def write(records):
        start.wait()
        return telemetry.persist_batch(records)

    with ThreadPoolExecutor(max_workers=2) as pool:
        a = pool.submit(write, [first, second, left])
        b = pool.submit(write, [second, first, right])
        start.wait()
        telemetry.cleanup_retained_data()
        assert a.result(timeout=10) == b.result(timeout=10) == ["stored"] * 3
    with postgres_writers.connect() as conn:
        assert set(conn.scalars(select(TelemetryRecord.trace_id))) == {
            record["trace_id"] for record in [*history[3:], first, second, left, right]
        }


def test_full_browser_quota_releases_new_and_legacy_outboxes_without_a_false_ack(isolated):
    history = [row() for _ in range(25)]
    telemetry.persist_batch(history)
    body = {"event_id": uuid.uuid4().hex, "operation": "asr.finalize", "duration_ms": 100,
            "outcome": "error", "test_run_id": "after-capacity"}
    with TestClient(app) as client:
        headers = {"Accept": "application/vnd.spoken.telemetry-receipt.v2", "Origin": "http://localhost:5173"}
        discarded = client.post("/api/telemetry/client", json=body, headers=headers)
        assert discarded.status_code == 202
        assert discarded.headers.get("X-Telemetry-Stored") == "discarded"
        assert "x-telemetry-stored" in discarded.headers["Access-Control-Expose-Headers"].lower()
        legacy = client.post("/api/telemetry/client", json=body | {"event_id": uuid.uuid4().hex})
        assert legacy.status_code == 400
        assert legacy.headers.get("X-Telemetry-Stored") == "discarded"
        assert set(isolated.scalars(select(TelemetryRecord.trace_id))) == {r["trace_id"] for r in history}

        regular = body | {"test_run_id": None}
        for replay in (False, True):
            saved = client.post("/api/telemetry/client", json=regular | {"is_replay": replay}, headers=headers)
            assert saved.status_code == 202
            assert saved.headers.get("X-Telemetry-Stored") == "1"
        assert len(isolated.scalars(select(TelemetryRecord.id)).all()) == 25
        sink = app.state.telemetry_sink
        assert sink.metrics()["discarded_since_restart"] == 2
        assert sink.dropped == sink.write_errors == 0


def test_disabled_collector_is_terminal_but_missing_enabled_writer_is_retryable(isolated, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "telemetry_enabled", False)
    body = {"event_id": uuid.uuid4().hex, "operation": "asr.finalize", "duration_ms": 100,
            "outcome": "timeout", "asr_reason": "timeout"}
    headers = {"Accept": "application/vnd.spoken.telemetry-receipt.v2"}
    with TestClient(app) as client:
        assert app.state.telemetry_sink is None
        for request_headers, status in [(headers, 202), ({}, 400)]:
            response = client.post("/api/telemetry/client", json=body, headers=request_headers)
            assert response.status_code == status
            assert response.headers.get("X-Telemetry-Stored") == "discarded"
        best_effort = client.post("/api/telemetry/client", json=body | {"event_id": None})
        assert best_effort.status_code == 202
        assert "X-Telemetry-Stored" not in best_effort.headers
        assert client.post("/api/telemetry/client", json=body | {"duration_ms": -1}).status_code == 422

        monkeypatch.setattr(settings, "telemetry_enabled", True)
        unavailable = client.post("/api/telemetry/client", json=body, headers=headers)
        assert unavailable.status_code == 503
        assert "X-Telemetry-Stored" not in unavailable.headers
        assert not isolated.scalars(select(TelemetryRecord.id)).all()


def test_receipt_requires_the_same_asr_diagnostics_even_with_the_same_event_id(isolated):
    body = {"event_id": uuid.uuid4().hex, "operation": "asr.attempt", "duration_ms": 100,
            "outcome": "error", "asr_reason": "provider_error", "provider_code": 10005,
            "stage": "stream", "attempt": 1}
    headers = {"Accept": "application/vnd.spoken.telemetry-receipt.v2"}
    with TestClient(app) as client:
        first = client.post("/api/telemetry/client", json=body, headers={"X-Test-Run-Id": "test"})
        assert first.headers["X-Telemetry-Stored"] == "1"
        replay = body | {"test_run_id": "test", "is_replay": True}
        for change in ({"provider_code": 10006}, {"asr_reason": "disconnect"}, {"stage": "open"}, {"attempt": 2}):
            conflict = client.post("/api/telemetry/client", json=replay | change, headers=headers)
            assert conflict.status_code == 202
            assert conflict.headers["X-Telemetry-Stored"] == "discarded"
        same = client.post("/api/telemetry/client", json=replay, headers=headers)
        assert same.headers["X-Telemetry-Stored"] == "1"
        raw = isolated.scalars(select(TelemetryRecord.spans_json)).one()
        assert json.loads(raw)[0]["attributes"]["provider_code"] == 10005


def test_same_batch_replays_ignore_generated_span_ids_and_key_order_but_match_signal_levels(isolated):
    sample = row(operation="asr.transcribe")

    def delivery(**attributes):
        span = {"name": sample["operation"], "id": uuid.uuid4().hex[:16], "attributes": attributes}
        return sample | {"spans_json": json.dumps([span])}

    assert telemetry.persist_batch([
        delivery(asr_reason="empty", peak_dbfs=-10),
        delivery(peak_dbfs=-10, asr_reason="empty"),
        delivery(asr_reason="empty", peak_dbfs=-12),
    ]) == ["stored", "stored", "discarded"]


def test_mixed_batch_confirms_only_survivors_including_replays_and_expiry(isolated):
    history = [row() for _ in range(23)]
    first = row(test_run_id="first")
    telemetry.persist_batch(history + [first])
    marked = [row(test_run_id="next") for _ in range(3)]
    expired = row(started_at=datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(days=100))
    inputs = [first, expired, *marked, history[0], marked[-1], row(source="server")]

    async def deliver():
        sink = telemetry.TelemetrySink()
        try:
            receipts = await asyncio.gather(*(sink.submit_persisted(item) for item in inputs))
            return receipts, sink
        finally:
            await sink.close()

    receipts, sink = asyncio.run(deliver())
    assert receipts == ["discarded", "discarded", "discarded", "stored", "stored", "stored", "stored", "stored"]
    assert set(isolated.scalars(select(TelemetryRecord.trace_id))) == {
        record["trace_id"] for record in [*history, *marked[1:], inputs[-1]]
    }
    metrics = sink.metrics()
    assert metrics["discarded_since_restart"] == 3
    assert metrics["batches_since_restart"] == 1
    assert metrics["queue_wait_ms"]["p95"] >= 0
    assert metrics["batch_write_ms"]["p95"] > 0
    assert metrics["started_at"].endswith("Z")


def test_reusing_an_id_from_another_scope_cannot_confirm_a_different_sample(isolated):
    stored = row(test_run_id="first", interaction_id=uuid.uuid4().hex)
    telemetry.persist_batch([stored])
    replay = stored | {"is_replay": True, "received_at": stored["started_at"] + timedelta(minutes=1)}
    assert telemetry.persist_batch([replay, stored | {"test_run_id": "second"},
                                    stored | {"interaction_id": uuid.uuid4().hex},
                                    stored | {"guest_subject_hash": "different-owner"},
                                    stored | {"source": "server"}]) == [
        "stored", "discarded", "discarded", "discarded", "discarded",
    ]
    assert isolated.execute(select(TelemetryRecord.test_run_id, TelemetryRecord.is_replay)).one() == ("first", None)


def test_queue_saturation_and_write_failure_are_retryable_and_counted_separately(isolated, monkeypatch):
    def fail(_records):
        raise OSError("do not expose diagnostics")

    monkeypatch.setattr(telemetry, "persist_batch", fail)

    async def submit():
        sink = telemetry.TelemetrySink(capacity=1)
        try:
            assert sink.submit(row())
            assert await sink.submit_persisted(row()) == "failed"
            await sink.flush()
            assert await sink.submit_persisted(row()) == "failed"
            assert sink.write_errors == 2
            assert sink.dropped == 3
            return sink.metrics()
        finally:
            await sink.close()

    metrics = asyncio.run(submit())
    assert metrics["queue_full_since_restart"] == 1
    assert metrics["batches_since_restart"] == 2
    assert metrics["discarded_since_restart"] == 0
    assert "diagnostics" not in str(metrics)


def test_alternating_server_and_browser_rows_do_not_split_every_insert(isolated):
    statements = []

    @event.listens_for(isolated, "before_cursor_execute")
    def capture(_connection, _cursor, statement, *_args):
        if statement.startswith("INSERT"):
            statements.append(statement)

    rows = [row(source="server", http_status=200, test_run_id="marked") if i % 2
            else row(is_replay=False, test_run_id=None) for i in range(40)]
    telemetry.persist_batch(rows)
    assert len(statements) == 1
    assert len(isolated.scalars(select(TelemetryRecord.id)).all()) == 27


def test_adjacent_submissions_share_one_retention_pass_without_waiting_for_a_full_batch(isolated):
    async def burst():
        sink = telemetry.TelemetrySink()
        try:
            assert sink.submit(row())
            # Let the idle worker schedule its first write.
            await asyncio.sleep(0)
            assert sink.submit(row(source="server"))
            await asyncio.wait_for(sink.flush(), timeout=1)
            return sink.metrics()
        finally:
            await sink.close()

    assert asyncio.run(burst())["batches_since_restart"] == 1
    assert set(isolated.scalars(select(TelemetryRecord.source))) == {"server", "browser"}


def test_commit_failure_cannot_release_a_receipt_or_count_as_a_retention_discard(isolated):
    telemetry.persist_batch([row() for _ in range(25)])

    @event.listens_for(telemetry.SessionLocal, "before_commit", once=True)
    def fail(_session):
        raise OSError("unavailable")

    async def retry():
        sink = telemetry.TelemetrySink()
        try:
            sample = row(test_run_id="full")
            assert await sink.submit_persisted(sample) == "failed"
            assert sink.metrics()["discarded_since_restart"] == 0
            assert await sink.submit_persisted(sample) == "discarded"
            assert sink.metrics()["discarded_since_restart"] == 1
            assert sink.write_errors == 1
        finally:
            await sink.close()

    asyncio.run(retry())


def test_writer_latency_excludes_old_samples_but_keeps_process_counts(monkeypatch):
    now = 0.0
    delay = 0.5

    def write(rows):
        nonlocal now
        now += delay
        return [telemetry.Receipt.STORED] * len(rows)

    monkeypatch.setattr(telemetry, "perf_counter", lambda: now)
    monkeypatch.setattr(telemetry, "persist_batch", write)

    async def submit():
        nonlocal now, delay
        sink = telemetry.TelemetrySink()
        try:
            assert sink.metrics()["batch_write_ms"]["p95"] is None
            for index in range(272):
                if index == 16:
                    assert sink.metrics()["batch_write_ms"]["p95"] == 500
                    delay = 0.01
                assert sink.submit(row())
                now += delay * 2
                await sink.flush()
            return sink.metrics()
        finally:
            await sink.close()

    metrics = asyncio.run(submit())
    assert metrics["batches_since_restart"] == 272
    assert metrics["queue_wait_ms"]["p99"] == 20
    assert metrics["batch_write_ms"]["p99"] == 10
