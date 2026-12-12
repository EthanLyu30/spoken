/** Only bounded categories and numeric provider codes leave the browser. */
export const ASR_OPERATIONS = ["asr.transcribe", "asr.finalize", "asr.attempt"] as const;
export const ASR_STAGES = ["authorize", "open", "stream", "stream_final", "whole_clip", "http_buffered"] as const;
export const ASR_REASONS = [
  "empty", "incomplete", "early_final", "timeout", "disconnect", "provider_error",
  "http_error", "unavailable", "cancelled", "user_cancelled", "quota_cooldown", "unknown",
] as const;
export type AsrReason = typeof ASR_REASONS[number];

const MIC_STATES = ["live", "muted", "disabled", "ended", "unknown"] as const;
const LIVE_STATES = ["empty_final", "early_final", "failed", "unavailable", "local"] as const;
export type AsrInput = ReturnType<typeof import("./incrementalPcm").summarizeAsrInput> & {
  turn_end?: "silence" | "limit";
  mic_state?: typeof MIC_STATES[number];
  partial_seen?: boolean;
  live_state?: typeof LIVE_STATES[number];
};

/** Rebuild from an allowlist on both initial delivery and untrusted storage replay. */
export function safeAsrInput(value: unknown): AsrInput | undefined {
  if (!value || typeof value !== "object") return;
  const { clip_ms, active_ms, longest_active_ms, leading_quiet_ms, trailing_quiet_ms,
    peak_dbfs, rms_dbfs, clipped_permille, turn_end, mic_state, partial_seen, live_state } = value as AsrInput;
  const valid = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  if (!valid(clip_ms, 0, 180000) || !valid(active_ms, 0, clip_ms) || !valid(longest_active_ms, 0, active_ms)
    || !valid(leading_quiet_ms, 0, clip_ms) || !valid(trailing_quiet_ms, 0, clip_ms)
    || (active_ms > 0 && leading_quiet_ms + active_ms + trailing_quiet_ms > clip_ms)
    || !valid(peak_dbfs, -100, 0) || !valid(rms_dbfs, -100, 0) || !valid(clipped_permille, 0, 1000)) return;
  return {
    clip_ms, active_ms, longest_active_ms, leading_quiet_ms, trailing_quiet_ms, peak_dbfs, rms_dbfs, clipped_permille,
    turn_end: turn_end === "silence" || turn_end === "limit" ? turn_end : undefined,
    mic_state: MIC_STATES.find(s => s === mic_state),
    partial_seen: typeof partial_seen === "boolean" ? partial_seen : undefined,
    live_state: LIVE_STATES.find(s => s === live_state),
  };
}

export const ASR_FALLBACK_REASONS = [
  "none", "timeout", "disconnect", "provider_error", "empty", "early_final", "http_error", "unavailable", "unknown",
] as const;
export type AsrFallbackReason = typeof ASR_FALLBACK_REASONS[number];
export const asrFallbackReason = (reason: AsrReason): AsrFallbackReason =>
  ASR_FALLBACK_REASONS.find(value => value === reason) ?? "unknown";

/** The direct route was skipped before authorization or socket creation. */
export class DirectAsrCooldownError extends Error {
  constructor() { super("Direct ASR is cooling down"); this.name = "DirectAsrCooldownError"; }
}

/** A provider final received while the caller was still sending audio. */
export class AsrEarlyFinalError extends Error {
  constructor() { super("ASR ended before the end marker"); this.name = "AsrEarlyFinalError"; }
}

export class AsrUserCancellation extends DOMException {
  constructor() { super("User ended the call", "AbortError"); }
}

export function asrFailure(error: unknown, signal?: AbortSignal, closed = false): {
  outcome: "error" | "timeout" | "cancelled";
  asr_reason: AsrReason;
  provider_code?: number;
} {
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  const reason = signal?.reason;
  if (reason instanceof AsrUserCancellation || error instanceof AsrUserCancellation) {
    return { outcome: "cancelled", asr_reason: "user_cancelled" };
  }
  if (reason?.name === "TimeoutError") return { outcome: "timeout", asr_reason: "timeout" };
  if (closed || signal?.aborted || name === "AbortError") return { outcome: "cancelled", asr_reason: "cancelled" };
  if (name === "TimeoutError") return { outcome: "timeout", asr_reason: "timeout" };
  if (name === "AsrEarlyFinalError") return { outcome: "error", asr_reason: "early_final" };
  const code = (error as { providerCode?: unknown } | null)?.providerCode;
  if (typeof code === "number" && Number.isInteger(code) && code > 0 && code <= 99_999) {
    return { outcome: "error", asr_reason: "provider_error", provider_code: code };
  }
  if (name === "AsrQuotaError") return { outcome: "error", asr_reason: "quota_cooldown" };
  if (name === "IncompleteTranscriptionError") return { outcome: "error", asr_reason: "incomplete" };
  const message = error instanceof Error ? error.message : "";
  if (/timed? ?out|超时/i.test(message)) return { outcome: "timeout", asr_reason: "timeout" };
  if (/disconnect|closed|network|fetch|connection (?:failed|error)/i.test(message)) return { outcome: "error", asr_reason: "disconnect" };
  if (/no (audio|transcript)|empty/i.test(message)) return { outcome: "error", asr_reason: "empty" };
  if (/unavailable|cooling down/i.test(message)) return { outcome: "error", asr_reason: "unavailable" };
  if (/asr failed/i.test(message)) return { outcome: "error", asr_reason: "http_error" };
  return { outcome: "error", asr_reason: "unknown" };
}
