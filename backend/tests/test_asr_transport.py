"""ASR transport regressions; provider I/O is the only replaced boundary."""

import asyncio
import json
from types import SimpleNamespace

import pytest

from app.core.observability import TraceContext, span
from app.services import xf_asr


SETTINGS = SimpleNamespace(xf_app_id="test", xf_api_key="test", xf_api_secret="test")


class Socket:
    def __init__(self, *, close_delay=0, respond=True, text="coffee please"):
        self.frames = []
        self.incoming = asyncio.Queue()
        self.close_delay = close_delay
        self.respond = respond
        self.text = text
        self.closed = False

    async def send(self, raw):
        frame = json.loads(raw)
        self.frames.append(frame)
        if frame["data"]["status"] == 2 and self.respond:
            await self.incoming.put(json.dumps({
                "code": 0,
                "data": {"status": 2, "result": {
                    "sn": 0, "ls": True, "ws": [{"cw": [{"w": self.text}]}],
                }},
            }))

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.incoming.get()

    async def close(self):
        await asyncio.sleep(self.close_delay)
        self.closed = True


class Dial:
    """Match websockets.connect's awaitable and context-manager interfaces."""

    def __init__(self, socket, error=None):
        self.socket = socket
        self.error = error

    async def connect(self):
        if self.error is not None:
            raise self.error
        return self.socket

    def __await__(self):
        return self.connect().__await__()

    async def __aenter__(self):
        return await self

    async def __aexit__(self, *_args):
        await self.socket.close()


async def noop(_text):
    pass


def test_final_text_does_not_wait_seconds_for_the_provider_close_handshake(monkeypatch):
    sockets = []

    def connect(_uri, **options):
        socket = Socket(close_delay=options.get("close_timeout", 10))
        sockets.append(socket)
        return Dial(socket)

    monkeypatch.setattr(xf_asr.websockets, "connect", connect)

    async def run():
        stream = xf_asr.XfAsrStream(SETTINGS, noop)
        await stream.open()
        await stream.send(b"\x01\x02" * 640)
        try:
            assert await asyncio.wait_for(stream.finish(), 1) == "coffee please"
            assert sockets[0].closed
        finally:
            await stream.abort()

    asyncio.run(run())


@pytest.mark.parametrize("streaming", [False, True])
def test_a_transient_opening_timeout_is_retried_before_failing_the_turn(monkeypatch, streaming):
    attempts = []
    socket = Socket()

    def connect(_uri, **options):
        attempts.append(options)
        return Dial(socket, TimeoutError() if len(attempts) == 1 else None)

    monkeypatch.setattr(xf_asr.websockets, "connect", connect)

    async def run():
        if streaming:
            stream = xf_asr.XfAsrStream(SETTINGS, noop)
            await stream.open()
            await stream.send(b"\x01\x02" * 1280)
            assert await stream.finish() == "coffee please"
        else:
            assert await xf_asr.XfAsrClient(SETTINGS).transcribe(b"\x01\x02" * 1280) == "coffee please"
        assert len(attempts) == 2
        assert all(0 < options["open_timeout"] < 5 for options in attempts)

    asyncio.run(run())


@pytest.mark.parametrize("byte_count", [320, 1280, 2560, 2900])
def test_buffered_audio_always_ends_once_even_for_a_single_short_frame(monkeypatch, byte_count):
    socket = Socket()
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        result = await asyncio.wait_for(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(byte_count)), 0.5)
        assert result == "coffee please"
        statuses = [f["data"]["status"] for f in socket.frames]
        assert statuses[0] == 0
        assert statuses[-1] == 2
        assert statuses.count(2) == 1

    asyncio.run(run())


@pytest.mark.parametrize("language,expected_dwa", [("en_us", None), ("zh_cn", "wpgs")])
def test_stream_only_enables_dynamic_correction_for_supported_chinese(monkeypatch, language, expected_dwa):
    socket = Socket()
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        stream = xf_asr.XfAsrStream(SETTINGS, noop, language=language)
        await stream.open()
        await stream.send(bytes(1280))
        assert socket.frames[0]["business"].get("dwa") == expected_dwa
        await stream.finish()

    asyncio.run(run())


def test_transcription_cannot_hang_forever_when_the_provider_never_finishes(monkeypatch):
    socket = Socket(respond=False)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))
    monkeypatch.setattr(xf_asr, "_TRANSCRIBE_TIMEOUT", 0.03, raising=False)

    async def run():
        with pytest.raises(xf_asr.XfAsrError):
            await asyncio.wait_for(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(2560)), 0.3)
        assert socket.closed

    asyncio.run(run())


def test_empty_final_frame_keeps_the_previously_recognised_text(monkeypatch):
    socket = Socket(respond=False)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        stream = xf_asr.XfAsrStream(SETTINGS, noop)
        await stream.open()
        await stream.send(bytes(1280))
        for payload in [
            {"code": 0, "data": {"status": 1, "result": {"sn": 1, "ws": [{"cw": [{"w": "coffee please"}]}]}}},
            {"code": 0, "data": {"status": 2}},
        ]:
            await socket.incoming.put(json.dumps(payload))
        assert await stream.finish() == "coffee please"

    asyncio.run(run())


def test_cancelling_an_open_does_not_start_a_retry(monkeypatch):
    attempts = []

    def connect(_uri, **_options):
        attempts.append(True)
        return Dial(Socket(), asyncio.CancelledError())

    monkeypatch.setattr(xf_asr.websockets, "connect", connect)

    async def run():
        with pytest.raises(asyncio.CancelledError):
            await xf_asr.XfAsrStream(SETTINGS, noop).open()
        assert len(attempts) == 1

    asyncio.run(run())


def test_exhausted_opening_retries_stop_without_submitting_audio(monkeypatch):
    attempts = []
    socket = Socket()

    def connect(_uri, **_options):
        attempts.append(True)
        return Dial(socket, TimeoutError())

    monkeypatch.setattr(xf_asr.websockets, "connect", connect)

    async def run():
        with pytest.raises(xf_asr.XfAsrError):
            await asyncio.wait_for(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(1280)), 0.3)
        assert len(attempts) == 2
        assert socket.frames == []

    asyncio.run(run())


def test_provider_rejection_is_not_retried_as_a_transient_dial_failure(monkeypatch):
    attempts = []
    socket = Socket(respond=False)

    def connect(_uri, **_options):
        attempts.append(True)
        return Dial(socket)

    monkeypatch.setattr(xf_asr.websockets, "connect", connect)

    async def run():
        await socket.incoming.put(json.dumps({"code": 10005, "message": "authorization rejected"}))
        with pytest.raises(xf_asr.XfAsrError, match="10005"):
            await xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(1280))
        assert len(attempts) == 1
        assert socket.closed

    asyncio.run(run())


def test_provider_error_stage_is_not_always_finalize():
    class OneMessage:
        def __init__(self, payload):
            self.payload = payload
        def __aiter__(self):
            return self
        async def __anext__(self):
            if self.payload is None:
                raise StopAsyncIteration
            payload, self.payload = self.payload, None
            return payload

    client = xf_asr.XfAsrClient(SETTINGS)
    async def run(phase):
        with TraceContext("POST /api/asr") as trace:
            with span("asr.transcribe"):
                with pytest.raises(xf_asr.XfAsrError):
                    await client._recv(OneMessage(json.dumps({"code": 10005, "message": "rejected"})), [], started=0, phase=phase)
        attrs = next(span["attributes"] for span in json.loads(trace.record()["spans_json"]) if span["name"] == "asr.transcribe")
        return attrs

    stream_attrs = asyncio.run(run({"final": False}))
    final_attrs = asyncio.run(run({"final": True}))
    assert stream_attrs["provider_code"] == "10005"
    assert stream_attrs["failure_stage"] == "provider_stream"
    assert final_attrs["failure_stage"] == "provider_finalize"


@pytest.mark.parametrize("terminal", ["after_end", "early", "missing"])
def test_empty_recognition_distinguishes_an_empty_final_from_socket_eof(monkeypatch, terminal):
    class EmptySocket(Socket):
        async def __anext__(self):
            msg = await self.incoming.get()
            if msg is None:
                raise StopAsyncIteration
            return json.dumps(msg)

        async def send(self, raw):
            status = json.loads(raw)["data"]["status"]
            if status == 0:
                await self.incoming.put({"code": 0, "data": {"status": 1, "result": {"ws": []}}})
            if status == (0 if terminal == "early" else 2):
                await self.incoming.put(None if terminal == "missing" else {
                    "code": 0, "message": "private provider text",
                    "data": {"status": 2, "result": {"ws": [{"cw": [{"w": " "}]}]}}})

    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(EmptySocket()))

    async def run():
        with TraceContext("POST /api/asr") as trace:
            assert await xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(2560)) == ""
        raw = trace.record()["spans_json"]
        assert "private provider text" not in raw
        attrs = next(s["attributes"] for s in json.loads(raw) if s["name"] == "asr.transcribe")
        assert attrs["result_class"] == "empty" and attrs["provider_final"] == terminal
        assert attrs["provider_messages"] == (1 if terminal == "missing" else 2)
        assert attrs["word_candidates"] == (0 if terminal == "missing" else 1)
        assert attrs["sent_bytes_at_end"] == (1280 if terminal == "early" else 2560)

    asyncio.run(run())


@pytest.mark.parametrize("terminal", ["after_end", "early", "missing"])
def test_relay_observes_provider_end_at_receipt_even_before_browser_stop(monkeypatch, terminal):
    class RelaySocket(Socket):
        async def __anext__(self):
            message = await self.incoming.get()
            if message is None:
                raise StopAsyncIteration
            return message

    socket = RelaySocket(text="", respond=terminal == "after_end")
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        with TraceContext("WS /api/asr/stream") as trace:
            stream = xf_asr.XfAsrStream(SETTINGS, noop)
            await stream.open()
            await stream.send(bytes(1280))
            if terminal != "after_end":
                await socket.incoming.put(None if terminal == "missing" else json.dumps({"code": 0, "data": {"status": 2}}))
                await asyncio.wait_for(stream._done.wait(), 1)
            assert await stream.finish() == ""
        attrs = next(s["attributes"] for s in json.loads(trace.record()["spans_json"]) if s["name"] == "asr.finalize")
        assert attrs["provider_final"] == terminal and attrs["result_class"] == "empty"
        assert attrs["sent_bytes_at_end"] == 1280
        assert attrs["provider_messages"] == (0 if terminal == "missing" else 1)
        assert attrs["word_candidates"] == (1 if terminal == "after_end" else 0)

    asyncio.run(run())


def test_early_relay_final_is_still_visible_if_the_next_send_fails(monkeypatch):
    class ClosedAfterFinal(Socket):
        async def send(self, raw):
            if self.frames:
                raise ConnectionError("closed")
            await super().send(raw)
            await self.incoming.put(json.dumps({"code": 0, "data": {"status": 2}}))

    socket = ClosedAfterFinal()
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        with TraceContext("WS /api/asr/stream") as trace, span("asr.relay"):
            stream = xf_asr.XfAsrStream(SETTINGS, noop)
            await stream.open()
            await stream.send(bytes(1280))
            await asyncio.wait_for(stream._done.wait(), 1)
            with pytest.raises(xf_asr.XfAsrError, match="closed"):
                await stream.send(bytes(1280))
            await stream.abort()
        attrs = next(s["attributes"] for s in json.loads(trace.record()["spans_json"]) if s["name"] == "asr.relay")
        assert attrs["provider_final"] == "early" and attrs["sent_bytes_at_end"] == 1280
        assert attrs["provider_messages"] == 1 and attrs["result_class"] == "empty"

    asyncio.run(run())


def test_buffered_final_wait_has_its_own_short_deadline(monkeypatch):
    socket = Socket(respond=False)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))
    monkeypatch.setattr(xf_asr, "_FINAL_TIMEOUT", 0.02)
    monkeypatch.setattr(xf_asr, "_TRANSCRIBE_TIMEOUT", 1.0)

    async def run():
        with pytest.raises(xf_asr.XfAsrError, match="超时"):
            await asyncio.wait_for(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(1280)), 0.3)
        assert socket.closed

    asyncio.run(run())


def test_relay_final_deadline_is_a_timeout_in_the_trace(monkeypatch):
    socket = Socket(respond=False)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))
    monkeypatch.setattr(xf_asr, "_FINAL_TIMEOUT", 0.02)

    async def run():
        stream = xf_asr.XfAsrStream(SETTINGS, lambda _text: None)
        trace = TraceContext("WS /api/asr/stream")
        with pytest.raises(xf_asr.XfAsrError), trace:
            await stream.open()
            await stream.send(bytes(1280))
            await stream.finish()
        record = trace.record()
        final = next(span for span in json.loads(record["spans_json"]) if span["name"] == "asr.finalize")
        assert record["outcome"] == final["outcome"] == "timeout"
        assert record["error_cause_type"] == "TimeoutError"
        assert socket.closed

    asyncio.run(run())


def test_provider_error_during_upload_cancels_sender_and_closes_socket(monkeypatch):
    class BlockingSocket(Socket):
        def __init__(self):
            super().__init__(respond=False)
            self.send_started = asyncio.Event()
            self.send_cancelled = asyncio.Event()

        async def send(self, raw):
            self.send_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.send_cancelled.set()
                raise

    socket = BlockingSocket()
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        await socket.incoming.put(json.dumps({"code": 10005, "message": "rejected"}))
        with pytest.raises(xf_asr.XfAsrError, match="10005"):
            await asyncio.wait_for(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(1280)), 0.3)
        assert socket.send_started.is_set()
        assert socket.send_cancelled.is_set()
        assert socket.closed

    asyncio.run(run())


def test_cancelling_buffered_transcribe_cancels_io_and_closes_socket(monkeypatch):
    socket = Socket(respond=False)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        task = asyncio.create_task(xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(2560)))
        await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert socket.closed

    asyncio.run(run())


@pytest.mark.parametrize("text,result_class", [("coffee please", "nonempty"), ("", "empty")])
def test_buffered_observability_marks_result_without_recording_text(monkeypatch, text, result_class):
    socket = Socket(text=text)
    monkeypatch.setattr(xf_asr.websockets, "connect", lambda *_args, **_kwargs: Dial(socket))

    async def run():
        with TraceContext("POST /api/asr") as trace:
            assert await xf_asr.XfAsrClient(SETTINGS).transcribe(bytes(1280)) == text
        return trace.record()

    record = asyncio.run(run())
    spans = json.loads(record["spans_json"])
    transcribe = next(span for span in spans if span["name"] == "asr.transcribe")
    upload = next(span for span in spans if span["name"] == "asr.upload")
    assert transcribe["attributes"]["result_class"] == result_class
    assert transcribe["attributes"]["ttft_ms"] >= 0
    assert upload["attributes"]["audio_bytes"] == 1280
    assert "coffee please" not in record["spans_json"]
