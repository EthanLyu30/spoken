import { afterEach, beforeEach, expect, it, vi } from "vitest";
const backends = vi.hoisted(() => ({ cloud: vi.fn(), local: vi.fn(), open: vi.fn() }));
vi.mock("./api", () => ({ postAsr: backends.cloud }));
vi.mock("./asrStream", () => ({ openAsrStream: backends.open }));
vi.mock("./localSpeech/runtime", () => ({ isLocalSpeechModelReady: () => true,localSpeechCoordinator:{markError:vi.fn()} }));
vi.mock("./localSpeech/moonshine", () => ({ transcribeWithMoonshine: backends.local }));
vi.mock("../store/voice", () => ({ useVoice: { getState: () => ({ engine: "local" }) } }));
import { createLiveTranscription, transcribeSpeech } from "./transcribe";
import { bindInteraction, getInteraction } from "./telemetry";
import { AsrQuotaError, markAsrQuota, resetAsrQuotaForTest } from "./asrQuota";

let samples: Record<string, unknown>[];
const pcm = new Int16Array([0, 2000, -2000]).buffer;
beforeEach(() => {
  samples = [];
  backends.cloud.mockReset().mockImplementation(async (_pcm, _signal, onTransport) => {
    onTransport?.("buffered"); return "cloud transcript";
  });
  backends.open.mockReset();
  backends.local.mockReset().mockResolvedValue("local transcript");
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    samples.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 202 });
  });
});
afterEach(() => { resetAsrQuotaForTest(); vi.unstubAllGlobals(); });

it("keeps an utterance selected for cloud on cloud even if a local model is ready", async () => {
  const controller = new AbortController();
  bindInteraction(controller.signal, "d".repeat(32));
  await expect(transcribeSpeech(pcm, controller.signal, "cloud")).resolves.toBe("cloud transcript");
  expect(samples).toEqual([expect.objectContaining({ operation: "asr.transcribe", engine: "xfyun", transport: "buffered", outcome: "ok", interaction_id: "d".repeat(32) })]);
});

it("preserves automatic local recognition and measures the actual local engine", async () => {
  await expect(transcribeSpeech(pcm)).resolves.toBe("local transcript");
  expect(samples).toEqual([expect.objectContaining({ operation: "asr.transcribe", engine: "local", transport: "local", outcome: "ok" })]);
});

it("preserves cloud failures and reports an error without transcript content", async () => {
  const original = new Error("private provider failure");
  backends.cloud.mockRejectedValue(original);
  await expect(transcribeSpeech(pcm, undefined, "cloud")).rejects.toBe(original);
  expect(samples).toEqual([expect.objectContaining({ operation: "asr.transcribe", engine: "xfyun", outcome: "error" })]);
  expect(JSON.stringify(samples)).not.toMatch(/private|transcript/);
});

it("reports an aborted cloud attempt as cancelled and never returns its late transcript", async () => {
  const controller = new AbortController();
  backends.cloud.mockImplementation(async () => { controller.abort(); return "late private transcript"; });
  await expect(transcribeSpeech(pcm, controller.signal, "cloud")).rejects.toMatchObject({ name: "AbortError" });
  expect(samples).toEqual([expect.objectContaining({ operation: "asr.transcribe", outcome: "cancelled" })]);
});

it("distinguishes an empty direct result from cancellation or a provider failure", async () => {
  backends.open.mockResolvedValue({ transport: "direct", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("") });
  await expect(transcribeSpeech(pcm, undefined, "cloud", createLiveTranscription())).resolves.toBe("");
  expect(samples).toContainEqual(expect.objectContaining({ operation: "asr.transcribe", transport: "direct", outcome: "error", asr_reason: "empty" }));
  expect(backends.cloud).not.toHaveBeenCalled();
});

it("reports only whole-clip levels for an empty recovery and no signal data for a successful answer", async () => {
  // 4.16 s, like the recorded failure. A synthetic tone crosses the gate without containing words.
  const clip = Int16Array.from({ length: 66560 }, (_, i) => i < 41600 ? (i % 2 ? 1024 : -1024) : 0).buffer;
  backends.cloud.mockImplementationOnce(async (_pcm, _signal, onTransport) => { onTransport("buffered"); return " "; });
  await expect(transcribeSpeech(clip, undefined, "cloud", undefined, "empty")).resolves.toBe("");
  expect(samples[0]).toMatchObject({operation:"asr.transcribe", asr_reason:"empty", transport:"buffered"});
  expect(samples[0].asr_input).toEqual({
    clip_ms:4160, active_ms:2600, longest_active_ms:2600, leading_quiet_ms:0, trailing_quiet_ms:1560,
    peak_dbfs:-30, rms_dbfs:-32, clipped_permille:0,
  });
  await transcribeSpeech(clip, undefined, "cloud");
  expect(samples[1]).not.toHaveProperty("asr_input");
});

it("distinguishes silent, offset and saturated input without calling them speech", async () => {
  backends.cloud.mockResolvedValue("");
  for (const buffer of [new Int16Array(16000), new Int16Array(16000).fill(16384),
    Int16Array.from({ length: 16000 }, (_, i) => i % 2 ? 32767 : -32768)]) {
    await transcribeSpeech(buffer.buffer, undefined, "cloud");
  }
  expect(samples[0].asr_input).toMatchObject({active_ms:0, longest_active_ms:0, peak_dbfs:-100, rms_dbfs:-100});
  expect(samples[1].asr_input).toMatchObject({active_ms:0, peak_dbfs:-6, rms_dbfs:-100});
  expect(samples[2].asr_input).toMatchObject({active_ms:1000, peak_dbfs:0, clipped_permille:1000});
});

it("reports the recorded provider code without its message", async () => {
  backends.cloud.mockRejectedValue(Object.assign(new Error("private provider message"), { providerCode: 11201 }));
  await expect(transcribeSpeech(pcm, undefined, "cloud")).rejects.toThrow();
  expect(samples).toContainEqual(expect.objectContaining({ outcome: "error", asr_reason: "provider_error", provider_code: 11201 }));
  expect(JSON.stringify(samples)).not.toContain("private");
});

it("reports a closed recorder stream as cancelled even without an outer signal", async () => {
  backends.open.mockResolvedValue({ transport: "direct", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn() });
  const live = createLiveTranscription();
  live.close();
  await expect(transcribeSpeech(pcm, undefined, "cloud", live)).rejects.toMatchObject({ name: "AbortError" });
  expect(samples).toContainEqual(expect.objectContaining({ outcome: "cancelled", asr_reason: "cancelled" }));
});

it("keeps a deadline separate from cancellation when the transport throws AbortError", async () => {
  const controller = new AbortController();
  backends.cloud.mockImplementation(async () => {
    controller.abort(new DOMException("deadline", "TimeoutError"));
    throw new DOMException("socket aborted", "AbortError");
  });
  await expect(transcribeSpeech(pcm, controller.signal, "cloud")).rejects.toThrow();
  expect(samples).toContainEqual(expect.objectContaining({ outcome: "timeout", asr_reason: "timeout" }));
});

it.each(["direct", "relay"] as const)("reports the actual %s live connection in the end-to-end recognition sample", async transport => {
  backends.open.mockResolvedValue({ transport, send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("complete transcript") });
  await expect(transcribeSpeech(pcm, undefined, "cloud", createLiveTranscription())).resolves.toBe("complete transcript");
  expect(samples).toContainEqual(expect.objectContaining({ operation: "asr.transcribe", transport, outcome: "ok" }));
  expect(backends.cloud).not.toHaveBeenCalled();
});

it.each(["direct", "buffered"] as const)("reports %s complete-clip recovery instead of the failed live connection", async transport => {
  backends.open.mockResolvedValue({ transport: "relay", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockRejectedValue(new Error("closed")) });
  backends.cloud.mockImplementation(async (_pcm, _signal, onTransport) => { onTransport?.(transport); return "recovered transcript"; });
  await expect(transcribeSpeech(pcm, undefined, "cloud", createLiveTranscription())).resolves.toBe("recovered transcript");
  expect(samples).toContainEqual(expect.objectContaining({ operation: "asr.transcribe", transport, outcome: "ok" }));
});

it("reports failed recovery on its actual route without uploading partial text", async () => {
  backends.open.mockImplementation(async callbacks => {
    callbacks.onPartial("private incomplete answer");
    return { transport: "relay", send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockRejectedValue(new Error("closed")) };
  });
  backends.cloud.mockImplementation(async (_pcm, _signal, onTransport) => { onTransport?.("buffered"); throw new Error("offline"); });
  await expect(transcribeSpeech(pcm, undefined, "cloud", createLiveTranscription())).rejects.toMatchObject({ name: "IncompleteTranscriptionError" });
  expect(samples).toContainEqual(expect.objectContaining({ operation: "asr.transcribe", transport: "buffered", outcome: "error" }));
  expect(JSON.stringify(samples)).not.toMatch(/private|incomplete answer/);
});

it("correlates a live open and failed recording even when no caller id was supplied", async () => {
  const error = markAsrQuota();
  backends.open.mockRejectedValue(error);
  const live = createLiveTranscription();
  await expect(transcribeSpeech(pcm, undefined, "cloud", live)).rejects.toBe(error);
  const openId = getInteraction(backends.open.mock.calls[0][2]);
  expect(openId).toMatch(/^[a-f0-9]{32}$/);
  expect(backends.cloud).not.toHaveBeenCalled();
  expect(samples).toContainEqual(expect.objectContaining({
    operation: "asr.transcribe", interaction_id: openId, outcome: "error",
    asr_reason: "provider_error", provider_code: 11201,
  }));
});

it("does not report a new provider error code when local quota cooling prevents an upload", async () => {
  backends.cloud.mockRejectedValue(new AsrQuotaError());
  await expect(transcribeSpeech(pcm, undefined, "cloud")).rejects.toMatchObject({ name: "AsrQuotaError" });
  expect(samples[0]).toMatchObject({ outcome: "error", asr_reason: "quota_cooldown" });
  expect(samples[0]).not.toHaveProperty("provider_code");
});
