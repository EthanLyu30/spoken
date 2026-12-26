"""Visitor identity, honest reference pricing and idle retention regressions."""
import asyncio
import json
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, select, func

from app.main import app
from app.db import SessionLocal
from app.core.config import get_settings
from tests.test_observability import account


def utcnow():
    return datetime.now(timezone.utc).replace(tzinfo=None)


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(get_settings(), 'jwt_secret', 'monitoring-local-test-secret-0123456789abcdef')
    from app.api.telemetry import _rates
    from app.core.ratelimit import SlidingWindowLimiter
    # TestClient uses the same peer for every case. Keep real limits within
    # each test without charging its account setup to the previous test.
    monkeypatch.setattr("app.main.limiter", SlidingWindowLimiter())
    _rates.clear()
    with TestClient(app) as value:
        yield value


def reset_visits():
    from app.models.monitoring import SiteVisit
    with SessionLocal() as db:
        db.execute(delete(SiteVisit))
        db.commit()


def model_row(model='deepseek-flash', input_tokens=1000, output_tokens=500, outcome='ok'):
    return SimpleNamespace(model=model, input_tokens=input_tokens, output_tokens=output_tokens, outcome=outcome)


def test_reference_price_range_counts_reported_cancellation_but_not_unknown_usage():
    from app.services.model_pricing import pricing_summary
    data = pricing_summary([model_row(), model_row(outcome='cancelled'),
        model_row(input_tokens=None), model_row(model='unpriced-model'), model_row(model=None, input_tokens=None, output_tokens=None)])
    assert data['configured_model'] == 'deepseek-flash'
    assert data['priced_records'] == 2
    assert data['model_records'] == 4
    assert data['unknown_usage_records'] == 1
    assert data['unpriced_records'] == 1
    assert data['min_cny'] == pytest.approx(2 * (1000 * .02 + 500 * 4) / 1_000_000)
    assert data['max_cny'] == pytest.approx(2 * (1000 * 2 + 500 * 8) / 1_000_000)
    assert data['checked_at'] == '2026-10-31'


def test_missing_cost_is_unknown_and_real_zero_usage_stays_zero():
    from app.services.model_pricing import pricing_summary
    assert pricing_summary([])['min_cny'] is None
    assert pricing_summary([model_row(input_tokens=None)])['max_cny'] is None
    assert pricing_summary([model_row(input_tokens=0, output_tokens=0)])['max_cny'] == 0
    assert pricing_summary([model_row()], source='browser')['min_cny'] is None


def test_usage_without_model_metadata_is_reported_as_unpriced():
    from app.services.model_pricing import pricing_summary
    data = pricing_summary([model_row(model=None)])
    assert data['model_records'] == 1 and data['unpriced_records'] == 1
    assert data['min_cny'] is None


def test_test_traffic_filter_matches_cards_and_drilldown(client):
    from app.models.telemetry import TelemetryRecord

    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    with SessionLocal() as db:
        for run, outcome in [(None, "ok"), ("smoke-a", "error"), ("smoke-b", "ok")]:
            db.add_all([
                TelemetryRecord(trace_id=uuid.uuid4().hex, started_at=utcnow(), release=release, source="server",
                                operation="POST /api/chat/stream", outcome=outcome,
                                duration_ms=100, ttft_ms=50, test_run_id=run),
                TelemetryRecord(trace_id=uuid.uuid4().hex, started_at=utcnow(), release=release, source="browser",
                                operation="speech.complete", outcome=outcome,
                                duration_ms=100, test_run_id=run),
            ])
        db.commit()

    try:
        for filters, total, errors in [({}, 3, 1), ({"traffic": "unmarked"}, 1, 0),
                                       ({"traffic": "test"}, 2, 1), ({"test_run_id": "smoke-a"}, 1, 1)]:
            base = {"release": release, **filters}
            data = client.get("/api/admin/overview", headers=owner, params={**base, "include_experience": True}).json()
            assert (data["count"], data["errors"]) == (total, errors)
            assert data["experience"]["stages"][0]["samples"] == total - errors
            assert data["experience"]["playback"]["failed"] == errors
            rows = client.get("/api/admin/traces", headers=owner, params={**base, "source": "browser"}).json()
            assert rows["total"] == total
            if filters.get("test_run_id"):
                assert [row["test_run_id"] for row in rows["items"]] == ["smoke-a"]

        capacity = data["collection"]["sources"]
        assert capacity["server"]["source_budget"] == 15000
        assert capacity["browser"]["source_budget"] == 5000
    finally:
        with SessionLocal() as db:
            db.execute(delete(TelemetryRecord).where(TelemetryRecord.release == release))
            db.commit()


def test_feedback_pool_reads_do_not_change_business_metrics_but_remain_inspectable(client):
    from app.models.telemetry import TelemetryRecord

    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    business = "POST /api/product-feedback"
    background = "GET /api/product-feedback/pilot"
    now = utcnow()
    records = [
        (business, "ok", 80, None),
        (background, "ok", 500, None),
        (background, "error", 600, None),
        (background, "timeout", 700, None),
        (background, "error", 800, "smoke"),
    ]
    with SessionLocal.begin() as db:
        db.add_all([TelemetryRecord(trace_id=uuid.uuid4().hex, started_at=now, release=release,
            source="server", operation=operation, outcome=outcome, duration_ms=duration, test_run_id=run_id)
            for operation, outcome, duration, run_id in records])

    try:
        scope = {"release": release, "traffic": "unmarked"}
        data = client.get("/api/admin/overview", headers=owner, params=scope).json()
        assert (data["count"], data["success_rate"], data["latency"]["p95"]) == (1, 1, 80)
        assert data["errors"] == data["timeouts"] == 0
        assert data["operations"] == [business]
        assert background in data["facets"]["operations"]
        assert data["feedback_pool"] == {"count": 3, "errors": 1, "timeouts": 1}

        rows = client.get("/api/admin/traces", headers=owner, params=scope).json()
        assert [row["operation"] for row in rows["items"]] == [business]
        scoped = scope | {"operation": background}
        failed = client.get("/api/admin/traces", headers=owner, params=scoped | {"outcome": "error"}).json()
        assert failed["total"] == 1
        detail = client.get(f"/api/admin/traces/{failed['items'][0]['trace_id']}", headers=owner).json()
        assert (detail["operation"], detail["outcome"]) == (background, "error")
        assert client.get("/api/admin/overview", headers=owner, params=scoped).json()["count"] == 0
    finally:
        with SessionLocal.begin() as db:
            db.execute(delete(TelemetryRecord).where(TelemetryRecord.release == release))


def test_database_overview_uses_measured_requests_and_counts_only_pool_timeouts(client):
    from app.models.telemetry import TelemetryRecord

    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    now = utcnow()
    records = [
        ("GET /api/words", "ok", {"db_acquire": 8, "db_query": 14}),
        ("GET /api/words", "error", {"db_acquire": 120, "db_pool_timeouts": 1}),
        ("GET /api/words", "error", {}),
        ("GET /api/words", "ok", {"db_acquire": "bad sample", "db_query": True}),
        ("GET /api/product-feedback/pilot", "error", {"db_acquire": 900, "db_pool_timeouts": 1}),
    ]
    with SessionLocal.begin() as db:
        db.add_all([TelemetryRecord(trace_id=uuid.uuid4().hex, started_at=now, release=release,
            source="server", operation=operation, outcome=outcome, duration_ms=1000, error_type="TimeoutError",
            spans_json=json.dumps([{"name": "performance", "attributes": attributes}]))
            for operation, outcome, attributes in records])

    try:
        scope = {"release": release}
        stats = client.get("/api/admin/overview", headers=owner, params=scope).json()["database"]
        assert stats == {"acquire_p95_ms": 120, "acquire_samples": 2, "query_p95_ms": 14,
                         "query_samples": 1, "pool_timeouts": 1}
        empty = client.get("/api/admin/overview", headers=owner,
                           params=scope | {"operation": "GET /api/words/topics"}).json()["database"]
        assert empty == {"acquire_p95_ms": None, "acquire_samples": 0, "query_p95_ms": None,
                         "query_samples": 0, "pool_timeouts": 0}
        assert "database" not in client.get("/api/admin/overview", headers=owner,
                                           params=scope | {"source": "browser"}).json()
    finally:
        with SessionLocal.begin() as db:
            db.execute(delete(TelemetryRecord).where(TelemetryRecord.release == release))


def test_out_of_order_visit_updates_preserve_first_and_last_seen(client):
    from app.services.monitoring import record_visit
    from app.models.monitoring import SiteVisit
    reset_visits()
    now = utcnow().replace(hour=12, minute=0, second=0)
    with SessionLocal() as db:
        record_visit(db, 'concurrent-browser', at=now)
        record_visit(db, 'concurrent-browser', at=now - timedelta(seconds=5))
        row = db.scalar(select(SiteVisit))
        assert row.last_seen_at == now
        assert row.first_seen_at == now - timedelta(seconds=5)


def test_translation_fallback_is_visible_without_counting_as_a_failure(client):
    from app.models.telemetry import TelemetryRecord

    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    route = "POST /api/correction-practice/translation"
    fallback_id = uuid.uuid4().hex
    validation_id = uuid.uuid4().hex
    with SessionLocal() as db:
        for trace_id, operation, outcome, status, error_type in [
            (fallback_id, route, "error", 422, "AmbiguousTranslationPrompt"),
            (validation_id, route, "error", 422, None),
            (uuid.uuid4().hex, route, "error", 503, "DeepSeekError"),
            (uuid.uuid4().hex, route, "timeout", 503, "TimeoutError"),
            (uuid.uuid4().hex, route, "ok", 200, None),
            (uuid.uuid4().hex, "POST /api/feedback", "error", 422, "AmbiguousTranslationPrompt"),
        ]:
            db.add(TelemetryRecord(trace_id=trace_id, started_at=utcnow(), release=release, source="server",
                operation=operation, outcome=outcome, duration_ms=100, http_status=status, error_type=error_type,
                error_cause_type="model_review" if trace_id == fallback_id else None,
                spans_json='[{"name":"performance","outcome":"error"}]' if trace_id == fallback_id else "[]"))
        db.commit()

    try:
        filters = {"release": release}
        stats = client.get("/api/admin/overview", headers=owner, params=filters).json()
        assert (stats["count"], stats["errors"], stats["timeouts"], stats.get("fallbacks")) == (6, 3, 1, 1)
        assert stats["success_rate"] == pytest.approx(1 / 5)

        errors = client.get("/api/admin/traces", headers=owner, params=filters | {"outcome": "error"}).json()
        error_ids = {row["trace_id"] for row in errors["items"]}
        assert errors["total"] == 3 and validation_id in error_ids and fallback_id not in error_ids
        fallbacks = client.get("/api/admin/traces", headers=owner, params=filters | {"outcome": "fallback"}).json()
        assert [(row["trace_id"], row["outcome"]) for row in fallbacks["items"]] == [(fallback_id, "fallback")]
        detail = client.get(f"/api/admin/traces/{fallback_id}", headers=owner).json()
        assert (detail["outcome"], detail["http_status"], detail["error_cause_type"]) == ("fallback", 422, "model_review")
        assert detail["spans"][0]["outcome"] == "fallback"
    finally:
        with SessionLocal() as db:
            db.execute(delete(TelemetryRecord).where(TelemetryRecord.release == release))
            db.commit()


def test_admin_user_list_returns_accounts_but_not_admin_identity(client):
    owner = account(client, admin=True)
    ordinary = account(client)
    ordinary_user = client.get('/api/auth/me', headers=ordinary).json()
    response = client.get('/api/admin/users', headers=owner)
    assert response.status_code == 200
    body = response.json()
    emails = {item['email'] for item in body['items']}
    assert ordinary_user['email'] in emails
    assert not ordinary_user.get('is_admin')
    assert body['registered'] == len(body['items'])
    assert '访客' in body['note']
    assert client.get('/api/admin/users', headers=ordinary).status_code == 403


def test_guest_requests_are_visible_without_a_visit_or_saved_session(client):
    from app.models.telemetry import TelemetryRecord
    from app.services.monitoring import visit_digest

    owner = account(client, admin=True)
    guest_id = uuid.uuid4().hex
    params = {"scenario_id": "cafe", "messages": []}
    url = "/api/admin/users"
    baseline = client.get(url, headers=owner).json()
    first_guest_trace = client.post("/api/chat", headers={"X-Client-Id": guest_id}, json=params)
    assert first_guest_trace.status_code == 200
    for scenario, headers, status in [
        ("unknown", {"X-Client-Id": guest_id}, 404),
        ("cafe", {"X-Client-Id": guest_id, "X-Test-Run-Id": "marked"}, 200),
        ("cafe", {**owner, "X-Client-Id": guest_id}, 200),
        ("cafe", {"Authorization": "Bearer invalid", "X-Client-Id": guest_id}, 200),
        ("cafe", {"X-Client-Id": "anon"}, 200),
        ("cafe", {}, 200),
    ]:
        assert client.post("/api/chat", headers=headers, json=params | {"scenario_id": scenario}).status_code == status
    assert client.get("/api/interview/sets", headers={"X-Client-Id": guest_id}).status_code == 200

    response = client.get(url, headers=owner)
    body = response.json()
    for before, after in zip(baseline["guest_requests"]["windows"], body["guest_requests"]["windows"]):
        assert after["active_browsers"] - before["active_browsers"] == 1
        assert after["requests"] - before["requests"] == 2
        assert after["failed"] - before["failed"] == 1
        assert after["by_kind"]["dialogue"] - before["by_kind"]["dialogue"] == 2
    assert body["guest_activity"] == baseline["guest_activity"]
    assert body["visitors"]["guest_uv"] == baseline["visitors"]["guest_uv"]
    digest = visit_digest(get_settings().jwt_secret, "guest", guest_id)
    assert guest_id not in response.text and digest not in response.text
    detail = client.get("/api/admin/traces/" + first_guest_trace.headers["x-trace-id"], headers=owner)
    assert detail.json()["audience"] == "guest"
    assert guest_id not in detail.text and digest not in detail.text
    with SessionLocal() as db:
        db.execute(delete(TelemetryRecord).where(TelemetryRecord.guest_subject_hash == digest))
        db.commit()


def test_browser_retries_keep_one_sample_and_a_safe_asr_reason(client, monkeypatch):
    import json

    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    body = {"operation": "asr.transcribe", "duration_ms": 610, "release": release,
            "outcome": "error", "engine": "xfyun", "transport": "direct",
            "event_id": uuid.uuid4().hex, "asr_reason": "empty"}
    monkeypatch.setattr(get_settings(), "cors_origins", "http://localhost:5173")
    headers = {"Content-Type": "text/plain;charset=UTF-8", "Origin": "http://localhost:5173"}
    for _ in range(2):
        assert client.post("/api/telemetry/client", content=json.dumps(body), headers=headers).status_code == 202
    assert client.post("/api/telemetry/client", content=json.dumps(body), headers={
        **headers, "Origin": "https://unrelated.example",
    }).status_code == 403
    assert client.post("/api/telemetry/client", json=body | {"asr_reason": "private error"}).status_code == 422
    assert client.post("/api/telemetry/client", json=body | {"operation": "speech.complete"}).status_code == 422
    rows = client.get("/api/admin/traces", headers=owner, params={"release": release, "source": "browser"}).json()
    assert rows["total"] == 1
    detail = client.get(f"/api/admin/traces/{rows['items'][0]['trace_id']}", headers=owner).json()
    assert detail["spans"][0]["attributes"]["asr_reason"] == "empty"
    assert rows["items"][0]["trace_id"] != body["event_id"]


def test_browser_asr_diagnostics_keep_cancellation_and_provider_codes_separate(client):
    owner = account(client, admin=True)
    release = uuid.uuid4().hex
    interaction = uuid.uuid4().hex
    diagnostics = {
        "user_cancelled": ("cancelled", {}),
        "timeout": ("timeout", {}),
        "provider_error": ("error", {"provider_code": 10005}),
        "quota_cooldown": ("error", {}),
    }
    for reason, (outcome, attributes) in diagnostics.items():
        body = {"operation": "asr.attempt", "stage": "stream", "attempt": 1, "duration_ms": 400,
                "outcome": outcome, "asr_reason": reason, "engine": "xfyun", "transport": "direct",
                "release": release, "interaction_id": interaction, "event_id": uuid.uuid4().hex,
                **attributes}
        assert client.post("/api/telemetry/client", json=body).status_code == 202
    rows = client.get("/api/admin/traces", headers=owner, params={"release": release, "source": "browser"}).json()
    assert rows["total"] == 4
    seen = set()
    for row in rows["items"]:
        detail = client.get(f"/api/admin/traces/{row['trace_id']}", headers=owner).json()
        span = detail["spans"][0]["attributes"]
        reason = span["asr_reason"]
        outcome, attributes = diagnostics[reason]
        assert (detail["outcome"], detail["interaction_id"]) == (outcome, interaction)
        assert len(detail["related"]) == 3
        assert span.get("provider_code") == attributes.get("provider_code")
        seen.add(reason)
    assert seen == diagnostics.keys()


def test_asr_receipt_follows_commit_and_retries_insert_once(client, monkeypatch):
    import hashlib

    from app.models.telemetry import TelemetryRecord
    from app.services import telemetry

    persist = telemetry.persist_batch
    event_id, interaction_id = uuid.uuid4().hex, uuid.uuid4().hex
    trace_id = hashlib.sha256(f"spoken-browser-v1/{event_id}".encode()).hexdigest()[:32]
    writes = 0

    def fail_once(rows):
        nonlocal writes
        if any(row["trace_id"] == trace_id for row in rows):
            writes += 1
            if writes == 1:
                raise RuntimeError("simulated database failure")
        return persist(rows)

    monkeypatch.setattr(telemetry, "persist_batch", fail_once)
    body = {"operation": "asr.finalize", "duration_ms": 610, "engine": "xfyun", "transport": "direct",
            "outcome": "error", "asr_reason": "provider_error", "provider_code": 10005,
            "event_id": event_id, "interaction_id": interaction_id, "test_run_id": "asr-receipt-test"}

    def rows():
        with SessionLocal() as db:
            return db.scalars(select(TelemetryRecord).where(TelemetryRecord.trace_id == trace_id)).all()

    failed = client.post("/api/telemetry/client", json=body)
    assert failed.status_code == 503
    assert "X-Telemetry-Stored" not in failed.headers
    assert rows() == []

    committed = client.post("/api/telemetry/client", json=body, headers={"Origin": "http://localhost:5173"})
    assert committed.status_code == 202
    assert committed.headers["X-Telemetry-Stored"] == "1"
    assert "x-telemetry-stored" in committed.headers["Access-Control-Expose-Headers"].lower()
    before = rows()
    assert len(before) == 1
    assert (before[0].interaction_id, before[0].test_run_id) == (interaction_id, "asr-receipt-test")

    replayed = client.post("/api/telemetry/client", json=body)
    assert replayed.status_code == 202
    assert replayed.headers["X-Telemetry-Stored"] == "1"
    after = rows()
    assert len(after) == 1
    assert after[0].id == before[0].id


def test_replayed_asr_uses_occurrence_bucket_and_keeps_first_receipt(client, monkeypatch):
    import hashlib

    from app.api import telemetry as telemetry_api
    from app.services import telemetry as telemetry_service

    occurred = datetime(2026, 11, 12, 15, 50, tzinfo=timezone.utc)
    received = datetime(2026, 11, 12, 16, 55, tzinfo=timezone.utc)
    now = received

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz else now.replace(tzinfo=None)

    monkeypatch.setattr(telemetry_api, "datetime", Clock)
    monkeypatch.setattr(telemetry_service, "datetime", Clock)
    owner = account(client, admin=True)
    batch = uuid.uuid4().hex
    older_id, newer_id = uuid.uuid4().hex, uuid.uuid4().hex
    sample = {"operation": "asr.finalize", "duration_ms": 610, "engine": "xfyun",
              "transport": "direct", "test_run_id": batch, "outcome": "error",
              "asr_reason": "provider_error", "provider_code": 10005}
    old = sample | {"event_id": older_id, "occurred_at_ms": int(occurred.timestamp() * 1000)}
    recent = (sample | {"event_id": newer_id, "outcome": "timeout", "asr_reason": "timeout"})
    recent.pop("provider_code")
    assert client.post("/api/telemetry/client", json=recent).status_code == 202
    assert client.post("/api/telemetry/client", json=old).headers["X-Telemetry-Stored"] == "1"

    now += timedelta(minutes=1)
    assert client.post("/api/telemetry/client", json=old).headers["X-Telemetry-Stored"] == "1"
    scope = {"source": "browser", "test_run_id": batch}
    rows = client.get("/api/admin/traces", params=scope | {"hours": 2}, headers=owner).json()
    assert rows["total"] == 2
    assert [row["started_at"] for row in rows["items"]] == [
        "2026-11-12T16:55:00.000Z", "2026-11-12T15:50:00.000Z",
    ]

    detail = client.get(f"/api/admin/traces/{rows['items'][1]['trace_id']}", headers=owner).json()
    assert detail["trace_id"] == hashlib.sha256(f"spoken-browser-v1/{older_id}".encode()).hexdigest()[:32]
    assert detail["occurred_at"] == "2026-11-12T15:50:00.000Z"
    assert detail["received_at"] == "2026-11-12T16:55:00.000Z"
    legacy = client.get(f"/api/admin/traces/{rows['items'][0]['trace_id']}", headers=owner).json()
    assert legacy["occurred_at"] is None
    assert legacy["received_at"] == "2026-11-12T16:55:00.000Z"

    overview = client.get("/api/admin/overview", params=scope | {"hours": 2}, headers=owner).json()
    assert (overview["errors"], overview["timeouts"]) == (1, 1)
    assert [(bucket["time"], bucket["count"]) for bucket in overview["trend"]] == [
        ("2026-11-12T15:00:00Z", 1), ("2026-11-12T16:00:00Z", 1),
    ]
    last_hour = client.get("/api/admin/overview", params=scope | {"hours": 1}, headers=owner).json()
    assert (last_hour["errors"], last_hour["timeouts"]) == (0, 1)


def test_marked_telemetry_uses_spare_capacity_without_displacing_unmarked_history(monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.models.telemetry import TelemetryRecord
    from app.services import telemetry

    engine = create_engine("sqlite://")
    try:
        TelemetryRecord.__table__.create(engine)
        sessions = sessionmaker(bind=engine)
        monkeypatch.setattr(telemetry, "SessionLocal", sessions)
        monkeypatch.setattr(get_settings(), "telemetry_max_records", 100)
        now = utcnow()

        def records(source, count, *, batch=None):
            return [{"trace_id": uuid.uuid4().hex, "started_at": now, "source": source,
                     "operation": "qa.retention", "outcome": "ok", "duration_ms": 1, "test_run_id": batch}
                    for _ in range(count)]

        unmarked = records("server", 68) + records("browser", 23)
        marked = records("server", 30, batch="load-test") + records("browser", 30, batch="load-test")
        telemetry.persist_batch(unmarked)
        telemetry.persist_batch(marked)

        with sessions() as db:
            expected_ids = {row["trace_id"] for row in unmarked}
            retained_ids = set(db.scalars(select(TelemetryRecord.trace_id).where(TelemetryRecord.test_run_id.is_(None))))
            assert retained_ids == expected_ids
            state = telemetry.retained_sources(db)
            assert state["server"]["test_budget"] == state["server"]["test_retained"] == 7
            assert state["browser"]["test_budget"] == state["browser"]["test_retained"] == 2
            assert state["server"]["retained"] == 75 and state["browser"]["retained"] == 25

        additions = records("server", 7) + records("browser", 2)
        telemetry.persist_batch(additions)
        telemetry.persist_batch(records("server", 30, batch="while-full") + records("browser", 30, batch="while-full"))
        with sessions() as db:
            assert set(db.scalars(select(TelemetryRecord.trace_id))) == {row["trace_id"] for row in unmarked + additions}
            state = telemetry.retained_sources(db)
            assert state["server"]["test_retained"] == state["browser"]["test_retained"] == 0
            assert state["server"]["retained"] + state["browser"]["retained"] == 100
    finally:
        engine.dispose()


def test_admin_coverage_uses_matching_records_across_the_whole_filtered_list(client):
    from app.services.telemetry import persist_batch

    owner = account(client, admin=True)
    now = utcnow().replace(microsecond=0)
    batch = uuid.uuid4().hex
    sample = {"source": "browser", "operation": "asr.transcribe", "outcome": "error", "duration_ms": 610,
              "release": "qa-coverage-" + batch, "test_run_id": batch, "is_replay": True}

    def record(minutes, **fields):
        return sample | {"trace_id": uuid.uuid4().hex, "started_at": now - timedelta(minutes=minutes)} | fields

    persist_batch([
        record(5, outcome="timeout"), record(15), record(25),
        record(125), record(30, release="other-coverage"), record(1, test_run_id=None),
        record(40, test_run_id="different-batch"), record(50, operation="asr.finalize"), record(2, is_replay=False),
    ])
    scope = {"source": "browser", "operation": sample["operation"], "release": sample["release"],
             "hours": 2, "traffic": "test", "test_run_id": batch, "delivery": "replay"}

    def iso(minutes):
        return (now - timedelta(minutes=minutes)).isoformat(timespec="milliseconds") + "Z"

    overview = client.get("/api/admin/overview", params=scope, headers=owner).json()
    assert overview["count"] == 3
    assert overview["coverage"] == {"oldest_at": iso(25), "newest_at": iso(5)}
    page = client.get("/api/admin/traces", params=scope | {"outcome": "error", "limit": 1, "offset": 1}, headers=owner).json()
    assert page["total"] == 2 and len(page["items"]) == 1
    assert page["coverage"] == {"oldest_at": iso(25), "newest_at": iso(15)}
    empty = client.get("/api/admin/overview", params=scope | {"test_run_id": "missing-batch"}, headers=owner).json()
    assert empty["coverage"] == {"oldest_at": None, "newest_at": None}


def test_asr_replay_filter_keeps_the_first_delivery_and_excludes_legacy_records(client):
    owner = account(client, admin=True)
    occurrence = datetime.now(timezone.utc) - timedelta(minutes=65)
    replay = {"operation": "asr.transcribe", "duration_ms": 610, "outcome": "error",
              "release": "replay-release", "test_run_id": uuid.uuid4().hex, "event_id": uuid.uuid4().hex,
              "occurred_at_ms": int(occurrence.timestamp() * 1000), "is_replay": True}
    normal = replay | {"event_id": uuid.uuid4().hex, "is_replay": False,
                       "release": "normal-release", "occurred_at_ms": int(datetime.now(timezone.utc).timestamp() * 1000)}
    legacy = {k: v for k, v in normal.items() if k not in {"is_replay", "occurred_at_ms"}}
    legacy["event_id"] = uuid.uuid4().hex
    for payload in (replay, normal, legacy, normal | {"is_replay": True}):
        response = client.post("/api/telemetry/client", json=payload)
        assert response.status_code == 202, response.text
        assert response.headers["X-Telemetry-Stored"] == "1"

    scope = {"source": "browser", "test_run_id": replay["test_run_id"]}
    rows = client.get("/api/admin/traces", params=scope, headers=owner).json()
    assert rows["total"] == 3
    assert [row["is_replay"] for row in rows["items"]] == [None, False, True]
    filtered = scope | {"delivery": "replay"}
    result = client.get("/api/admin/traces", params=filtered, headers=owner).json()
    assert result["total"] == 1 and result["items"] == rows["items"][-1:]
    stats = client.get("/api/admin/overview", params=filtered, headers=owner).json()
    assert stats["delivery_filter"] is True
    assert stats["count"] == stats["errors"] == 1
    assert stats["facets"]["releases"] == ["replay-release"]
    assert [entry["count"] for entry in stats["trend"]] == [1]
    trace_id = result["items"][0]["trace_id"]
    detail = client.get(f"/api/admin/traces/{trace_id}", headers=owner).json()
    assert detail["is_replay"] is True
    assert detail["occurred_at"] == occurrence.isoformat(timespec="milliseconds").replace("+00:00", "Z")
    assert detail["received_at"] > detail["occurred_at"]


def test_asr_replay_summary_counts_scoped_failures_and_times_only_known_delays(client, monkeypatch):
    from app.api import telemetry as telemetry_api
    from app.services import telemetry as telemetry_service

    now = datetime.now(timezone.utc).replace(microsecond=0)

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz) if tz else now.replace(tzinfo=None)

    monkeypatch.setattr(telemetry_api, "datetime", Clock)
    monkeypatch.setattr(telemetry_service, "datetime", Clock)
    owner = account(client, admin=True)
    release = "qa-replay-" + uuid.uuid4().hex
    sample = {"operation": "asr.transcribe", "duration_ms": 610, "outcome": "error",
              "release": release, "test_run_id": uuid.uuid4().hex}

    def record(age_seconds=None, **fields):
        payload = sample | {"event_id": uuid.uuid4().hex} | fields
        if age_seconds is not None:
            payload["occurred_at_ms"] = int((now - timedelta(seconds=age_seconds)).timestamp() * 1000)
        response = client.post("/api/telemetry/client", json=payload)
        assert response.status_code == 202, response.text

    record(30, is_replay=True)
    record(90, is_replay=True, operation="asr.finalize", outcome="timeout")
    record(is_replay=True)
    record(0, is_replay=False)
    record()
    record(outcome="cancelled")
    record(operation="speech.complete")
    record(3900, is_replay=True)
    record(20, is_replay=True, release=release + "-older")
    record(5, is_replay=True, test_run_id=None)

    scope = {"source": "browser", "release": release, "traffic": "test", "hours": 1}

    def summary(**filters):
        response = client.get("/api/admin/overview", params=scope | filters, headers=owner)
        assert response.status_code == 200, response.text
        return response.json()["asr_replays"]

    expected = {"count": 3, "failed_count": 5, "unclassified_count": 1,
                "delay_samples": 2, "median_delay_ms": 60_000}
    assert summary() == expected
    assert summary(delivery="replay") == expected
    assert summary(hours=2) == expected | {"count": 4, "failed_count": 6, "delay_samples": 3, "median_delay_ms": 90_000}
    assert summary(release=release + "-older") == {"count": 1, "failed_count": 1, "unclassified_count": 0,
                                                   "delay_samples": 1, "median_delay_ms": 20_000}
    assert summary(traffic="unmarked") == {"count": 1, "failed_count": 1, "unclassified_count": 0,
                                            "delay_samples": 1, "median_delay_ms": 5000}
    assert summary(operation="asr.finalize") == {"count": 1, "failed_count": 1, "unclassified_count": 0,
                                                  "delay_samples": 1, "median_delay_ms": 90_000}
    assert summary(test_run_id="no-such-batch") == {"count": 0, "failed_count": 0, "unclassified_count": 0,
                                                    "delay_samples": 0, "median_delay_ms": None}


@pytest.mark.parametrize("offset", [timedelta(minutes=1), timedelta(hours=-25)])
def test_asr_outside_the_recovery_window_keeps_only_the_receipt(client, offset):
    owner = account(client, admin=True)
    batch = uuid.uuid4().hex
    guessed = datetime.now(timezone.utc) + offset
    sample = {"operation": "asr.finalize", "duration_ms": 610, "outcome": "error",
              "test_run_id": batch, "event_id": uuid.uuid4().hex,
              "occurred_at_ms": int(guessed.timestamp() * 1000)}
    assert client.post("/api/telemetry/client", json=sample).headers["X-Telemetry-Stored"] == "1"
    rows = client.get("/api/admin/traces", params={"source": "browser", "test_run_id": batch}, headers=owner).json()
    detail = client.get(f"/api/admin/traces/{rows['items'][0]['trace_id']}", headers=owner).json()
    assert detail["occurred_at"] is None
    assert detail["received_at"] == detail["started_at"]


def test_telemetry_rate_limit_tells_browser_when_to_retry(client, monkeypatch):
    from app.api import telemetry

    monkeypatch.setattr(telemetry, "monotonic", lambda: 119.25)
    telemetry._rates[("testclient", 1)] = 180
    response = client.post("/api/telemetry/client", json={"operation": "asr.finalize", "duration_ms": 400})
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "1"


def test_user_page_counts_all_accounts_and_sorts_by_durable_activity(client):
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import Session
    from app.services.monitoring import registered_users
    from app.db import Base
    from app.models.progress import LearningEvent
    from app.models.telemetry import AdminAccount
    from app.models.user import User

    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    now = utcnow()
    with Session(engine) as db:
        db.add_all([
            User(id=i, email=f"u{i}@example.test", password_hash="unused", created_at=now - timedelta(days=2, minutes=110-i))
            for i in range(1, 107)
        ])
        db.flush()
        db.add(AdminAccount(user_id=106))
        db.add_all([
            LearningEvent(event_key="latest", client_id="u:1", event_type="word_reviewed", occurred_at=now),
            LearningEvent(event_key="activated", client_id="u:2", event_type="practice", occurred_at=now - timedelta(days=2)),
            LearningEvent(event_key="before-register", client_id="u:3", event_type="practice", occurred_at=now - timedelta(days=3)),
            LearningEvent(event_key="late", client_id="u:4", event_type="practice",
                          occurred_at=now - timedelta(days=1, minutes=106) + timedelta(microseconds=1)),
            LearningEvent(event_key="exactly-24h", client_id="u:5", event_type="practice",
                          occurred_at=now - timedelta(days=1, minutes=105)),
            LearningEvent(event_key="guest-session", client_id="guest-a", event_type="session", occurred_at=now),
            LearningEvent(event_key="guest-pronunciation", client_id="guest-a", event_type="practice",
                          kind="pronunciation", occurred_at=now),
            LearningEvent(event_key="guest-interview", client_id="guest-b", event_type="practice",
                          kind="interview", occurred_at=now),
            LearningEvent(event_key="guest-review", client_id="guest-b", event_type="word_reviewed", occurred_at=now),
            LearningEvent(event_key="guest-collect", client_id="guest-b", event_type="word_collected", occurred_at=now),
            LearningEvent(event_key="old-guest", client_id="guest-c", event_type="session", occurred_at=now - timedelta(days=8)),
            LearningEvent(event_key="legacy-anon", client_id="anon", event_type="session", occurred_at=now),
        ])
        db.commit()
        queries = []
        event.listen(engine, "before_cursor_execute", lambda *args: queries.append(args[2]))
        result = registered_users(db, limit=20, offset=0, search="", sort="activity")
        assert result["registered"] == result["total"] == 105
        assert len(result["items"]) == 20
        assert result["items"][0]["id"] == 1
        assert result["activation_24h"] == {"eligible": 105, "completed": 2}
        assert result["guest_activity"] == {
            "hours": 168, "active_browsers": 2, "sessions": 1, "pronunciation": 1,
            "interviews": 1, "word_collections": 1, "word_reviews": 1,
        }
        # One grouped request query and one retention query in addition to the existing summaries.
        assert len(queries) <= 8
        filtered = registered_users(db, limit=20, offset=0, search="u105@", sort="registered")
        assert filtered["registered"] == 105
        assert filtered["total"] == 1
        assert filtered["guest_activity"] == result["guest_activity"]
        assert [user["id"] for user in filtered["items"]] == [105]
    engine.dispose()


def test_missing_voice_reason_is_private_and_only_allowed_on_unstarted_failures(client):
    owner = account(client, admin=True)
    release = "test-voice-availability"
    event = {"operation": "speech.complete", "outcome": "error", "duration_ms": 2001,
             "release": release, "playback_started": False, "voice_availability": "empty_list",
             "voice_initial_state": "empty_list", "voice_discovery_trigger": "deadline",
             "voice_discovery_ms": 2000, "speech_failure_stage": "voice_discovery"}
    assert client.post("/api/telemetry/client", json=event).status_code == 202
    for change in ({"operation": "speech.native_start"}, {"outcome": "ok"},
                   {"playback_started": True}, {"voice_availability": "a private voice name"},
                   {"voice_discovery_ms": -1}, {"voice_initial_state": "a private voice name"}):
        assert client.post("/api/telemetry/client", json=event | change).status_code == 422
    traces = client.get("/api/admin/traces", headers=owner, params={"source": "browser", "release": release}).json()
    detail = client.get("/api/admin/traces/" + traces["items"][0]["trace_id"], headers=owner).json()
    attributes = detail["spans"][0]["attributes"]
    for key in ("voice_availability", "voice_initial_state", "voice_discovery_trigger", "voice_discovery_ms", "speech_failure_stage"):
        assert attributes[key] == event[key]


def test_local_voice_recovery_is_scoped_to_a_browser_fallback(client):
    body = {"operation": "speech.complete", "duration_ms": 1700, "engine": "browser",
            "outcome": "ok", "reason": "end_before_start", "voice_type": "local",
            "playback_started": True, "speech_fallback": "attempted"}
    assert client.post("/api/telemetry/client", json=body).status_code == 202
    for change in ({"engine": "local"}, {"speech_fallback": "no_local_voice"},
                   {"voice_type": "private voice"}, {"reason": "started"}):
        assert client.post("/api/telemetry/client", json=body | change).status_code == 422


def test_overview_counts_playback_once_and_keeps_recovery_diagnostics(client):
    owner = account(client, admin=True)
    url = "/api/admin/overview?include_experience=true"
    baseline = client.get(url, headers=owner).json()["experience"]
    complete = {"operation": "speech.complete", "duration_ms": 210, "engine": "browser"}
    payloads = [
        complete | {"outcome": "ok", "reason": "speech_error", "error_code": "network",
                    "voice_type": "enhanced", "playback_started": True},
        complete | {"outcome": "error", "reason": "startup_timeout", "playback_started": False},
        complete | {"outcome": "error"},  # Retained records predate the startup flag.
        {"operation": "chat.first_text", "duration_ms": 120, "outcome": "ok"},
        {"operation": "chat.first_text", "duration_ms": 450, "outcome": "error"},
    ]
    for body in payloads:
        assert client.post("/api/telemetry/client", json=body).status_code == 202
    assert client.post("/api/telemetry/client", json=complete | {"reason": "started", "playback_started": True}).status_code == 422
    assert client.post("/api/telemetry/client", json=payloads[3] | {"playback_started": True}).status_code == 422
    data = client.get(url, headers=owner).json()["experience"]
    for key, increment in {"completed": 1, "failed": 2, "classified": 2, "never_started": 1,
                           "recovered": 1, "recovery_failed": 1}.items():
        assert data["playback"][key] == baseline["playback"][key] + increment
    stages = {stage["operation"]: stage for stage in data["stages"]}
    old_stages = {stage["operation"]: stage for stage in baseline["stages"]}
    assert stages["chat.first_text"]["samples"] == old_stages["chat.first_text"]["samples"] + 1


def test_collection_performance_is_process_scoped_and_separate_from_voice_results(client):
    headers = account(client, admin=True)
    snapshot = client.get("/api/admin/overview?traffic=unmarked", headers=headers).json()
    collector = snapshot["collection"]["writer"]
    assert collector["started_at"].endswith("Z")
    assert collector["discarded_since_restart"] >= 0 and collector["queue_full_since_restart"] >= 0
    assert set(collector["queue_wait_ms"]) == set(collector["batch_write_ms"]) == {"p50", "p95", "p99"}
    assert "experience" not in snapshot


def test_experience_uses_server_and_browser_releases_independently(client):
    from app.db import SessionLocal
    from app.models.telemetry import TelemetryRecord
    import secrets

    owner = account(client, admin=True)
    baseline = {s["operation"]: s["samples"] for s in client.get(
        "/api/admin/overview?include_experience=true", headers=owner).json()["experience"]["stages"]}
    releases = ("server-current-test", "server-old-test", "browser-current-test", "browser-old-test")
    now = utcnow()
    with SessionLocal() as db:
        rows = [
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="POST /api/chat/stream",
                source="server", outcome="ok", duration_ms=100, ttft_ms=111, model="deepseek-flash",
                release="server-current-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="POST /api/chat/stream",
                source="server", outcome="ok", duration_ms=100, ttft_ms=999, model="deepseek-flash",
                release="server-old-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="chat.first_text",
                source="browser", outcome="ok", duration_ms=222, release="browser-current-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="chat.first_text",
                source="browser", outcome="ok", duration_ms=999, release="browser-old-test", spans_json="[]"),
        ]
        db.add_all(rows); db.commit()
    try:
        url = ("/api/admin/overview?source=browser&release=browser-current-test&include_experience=true"
               "&experience_server_release=server-current-test&experience_browser_release=browser-current-test")
        experience = client.get(url, headers=owner).json()["experience"]
        stages = {stage["operation"]: stage for stage in experience["stages"]}
        assert stages["model.first_text"]["samples"] == 1
        assert stages["model.first_text"]["p50"] == 111
        assert stages["chat.first_text"]["samples"] == 1
        assert stages["chat.first_text"]["p50"] == 222
    finally:
        with SessionLocal() as db:
            db.query(TelemetryRecord).filter(TelemetryRecord.release.in_(releases)).delete(synchronize_session=False)
            db.commit()


def test_experience_all_sentinel_does_not_inherit_the_other_side_release(client):
    from app.db import SessionLocal
    from app.models.telemetry import TelemetryRecord
    import secrets

    owner = account(client, admin=True)
    baseline = {s["operation"]: s["samples"] for s in client.get(
        "/api/admin/overview?include_experience=true", headers=owner).json()["experience"]["stages"]}
    releases = ("server-current-test", "server-old-test", "browser-current-test", "browser-old-test")
    now = utcnow()
    with SessionLocal() as db:
        db.add_all([
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="POST /api/chat/stream",
                source="server", outcome="ok", duration_ms=100, ttft_ms=111, model="deepseek-flash",
                release="server-current-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="POST /api/chat/stream",
                source="server", outcome="ok", duration_ms=100, ttft_ms=999, model="deepseek-flash",
                release="server-old-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="chat.first_text",
                source="browser", outcome="ok", duration_ms=222, release="browser-current-test", spans_json="[]"),
            TelemetryRecord(trace_id=secrets.token_hex(16), started_at=now, operation="chat.first_text",
                source="browser", outcome="ok", duration_ms=999, release="browser-old-test", spans_json="[]"),
        ])
        db.commit()
    try:
        browser_all = ("/api/admin/overview?source=browser&release=server-current-test&include_experience=true"
                       "&experience_server_release=server-current-test&experience_browser_release=__all")
        stages = {s["operation"]: s for s in client.get(browser_all, headers=owner).json()["experience"]["stages"]}
        assert stages["model.first_text"]["samples"] == baseline["model.first_text"] + 1
        assert stages["chat.first_text"]["samples"] == baseline["chat.first_text"] + 2

        server_all = ("/api/admin/overview?source=browser&release=browser-current-test&include_experience=true"
                      "&experience_server_release=__all&experience_browser_release=browser-current-test")
        stages = {s["operation"]: s for s in client.get(server_all, headers=owner).json()["experience"]["stages"]}
        assert stages["model.first_text"]["samples"] == baseline["model.first_text"] + 2
        assert stages["chat.first_text"]["samples"] == 1
    finally:
        with SessionLocal() as db:
            db.query(TelemetryRecord).filter(TelemetryRecord.release.in_(releases)).delete(synchronize_session=False)
            db.commit()


def test_guest_visits_deduplicate_without_exposing_identity(client):
    from app.models.monitoring import SiteVisit
    reset_visits()
    owner = account(client, admin=True)
    headers = {'X-Client-Id': 'private-device-identity'}
    for _ in range(3):
        assert client.post('/api/telemetry/visit', headers=headers).status_code == 204
    data = client.get('/api/admin/overview', headers=owner).json()['visitors']
    assert data['guest_uv'] == 1 and data['registered_active'] == 0
    assert data['started_at'] is not None
    with SessionLocal() as db:
        row = db.scalar(select(SiteVisit))
        assert row.kind == 'guest' and len(row.subject_hash) == 64
        assert 'private-device' not in row.subject_hash
        assert not {'client_id', 'user_id', 'email', 'ip', 'path'} & set(SiteVisit.__table__.columns.keys())
    assert 'private-device-identity' not in str(data)


def test_concurrent_guest_reports_create_one_daily_activity(client):
    from concurrent.futures import ThreadPoolExecutor
    from app.services.monitoring import record_visit
    from app.models.monitoring import SiteVisit
    reset_visits()

    def send(_):
        with SessionLocal() as db:
            record_visit(db, 'parallel-browser')

    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(send, range(12)))
    with SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(SiteVisit)) == 1


def test_signed_token_for_missing_account_does_not_count_as_a_visitor(client):
    from app.core.security import create_token
    reset_visits()
    response = client.post('/api/telemetry/visit', headers={
        'Authorization': 'Bearer ' + create_token(999999999), 'X-Client-Id': 'browser',
    })
    assert response.status_code == 401


def test_same_account_across_devices_is_one_active_user_and_admin_is_excluded(client):
    reset_visits()
    user = account(client)
    owner = account(client, admin=True)
    for device in ('device-a', 'device-b'):
        assert client.post('/api/telemetry/visit', headers={**user, 'X-Client-Id': device}).status_code == 204
    assert client.post('/api/telemetry/visit', headers={**owner, 'X-Client-Id': 'owner-device'}).status_code == 204
    data = client.get('/api/admin/overview', headers=owner).json()['visitors']
    assert data['registered_active'] == 1 and data['guest_uv'] == 0


def test_unknown_identity_and_invalid_credentials_do_not_become_new_guests(client):
    reset_visits()
    owner = account(client, admin=True)
    assert client.post('/api/telemetry/visit').status_code == 204
    assert client.post('/api/telemetry/visit', headers={'X-Client-Id': 'anon'}).status_code == 204
    assert client.post('/api/telemetry/visit', headers={'X-Client-Id': 'u:1'}).status_code == 400
    assert client.post('/api/telemetry/visit', headers={'Authorization': 'Bearer forged', 'X-Client-Id': 'device'}).status_code == 401
    data = client.get('/api/admin/overview', headers=owner).json()['visitors']
    assert data['guest_uv'] == 0 and data['registered_active'] == 0


def test_visitor_uv_is_distinct_across_days_and_ignores_technical_filters(client):
    from app.services.monitoring import record_visit, visitor_summary
    reset_visits()
    now = utcnow()
    with SessionLocal() as db:
        record_visit(db, 'same-browser', at=now - timedelta(days=1))
        record_visit(db, 'same-browser', at=now)
        record_visit(db, 'old-only-browser', at=now - timedelta(days=2))
        assert visitor_summary(db, hours=72)['guest_uv'] == 2
        assert visitor_summary(db, hours=24)['guest_uv'] == 1
    owner = account(client, admin=True)
    for source in ('server', 'browser'):
        data = client.get('/api/admin/overview', headers=owner, params={
            'source': source, 'operation': 'does-not-exist', 'model': 'not-a-model', 'release': 'no-release', 'hours': 24,
        }).json()
        assert data['visitors']['guest_uv'] == 1


def test_disabled_visitor_collection_does_not_create_rows(client, monkeypatch):
    from app.models.monitoring import SiteVisit
    reset_visits()
    monkeypatch.setattr(get_settings(), 'telemetry_enabled', False)
    assert client.post('/api/telemetry/visit', headers={'X-Client-Id': 'disabled-device'}).status_code == 204
    with SessionLocal() as db:
        assert db.scalar(select(func.count()).select_from(SiteVisit)) == 0


def test_visitor_capacity_is_separate_from_traces_and_reported_as_partial(client, monkeypatch):
    from app.services.monitoring import record_visit, visitor_summary
    from app.models.monitoring import SiteVisit
    reset_visits()
    monkeypatch.setattr(get_settings(), 'visitor_max_records', 2)
    with SessionLocal() as db:
        for i in range(3):
            record_visit(db, f'capacity-{i}')
        assert db.scalar(select(func.count()).select_from(SiteVisit)) == 2
        data = visitor_summary(db, hours=24)
        assert data['guest_uv'] == 2 and data['at_capacity'] is True


def test_idle_periodic_cleanup_preserves_learning_records(client):
    from app.models.monitoring import SiteVisit
    from app.models.telemetry import TelemetryRecord
    from app.models.practice import PracticeRecord
    from app.services.telemetry import RetentionWorker, cleanup_retained_data
    old = utcnow() - timedelta(days=30)
    tag = 'retention-' + uuid.uuid4().hex

    async def run():
        loop = asyncio.get_running_loop()
        cleaned = asyncio.Event()
        sweeps = 0

        def cleanup():
            nonlocal sweeps
            cleanup_retained_data()
            sweeps += 1
            if sweeps >= 2:
                loop.call_soon_threadsafe(cleaned.set)

        worker = RetentionWorker(interval_seconds=.02, cleanup=cleanup)
        await worker.start()
        try:
            # No request or queue submission after this point.
            with SessionLocal() as db:
                db.add(TelemetryRecord(trace_id=uuid.uuid4().hex, started_at=old, operation=tag,
                    source='server', outcome='ok', duration_ms=1, spans_json='[]', release='qa'))
                db.add(SiteVisit(day=old.date(), kind='guest', subject_hash=uuid.uuid4().hex * 2,
                    first_seen_at=old, last_seen_at=old))
                db.add(PracticeRecord(client_id=tag, kind='interview', score=4, title=tag, created_at=old))
                db.commit()
            await asyncio.wait_for(cleaned.wait(), timeout=2)
            with SessionLocal() as db:
                assert db.scalar(select(TelemetryRecord).where(TelemetryRecord.operation == tag)) is None
                assert db.scalar(select(SiteVisit).where(SiteVisit.last_seen_at == old)) is None
                record = db.scalar(select(PracticeRecord).where(PracticeRecord.client_id == tag))
                assert record.score == 4 and record.score_max == 6
        finally:
            await worker.close()
    asyncio.run(run())
