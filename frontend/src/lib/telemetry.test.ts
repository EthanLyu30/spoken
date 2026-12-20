import { afterEach, expect, it, vi } from "vitest";
import { reportTiming, measureAsrStream, bindInteraction, getInteraction, traceHeaders } from "./telemetry";
import { AsrUserCancellation } from "./asrDiagnostics";

afterEach(() => { delete (globalThis as { __TEST_RUN_ID__?: string }).__TEST_RUN_ID__; vi.unstubAllGlobals(); });

it("reports layout shifts as unitless scores without retaining page content", () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("page.cls", 0, { layoutShift: 0.125 });
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ operation: "page.cls", layout_shift: 0.125, duration_ms: 0 });
});

it("retries local recovery telemetry with the original ID and reason on an older collector", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, {status:422}))
    .mockResolvedValueOnce(new Response(null, {status:202}));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.complete", 1100, { engine:"browser", outcome:"ok", reason:"end_before_start",
    playback_started:true, voice_type:"local", speechDiagnostics:{speech_fallback:"attempted"} });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const [first, second] = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(first.voice_type).toBe("local");
  expect(second).not.toHaveProperty("voice_type");
  expect(second).toMatchObject({event_id:first.event_id, reason:"end_before_start", speech_fallback:"attempted", playback_started:true});
});

it("keeps the playback flag and event ID if an older API rejects voice availability", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, {status: 422}))
    .mockResolvedValueOnce(new Response(null, {status: 202}));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.complete", 2000, {outcome: "error", playback_started: false, voice_availability: "empty_list"});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const [first, second] = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(first.voice_availability).toBe("empty_list");
  expect(second).not.toHaveProperty("voice_availability");
  expect(second).toMatchObject({playback_started: false, event_id: first.event_id});
});

it("preserves the previous playback fields when a collector rejects the discovery details", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, {status: 422}))
    .mockResolvedValueOnce(new Response(null, {status: 202}));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.complete", 2000, {outcome: "error", playback_started: false, voice_availability: "empty_list",
    speechDiagnostics: {voice_initial_state: "empty_list", voice_discovery_trigger: "deadline", voice_discovery_ms: 1999}});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const [first, second] = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(first).toMatchObject({voice_discovery_trigger: "deadline", voice_discovery_ms: 1999});
  expect(second).not.toHaveProperty("voice_discovery_trigger");
  expect(second).toMatchObject({voice_availability: "empty_list", playback_started: false, event_id: first.event_id});
});

it("keeps the existing diagnosis and event ID when an older collector rejects fallback detail", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, {status: 422}))
    .mockResolvedValueOnce(new Response(null, {status: 202}));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.complete", 3000, {engine: "browser", outcome: "error", playback_started: false,
    reason: "startup_timeout", speechDiagnostics: {speech_fallback: "attempted", speech_failure_stage: "native_start",
      speech_fallback_failure: "speech_error", speech_fallback_error_code: "synthesis-failed"}});
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const [first, second] = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(first.speech_fallback_error_code).toBe("synthesis-failed");
  expect(second).not.toHaveProperty("speech_fallback_failure");
  expect(second).toMatchObject({event_id: first.event_id, reason: "startup_timeout", speech_fallback: "attempted", speech_failure_stage: "native_start"});
});

it("submits only bounded numeric timing and declared metadata, never business content", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("asr.finalize", 920, { engine: "xfyun", transport: "direct" });
  expect(fetcher).toHaveBeenCalledOnce();
  const [, options] = fetcher.mock.calls[0];
  expect(JSON.parse(options.body)).toEqual({ event_id: expect.stringMatching(/^[a-f0-9]{32}$/), operation: "asr.finalize", duration_ms: 920, outcome: "ok", engine: "xfyun", transport: "direct", release: "development" });
  expect(options.headers["Content-Type"]).toMatch(/^text\/plain/i);
  expect(options.headers).not.toHaveProperty("Authorization");
  reportTiming("asr.finalize", Number.NaN);
  reportTiming("asr.finalize", -1);
  reportTiming("asr.finalize", 300001);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("retries a temporary collector failure once with the same event id", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  try {
    reportTiming("asr.transcribe", 610, { engine: "xfyun", transport: "direct" });
    await vi.runAllTimersAsync();
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [first, second] = fetcher.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(first.event_id).toMatch(/^[a-f0-9]{32}$/);
    expect(second).toEqual(first);
  } finally { vi.useRealTimers(); }
});

it("retries a rate-limited ASR failure without losing its reason, code or interaction", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "2" } }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  try {
    reportTiming("asr.transcribe", 610, {
      outcome: "error", asr_reason: "provider_error", provider_code: 10005, interactionId: "d".repeat(32),
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [first, retry] = fetcher.mock.calls.map(([, init]) => JSON.parse(init.body));
    expect(retry).toEqual(first);
    expect(retry).toMatchObject({ asr_reason: "provider_error", provider_code: 10005, interaction_id: "d".repeat(32) });
  } finally { vi.useRealTimers(); }
});

it("telemetry network failures never change a successful ASR result", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const wrapped = measureAsrStream({ send() {}, close() {}, finishUtterance: async () => "a private transcript" }, "direct");
  expect(await wrapped.finishUtterance()).toBe("a private transcript");
});

it("preserves playback diagnostics when the older server rejects only the event id", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 422 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.complete", 200, { engine: "browser", playback_started: true });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  const [, fallback] = fetcher.mock.calls.map(([, options]) => JSON.parse(options.body));
  expect(fallback).toHaveProperty("playback_started", true);
  expect(fallback).not.toHaveProperty("event_id");
});

it("supports a server that also predates playback diagnostics", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 422 }))
    .mockResolvedValueOnce(new Response(null, { status: 422 }))
    .mockResolvedValueOnce(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const interactionId = "a".repeat(32);
  reportTiming("speech.complete", 200, { engine: "browser", interactionId, playback_started: true, reason: "end_before_start" });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  const [first, , fallback] = fetcher.mock.calls.map(([, options]) => JSON.parse(options.body));
  expect(first).toMatchObject({ playback_started: true, reason: "end_before_start" });
  expect(fallback).toMatchObject({ operation: "speech.complete", duration_ms: 200, outcome: "ok", interaction_id: interactionId });
  expect(fallback).not.toHaveProperty("playback_started");
  expect(fallback).not.toHaveProperty("reason");
});

it("carries the automation test run and provider code without content", async () => {
  (globalThis as { __TEST_RUN_ID__?: string }).__TEST_RUN_ID__ = "run-2026-11-08";
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const error = Object.assign(new Error("quota"), { providerCode: 11201, name: "AsrQuotaError" });
  const wrapped = measureAsrStream({ send() {}, close() {}, finishUtterance: async () => { throw error; } }, "direct");
  await expect(wrapped.finishUtterance()).rejects.toBe(error);
  const body = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(body.test_run_id).toBe("run-2026-11-08");
  expect(body.provider_code).toBe(11201);
  expect(traceHeaders()).toEqual({ "X-Test-Run-Id": "run-2026-11-08" });
});

it("records a failed finalization while preserving the original exception", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const error = new Error("original ASR failure");
  const wrapped = measureAsrStream({ send() {}, close() {}, finishUtterance: async () => { throw error; } }, "relay");
  await expect(wrapped.finishUtterance()).rejects.toBe(error);
  expect(JSON.parse(fetcher.mock.calls[0][1].body).outcome).toBe("error");
});

it("keeps concurrent turn identities scoped to their own cancellation signals", () => {
  const first = new AbortController(), second = new AbortController();
  bindInteraction(first.signal, "a".repeat(32));
  bindInteraction(second.signal, "b".repeat(32));
  expect(getInteraction(first.signal)).toBe("a".repeat(32));
  expect(traceHeaders(second.signal)).toEqual({ "X-Interaction-Id": "b".repeat(32) });
  expect(traceHeaders(new AbortController().signal)).toEqual({});
});

it("reports an explicitly closed pending ASR finalization as cancelled without changing its empty result", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  let settle: (text: string) => void = () => {};
  const measured = measureAsrStream({ send() {}, close: () => settle(""), finishUtterance: () => new Promise(resolve => { settle = resolve; }) }, "relay");
  const pending = measured.finishUtterance();
  measured.close();
  expect(await pending).toBe("");
  expect(JSON.parse(fetcher.mock.calls[0][1].body).outcome).toBe("cancelled");
});

it("recognizes direct-provider signal cancellation even when the raw stream resolves empty", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const controller = new AbortController();
  let settle: (text: string) => void = () => {};
  const measured = measureAsrStream({ send() {}, close() {}, finishUtterance: () => new Promise(resolve => { settle = resolve; }) }, "direct", controller.signal);
  controller.signal.addEventListener("abort", () => settle(""));
  const pending = measured.finishUtterance(); controller.abort();
  expect(await pending).toBe("");
  expect(JSON.parse(fetcher.mock.calls[0][1].body).outcome).toBe("cancelled");
});


it("recognizes a user hangup during finalize despite a generic socket close", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  const controller = new AbortController();
  const id = "c".repeat(32);
  bindInteraction(controller.signal, id);
  const measured = measureAsrStream({
    send() {}, close() {},
    finishUtterance: () => new Promise((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("ASR connection closed")));
    }),
  }, "relay", controller.signal);
  const pending = measured.finishUtterance();
  controller.abort(new AsrUserCancellation());
  await expect(pending).rejects.toThrow("ASR connection closed");
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({
    operation: "asr.finalize", outcome: "cancelled", asr_reason: "user_cancelled", interaction_id: id,
  });
});

it("accepts long native terminal timings without relaxing other operations", () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetcher);
  reportTiming("speech.native_end", 300_001, { reason: "completion_timeout" });
  reportTiming("speech.complete", 300_001);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toMatchObject({ operation: "speech.native_end", duration_ms: 300_001 });
});

it("whitelists native diagnostics and never forwards unknown fields or native fields on other operations", () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(null, {status:202})); vi.stubGlobal("fetch",fetcher);
  const options = {reason: "started", state_before: 1, state_after: 7, voice_type: "enhanced", voice_matched: true, error_code: "network", private_name: "Secret voice"} as const;
  reportTiming("speech.native_start", 100, options);
  const sample = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(sample).toMatchObject({reason:"started",state_before:1,state_after:7,voice_type:"enhanced",voice_matched:true,error_code:"network"});
  expect(sample).not.toHaveProperty("private_name");
  reportTiming("speech.complete",100,options);
  expect(JSON.parse(fetcher.mock.calls[1][1].body)).not.toHaveProperty("reason");
});
