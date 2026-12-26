import { getClientId } from "../clientId";
import { authHeader, BASE_URL } from "../httpCommon";
import { getAuthGeneration, assertAuthGeneration } from "../authToken";
import { transcribeDirect } from "../directAsr";
import { withTimeout } from "../requestTimeout";
import { traceHeaders, getInteraction, reportTiming } from "../telemetry";
import { assertAudioWithinLimit } from "../audioLimits";
import { hasSustainedAudio } from "../incrementalPcm";
import { AsrQuotaError, asrProviderError, isAsrQuotaCooling, isAsrQuotaError } from "../asrQuota";
import { asrFailure, asrFallbackReason, DirectAsrCooldownError, type AsrFallbackReason } from "../asrDiagnostics";

/** Transcribe 16 kHz mono PCM via the backend (iFlytek ASR). */
export async function postAsr(
  pcm: ArrayBuffer,
  signal?: AbortSignal,
  onTransport?: (transport: "direct" | "buffered") => void,
  liveFailure?: AsrFallbackReason,
): Promise<string> {
  const generation = getAuthGeneration();
  assertAudioWithinLimit(pcm);
  assertAuthGeneration(generation, signal);
  if (isAsrQuotaCooling()) throw new AsrQuotaError();
  const interactionId = getInteraction(signal);
  if (liveFailure) {
    // The live route has already been tried. Recover the retained recording over HTTP.
    return postBufferedAsr(pcm, generation, liveFailure, 2, signal, onTransport);
  }
  let fallbackReason: AsrFallbackReason;
  const directStarted = performance.now();
  try {
    const text = await transcribeDirect(pcm, signal);
    onTransport?.("direct");
    assertAuthGeneration(generation, signal);
    const hasText = Boolean(text.trim());
    reportTiming("asr.attempt", performance.now() - directStarted, {
      engine: "xfyun", transport: "direct", interactionId, stage: "whole_clip", attempt: 1,
      audio_bytes: pcm.byteLength, result_class: hasText ? "nonempty" : "empty",
      ...(hasText ? { outcome: "ok" } : { outcome: "error", asr_reason: "empty" }),
    });
    if (hasText || !hasSustainedAudio(pcm)) return text;
    fallbackReason = "empty";
  } catch (error) {
    if (error instanceof DirectAsrCooldownError) {
      return postBufferedAsr(pcm, generation, "unavailable", 1, signal, onTransport);
    }
    onTransport?.("direct");
    const failure = asrFailure(error, signal, generation !== getAuthGeneration());
    fallbackReason = asrFallbackReason(failure.asr_reason);
    reportTiming("asr.attempt", performance.now() - directStarted, {
      engine: "xfyun", transport: "direct", interactionId, stage: "whole_clip", attempt: 1,
      audio_bytes: pcm.byteLength, fallback_reason: fallbackReason, ...failure,
    });
    if (isAsrQuotaError(error)) throw error;
    assertAuthGeneration(generation, signal);
    signal?.throwIfAborted();
    if ((error instanceof Error || error instanceof DOMException) && error.name === "AbortError") throw error;
  }
  return postBufferedAsr(pcm, generation, fallbackReason, 2, signal, onTransport);
}

async function postBufferedAsr(
  pcm: ArrayBuffer,
  generation: number,
  fallbackReason: AsrFallbackReason,
  attempt: number,
  signal?: AbortSignal,
  onTransport?: (transport: "direct" | "buffered") => void,
): Promise<string> {
  assertAuthGeneration(generation, signal);
  if (isAsrQuotaCooling()) throw new AsrQuotaError();
  const interactionId = getInteraction(signal);
  const bufferedStarted = performance.now();
  const requestSignal = withTimeout(signal, 45_000);
  onTransport?.("buffered");
  try {
    const headers = { "Content-Type": "application/octet-stream", "X-Client-Id": getClientId(), ...authHeader(), ...traceHeaders(signal) };
    assertAuthGeneration(generation, signal);
    const res = await fetch(`${BASE_URL}/api/asr`, {
      method: "POST",
      headers,
      body: pcm,
      signal: requestSignal,
    });
    assertAuthGeneration(generation, requestSignal);
    if (!res.ok) {
      let detail = "";
      try {
        const body = await res.clone().json() as { detail?: unknown };
        detail = typeof body.detail === "string" ? body.detail : "";
      } catch { /* non-JSON provider error */ }
      const provider = detail.match(/iFlytek ASR error (\d+)/);
      if (provider) throw asrProviderError(Number(provider[1]), detail);
      if (res.status === 408 || res.status === 504 || /timed? ?out|超时/i.test(detail)) {
        throw new DOMException("Recognition deadline", "TimeoutError");
      }
      throw new Error(`asr failed: ${res.status}`);
    }
    const data = (await res.json()) as { text: string };
    assertAuthGeneration(generation, requestSignal);
    const hasText = Boolean(data.text.trim());
    reportTiming("asr.attempt", performance.now() - bufferedStarted, {
      engine: "xfyun", transport: "buffered", interactionId, stage: "http_buffered", attempt,
      audio_bytes: pcm.byteLength, result_class: hasText ? "nonempty" : "empty", fallback_reason: fallbackReason,
      ...(hasText ? { outcome: "ok" } : { outcome: "error", asr_reason: "empty" }),
    });
    return data.text;
  } catch (error) {
    reportTiming("asr.attempt", performance.now() - bufferedStarted, {
      engine: "xfyun", transport: "buffered", interactionId, stage: "http_buffered", attempt,
      audio_bytes: pcm.byteLength, fallback_reason: fallbackReason,
      ...asrFailure(error, requestSignal, generation !== getAuthGeneration()),
    });
    assertAuthGeneration(generation, requestSignal);
    throw error;
  }
}

export interface PhonemeScore {
  label: string;
  ok: boolean;
}

export interface WordScore {
  word: string;
  score: number;
  phonemes?: PhonemeScore[];
}

export interface PronunciationResult {
  overall: number;
  accuracy: number;
  fluency: number;
  integrity: number;
  standard: number;
  words: WordScore[];
}

/** Score how well the given 16 kHz PCM reads `text` (iFlytek ISE). */
export async function postPronunciation(
  text: string,
  pcm: ArrayBuffer,
  signal?: AbortSignal,
  entry?: "turn_correction" | "follow_read",
): Promise<PronunciationResult> {
  const generation = getAuthGeneration();
  assertAudioWithinLimit(pcm);
  const query = new URLSearchParams({ text });
  if (entry) query.set("entry", entry);
  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Client-Id": getClientId(), ...authHeader(), ...traceHeaders(signal) },
    body: pcm,
    signal: withTimeout(signal, 45_000),
  };
  assertAuthGeneration(generation, signal);
  const res = await fetch(`${BASE_URL}/api/pronunciation?${query.toString()}`, init);
  assertAuthGeneration(generation, signal);
  if (!res.ok) throw new Error(`pronunciation failed: ${res.status}`);
  const result = (await res.json()) as PronunciationResult;
  assertAuthGeneration(generation, signal);
  return result;
}
