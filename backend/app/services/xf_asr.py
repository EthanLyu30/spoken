"""科大讯飞 语音听写 (IAT / ASR) over WebSocket.

Takes a buffer of 16 kHz / 16-bit / mono PCM, streams it to iFlytek in 40 ms
frames and assembles the recognised transcript.
"""

from __future__ import annotations

import asyncio
import base64
import json
from time import perf_counter
from typing import Awaitable, Callable

import websockets

from app.core.config import Settings, get_settings
from app.core.observability import span, trace_attribute, traced
from app.services.xf_auth import build_auth_url

_HOST = "iat-api.xfyun.cn"
_PATH = "/v2/iat"
_FRAME = 1280  # 40 ms of 16 kHz / 16-bit mono audio
# The audio is already fully recorded by the time we get here, so there's no
# need to replay it to iFlytek at 1x real-time (a 6 s clip -> 6 s of latency).
# iFlytek tolerates faster-than-real-time upload for buffered audio; a small gap
# still avoids overrunning the server. This cuts post-utterance ASR lag ~4x.
_SEND_INTERVAL = 0.01  # 10 ms between 40 ms frames (was 40 ms)
_OPEN_TIMEOUT = 2.0
_CLOSE_TIMEOUT = 0.25
_FINAL_TIMEOUT = 3.0  # leave room for the browser's 8 s final deadline
_TRANSCRIBE_TIMEOUT = 30.0


class XfAsrError(RuntimeError):
    """Raised when an iFlytek ASR request cannot be completed."""


async def _connect(settings: Settings):
    """Retry a transient dial failure once; never retry a submitted utterance."""
    for attempt in range(2):
        url = build_auth_url(_HOST, _PATH, settings.xf_api_key, settings.xf_api_secret)
        try:
            with span("asr.connect", provider="xfyun", attempt=attempt + 1):
                return await websockets.connect(
                    url, max_size=None, open_timeout=_OPEN_TIMEOUT,
                    close_timeout=_CLOSE_TIMEOUT,
                )
        except (TimeoutError, OSError) as exc:
            if attempt == 1:
                raise XfAsrError("语音识别连接暂时不稳定，请重试。") from exc


class XfAsrClient:
    def __init__(self, settings: Settings | None = None) -> None:
        self._s = settings or get_settings()

    @traced("asr.transcribe", provider="xfyun")
    async def transcribe(self, pcm: bytes, *, language: str = "en_us") -> str:
        s = self._s
        if not (s.xf_app_id and s.xf_api_key and s.xf_api_secret):
            raise XfAsrError("iFlytek credentials are not configured")
        if not pcm:
            raise XfAsrError("no audio to transcribe")

        transcript: list[str] = []
        ws = None
        tasks: list[asyncio.Task] = []
        started = perf_counter()
        try:
            async with asyncio.timeout(_TRANSCRIBE_TIMEOUT):
                ws = await _connect(s)
                phase = {"final": False, "sent_bytes": 0}
                sender = asyncio.create_task(self._send(ws, pcm, language, phase=phase))
                receiver = asyncio.create_task(self._recv(ws, transcript, started=started, phase=phase))
                tasks = [sender, receiver]
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                if receiver in done:
                    receiver.result()  # Surface provider errors before upload finishes.
                await sender
                with span("asr.final", provider="xfyun"):
                    await asyncio.wait_for(asyncio.shield(receiver), _FINAL_TIMEOUT)
        except XfAsrError:
            raise
        except TimeoutError as exc:
            raise XfAsrError("语音识别等待超时，请重试。") from exc
        except Exception as exc:  # network / protocol
            raise XfAsrError(f"iFlytek ASR request failed: {exc}") from exc
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            if ws is not None:
                try:
                    await ws.close()
                except Exception:
                    pass  # a failed close must not discard a completed transcript

        text = "".join(transcript).strip()
        trace_attribute("result_class", "nonempty" if text else "empty")
        return text

    @traced("asr.upload", provider="xfyun")
    async def _send(self, ws, pcm: bytes, language: str, phase: dict | None = None) -> None:
        total = len(pcm)
        trace_attribute("audio_bytes", total)
        first = True
        for i in range(0, total, _FRAME):
            chunk = pcm[i : i + _FRAME]
            status = 0 if first else 1
            frame: dict = {
                "data": {
                    "status": status,
                    "format": "audio/L16;rate=16000",
                    "encoding": "raw",
                    "audio": base64.b64encode(chunk).decode(),
                }
            }
            if first:
                frame["common"] = {"app_id": self._s.xf_app_id}
                frame["business"] = {
                    "language": language,
                    "domain": "iat",
                    "accent": "mandarin",
                    "vad_eos": 10000,
                }
                first = False
            await ws.send(json.dumps(frame))
            if phase is not None:
                phase["sent_bytes"] = i + len(chunk)
            await asyncio.sleep(_SEND_INTERVAL)  # pace uploads without 1x replay
        # One explicit end marker also covers a single sub-40 ms audio frame.
        if phase is not None:
            phase["final"] = True
        await ws.send(json.dumps({"data": {"status": 2, "audio": ""}}))

    async def _recv(self, ws, out: list[str], *, started: float, phase: dict | None = None) -> None:
        first_result = True
        messages = candidates = 0
        terminal = "missing"
        async for message in ws:
            messages += 1
            resp = json.loads(message)
            if resp.get("code") != 0:
                trace_attribute("provider_code", str(resp.get("code")))
                trace_attribute("failure_stage", "provider_finalize" if phase and phase.get("final") else "provider_stream")
                raise XfAsrError(
                    f"iFlytek ASR error {resp.get('code')}: {resp.get('message')}"
                )
            data = resp.get("data") or {}
            result = data.get("result") or {}
            if result and first_result:
                trace_attribute("ttft_ms", max(0, (perf_counter() - started) * 1000))
                first_result = False
            for seg in result.get("ws", []):
                for cand in seg.get("cw", []):
                    candidates += 1
                    out.append(cand.get("w", ""))
            if data.get("status") == 2:
                terminal = "after_end" if phase and phase.get("final") else "early"
                break
        # Snapshot before waiting for the sender. A clean socket close alone
        # does not establish that the provider returned an empty final.
        trace_attribute("provider_final", terminal)
        trace_attribute("provider_messages", messages)
        trace_attribute("word_candidates", candidates)
        if phase is not None:
            trace_attribute("sent_bytes_at_end", phase.get("sent_bytes", 0))


PartialCallback = Callable[[str], Awaitable[None]]


class XfAsrStream:
    """A single iFlytek IAT session that yields the transcript *as it arrives*.

    Unlike :class:`XfAsrClient` (which buffers a whole clip then transcribes),
    this drives one live utterance: audio is forwarded to iFlytek as it's
    captured and the growing transcript is pushed back through ``on_partial``
    so the UI can show live captions. The caller streams audio with
    :meth:`send`, then calls :meth:`finish` once the utterance ends (the front
    end's VAD decides when) to flush iFlytek and get the final text.

    One instance handles exactly one utterance; create a fresh one per turn.
    """

    def __init__(
        self,
        settings: Settings,
        on_partial: PartialCallback,
        *,
        language: str = "en_us",
    ) -> None:
        self._s = settings
        self._on_partial = on_partial
        self._language = language
        self._ws = None
        self._first = True
        self._pending_pcm = bytearray()
        # Transcript assembled from "wpgs" dynamic-correction results: each
        # iFlytek result carries a segment number (sn) and may *replace* an
        # earlier range (pgs="rpl") rather than only append (pgs="apd"), so we
        # key segments by sn and re-join in order instead of appending blindly.
        self._segments: dict[int, str] = {}
        self._auto_sn = 0  # fallback ordering when a result omits sn
        self._last_text = ""
        self._recv_task: asyncio.Task | None = None
        self._done = asyncio.Event()
        self._error: XfAsrError | None = None
        self._provider_code: str | None = None
        self._failure_stage: str | None = None
        self._finalizing = False
        self._sent_bytes = 0
        self._sent_at_end: int | None = None
        self._provider_final = "missing"
        self._provider_messages = 0
        self._word_candidates = 0
        self._closed = False

    @traced("asr.open", provider="xfyun")
    async def open(self) -> None:
        s = self._s
        if not (s.xf_app_id and s.xf_api_key and s.xf_api_secret):
            raise XfAsrError("iFlytek credentials are not configured")
        try:
            self._ws = await _connect(s)
        except XfAsrError:
            raise
        except Exception as exc:  # network / handshake
            raise XfAsrError(f"iFlytek ASR connect failed: {exc}") from exc
        self._recv_task = asyncio.create_task(self._stream_recv())

    async def send(self, pcm: bytes) -> None:
        """Forward a chunk of 16 kHz/16-bit mono PCM, split into 40 ms frames."""
        if self._error:
            raise self._error
        if self._ws is None:
            raise XfAsrError("stream not open")
        self._pending_pcm.extend(pcm)
        while len(self._pending_pcm) >= _FRAME:
            chunk = bytes(self._pending_pcm[:_FRAME])
            del self._pending_pcm[:_FRAME]
            frame: dict = {
                "data": {
                    "status": 0 if self._first else 1,
                    "format": "audio/L16;rate=16000",
                    "encoding": "raw",
                    "audio": base64.b64encode(chunk).decode(),
                }
            }
            if self._first:
                frame["common"] = {"app_id": self._s.xf_app_id}
                frame["business"] = {
                    "language": self._language,
                    "domain": "iat",
                    "accent": "mandarin",
                    "vad_eos": 10000,  # we end the turn ourselves via finish()
                }
                if self._language == "zh_cn":
                    frame["business"]["dwa"] = "wpgs"
                self._first = False
            try:
                await self._ws.send(json.dumps(frame))
                self._sent_bytes += len(chunk)
            except Exception as exc:
                if self._sent_at_end is not None:
                    # A provider can finish and close before the next chunk.
                    # The relay will exit here without calling finish().
                    self._trace_receipt()
                if self._error:
                    raise self._error from exc
                raise XfAsrError("iFlytek ASR connection closed") from exc

    @traced("asr.finalize", provider="xfyun")
    async def finish(self) -> str:
        """Signal end-of-utterance, wait for the final result, return it."""
        if self._ws is None:
            return ""
        try:
            if self._pending_pcm:
                await self.send(bytes(_FRAME - len(self._pending_pcm)))
            self._finalizing = True
            await self._ws.send(json.dumps({"data": {"status": 2, "audio": ""}}))
        except Exception:
            pass  # connection may already be closing; still drain what we have
        deadline = None
        try:
            await asyncio.wait_for(self._done.wait(), timeout=_FINAL_TIMEOUT)
        except TimeoutError as exc:
            deadline = exc
        await self._close()
        if self._error:
            raise self._error
        if deadline is not None:
            raise XfAsrError("语音识别等待超时，请重试。") from deadline
        return self._trace_receipt()

    def _trace_receipt(self) -> str:
        # The receiver inherited the finished open span. Record its observations
        # on the caller's active relay or finalize span instead.
        text = self._current_text()
        trace_attribute("result_class", "nonempty" if text else "empty")
        trace_attribute("provider_final", self._provider_final)
        trace_attribute("provider_messages", self._provider_messages)
        trace_attribute("word_candidates", self._word_candidates)
        trace_attribute("audio_bytes", self._sent_bytes)
        if self._sent_at_end is not None:
            trace_attribute("sent_bytes_at_end", self._sent_at_end)
        return text

    async def abort(self) -> None:
        """Tear down without waiting for a final result (call cancelled)."""
        await self._close()

    def _current_text(self) -> str:
        return "".join(self._segments[k] for k in sorted(self._segments)).strip()

    def _apply(self, result: dict) -> None:
        """Merge one IAT result, honouring wpgs append/replace semantics."""
        words = "".join(
            cand.get("w", "")
            for seg in result.get("ws", [])
            for cand in seg.get("cw", [])
        )
        sn = result.get("sn")
        if sn is None:
            self._auto_sn += 1
            sn = self._auto_sn
        if result.get("pgs") == "rpl":
            # This result supersedes segments sn in rg[0]..rg[1].
            rg = result.get("rg") or [sn, sn]
            for k in [k for k in self._segments if rg[0] <= k <= rg[1]]:
                del self._segments[k]
        self._segments[sn] = words

    async def _stream_recv(self) -> None:
        try:
            async for message in self._ws:  # type: ignore[union-attr]
                self._provider_messages += 1
                resp = json.loads(message)
                if resp.get("code") != 0:
                    self._provider_code = str(resp.get("code"))
                    self._failure_stage = "provider_finalize" if self._finalizing else "provider_stream"
                    trace_attribute("provider_code", self._provider_code)
                    trace_attribute("failure_stage", self._failure_stage)
                    self._error = XfAsrError(
                        f"iFlytek ASR error {resp.get('code')}: {resp.get('message')}"
                    )
                    break
                data = resp.get("data") or {}
                result = data.get("result")
                final = data.get("status") == 2
                if final:
                    self._provider_final = "after_end" if self._finalizing else "early"
                    self._sent_at_end = self._sent_bytes
                if result:
                    self._word_candidates += sum(len(seg.get("cw", [])) for seg in result.get("ws", []))
                    self._apply(result)
                text = self._current_text()
                if text and text != self._last_text:
                    self._last_text = text
                    try:
                        await self._on_partial(text)
                    except Exception:
                        pass  # a dropped caption must not kill the stream
                if final:
                    break
            else:
                self._sent_at_end = self._sent_bytes
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # network / protocol mid-stream
            self._error = XfAsrError(f"iFlytek ASR stream failed: {exc}")
        finally:
            self._done.set()

    async def _close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._recv_task:
            self._recv_task.cancel()
            try:
                await self._recv_task
            except (asyncio.CancelledError, Exception):
                pass
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:
                pass
