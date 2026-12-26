"""Bounded best-effort collection and private read models."""
from __future__ import annotations

import asyncio
from collections import deque
from datetime import datetime, timedelta, timezone
from enum import StrEnum
import json
import logging
import math
import hashlib
from statistics import median
from time import perf_counter
from typing import NamedTuple

from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.config import get_settings
from app.core.performance import numeric
from app.db import SessionLocal
from app.models.telemetry import AdminAccount, AdminBootstrap, TelemetryRecord
from app.models.user import User


TEST_RETENTION_DIVISOR = 10
MAX_BATCH_SIZE = 100
FEEDBACK_POOL_OPERATION = "GET /api/product-feedback/pilot"


class Receipt(StrEnum):
    STORED = "stored"
    DISCARDED = "discarded"
    FAILED = "failed"


def is_admin(db: Session, user_id: int) -> bool:
    return db.get(AdminAccount, user_id) is not None


def grant_admin(db: Session, email: str) -> int:
    """Server-operator action only; never called by a public route."""
    user = db.scalar(select(User).where(User.email == email.strip().lower()))
    if user is None:
        raise ValueError("Existing account not found; no user was created")
    if not is_admin(db, user.id):
        db.add(AdminAccount(user_id=user.id))
        db.commit()
    return user.id


def bootstrap_admin(db: Session, email: str, *, attempt: str = "") -> int | None:
    """Consume once, including a missing-account result. Registration never grants."""
    normalized = email.strip().lower()
    if not normalized:
        return None
    # Keep legacy markers valid. A new attempt requires an explicit server
    # configuration change; restarting or registering never retries a marker.
    attempt = attempt.strip()
    identity = json.dumps([normalized, attempt], separators=(',', ':')) if attempt else normalized
    digest = hashlib.sha256(identity.encode('utf-8')).hexdigest()
    if db.get(AdminBootstrap, digest) is not None:
        return None
    user = db.scalar(select(User).where(User.email == normalized))
    uid = user.id if user else None
    if user and not is_admin(db, uid):
        db.add(AdminAccount(user_id=uid))
    db.add(AdminBootstrap(email_digest=digest, user_id=uid))
    # Grant and consumed marker are committed atomically.
    db.commit()
    return uid


def configured_bootstrap_admin():
    settings = get_settings()
    email = settings.admin_bootstrap_email
    if not email.strip():
        return
    try:
        with SessionLocal() as db:
            uid = bootstrap_admin(db, email, attempt=settings.admin_bootstrap_attempt)
            if uid is not None:
                logging.getLogger(__name__).info('Administrator bootstrap bound an existing account')
    except SQLAlchemyError as exc:
        logging.getLogger(__name__).warning('Administrator bootstrap unavailable: %s', type(exc).__name__)


def source_budgets():
    maximum = get_settings().telemetry_max_records
    server = maximum * 3 // 4
    return {"server": server, "browser": maximum - server}


def retained_sources(db):
    rows = {source: (count, tests, oldest) for source, count, tests, oldest in db.execute(
        select(TelemetryRecord.source, func.count(), func.count(TelemetryRecord.test_run_id),
               func.min(TelemetryRecord.started_at)).group_by(TelemetryRecord.source)
    )}
    sources = {}
    for source, budget in source_budgets().items():
        count, tests, oldest = rows.get(source, (0, 0, None))
        sources[source] = {"source_budget": budget, "retained": count, "at_capacity": count >= budget,
                           "test_budget": budget // TEST_RETENTION_DIVISOR, "test_retained": tests,
                           "oldest_at": oldest.isoformat(timespec="seconds") + "Z" if oldest else None}
    return sources


def _oldest_excess(source, *, marked: bool, excess: int):
    record = TelemetryRecord
    test_scope = record.test_run_id.is_not(None) if marked else record.test_run_id.is_(None)
    ids = select(record.id).where(record.source == source, test_scope).order_by(record.id).limit(excess)
    return delete(record).where(record.id.in_(ids))


def _lock_writer(db) -> None:
    if db.get_bind().dialect.name == "postgresql":
        # Serialize batches that may replay the same keys in opposite orders.
        db.connection().exec_driver_sql("SELECT pg_advisory_xact_lock(783461905)")


def _prune_traces(db, now, *, inserted: set[str] | None = None) -> None:
    if db.get_bind().dialect.name == "postgresql":
        # Older workers insert before taking this lock. Taking it earlier
        # would deadlock a replay waiting on their uncommitted unique key.
        # Idle cleanup shares only this lock with the writers.
        db.connection().exec_driver_sql("SELECT pg_advisory_xact_lock(783461903)")
    record = TelemetryRecord

    def prune(statement):
        statement = statement.execution_options(synchronize_session=False)
        if inserted:
            # Reconcile within this transaction, without a query per receipt.
            inserted.difference_update(db.scalars(statement.returning(record.trace_id)))
        else:
            db.execute(statement)

    cutoff = now - timedelta(days=get_settings().telemetry_retention_days)
    prune(delete(record).where(record.started_at < cutoff))
    counts = {source: (total, tests) for source, total, tests in db.execute(
        select(record.source, func.count(), func.count(record.test_run_id)).group_by(record.source)
    )}
    for source, budget in source_budgets().items():
        total, tests = counts.get(source, (0, 0))
        unmarked = total - tests
        test_limit = min(budget // TEST_RETENTION_DIVISOR, max(0, budget - unmarked))
        if tests > test_limit:
            prune(_oldest_excess(source, marked=True, excess=tests - test_limit))
        if unmarked > budget:
            prune(_oldest_excess(source, marked=False, excess=unmarked - budget))


# Normalize optional keys so an interleaved browser/server batch uses one
# ordered insert. Grouping by shape would change which records survive.
_TRACE_DEFAULTS = {c.name: None for c in TelemetryRecord.__table__.columns if c.nullable}
_TRACE_DEFAULTS.update(source="server", release="unknown", spans_json="[]")


def _replay_receipts(db, records: list[dict]) -> list[Receipt]:
    from sqlalchemy import case

    # Retries can have different receipt times, replay flags and span IDs.
    # A collision in a different scope is not a receipt for the caller.
    record = TelemetryRecord
    identity = (record.source, record.test_run_id, record.interaction_id, record.guest_subject_hash,
                record.release, record.operation, record.outcome, record.model, record.duration_ms)

    def signature(row):
        fields = tuple(row[field.key] for field in identity)
        if row["source"] != "browser":
            return fields
        diagnostics = []
        for span in _read_spans(row["spans_json"]):
            if isinstance(span, dict) and isinstance(span.get("attributes"), dict):
                # The effective test run is already compared above, whether
                # supplied via the request header or the browser payload.
                attributes = span["attributes"]
                attributes.pop("test_run_id", None)
                diagnostics.append((span.get("name"), attributes))
        return (*fields, diagnostics)

    ids = {row["trace_id"] for row in records}
    spans = case((record.source == "browser", record.spans_json)).label("spans_json")
    retained = {row["trace_id"]: signature(row) for row in db.execute(
        select(record.trace_id, *identity, spans).where(record.trace_id.in_(ids))
    ).mappings()}
    return [Receipt.STORED if retained.get(row["trace_id"]) == signature(row)
            else Receipt.DISCARDED for row in records]


def persist_batch(records: list[dict]) -> list[Receipt]:
    """Report each input's state at commit, including same-batch evictions."""
    with SessionLocal() as db:
        inserted = set()
        if records:
            _lock_writer(db)
            insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
            table = TelemetryRecord.__table__
            records = [_TRACE_DEFAULTS | row for row in records]
            statement = insert(table).on_conflict_do_nothing(index_elements=["trace_id"]).returning(table.c.trace_id)
            inserted.update(db.scalars(statement, records))
        has_replay = len(inserted) != len(records)
        _prune_traces(db, datetime.now(timezone.utc).replace(tzinfo=None), inserted=inserted)
        results = _replay_receipts(db, records) if has_replay else [
            Receipt.STORED if row["trace_id"] in inserted else Receipt.DISCARDED for row in records
        ]
        db.commit()
        return results


def cleanup_retained_data():
    from app.services.monitoring import initialize_visitors, mark_state, prune_visits, utcnow
    with SessionLocal() as db:
        now = utcnow()
        initialize_visitors(db, now)
        _prune_traces(db, now)
        prune_visits(db, now)
        mark_state(db, 'retention_cleaned', now)
        db.commit()


class RetentionWorker:
    """Startup and idle cleanup; no dependence on incoming measurements."""
    def __init__(self, interval_seconds=3600, cleanup=None):
        self.interval_seconds = interval_seconds
        self.cleanup = cleanup or cleanup_retained_data
        self.failures = 0
        self.stop = asyncio.Event()
        self.worker = None

    async def sweep(self):
        try:
            await asyncio.to_thread(self.cleanup)
        except Exception as exc:
            self.failures += 1
            logging.getLogger(__name__).warning('Monitoring cleanup failed: %s', type(exc).__name__)

    async def start(self):
        await self.sweep()
        self.worker = asyncio.create_task(self._run())

    async def _run(self):
        while not self.stop.is_set():
            try:
                await asyncio.wait_for(self.stop.wait(), timeout=self.interval_seconds)
            except TimeoutError:
                await self.sweep()

    async def close(self):
        self.stop.set()
        if self.worker is not None:
            try:
                await asyncio.wait_for(self.worker, timeout=5)
            except TimeoutError:
                self.worker.cancel()


class _PendingTrace(NamedTuple):
    record: dict
    receipt: asyncio.Future[Receipt] | None
    enqueued_at: float


class TelemetrySink:
    def __init__(self, capacity=1000):
        self.queue: asyncio.Queue[_PendingTrace | None] = asyncio.Queue(maxsize=capacity)
        self.dropped = 0
        self.write_errors = 0
        self._started_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        self._discarded = 0
        self._queue_full = 0
        self._batches = 0
        self._queue_wait_ms = deque(maxlen=256)
        self._batch_write_ms = deque(maxlen=256)
        self.closed = False
        self.worker = asyncio.create_task(self._run())

    def metrics(self) -> dict:
        """Process-local counts and bounded latency samples, independent of trace filters."""
        return {
            "started_at": self._started_at,
            "discarded_since_restart": self._discarded,
            "queue_full_since_restart": self._queue_full,
            "batches_since_restart": self._batches,
            "queue_wait_ms": percentiles(tuple(self._queue_wait_ms)),
            "batch_write_ms": percentiles(tuple(self._batch_write_ms)),
        }

    def submit(self, record: dict, *, receipt: asyncio.Future[Receipt] | None = None) -> bool:
        if self.closed:
            self.dropped += 1
            return False
        try:
            self.queue.put_nowait(_PendingTrace(record, receipt, perf_counter()))
            return True
        except asyncio.QueueFull:
            self._queue_full += 1
            self.dropped += 1
            return False

    async def submit_persisted(self, record: dict) -> Receipt:
        receipt = asyncio.get_running_loop().create_future()
        if not self.submit(record, receipt=receipt):
            return Receipt.FAILED
        try:
            return await asyncio.wait_for(receipt, timeout=6)
        except TimeoutError:
            return Receipt.FAILED

    async def _run(self):
        while True:
            item = await self.queue.get()
            if item is None:
                self.queue.task_done()
                break
            batch = [item]
            stopping = False
            # Give ready producers one turn to join an isolated best-effort
            # write. Receipts, existing backlogs and shutdown never wait on a timer.
            if item.receipt is None and self.queue.empty() and not self.closed:
                await asyncio.sleep(0)
            while len(batch) < MAX_BATCH_SIZE and not self.queue.empty():
                next_item = self.queue.get_nowait()
                if next_item is None:
                    self.queue.task_done()
                    stopping = True
                    break
                batch.append(next_item)
            start = perf_counter()
            self._queue_wait_ms.extend(round((start - item.enqueued_at) * 1000, 3) for item in batch)
            receipts = [Receipt.FAILED] * len(batch)
            try:
                committed = await asyncio.to_thread(persist_batch, [item.record for item in batch])
                if len(committed) != len(batch):
                    raise RuntimeError("Incomplete telemetry receipts")
                receipts = committed
                self._discarded += receipts.count(Receipt.DISCARDED)
            except Exception as exc:
                self.dropped += len(batch)
                self.write_errors += 1
                logging.getLogger(__name__).warning("Telemetry write failed: %s", type(exc).__name__)
            finally:
                self._batches += 1
                self._batch_write_ms.append(round((perf_counter() - start) * 1000, 3))
                for item, result in zip(batch, receipts, strict=True):
                    if item.receipt is not None and not item.receipt.done():
                        item.receipt.set_result(result)
                    self.queue.task_done()
            if stopping:
                break

    async def flush(self):
        try:
            await asyncio.wait_for(self.queue.join(), timeout=2)
        except TimeoutError:
            pass

    async def close(self):
        self.closed = True
        await self.flush()
        # The sentinel is only added after queued writes; the worker owns it.
        try:
            await asyncio.wait_for(self.queue.put(None), timeout=2)
            await asyncio.wait_for(self.worker, timeout=5)
        except TimeoutError:
            self.dropped += self.queue.qsize()
            self.worker.cancel()
            try:
                await self.worker
            except asyncio.CancelledError:
                pass


def percentiles(values):
    ordered = sorted(v for v in values if v is not None)
    return {f"p{p}": ordered[max(0, math.ceil(p / 100 * len(ordered)) - 1)] if ordered else None
            for p in (50, 95, 99)}


def conditions(hours=24, source="server", operation=None, model=None, release=None, outcome=None,
               traffic="all", test_run_id=None, delivery="all", *, business_only=False):
    cutoff = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(hours=hours)
    filters = [TelemetryRecord.started_at >= cutoff, TelemetryRecord.source == source]
    if source == "server" and business_only:
        filters.append(TelemetryRecord.operation != FEEDBACK_POOL_OPERATION)
    for column, value in [(TelemetryRecord.operation, operation), (TelemetryRecord.model, model),
                          (TelemetryRecord.release, release)]:
        if value:
            filters.append(column == value)
    if outcome:
        column = TelemetryRecord.diagnostic_outcome if source == "server" and outcome in ("error", "fallback") else TelemetryRecord.outcome
        filters.append(column == outcome)
    if source == "browser" and delivery == "replay":
        filters.append(TelemetryRecord.is_replay.is_(True))
    if test_run_id:
        filters.append(TelemetryRecord.test_run_id == test_run_id)
    elif traffic == "unmarked":
        filters.append(TelemetryRecord.test_run_id.is_(None))
    elif traffic == "test":
        filters.append(TelemetryRecord.test_run_id.is_not(None))
    return filters


def _read_spans(raw):
    try:
        parsed = json.loads(raw)
    except (TypeError, ValueError):
        return []
    return parsed if isinstance(parsed, list) else []


def experience_summary(db, *, hours, release=None, server_release=None, browser_release=None,
                       traffic="all", test_run_id=None):
    from sqlalchemy import case
    from app.services.voice_rounds import VOICE_EVENTS, RECOVERY_REASONS, VoiceRounds

    # A current-release view can span two independently deployed versions:
    # server-side model timing and browser-side playback timing. "__all" means
    # the caller knows that side's current version is unknown; it must not
    # inherit the other side's main release filter.
    server_release = None if server_release == "__all" else server_release or release
    browser_release = None if browser_release == "__all" else browser_release or release
    stages = {key: [] for key in (
        "model.first_text", "chat.first_text", "chat.complete", "speech.request_to_audio",
    )}
    stages["model.first_text"] = list(db.scalars(select(TelemetryRecord.ttft_ms).where(
        *conditions(hours=hours, source="server", release=server_release,
                    operation="POST /api/chat/stream", outcome="ok", traffic=traffic, test_run_id=test_run_id),
        TelemetryRecord.ttft_ms.is_not(None),
    )))
    playback = dict(completed=0, failed=0, cancelled=0, classified=0, never_started=0,
                    recovered=0, recovery_failed=0, recovery_cancelled=0)
    rounds = VoiceRounds()
    timings = ("chat.first_text", "chat.complete", "speech.request_to_audio")
    # Keep one bounded browser scan. Only the recovery signals need JSON.
    spans = case((TelemetryRecord.operation.in_(("speech.complete", "asr.attempt")),
                  TelemetryRecord.spans_json)).label("spans_json")
    for row in db.execute(select(TelemetryRecord.id, TelemetryRecord.trace_id,
        TelemetryRecord.operation, TelemetryRecord.duration_ms, TelemetryRecord.outcome, spans,
        TelemetryRecord.interaction_id, TelemetryRecord.release,
        TelemetryRecord.test_run_id, TelemetryRecord.started_at).where(
        *conditions(hours=hours, source="browser", release=browser_release,
                    traffic=traffic, test_run_id=test_run_id),
        TelemetryRecord.operation.in_((*timings, *VOICE_EVENTS)),
    ).execution_options(yield_per=256)):
        attributes = next((span["attributes"] for span in _read_spans(row.spans_json)
                           if isinstance(span, dict) and span.get("name") == row.operation
                           and isinstance(span.get("attributes"), dict)), {}) if row.spans_json else {}
        rounds.observe(row, attributes)
        if row.operation != "speech.complete":
            if row.operation in timings and row.outcome == "ok":
                stages[row.operation].append(row.duration_ms)
            continue
        result = {"ok": "completed", "error": "failed", "cancelled": "cancelled"}.get(row.outcome)
        if result is None:
            continue
        playback[result] += 1
        started = attributes.get("playback_started")
        if isinstance(started, bool) and result != "cancelled":
            playback["classified"] += 1
            if not started and result == "failed":
                playback["never_started"] += 1
        if attributes.get("reason") in RECOVERY_REASONS:
            playback[{"completed": "recovered", "failed": "recovery_failed", "cancelled": "recovery_cancelled"}[result]] += 1
    return {
        "rounds": rounds.summary(),
        "stages": [{"operation": operation, "samples": len(values), **percentiles(values)}
                   for operation, values in stages.items()],
        "playback": playback,
    }


def serialize(record, *, detail=False):
    from app.services.model_pricing import record_reference_cost
    out = {key: getattr(record, key) for key in ("trace_id", "interaction_id", "operation", "source", "duration_ms",
        "http_status", "ttft_ms", "model", "input_tokens", "output_tokens", "release",
        "error_type", "error_cause_type", "test_run_id")}
    out["outcome"] = record.diagnostic_outcome
    if record.guest_subject_hash and not record.test_run_id:
        out["audience"] = "guest"
    out["started_at"] = record.started_at.isoformat(timespec="milliseconds") + "Z"
    if record.source == "browser":
        out["is_replay"] = record.is_replay
    spans = None
    if detail or not out["model"]:
        spans = _read_spans(record.spans_json)
        if not out["model"]:
            out["model"] = next((
                attributes["model"]
                for node in spans
                if isinstance(node, dict) and node.get("name") == "pronunciation.assess"
                for attributes in [node.get("attributes")]
                if isinstance(attributes, dict) and attributes.get("model") in ("en_vip", "cn_vip")
            ), None)
    cost = record_reference_cost(record, source=record.source)
    out['cost_min_cny'] = cost[0] if cost is not None else None
    out['cost_max_cny'] = cost[1] if cost is not None else None
    if detail:
        if out["outcome"] == "fallback":
            for span in spans:
                if isinstance(span, dict) and span.get("name") == "performance" and span.get("outcome") == "error":
                    span["outcome"] = "fallback"
        out["spans"] = spans
        if record.source == "browser":
            out["occurred_at"] = out["started_at"] if record.received_at is not None else None
            received = record.received_at or record.started_at
            out["received_at"] = received.isoformat(timespec="milliseconds") + "Z"
    return out


def _asr_replay_summary(db, **filters):
    # Compare replays with all ASR failures in the selected scope.
    scope = filters | {"delivery": "all", "outcome": None}
    rows = db.execute(select(TelemetryRecord.is_replay, TelemetryRecord.started_at, TelemetryRecord.received_at).where(
        *conditions(**scope),
        TelemetryRecord.operation.startswith("asr."),
        TelemetryRecord.outcome.in_(("error", "timeout")),
    )).all()
    replays = [row for row in rows if row.is_replay]
    delays = [(row.received_at - row.started_at).total_seconds() * 1000 for row in replays
              if row.received_at is not None and row.received_at >= row.started_at]
    return {
        "count": len(replays),
        "failed_count": len(rows),
        "unclassified_count": sum(row.is_replay is None for row in rows),
        "delay_samples": len(delays),
        "median_delay_ms": median(delays) if delays else None,
    }

def sample_coverage(oldest: datetime | None, newest: datetime | None) -> dict[str, str | None]:
    return {
        "oldest_at": oldest.isoformat(timespec="milliseconds") + "Z" if oldest is not None else None,
        "newest_at": newest.isoformat(timespec="milliseconds") + "Z" if newest is not None else None,
    }


def _database_summary(db, scope):
    acquire, query = [], []
    pool_timeouts = 0
    statement = select(TelemetryRecord.spans_json).where(*scope).execution_options(yield_per=256)
    for raw in db.scalars(statement):
        for span in _read_spans(raw):
            if not isinstance(span, dict) or span.get("name") != "performance":
                continue
            attributes = span.get("attributes")
            if not isinstance(attributes, dict):
                continue
            measured = numeric(attributes)
            if "db_acquire" in measured:
                acquire.append(measured["db_acquire"])
            if "db_query" in measured:
                query.append(measured["db_query"])
            pool_timeouts += measured.get("db_pool_timeouts", 0)
            break
    return {"acquire_p95_ms": percentiles(acquire)["p95"], "acquire_samples": len(acquire),
            "query_p95_ms": percentiles(query)["p95"], "query_samples": len(query),
            "pool_timeouts": pool_timeouts}


def _outcomes(rows, operations):
    attempts = [row for row in rows if row.operation in operations and row.outcome != "cancelled"]
    return {"attempts": len(attempts), "failed": sum(row.outcome in ("error", "timeout") for row in attempts)}


def _page_quality(db, scope, rows):
    def p75(values):
        ordered = sorted(values)
        return ordered[math.ceil(len(ordered) * .75) - 1] if ordered else None

    shifts = []
    if any(row.operation == "page.cls" for row in rows):
        for raw in db.scalars(select(TelemetryRecord.spans_json).where(*scope, TelemetryRecord.operation == "page.cls")):
            for span in _read_spans(raw):
                attributes = span.get("attributes") if isinstance(span, dict) else None
                value = attributes.get("layout_shift") if isinstance(attributes, dict) else None
                if type(value) in (float, int) and 0 <= value <= 1000:
                    shifts.append(value)
    return {
        "lcp_p75_ms": p75(r.duration_ms for r in rows if r.operation == "page.lcp" and r.outcome == "ok"),
        "inp_p75_ms": p75(r.duration_ms for r in rows if r.operation == "page.inp" and r.outcome == "ok"),
        "cls_p75": p75(shifts),
        "route": _outcomes(rows, {"page.load"}),
        "mic": _outcomes(rows, {"mic.start"}),
    }


def overview(db, **filters):
    from app.services.model_pricing import pricing_summary
    source = filters.get("source", "server")
    scope = conditions(**filters, business_only=True)
    rows = db.execute(select(TelemetryRecord.duration_ms, TelemetryRecord.ttft_ms,
        TelemetryRecord.diagnostic_outcome.label("outcome"), TelemetryRecord.input_tokens, TelemetryRecord.output_tokens,
        TelemetryRecord.started_at, TelemetryRecord.operation, TelemetryRecord.model, TelemetryRecord.http_status).where(*scope)).all()
    completed = [r for r in rows if r.outcome != "cancelled"]
    evaluated = [r for r in completed if r.outcome != "fallback"]
    known = [r for r in rows if r.input_tokens is not None and r.output_tokens is not None]
    buckets = {}
    for row in rows:
        key = row.started_at.replace(minute=0, second=0, microsecond=0).isoformat() + "Z"
        bucket = buckets.setdefault((key, row.operation), [])
        bucket.append(row)
    facet_filters = conditions(hours=filters.get("hours", 24), source=source,
                               traffic=filters.get("traffic", "all"), test_run_id=filters.get("test_run_id"),
                               delivery=filters.get("delivery", "all"))
    facets = {name: list(db.scalars(select(column).where(*facet_filters, column.is_not(None))
                                  .distinct().order_by(column).limit(100)).all())
              for name, column in (("operations", TelemetryRecord.operation), ("models", TelemetryRecord.model), ("releases", TelemetryRecord.release))}
    result = {"source": source, "count": len(rows), "facets": facets,
        "coverage": sample_coverage(
            min((row.started_at for row in rows), default=None),
            max((row.started_at for row in rows), default=None),
        ),
        "pricing": pricing_summary(rows, source=source),
        "success_rate": sum(r.outcome == "ok" for r in evaluated) / len(evaluated) if evaluated else None,
        "errors": sum(r.outcome == "error" for r in rows), "timeouts": sum(r.outcome == "timeout" for r in rows),
        "cancelled": sum(r.outcome == "cancelled" for r in rows),
        "fallbacks": sum(r.outcome == "fallback" for r in rows),
        "latency": percentiles(r.duration_ms for r in completed if r.operation not in ("page.cls", "page.error")),
        "ttft": percentiles(r.ttft_ms for r in rows),
        "ttft_known": sum(r.ttft_ms is not None for r in rows),
        "input_tokens": sum(r.input_tokens for r in known) if known else None,
        "output_tokens": sum(r.output_tokens for r in known) if known else None, "usage_known": len(known),
        "operations": sorted({r.operation for r in rows}),
        "trend": [{"time": time, "operation": op, "count": len(group),
                   "p95": percentiles(r.duration_ms for r in group if r.outcome != "cancelled"
                                      and r.operation not in ("page.cls", "page.error"))["p95"]}
                  for (time, op), group in sorted(buckets.items())]}
    if source == "browser":
        result["asr_replays"] = _asr_replay_summary(db, **filters)
        result["page_quality"] = _page_quality(db, scope, rows)
    else:
        result["rate_limited"] = sum(r.http_status == 429 for r in rows)
        result["review_writes"] = _outcomes(rows, {"POST /api/words/{word_id}/review",
                                                   "PATCH /api/words/retest/{retest_id}/items/{position}"})
        result["database"] = _database_summary(db, scope)
        if filters.get("operation") in (None, "", FEEDBACK_POOL_OPERATION):
            background = conditions(**(filters | {"operation": FEEDBACK_POOL_OPERATION}))
            counts = dict(db.execute(select(TelemetryRecord.outcome, func.count()).where(*background)
                                     .group_by(TelemetryRecord.outcome)).all())
            result["feedback_pool"] = {"count": sum(counts.values()), "errors": counts.get("error", 0),
                                       "timeouts": counts.get("timeout", 0)}
    return result
