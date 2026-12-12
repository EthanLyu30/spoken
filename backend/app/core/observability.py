"""Monotonic, task-local spans. Never collect request/response content."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from functools import wraps
import os
import json
import secrets
import re
from time import perf_counter
from threading import Lock
from starlette.requests import ClientDisconnect
from starlette.datastructures import Headers

from app.core.config import get_settings
from app.core.performance import numeric, server_timing, elapsed
from app.services.monitoring import GUEST_REQUEST_OPERATIONS, guest_request_subject

def current_release() -> str:
    """The commit actually running in this process, never a telemetry guess."""
    return (os.environ.get("RENDER_GIT_COMMIT") or os.environ.get("GIT_COMMIT") or "unknown")[:80]


_current: ContextVar[TraceContext | None] = ContextVar("spoken_trace", default=None)
_parent: ContextVar[str | None] = ContextVar("spoken_span", default=None)
_span_data: ContextVar[dict | None] = ContextVar("spoken_span_data", default=None)
_ATTRS = {"provider", "model", "attempt", "cache_hit", "input_tokens", "output_tokens",
          "input_chars", "output_chars", "audio_bytes", "engine", "transport",
          "error_type", "ttft_ms", "scoring_version", "answer_count", "provider_status",
          "prompt_cache_hit_tokens", "prompt_cache_miss_tokens", "result_class", "entry",
          "provider_code", "failure_stage", "test_run_id",
          "provider_final", "provider_messages", "word_candidates", "sent_bytes_at_end"}


def _attributes(values):
    return {k: (v[:100] if isinstance(v, str) else v) for k, v in values.items()
            if k in _ATTRS and (isinstance(v, (str, bool, int)) or
                               isinstance(v, float) and 0 <= v <= 1e12)}


def _outcome(exc):
    if isinstance(exc, (asyncio.CancelledError, GeneratorExit, ClientDisconnect)):
        return "cancelled"
    if "timeout" in type(exc).__name__.lower() or "timeout" in type(exc.__cause__).__name__.lower():
        return "timeout"
    return "error"


class TraceContext:
    def __init__(self, operation: str, *, source="server", interaction_id=None, test_run_id=None):
        self.trace_id = secrets.token_hex(16)
        self.operation = operation
        self.source = source
        self.interaction_id = interaction_id
        self.test_run_id = test_run_id
        self.started_at = datetime.now(timezone.utc).replace(tzinfo=None)
        self.start = perf_counter()
        self.duration_ms = None
        self.end_at = None
        self.outcome = "ok"
        self.http_status = None
        self.error_type = None
        self.error_cause_type = None
        self.spans = []
        self.active_spans = {}
        self.performance = {}
        self.performance_lock = Lock()

    def __enter__(self):
        self._token = _current.set(self)
        self._parent_token = _parent.set(None)
        return self

    def __exit__(self, kind, exc, tb):
        if exc is not None:
            self.outcome = _outcome(exc)
            self.capture_error(exc)
        self.duration_ms = max(0, ((self.end_at if self.end_at is not None else perf_counter()) - self.start) * 1000)
        _parent.reset(self._parent_token)
        _current.reset(self._token)

    def capture_error(self, exc):
        # Class names only: exception strings may contain SQL, answers or keys.
        self.error_type = type(exc).__name__[:100]
        cause = exc.__cause__
        self.error_cause_type = type(cause).__name__[:100] if cause is not None else None

    def classify(self, error_type, cause_type=None):
        if self.error_type is None:
            self.error_type = str(error_type)[:100]
            self.error_cause_type = str(cause_type)[:100] if cause_type else None

    def record(self):
        elapsed = self.duration_ms if self.duration_ms is not None else (perf_counter()-self.start)*1000
        snapshots = []
        for node in self.spans:
            active = self.active_spans.get(node["id"])
            snapshot = {**node, "attributes": _attributes(active if active is not None else node["attributes"])}
            if active is not None:
                # ASGI 2.4 can leave the body iterator paused at disconnect.
                # Freeze a truthful view now, independent of later aclose()/GC.
                snapshot["duration_ms"] = max(0, elapsed - node["offset_ms"])
                snapshot["outcome"] = self.outcome if self.outcome != "ok" else "incomplete"
            snapshots.append(snapshot)
        with self.performance_lock:
            measurements = numeric(self.performance)
        if measurements:
            snapshots.append({"id": "performance", "parent_id": None, "name": "performance",
                              "offset_ms": 0, "duration_ms": elapsed, "outcome": self.outcome,
                              "attributes": measurements})
        models = [s["attributes"] for s in snapshots if s["name"].startswith("deepseek.")]
        complete = bool(models) and all(type(m.get("input_tokens")) is int and type(m.get("output_tokens")) is int for m in models)
        first = [m["ttft_ms"] for m in models if isinstance(m.get("ttft_ms"), (float, int))]
        return {"trace_id": self.trace_id, "interaction_id": self.interaction_id, "test_run_id": self.test_run_id, "started_at": self.started_at,
                "operation": self.operation[:120], "source": self.source,
                "outcome": self.outcome, "http_status": self.http_status,
                "error_type": self.error_type, "error_cause_type": self.error_cause_type,
                "duration_ms": elapsed,
                "ttft_ms": min(first) if first else None,
                "input_tokens": sum(m["input_tokens"] for m in models) if complete else None,
                "output_tokens": sum(m["output_tokens"] for m in models) if complete else None,
                "model": models[0].get("model") if models else None,
                "release": current_release(),
                "spans_json": json.dumps(snapshots, ensure_ascii=True)}


@contextmanager
def span(name: str, **attributes):
    trace = _current.get()
    data = _attributes(attributes)
    if trace is None or len(trace.spans) >= 64:
        token = _span_data.set(data)
        try:
            yield data
        finally:
            _span_data.reset(token)
        return
    start = perf_counter()
    node = {"id": secrets.token_hex(8), "parent_id": _parent.get(), "name": name[:100],
            "offset_ms": max(0, (start-trace.start)*1000), "duration_ms": 0, "outcome": "ok", "attributes": {}}
    # Reserve before awaiting, so concurrent/long-lived children respect the cap.
    trace.spans.append(node)
    trace.active_spans[node["id"]] = data
    token = _parent.set(node["id"])
    data_token = _span_data.set(data)
    try:
        yield data
    except BaseException as exc:
        node["outcome"] = _outcome(exc)
        data["error_type"] = type(exc).__name__[:100]
        raise
    finally:
        node["duration_ms"] = max(0, (perf_counter()-start)*1000)
        node["attributes"] = _attributes(data)
        trace.active_spans.pop(node["id"], None)
        _parent.reset(token)
        _span_data.reset(data_token)


def trace_attribute(key, value):
    data = _span_data.get()
    if data is not None and key in _ATTRS:
        data.update(_attributes({key: value}))


def trace_error(kind="error"):
    trace = _current.get()
    if isinstance(kind, BaseException):
        if trace:
            trace.capture_error(kind)
        kind = _outcome(kind)
    if trace and kind in {"error", "timeout", "cancelled"}:
        trace.outcome = kind


def trace_classify(error_type: str, cause_type: str | None = None):
    trace = _current.get()
    if trace is not None:
        trace.classify(error_type, cause_type)


def traced(name: str, **attributes):
    def decorate(fn):
        @wraps(fn)
        async def wrapped(*args, **kwargs):
            with span(name, **attributes):
                return await fn(*args, **kwargs)
        return wrapped
    return decorate


def traced_stream(name: str, **attributes):
    """Do not hold ContextVar tokens across yields: TTS changes ASGI tasks."""
    def decorate(fn):
        @wraps(fn)
        async def wrapped(*args, **kwargs):
            trace = _current.get()
            iterator = fn(*args, **kwargs)
            if trace is None or len(trace.spans) >= 64:
                try:
                    async for item in iterator:
                        yield item
                finally:
                    await iterator.aclose()
                return
            start = perf_counter()
            data = _attributes(attributes)
            node = {"id": secrets.token_hex(8), "parent_id": _parent.get(), "name": name,
                    "offset_ms": max(0, (start-trace.start)*1000), "duration_ms": 0,
                    "outcome": "ok", "attributes": {}}
            trace.spans.append(node)
            trace.active_spans[node["id"]] = data
            first = True
            try:
                while True:
                    parent_token = _parent.set(node["id"])
                    data_token = _span_data.set(data)
                    try:
                        item = await anext(iterator)
                    except StopAsyncIteration:
                        break
                    finally:
                        _parent.reset(parent_token)
                        _span_data.reset(data_token)
                    if first:
                        data["ttft_ms"] = max(0, (perf_counter()-start)*1000)
                        first = False
                    yield item
            except BaseException as exc:
                node["outcome"] = _outcome(exc)
                data["error_type"] = type(exc).__name__
                raise
            finally:
                try:
                    await iterator.aclose()
                finally:
                    node["duration_ms"] = max(0, (perf_counter()-start)*1000)
                    node["attributes"] = _attributes(data)
                    trace.active_spans.pop(node["id"], None)
        return wrapped
    return decorate


def _request_template(request) -> str:
    for route in request.app.routes:
        # FastAPI may retain an included router with its prefix instead of
        # copying each operation onto the parent router.
        contexts = getattr(route, "effective_route_contexts", None)
        for endpoint in contexts() if contexts else (route,):
            pattern = getattr(endpoint, "path_regex", None)
            if (request.method in (getattr(endpoint, "methods", None) or ())
                    and pattern is not None and pattern.fullmatch(request.url.path)):
                return endpoint.path
    return "/api/limited"


def record_rate_limit(request) -> str | None:
    """The early 429 runs before routing. Only report a registered template."""
    sink = getattr(request.app.state, "telemetry_sink", None)
    if not sink or not get_settings().telemetry_enabled or request.url.path.startswith("/api/auth/"):
        return None
    template = _request_template(request)
    test_run = request.headers.get("X-Test-Run-Id", "")
    interaction = request.headers.get("X-Interaction-Id", "")
    trace = TraceContext(f"{request.method} {template}",
                         test_run_id=test_run if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", test_run) else None,
                         interaction_id=interaction if re.fullmatch(r"[a-f0-9]{32}", interaction) else None)
    trace.classify("RateLimited")
    trace.http_status = 429
    trace.outcome = "error"
    sink.submit(trace.record())
    return trace.trace_id


class TelemetryMiddleware:
    """Pure ASGI pass-through: timings include the final streaming body."""
    def __init__(self, app):
        self.app = app

    async def _assessment_socket(self, scope, receive, send):
        trace = TraceContext(operation="WS /api/pronunciation/stream")
        disconnected = False

        async def observe_receive():
            nonlocal disconnected
            message = await receive()
            if message["type"] == "websocket.disconnect":
                disconnected = True
            return message

        try:
            with trace:
                await self.app(scope, observe_receive, send)
                if disconnected and trace.outcome == "ok":
                    trace.outcome = "cancelled"
        finally:
            sink = getattr(scope["app"].state, "telemetry_sink", None)
            if sink:
                sink.submit(trace.record())

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if (scope["type"] == "websocket" and path == "/api/pronunciation/stream"
                and get_settings().telemetry_enabled):
            return await self._assessment_socket(scope, receive, send)
        if (scope["type"] != "http" or not path.startswith("/api/") or
                path.startswith(("/api/admin", "/api/telemetry", "/api/auth", "/api/health", "/api/ready")) or
                scope.get("method") == "OPTIONS" or not get_settings().telemetry_enabled):
            return await self.app(scope, receive, send)
        interaction = next((value for key, value in scope.get("headers", []) if key.lower() == b"x-interaction-id"), b"")
        interaction_id = interaction.decode("ascii") if re.fullmatch(b"[a-f0-9]{32}", interaction) else None
        test_run = next((value for key, value in scope.get("headers", []) if key.lower() == b"x-test-run-id"), b"")
        test_run_id = test_run.decode("ascii") if re.fullmatch(rb"[A-Za-z0-9._-]{1,64}", test_run) else None
        trace = TraceContext(operation="unmatched", interaction_id=interaction_id, test_run_id=test_run_id)
        disconnected = False
        transport_failed = False
        response_complete = False

        async def observe_receive():
            nonlocal disconnected
            message = await receive()
            if message["type"] == "http.disconnect":
                disconnected = True
            return message

        async def observe(message):
            nonlocal transport_failed, response_complete
            if message["type"] == "http.response.start":
                trace.http_status = message["status"]
                elapsed("response_ready", trace.start)
                # Snapshot only work completed before response start. Final streaming
                # totals are retained in the trace after the body finishes.
                message = {**message, "headers": [*message.get("headers", []),
                           (b"x-trace-id", trace.trace_id.encode()),
                           (b"server-timing", server_timing(trace).encode("ascii"))]}
            try:
                await send(message)
            except OSError:
                transport_failed = True
                raise
            if message["type"] == "http.response.body" and not message.get("more_body", False):
                response_complete = True
                trace.end_at = perf_counter()

        try:
            with trace:
                await self.app(scope, observe_receive, observe)
                if trace.http_status and trace.http_status >= 400 and trace.outcome == "ok":
                    trace.outcome = "timeout" if any(s["outcome"] == "timeout" for s in trace.spans) else "error"
        finally:
            if transport_failed or (disconnected and not response_complete and trace.outcome == "ok"):
                trace.outcome = "cancelled"
            route = scope.get("route")
            canonical = getattr(route, "path", "/api/unmatched")
            if not canonical.startswith("/api/"):
                canonical = "/api" + canonical
            trace.operation = f'{scope.get("method", "GET")} {canonical}'
            sink = getattr(scope["app"].state, "telemetry_sink", None)
            if sink:
                record = trace.record()
                if trace.operation in GUEST_REQUEST_OPERATIONS and not test_run_id:
                    record["guest_subject_hash"] = guest_request_subject(Headers(scope=scope))
                sink.submit(record)
