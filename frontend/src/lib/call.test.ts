import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openAsrStream: vi.fn(),
}));

vi.mock("./asrStream", () => ({
  openAsrStream: mocks.openAsrStream,
}));

import { startVoiceCall } from "./call";
import { transcribeSpeech } from "./transcribe";
import { getInteraction } from "./telemetry";
import { ASR_QUOTA_MESSAGE, AsrQuotaError } from "./asrQuota";

interface FakeProcessor {
  onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
  connect: () => void;
  disconnect: () => void;
}

let latestProcessor: FakeProcessor | null = null;
let latestTrack: { onended: (() => void) | null };

class FakeAudioContext {
  sampleRate = 16_000;
  state: AudioContextState = "running";
  destination = {} as AudioDestinationNode;

  constructor(_options?: AudioContextOptions) {}

  async resume(): Promise<void> {}
  async close(): Promise<void> {}

  createMediaStreamSource() {
    return { connect: () => undefined, disconnect: () => undefined };
  }

  createScriptProcessor(): FakeProcessor {
    latestProcessor = {
      onaudioprocess: null,
      connect: () => undefined,
      disconnect: () => undefined,
    };
    return latestProcessor;
  }

  createGain() {
    return {
      gain: { value: 1 },
      connect: () => undefined,
      disconnect: () => undefined,
    };
  }
}

function pushFrame(value: number | Float32Array, samples = 4_096, process = latestProcessor?.onaudioprocess): void {
  if (!process) throw new Error("audio graph not ready");
  const pcm = typeof value === "number" ? new Float32Array(samples).fill(value) : value;
  process({
    inputBuffer: {
      getChannelData: () => pcm,
    },
  } as unknown as AudioProcessingEvent);
}

function pushMs(ms: number, value: number): void {
  const frames = Math.round(ms / 20);
  for (let i = 0; i < frames; i++) pushFrame(value, 320);
}

async function reconnectMic() {
  const previous = latestProcessor;
  latestTrack.onended!();
  await vi.waitFor(() => expect(latestProcessor).not.toBe(previous));
}

describe("voice call ASR engine boundaries", () => {
  beforeEach(() => {
    mocks.openAsrStream.mockReset();
    vi.stubGlobal("AudioContext", FakeAudioContext);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      getUserMedia: vi.fn(async () => {
        const track = { onended: null, stop: vi.fn() };
        latestTrack = track;
        return { getAudioTracks: () => [track], getTracks: () => [track] };
      }),
    } });
  });

  afterEach(() => {
    latestProcessor = null;
    vi.unstubAllGlobals();
  });

  it("waits for actual speech before opening a cloud provider session", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn() };
    mocks.openAsrStream.mockResolvedValue(opened);
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    try {
      for (let i = 0; i < 5; i++) pushFrame(0);
      expect(mocks.openAsrStream).not.toHaveBeenCalled();
      pushFrame(0.1);
      expect(mocks.openAsrStream).toHaveBeenCalledOnce();
    } finally { call.end(); }
  });

  it("records an explicit hangup during capture as user cancellation in the same turn", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetcher);
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(), transport: "direct" };
    mocks.openAsrStream.mockResolvedValue(opened);
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    try {
      pushFrame(0.1);
      const turnId = getInteraction(mocks.openAsrStream.mock.calls[0][2]);
      await vi.waitFor(() => expect(getInteraction(opened)).toBe(turnId));
      call.end("user");
      expect(opened.finishUtterance).not.toHaveBeenCalled();
      const reports = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
      expect(reports).toContainEqual(expect.objectContaining({
        operation: "asr.attempt", stage: "stream", outcome: "cancelled",
        asr_reason: "user_cancelled", interaction_id: turnId,
      }));
    } finally { call.end(); }
  });

  it("releases a delayed microphone grant after the original call identity changes", async () => {
    const { setToken } = await import("./authToken");
    setToken("call-mic-a");
    let grant!: (value: MediaStream) => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValue(new Promise(resolve => { grant = resolve; }));
    const track = { stop: vi.fn(), onended: null };
    const checked = expect(startVoiceCall({ onPhase: vi.fn(), transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() })).rejects.toMatchObject({ name: "AbortError" });
    setToken("call-mic-b"); setToken("call-mic-a");
    grant({ getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream);
    await checked;
    expect(track.stop).toHaveBeenCalledOnce();
    expect(mocks.openAsrStream).not.toHaveBeenCalled();
  });

  it("cancels a delayed call before creating an audio graph and reports the start once", async () => {
    const events: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      events.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 202 });
    });
    let grant!: (value: MediaStream) => void;
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValue(new Promise(resolve => { grant = resolve; }));
    const stop = vi.fn();
    const controller = new AbortController();
    const call = startVoiceCall({ onPhase: vi.fn(), transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() }, controller.signal);
    controller.abort();
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(stop).toHaveBeenCalledOnce();
    expect(latestProcessor).toBeNull();
    expect(events).toEqual([expect.objectContaining({ operation: "mic.start", outcome: "cancelled" })]);
  });

  it("aborts a pending cloud stream handshake synchronously when call ownership changes", async () => {
    const { setToken } = await import("./authToken");
    setToken("call-stream-a");
    let opened!: (value: { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; finishUtterance: ReturnType<typeof vi.fn> }) => void;
    mocks.openAsrStream.mockReturnValue(new Promise(resolve => { opened = resolve; }));
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    try {
      pushFrame(0.1);
      const signal = mocks.openAsrStream.mock.calls[0][2] as AbortSignal | undefined;
      setToken("call-stream-b");
      expect(signal?.aborted).toBe(true);
      const stream = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn() };
      opened(stream);
      await vi.waitFor(() => expect(stream.close).toHaveBeenCalledOnce());
      expect(stream.send).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("measures end-of-utterance to first playback and correlates the complete turn without content", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetcher);
    let turnId: string | undefined;
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true,
      transcribe: async (_pcm, _engine, signal) => { turnId = getInteraction(signal); return "private utterance"; },
      reply: async (_text, _pcm, speaking) => { speaking(); }, onError: vi.fn() });
    try {
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(fetcher.mock.calls.map(([, options]) => JSON.parse(options.body).operation)).toContain("voice.complete"));
      const events = fetcher.mock.calls.map(([, options]) => JSON.parse(options.body));
      expect(events.filter(event => event.operation === "mic.start")).toEqual([expect.objectContaining({ outcome: "ok" })]);
      expect(turnId).toMatch(/^[a-f0-9]{32}$/);
      expect(events.find(event => event.operation === "voice.first_audio").interaction_id).toBe(turnId);
      expect(JSON.stringify(events)).not.toContain("private utterance");
    } finally { call.end(); }
  });

  it("reports an ASR deadline as a timeout and returns to listening with a retry message", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetcher);
    const onError = vi.fn();
    const onPhase = vi.fn();
    const reply = vi.fn();
    const call = await startVoiceCall({ onPhase, onError, reply, preferLocalAsr: () => true,
      transcribe: (_pcm, _engine, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    });
    try {
      pushMs(500, 0.1);
      pushMs(1000, 0);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(reply).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith("语音识别等待超时，请再说一次。");
      expect(onPhase).toHaveBeenLastCalledWith("listening");
      expect(fetcher.mock.calls.map(([, options]) => JSON.parse(options.body))).toContainEqual(
        expect.objectContaining({ operation: "voice.complete", outcome: "timeout" }),
      );
    } finally { call.end(); vi.useRealTimers(); }
  });


  it("cancels the pending live handshake before submitting a short turn once over HTTP", async () => {
    const { openAsrStream } = await vi.importActual<typeof import("./asrStream")>("./asrStream");
    mocks.openAsrStream.mockImplementation(openAsrStream);
    let sessionSignal: AbortSignal | undefined;
    const fetcher = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith("/api/asr/session")) {
        const pendingSignal = init?.signal;
        sessionSignal = pendingSignal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          pendingSignal?.addEventListener("abort", () => reject(pendingSignal.reason), { once: true });
        });
      }
      if (url.endsWith("/api/asr")) {
        expect(sessionSignal?.aborted).toBe(true);
        expect((init?.body as ArrayBuffer).byteLength).toBe((300 + 920) * 32);
        return Promise.resolve(Response.json({ text: "Yes, please." }));
      }
      return Promise.resolve(new Response(null, { status: 202 }));
    });
    vi.stubGlobal("fetch", fetcher);
    const reply = vi.fn();
    const call = await startVoiceCall({
      onPhase: vi.fn(), reply, onError: vi.fn(),
      transcribe: (pcm, _engine, signal, liveFailure) => transcribeSpeech(pcm, signal, "cloud", undefined, liveFailure),
    });
    try {
      pushMs(300, 0.1);
      pushMs(920, 0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      expect(reply.mock.calls[0][0]).toBe("Yes, please.");
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/api/asr/session"))).toHaveLength(1);
      expect(fetcher.mock.calls.filter(([url]) => url.endsWith("/api/asr"))).toHaveLength(1);
    } finally { call.end(); }
  });

  it.each([
    { scenario: "healthy final", finalAfter: 150, recoveryAt: null, firstAudio: 1_703 },
    { scenario: "missing final", finalAfter: 6_000, recoveryAt: 2_500, firstAudio: 7_514 },
  ])("plays one reply for $scenario without submitting a partial", async ({ finalAfter, recoveryAt, firstAudio }) => {
    const { openAsrStream } = await vi.importActual<typeof import("./asrStream")>("./asrStream");
    mocks.openAsrStream.mockImplementation(openAsrStream);
    const fullText = "A latte, please. Can I pay by card?";
    let finalizeAt: number | undefined;
    let uploadAt: number | undefined;
    const terminalFrames = vi.fn();
    const sockets = vi.fn();

    class DirectSocket {
      static OPEN = 1;
      readyState = DirectSocket.OPEN;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;

      constructor() {
        sockets();
        queueMicrotask(() => this.onopen?.());
      }
      send(raw: string) {
        if (JSON.parse(raw).data.status !== 2) return;
        terminalFrames();
        finalizeAt = performance.now();
        this.onmessage?.({ data: JSON.stringify({
          code: 0, data: { status: 1, result: { sn: 0, ws: [{ cw: [{ w: "A latte, please. " }] }] } },
        }) });
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({
          code: 0, data: { status: 2, result: { sn: 1, ws: [{ cw: [{ w: "Can I pay by card?" }] }] } },
        }) }), finalAfter);
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
    vi.stubGlobal("WebSocket", DirectSocket);
    const recovery = vi.fn(async (request: RequestInit | undefined) => {
      uploadAt = performance.now();
      await new Promise(resolve => setTimeout(resolve, 3_461));
      expect(request?.body).toBeInstanceOf(ArrayBuffer);
      return Response.json({ text: fullText });
    });
    const events: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", (url: string, request?: RequestInit) => {
      if (url.endsWith("/api/asr/session")) {
        return Promise.resolve(Response.json({ url: "wss://iat-api.xfyun.cn/v2/iat?authorization=test", app_id: "public-app" }));
      }
      if (url.endsWith("/api/asr")) return recovery(request);
      if (url.endsWith("/api/telemetry/client")) {
        events.push(JSON.parse(String(request?.body)));
        return Promise.resolve(new Response(null, { status: 202 }));
      }
      throw new Error("Unexpected request in the voice timing test");
    });
    const reply = vi.fn(async (_text: string, _pcm: ArrayBuffer, onSpeaking: () => void) => {
      await new Promise(resolve => setTimeout(resolve, 1_553));
      onSpeaking();
    });
    const onError = vi.fn();
    const call = await startVoiceCall({
      onPhase: vi.fn(), onError, reply,
      transcribe: (pcm, _engine, signal, liveFailure) => transcribeSpeech(pcm, signal, "cloud", undefined, liveFailure),
    });
    try {
      pushMs(500, 0.1);
      await vi.advanceTimersByTimeAsync(0);
      pushMs(920, 0);
      await vi.advanceTimersByTimeAsync(12_000);

      const final = events.find(event => event.operation === "asr.finalize");
      const audio = events.find(event => event.operation === "voice.first_audio");
      expect({
        finalizeToRecovery: uploadAt === undefined ? null : uploadAt - finalizeAt!,
        firstAudio: audio?.duration_ms,
      }).toEqual({ finalizeToRecovery: recoveryAt, firstAudio });
      expect(final).toMatchObject({
        outcome: recoveryAt === null ? "ok" : "timeout",
        transport: "direct",
        interaction_id: audio?.interaction_id,
        ...(recoveryAt === null ? {} : { asr_reason: "timeout" }),
      });
      expect(terminalFrames).toHaveBeenCalledOnce();
      expect(sockets).toHaveBeenCalledOnce();
      expect(recovery).toHaveBeenCalledTimes(recoveryAt === null ? 0 : 1);
      expect(reply).toHaveBeenCalledExactlyOnceWith(fullText, expect.any(ArrayBuffer), expect.any(Function), expect.any(AbortSignal));
      if (recoveryAt !== null) expect(recovery.mock.calls[0][0]?.body).toBe(reply.mock.calls[0][1]);
      expect(onError).not.toHaveBeenCalled();
    } finally { call.end(); vi.useRealTimers(); }
  });

  it("keeps a locally-selected utterance off the iFlytek stream", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const track = { onended: null, stop: vi.fn() };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getAudioTracks: () => [track],
          getTracks: () => [track],
        })),
      },
    });
    const transcribe = vi.fn(async () => "hello locally");
    const reply = vi.fn(async () => undefined);

    const call = await startVoiceCall({
      onPhase: vi.fn(),
      preferLocalAsr: () => true,
      transcribe,
      reply,
      onError: vi.fn(),
    });

    pushFrame(0.1);
    pushFrame(0.1);
    pushFrame(0);
    pushFrame(0);
    pushFrame(0);
    pushFrame(0);

    await vi.waitFor(() =>
      expect(transcribe).toHaveBeenCalledWith(
        expect.any(ArrayBuffer),
        "local",
        expect.any(AbortSignal),
        undefined,
      ),
    );
    expect(mocks.openAsrStream).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(reply).toHaveBeenCalledWith(
        "hello locally",
        expect.any(ArrayBuffer),
        expect.any(Function),
        expect.any(AbortSignal),
      ),
    );
    call.end();
  });

  it("closes a cloud stream that finishes opening after a local turn starts", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const track = { onended: null, stop: vi.fn() };
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => ({
          getAudioTracks: () => [track],
          getTracks: () => [track],
        })),
      },
    });
    const opened = {
      send: vi.fn(),
      finishUtterance: vi.fn(async () => "cloud"),
      close: vi.fn(),
    };
    let resolveOpen: (stream: typeof opened) => void = () => undefined;
    mocks.openAsrStream.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveOpen = resolve;
        }),
    );
    let localReady = false;
    const transcribe = vi.fn(async () => "local text");
    const onPhase = vi.fn();
    const call = await startVoiceCall({
      onPhase,
      preferLocalAsr: () => localReady,
      transcribe,
      reply: vi.fn(async () => undefined),
      onError: vi.fn(),
    });
    expect(mocks.openAsrStream).not.toHaveBeenCalled();
    pushFrame(0.1); pushFrame(0.1);
    for (let i = 0; i < 4; i++) pushFrame(0);
    expect(mocks.openAsrStream).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(onPhase.mock.calls.at(-1)?.[0]).toBe("listening"));

    localReady = true;
    pushFrame(0.1);
    pushFrame(0.1);
    pushFrame(0);
    pushFrame(0);
    pushFrame(0);
    pushFrame(0);
    resolveOpen(opened);

    await vi.waitFor(() => expect(opened.close).toHaveBeenCalledOnce());
    expect(opened.send).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(transcribe).toHaveBeenCalledWith(
        expect.any(ArrayBuffer),
        "local",
        expect.any(AbortSignal),
        undefined,
      ),
    );
    call.end();
  });

  it("transcribes the short utterance that interrupts Pip, including its first frame", async () => {
    let finishFirst: () => void = () => {};
    const transcribe = vi.fn(async (_pcm: ArrayBuffer, _engine: string, _signal: AbortSignal) => "user turn");
    const reply = vi.fn(async (_text, _pcm, onSpeaking) => {
      onSpeaking();
      if (reply.mock.calls.length === 1) await new Promise<void>((resolve) => { finishFirst = resolve; });
    });
    const interrupt = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true, transcribe, reply, interrupt, onError: vi.fn() });
    try {
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      pushFrame(0.2); pushFrame(0.2); pushFrame(0.2);
      expect(interrupt).toHaveBeenCalledOnce();
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
      const pcm = transcribe.mock.calls[1][0] as ArrayBuffer;
      expect(new DataView(pcm).getInt16(0, true)).toBeGreaterThan(5000);
    } finally { call.end(); finishFirst(); }
  });

  it("does not let the interrupted turn reopen the mic during the next transcription", async () => {
    let finishFirst: () => void = () => {};
    let finishSecond: (text: string) => void = () => {};
    const onPhase = vi.fn();
    const transcribe = vi.fn().mockResolvedValueOnce("first").mockImplementationOnce(() => new Promise<string>((resolve) => { finishSecond = resolve; }));
    const reply = vi.fn(async (_text, _pcm, onSpeaking) => {
      onSpeaking();
      await new Promise<void>((resolve) => { finishFirst = resolve; });
    });
    const call = await startVoiceCall({ onPhase, preferLocalAsr: () => true, transcribe, reply, interrupt: vi.fn(), onError: vi.fn() });
    try {
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      for (let i = 0; i < 5; i++) pushFrame(0.2);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledTimes(2));
      finishFirst();
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(onPhase.mock.calls.at(-1)?.[0]).toBe("thinking");
    } finally { call.end(); finishFirst(); finishSecond(""); }
  });

  it("does not send a late transcription result after hangup", async () => {
    let finish: (text: string) => void = () => {};
    const transcribe = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const reply = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true, transcribe, reply, onError: vi.fn() });
    try {
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
      call.end();
      finish("late result");
      await Promise.resolve();
      expect(reply).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("can reopen the cloud stream for a later turn after a quota-op constraints failure", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(async () => "second turn") };
    mocks.openAsrStream.mockRejectedValueOnce(new AsrQuotaError()).mockResolvedValueOnce(opened);
    const transcribe = vi.fn(async () => { throw new AsrQuotaError(); });
    const reply = vi.fn();
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply, onError });
    try {
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
      pushFrame(0.1); pushFrame(0.1);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(mocks.openAsrStream).toHaveBeenCalledTimes(2));
    } finally { call.end(); }
  });

  it("can reopen a cloud stream on the next turn after an opening timeout", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("next turn") };
    mocks.openAsrStream.mockRejectedValueOnce(new DOMException("Handshake timeout", "TimeoutError")).mockResolvedValueOnce(opened);
    const transcribe = vi.fn().mockResolvedValue("recovered turn");
    const reply = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe, reply, onError: vi.fn() });
    try {
      pushMs(300, 0.1);
      await Promise.resolve();
      pushMs(920, 0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      expect(transcribe.mock.lastCall?.[3]).toBe("timeout");

      pushMs(300, 0.1);
      await Promise.resolve();
      pushMs(920, 0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
      expect(reply.mock.calls.map(([text]) => text)).toEqual(["recovered turn", "next turn"]);
      expect(transcribe).toHaveBeenCalledOnce();
    } finally { call.end(); }
  });

  it("keeps interrupted speech and captions out of the new microphone's direct stream", async () => {
    const old = { transport: "direct", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("mixed") };
    const fresh = { transport: "direct", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("fresh") };
    mocks.openAsrStream.mockResolvedValueOnce(old).mockResolvedValueOnce(fresh);
    const onPartial = vi.fn();
    const reply = vi.fn();
    const transcribe = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), onPartial, transcribe, reply, onError: vi.fn() });
    try {
      pushMs(260, 0.2);
      await Promise.resolve();
      pushMs(100, 0.2);
      const oldFrames = old.send.mock.calls.length;
      expect(oldFrames).toBeGreaterThan(0);
      const previous = mocks.openAsrStream.mock.calls[0][0];
      previous.onPartial("draft");
      await reconnectMic();

      pushMs(400, 0.1);
      await Promise.resolve();
      previous.onPartial("late draft");
      pushMs(920, 0);
      previous.onClose(new Error("late disconnect"));
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      expect(old.send).toHaveBeenCalledTimes(oldFrames);
      expect(old.close).toHaveBeenCalledOnce();
      expect(old.finishUtterance).not.toHaveBeenCalled();
      expect(onPartial.mock.calls).toEqual([["draft"], [""]]);
      expect(fresh.finishUtterance).toHaveBeenCalledOnce();
      expect(getInteraction(fresh)).not.toBe(getInteraction(old));
      expect(reply.mock.calls[0][0]).toBe("fresh");
      expect(reply.mock.calls[0][1].byteLength).toBe((400 + 920) * 32);
      expect(transcribe).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("retires an opening ASR stream before the new microphone begins speaking", async () => {
    const late = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn() };
    const fresh = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn() };
    let open!: (stream: typeof late) => void;
    mocks.openAsrStream.mockReturnValueOnce(new Promise(resolve => { open = resolve; })).mockResolvedValueOnce(fresh);
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    try {
      pushMs(260, 0.1);
      const signal = mocks.openAsrStream.mock.calls[0][2] as AbortSignal;
      await reconnectMic();
      pushMs(200, 0.2);
      open(late);
      await Promise.resolve();
      pushMs(100, 0.2);
      expect(signal.aborted).toBe(true);
      expect(late.close).toHaveBeenCalledOnce();
      expect(late.send).not.toHaveBeenCalled();
      expect(fresh.send).toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("does not reply to a late buffered transcription after the new microphone's answer", async () => {
    let finish!: (text: string) => void;
    const transcribe = vi.fn().mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce("second");
    const reply = vi.fn();
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true, transcribe, reply, onError });
    try {
      pushMs(300, 0.2);
      pushMs(920, 0);
      const signal = transcribe.mock.calls[0][2] as AbortSignal;
      await reconnectMic();
      pushMs(300, 0.1);
      pushMs(920, 0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      finish("previous");
      await Promise.resolve();
      expect(reply.mock.calls.map(([text]) => text)).toEqual(["second"]);
      expect(signal.aborted).toBe(true);
      expect(onError).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("does not retry a disconnected microphone's pending live final as a buffered turn", async () => {
    let fail!: (error: Error) => void;
    const old = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(() => new Promise((_, reject) => { fail = reject; })) };
    mocks.openAsrStream.mockResolvedValueOnce(old);
    const transcribe = vi.fn().mockResolvedValue("previous");
    const reply = vi.fn();
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe, reply, onError });
    try {
      pushMs(300, 0.1);
      await Promise.resolve();
      pushMs(920, 0);
      await reconnectMic();
      fail(new Error("old connection closed"));
      await Promise.resolve();
      expect(transcribe).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it.each(["thinking", "speaking"])("interrupts a %s reply on reconnect without disturbing the next turn", async phase => {
    const onPhase = vi.fn();
    const interrupt = vi.fn();
    let finishReply!: () => void;
    let finishSecond!: (text: string) => void;
    const reply = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { finishReply = resolve; }));
    const transcribe = vi.fn().mockResolvedValueOnce("first").mockReturnValueOnce(new Promise(resolve => { finishSecond = resolve; }));
    const call = await startVoiceCall({ onPhase, preferLocalAsr: () => true, transcribe, reply, interrupt, onError: vi.fn() });
    try {
      pushMs(300, 0.1);
      pushMs(920, 0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      const [, , onSpeaking, signal] = reply.mock.calls[0];
      if (phase === "speaking") {
        onSpeaking();
        pushMs(200, 0.2); // below the barge-in threshold
      }
      await reconnectMic();
      expect(signal.aborted).toBe(true);
      expect(interrupt).toHaveBeenCalledOnce();
      onSpeaking();
      expect(onPhase).toHaveBeenLastCalledWith("listening");
      pushMs(300, 0.1);
      pushMs(920, 0);
      expect(transcribe).toHaveBeenCalledTimes(2);
      expect(transcribe.mock.calls[1][0].byteLength).toBe((300 + 920) * 32);
      finishReply();
      await Promise.resolve();
      pushMs(260, 0.2);
      expect(interrupt).toHaveBeenCalledOnce();
      expect(onPhase).toHaveBeenLastCalledWith("thinking");
    } finally { call.end(); finishReply(); finishSecond(""); }
  });

  it("ignores queued audio and track events from a replaced microphone", async () => {
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    try {
      const queuedAudio = latestProcessor!.onaudioprocess;
      const queuedEnd = latestTrack.onended!;
      await reconnectMic();
      pushFrame(0.2, 4_096, queuedAudio);
      queuedEnd();
      expect(mocks.openAsrStream).not.toHaveBeenCalled();
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
    } finally { call.end(); }
  });

  it("retries if the replacement track ends while its audio graph is still starting", async () => {
    const onPhase = vi.fn();
    const call = await startVoiceCall({ onPhase, transcribe: vi.fn(), reply: vi.fn(), onError: vi.fn() });
    vi.useFakeTimers();
    let resume!: () => void;
    const resumeContext = vi.spyOn(FakeAudioContext.prototype, "resume")
      .mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
    try {
      latestTrack.onended!();
      await vi.advanceTimersByTimeAsync(0);
      latestTrack.onended!();
      resume();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(3);
      expect(onPhase.mock.calls).toEqual([["listening"], ["reconnecting"], ["listening"]]);
    } finally { call.end(); resumeContext.mockRestore(); vi.useRealTimers(); }
  });

  it("releases a microphone which finishes reconnecting after hangup and ignores a stale ASR deadline", async () => {
    const late = { onended: null, stop: vi.fn() };
    let complete!: (stream: MediaStream) => void;
    let finish!: (text: string) => void;
    const transcribe = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const onPhase = vi.fn();
    const onError = vi.fn();
    const reply = vi.fn();
    vi.useFakeTimers();
    const call = await startVoiceCall({ onPhase, preferLocalAsr: () => true, transcribe, reply, onError });
    try {
      vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
      pushMs(300, 0.2);
      pushMs(920, 0);
      await vi.advanceTimersByTimeAsync(45_000); // deadline fired but transcription has not settled
      latestTrack.onended!();
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(2);
      call.end("user");
      complete({ getAudioTracks: () => [late], getTracks: () => [late] } as unknown as MediaStream);
      finish("late result");
      await vi.advanceTimersByTimeAsync(0);
      expect(late.stop).toHaveBeenCalledOnce();
      expect(onPhase.mock.calls).toEqual([["listening"], ["thinking"], ["reconnecting"]]);
      expect(reply).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally { call.end(); vi.useRealTimers(); }
  });

  it("ends a disconnected call after three failed replacements and never resumes a dead mic", async () => {
    const onPhase = vi.fn(), onError = vi.fn();
    const call = await startVoiceCall({ onPhase, transcribe: vi.fn(), reply: vi.fn(), onError });
    vi.useFakeTimers();
    try {
      vi.mocked(navigator.mediaDevices.getUserMedia).mockRejectedValue(new Error("No microphone"));
      latestTrack.onended!();
      await vi.advanceTimersByTimeAsync(5000);
      expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(4);
      expect(onPhase.mock.calls).toEqual([["listening"], ["reconnecting"]]);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("重连失败"), "ended");
    } finally { call.end(); vi.useRealTimers(); }
  });

  it("prompts for another turn without reuploading constant mic offset after an empty final", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(async () => "") };
    mocks.openAsrStream.mockResolvedValue(opened);
    const transcribe = vi.fn();
    const reply = vi.fn();
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply, onError });
    try {
      pushFrame(0.1); pushFrame(0.1);
      await Promise.resolve();
      pushFrame(0.1);
      await vi.waitFor(() => expect(opened.send).toHaveBeenCalled());
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(opened.finishUtterance).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(reply).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(expect.stringContaining("再说一次"));
    } finally { call.end(); }
  });

  it.each(["limit", "silence"])("links an empty live and buffered turn to its %s boundary without logging content", async end => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", fetcher);
    const opened = {send:vi.fn(), close:vi.fn(), finishUtterance:vi.fn().mockResolvedValue("")};
    mocks.openAsrStream.mockResolvedValue(opened);
    const track = { readyState: "live", muted: true, enabled: true, stop: vi.fn(), label: "private microphone" };
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      getUserMedia: vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] })),
    } });
    const transcribe = vi.fn().mockImplementation(async () => {
      // A reusable relay may close after it delivered a valid empty final.
      if (end === "silence") mocks.openAsrStream.mock.calls[0][0].onClose(new Error("relay closed"));
      return "";
    });
    const call = await startVoiceCall({ onPhase:vi.fn(), transcribe, reply:vi.fn(), onError:vi.fn() });
    try {
      const frame = Float32Array.from({length:320}, (_, i) => i % 2 ? 0.125 : -0.125);
      pushFrame(frame);
      await Promise.resolve();
      pushFrame(frame);
      if (end === "limit") {
        mocks.openAsrStream.mock.calls[0][0].onClose(undefined, "early_final");
        for (let i=0; i<749; i++) pushFrame(frame);
      } else {
        mocks.openAsrStream.mock.calls[0][0].onPartial("private caption");
        for (let i=0; i<10; i++) pushFrame(frame);
        pushMs(920, 0);
      }
      const complete = () => fetcher.mock.calls.map(([, options]) => JSON.parse(options.body)).find(row => row.operation === "voice.complete");
      await vi.waitFor(() => expect(complete()).toBeDefined());
      expect(transcribe).toHaveBeenCalledOnce();
      expect(transcribe.mock.calls[0][3]).toBe(end === "limit" ? "early_final" : "empty");
      expect(complete()).toMatchObject({
        outcome:"error", asr_reason:"empty", interaction_id: getInteraction(transcribe.mock.calls[0][2]),
        asr_input:{turn_end:end, mic_state:"muted", partial_seen:end==="silence",
          live_state:end === "limit" ? "early_final" : "empty_final",
          clip_ms:end === "limit" ? 15020 : 1160, trailing_quiet_ms:end === "limit" ? 0 : 920},
      });
      expect(JSON.stringify(complete())).not.toContain("private");
    } finally { call.end(); }
  });

  it("recovers an empty live final with sustained audio and replies exactly once", async () => {
    const stream = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("") };
    mocks.openAsrStream.mockResolvedValue(stream);
    const transcribe = vi.fn().mockResolvedValue("Yes, please.");
    const reply = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), transcribe, reply, onError: vi.fn() });
    try {
      const audio = Float32Array.from({ length: 4096 }, (_, i) => 0.05 * Math.sin(i * 0.1));
      pushFrame(audio);
      await Promise.resolve();
      pushFrame(audio);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledOnce());
      expect(stream.finishUtterance).toHaveBeenCalledOnce();
      expect(transcribe).toHaveBeenCalledOnce();
      expect(reply.mock.calls[0][0]).toBe("Yes, please.");
    } finally { call.end(); }
  });

  it("does not restart the complete recovery after its own failure", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(async () => { throw new Error("stream failed"); }) };
    mocks.openAsrStream.mockResolvedValue(opened);
    const transcribe = vi.fn(async () => { throw new Error("buffered failed"); });
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply: vi.fn(), onError });
    try {
      pushFrame(0.1); pushFrame(0.1);
      await Promise.resolve();
      pushFrame(0.1);
      await vi.waitFor(() => expect(opened.send).toHaveBeenCalled());
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
      expect(transcribe).toHaveBeenCalledOnce();
    } finally { call.end(); }
  });

  it("shows the daily quota message without starting another ASR recovery", async () => {
    const opened = { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn(async () => { throw new AsrQuotaError(); }) };
    mocks.openAsrStream.mockResolvedValue(opened);
    const transcribe = vi.fn();
    const onError = vi.fn();
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply: vi.fn(), onError });
    try {
      pushFrame(0.1); pushFrame(0.1);
      await Promise.resolve();
      pushFrame(0.1);
      await vi.waitFor(() => expect(opened.send).toHaveBeenCalled());
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(ASR_QUOTA_MESSAGE));
      expect(transcribe).not.toHaveBeenCalled();
    } finally { call.end(); }
  });

  it("falls back to the whole recording when the cloud relay closes midway through speech", async () => {
    const opened = { send: vi.fn(), finishUtterance: vi.fn(async () => "tail only"), close: vi.fn() };
    mocks.openAsrStream.mockResolvedValue(opened);
    const transcribe = vi.fn(async (_pcm: ArrayBuffer) => "complete user turn");
    const reply = vi.fn(async () => undefined);
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply, onError: vi.fn() });
    try {
      await Promise.resolve();
      pushFrame(0.1); pushFrame(0.1);
      await Promise.resolve();
      mocks.openAsrStream.mock.calls[0][0].onClose();
      pushFrame(0.2); pushFrame(0.2);
      for (let i = 0; i < 4; i++) pushFrame(0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
      expect(opened.finishUtterance).not.toHaveBeenCalled();
      const pcm = transcribe.mock.calls[0][0];
      expect(new DataView(pcm).getInt16(0, true)).toBe(3276);
      await vi.waitFor(() => expect(reply).toHaveBeenCalledWith("complete user turn", expect.any(ArrayBuffer), expect.any(Function), expect.any(AbortSignal)));
    } finally { call.end(); }
  });

  it("keeps an 800ms sentence-internal pause in one cloud finalize", async () => {
    const opened = {
      send: vi.fn(),
      close: vi.fn(),
      finishUtterance: vi.fn(async () => "Hello, I would like to order a latte and a breakfast sandwich, please. Can I pay by card?"),
    };
    mocks.openAsrStream.mockResolvedValue(opened);
    const transcribe = vi.fn();
    const reply = vi.fn(async (_text: string, _pcm: ArrayBuffer, onSpeaking: () => void) => { onSpeaking(); });
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => false, transcribe, reply, onError: vi.fn() });
    try {
      pushMs(300, 0.1);
      await Promise.resolve();
      pushMs(800, 0);
      expect(opened.finishUtterance).not.toHaveBeenCalled();
      pushMs(600, 0.1);
      pushMs(800, 0);
      expect(opened.finishUtterance).not.toHaveBeenCalled();
      pushMs(120, 0);
      await vi.waitFor(() => expect(opened.finishUtterance).toHaveBeenCalledOnce());
      expect(transcribe).not.toHaveBeenCalled();
      expect(reply).toHaveBeenCalledOnce();
      expect(reply.mock.calls[0][0]).toContain("Can I pay by card?");
    } finally { call.end(); }
  });

  it("ends a short answer only after the 900ms silence boundary", async () => {
    const transcribe = vi.fn(async () => "yes");
    const reply = vi.fn(async () => undefined);
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true, transcribe, reply, onError: vi.fn() });
    try {
      pushMs(260, 0.1);
      pushMs(800, 0);
      expect(transcribe).not.toHaveBeenCalled();
      pushMs(120, 0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
      expect(reply).toHaveBeenCalledWith("yes", expect.any(ArrayBuffer), expect.any(Function), expect.any(AbortSignal));
    } finally { call.end(); }
  });

  it("keeps a normal sentence end in the same turn until the silence boundary", async () => {
    const transcribe = vi.fn(async () => "a normal sentence");
    const reply = vi.fn(async () => undefined);
    const call = await startVoiceCall({ onPhase: vi.fn(), preferLocalAsr: () => true, transcribe, reply, onError: vi.fn() });
    try {
      pushMs(1_200, 0.1);
      pushMs(800, 0);
      expect(transcribe).not.toHaveBeenCalled();
      pushMs(120, 0);
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
      expect(reply).toHaveBeenCalledOnce();
    } finally { call.end(); }
  });
});
