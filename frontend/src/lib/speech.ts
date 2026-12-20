/** Whole-reply speech: one native utterance or one complete audio file. */
import { useVoice } from "../store/voice";
import { beginSpeechPlayback, type SpeechPlayback } from "../store/speechPlayback";
import { resolveVoiceMode } from "./voiceResolver";
import { float32ToWavBlob } from "./localSpeech/audio";
import { isLocalSpeechModelReady, localSpeechCoordinator } from "./localSpeech/runtime";
import { bindInteraction, newInteractionId, reportTiming, NATIVE_ERRORS, type NativeDiagnostic, type NativeEndDiagnostic, type SpeechCompletionDiagnostic, type VoiceAvailability } from "./telemetry";

export interface Speaking {
  readonly status?: SpeechPlayback;
  readonly failed?: boolean;
  done: Promise<void>;
  stop: () => void;
}
export interface SpeechQueue {
  readonly status?: SpeechPlayback;
  /** Cache cumulative text; audio starts only when end supplies final text. */
  feed: (full: string) => void;
  /** Explicitly opt in to starting the first complete browser sentence early. */
  startEarly?: () => void;
  end: (full: string) => Promise<void>;
  started: Promise<void>;
  stop: () => void;
  readonly failed?: boolean;
}

function firstCompleteSentence(text: string): string | null {
  // A streaming buffer edge is not a sentence boundary: the next chunk may
  // extend "$3." to "$3.50". Require following text; end() handles the final
  // sentence when generation is actually complete.
  const match = text.match(/^[\s\S]*?[.!?](?=\s+["“'A-Z])/);
  if (!match) return null;
  const sentence = match[0].trim();
  if (sentence.length < 3) return null;
  const lastWord = sentence.slice(0, -1).trim().split(/\s+/).at(-1)?.replace(/[^A-Za-z.]/g, "") ?? "";
  if (/^(mr|mrs|ms|dr|prof|sr|jr|st|vs|e\.g|i\.e)\.?$/i.test(lastWord)) return null;
  return sentence;
}
type VoiceSettings = ReturnType<typeof useVoice.getState>;
const hasSpeech = () => typeof window !== "undefined" &&
  typeof window.speechSynthesis?.getVoices === "function" &&
  typeof SpeechSynthesisUtterance === "function";

function browserVoiceList(): { voices: SpeechSynthesisVoice[]; unavailable?: VoiceAvailability } {
  if (!hasSpeech()) return { voices: [], unavailable: "unsupported" };
  try {
    const all = window.speechSynthesis.getVoices();
    const voices = all.filter(v => /^en(?:[-_]|$)/i.test(v.lang));
    return voices.length ? { voices } : { voices, unavailable: all.length ? "no_english_voice" : "empty_list" };
  } catch { return { voices: [], unavailable: "lookup_failed" }; }
}
export function listBrowserVoices(): SpeechSynthesisVoice[] {
  return browserVoiceList().voices;
}
export function primeBrowserVoices(onReady?: () => void): () => void {
  if (!hasSpeech()) { onReady?.(); return () => {}; }
  const synth = window.speechSynthesis;
  const handler = () => onReady?.();
  // Online/Natural voices can arrive after the initial system voice list.
  synth.addEventListener?.("voiceschanged", handler);
  handler();
  return () => synth.removeEventListener?.("voiceschanged", handler);
}
function voiceSource() {
  return {
    subscribe: (callback: () => void) => {
      if (!hasSpeech()) return () => undefined;
      window.speechSynthesis.addEventListener?.("voiceschanged", callback);
      return () => window.speechSynthesis.removeEventListener?.("voiceschanged", callback);
    },
    timeoutMs: hasSpeech() ? 2_000 : 0,
  };
}

function discoverBrowserVoice(signal: AbortSignal) {
  const startedAt = performance.now();
  const diagnostic: SpeechCompletionDiagnostic = {};
  return resolveVoiceMode("browser", {
    ...voiceSource(),
    listEnglishVoices: () => {
      const list = browserVoiceList();
      diagnostic.voice_initial_state ??= list.unavailable ?? "english_available";
      return list.voices;
    },
    onSettled: trigger => {
      diagnostic.voice_discovery_trigger = trigger;
      diagnostic.voice_discovery_ms = performance.now() - startedAt;
    },
  }, signal).then(mode => ({ mode, diagnostic }));
}
const isEnhancedVoice = (voice: SpeechSynthesisVoice) => /natural|neural|google|enhanced|premium/i.test(voice.name);

function pickBrowserVoice(voices: SpeechSynthesisVoice[], uri: string | null): SpeechSynthesisVoice | null {
  const selected = uri ? voices.find(v => v.voiceURI === uri) : undefined;
  if (selected) return selected;
  const score = (voice: SpeechSynthesisVoice) =>
    (isEnhancedVoice(voice) ? 100 : 0) +
    (voice.lang.toLowerCase() === "en-us" ? 10 : 0);
  return [...voices].sort((a, b) => score(b) - score(a))[0] ?? null;
}

/** Re-read the English list after a failure. Voice objects may be replaced
 * during discovery. A selected device voice must not opt into online TTS. */
function backupVoice(first: SpeechSynthesisVoice, settings: VoiceSettings) {
  const locale = (v: SpeechSynthesisVoice) => v.lang.toLowerCase().replace("_", "-");
  const allowOnline = settings.engine === "browser" && (!settings.browserVoiceURI || first.localService === false);
  const candidates = listBrowserVoices().filter(v => {
    if (!allowOnline && v.localService !== true) return false;
    if (first.voiceURI && v.voiceURI) return first.voiceURI !== v.voiceURI;
    return first.name !== v.name || locale(first) !== locale(v);
  });
  // Standard device voices first, then other local voices, then browser
  // online voices. Prefer the original accent within a group.
  const rank = (v: SpeechSynthesisVoice) =>
    (v.localService === true ? (isEnhancedVoice(v) ? 2 : 4) : 0) + Number(locale(v) === locale(first));
  return candidates.sort((a, b) => rank(b) - rank(a))[0];
}

function speakBrowser(text: string, settings: VoiceSettings, voice: SpeechSynthesisVoice, onStarted: () => void, onOutcome: (duration: number, diagnostic: NativeDiagnostic, outcome: "ok" | "error" | "cancelled") => void, onTerminal: (duration: number, diagnostic: NativeEndDiagnostic, outcome: "ok" | "error" | "cancelled") => void): Speaking & {readonly canRecoverStartup: boolean} {
  const synth = window.speechSynthesis;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  utterance.rate = 0.7 + ((settings.speed ?? 50) / 100) * 0.8;
  utterance.pitch = 0.6 + ((settings.pitch ?? 50) / 100) * 0.9;
  let failed = false, finished = false, started = false;
  let recoverableStartup = false;
  let progressObserved = false;
  let startupTimer = 0, completionTimer = 0;
  const attemptStartedAt = performance.now();
  const completionBudget = Math.max(60_000, text.length * 150 / utterance.rate);
  let nativeRequestedAt: number | undefined;
  let pauseCount = 0, resumeCount = 0, pausedDurationMs = 0, recoveryAttempted = false;
  let pausedSince: number | undefined;
  const state = () => [synth.paused, synth.speaking, synth.pending].every(value => typeof value === "boolean")
    ? Number(synth.paused) | (Number(synth.speaking) << 1) | (Number(synth.pending) << 2) : undefined;
  const currentlyPaused = () => synth.paused;
  const visibility = (): NativeEndDiagnostic["visibility_state"] => {
    if (typeof document === "undefined") return "unknown";
    return document.visibilityState === "visible" || document.visibilityState === "hidden" ? document.visibilityState : "unknown";
  };
  const stateBefore = state();
  let startReported = false, terminalReported = false;
  const reportStart = (reason: NativeDiagnostic["reason"], error?: string, stateAfter = state()) => {
    if (startReported) return;
    startReported = true;
    onOutcome(performance.now() - (nativeRequestedAt ?? attemptStartedAt), {
      reason, state_before: stateBefore, state_after: stateAfter,
      voice_type: isEnhancedVoice(voice) ? "enhanced" : voice.localService === false ? "remote" : voice.localService === true ? "local" : "unknown",
      ...(settings.browserVoiceURI ? {voice_matched: voice?.voiceURI === settings.browserVoiceURI} : {}),
      ...(error !== undefined ? {error_code: NATIVE_ERRORS.find(code => code === error) ?? "unknown"} : {}),
    }, reason === "started" ? "ok" : reason === "cancelled" ? "cancelled" : "error");
  };
  const pausedDuration = (now: number) => Math.min(300_000, pausedDurationMs + (pausedSince === undefined ? 0 : Math.max(0, now - pausedSince)));
  const reportTerminal = (reason: NonNullable<NativeEndDiagnostic["reason"]>, error: string | undefined, stateAtEvent: number | undefined) => {
    if (terminalReported || !started) return;
    terminalReported = true;
    const now = performance.now();
    onTerminal(now - (nativeRequestedAt ?? attemptStartedAt), {
      reason,
      ...(stateAtEvent !== undefined ? {state_at_event: stateAtEvent} : {}),
      watchdog_budget_ms: Math.min(3_600_000, completionBudget),
      pause_count: pauseCount, resume_count: resumeCount,
      paused_duration_ms: pausedDuration(now), visibility_state: visibility(),
      ...(error !== undefined ? {error_code: NATIVE_ERRORS.find(code => code === error) ?? "unknown"} : {}),
    }, reason === "end" ? "ok" : reason === "cancelled" ? "cancelled" : "error");
  };
  let settle: () => void = () => {};
  const done = new Promise<void>(resolve => { settle = resolve; });
  const finish = () => {
    if (finished) return;
    finished = true;
    window.clearTimeout(startupTimer);
    window.clearTimeout(completionTimer);
    utterance.onstart = utterance.onend = utterance.onerror = utterance.onpause = utterance.onresume = null;
    utterance.onboundary = utterance.onmark = null;
    settle();
  };
  const cancelNative = () => {
    finish(); // Detach handlers before cancel can synchronously emit callbacks.
    try { synth.cancel(); } catch { /* the task must still settle */ }
  };
  const failStartup = (reason: NativeDiagnostic["reason"], error?: string) => {
    if (finished) return;
    failed = true;
    recoverableStartup = !started && !progressObserved && (reason === "end_before_start" || reason === "startup_timeout" ||
      (reason === "speech_error" && ["network", "synthesis-unavailable", "synthesis-failed", "voice-unavailable", "language-unavailable"].includes(error ?? "")));
    const stateAtEvent = state();
    cancelNative();
    reportStart(reason, error, stateAtEvent);
  };
  const failTerminal = (reason: "native_error" | "completion_timeout", error?: string) => {
    if (finished) return;
    failed = true;
    const stateAtEvent = state(); // Cancel can synchronously clear native state.
    cancelNative();
    reportTerminal(reason, error, stateAtEvent);
  };
  const markPaused = () => {
    if (finished || !started || pausedSince !== undefined) return;
    pausedSince = performance.now();
    pauseCount = Math.min(100, pauseCount + 1);
  };
  const markResumed = () => {
    if (finished || !started || pausedSince === undefined) return;
    const now = performance.now();
    pausedDurationMs += Math.max(0, now - pausedSince);
    pausedSince = undefined;
    if (resumeCount < pauseCount) resumeCount = Math.min(100, resumeCount + 1);
  };
  const completionWatchdog = () => {
    if (finished) return;
    // A visible, paused engine gets one bounded nudge; every other state keeps
    // the original deadline. There is never a replay or periodic pause/resume.
    if (!recoveryAttempted && synth.paused === true && visibility() === "visible") {
      recoveryAttempted = true;
      markPaused();
      if (typeof synth.resume === "function") {
        resumeCount = Math.min(100, resumeCount + 1);
        try {
          synth.resume();
          if (currentlyPaused() === false) markResumed();
        } catch { /* grace still bounds a failed resume */ }
      }
      completionTimer = window.setTimeout(() => failTerminal("completion_timeout"), 2_000);
      return;
    }
    failTerminal("completion_timeout");
  };
  utterance.onstart = () => {
    if (finished || started) return;
    started = true;
    window.clearTimeout(startupTimer);
    if (synth.paused === true) markPaused();
    completionTimer = window.setTimeout(completionWatchdog, completionBudget);
    reportStart("started");
    onStarted();
  };
  // A missing start callback alone is not proof of silence. Never send the
  // same text again if the engine has already progressed through it.
  utterance.onboundary = utterance.onmark = () => { progressObserved = true; };
  utterance.onpause = () => { progressObserved = true; markPaused(); };
  utterance.onresume = () => { progressObserved = true; markResumed(); };
  utterance.onend = event => {
    if (finished) return;
    // Edge reports a small positive elapsedTime even on an immediate silent
    // end. Use the event's creation time, not how late JS handled it. With
    // a plausible duration and no start callback, prefer not to repeat.
    const age = event?.timeStamp - (nativeRequestedAt ?? attemptStartedAt);
    if (event?.charIndex > 0 || (event?.elapsedTime > 0 && age >= 250)) progressObserved = true;
    if (!started) { failStartup("end_before_start"); return; }
    const stateAtEvent = state();
    finish();
    reportTerminal("end", undefined, stateAtEvent);
  };
  utterance.onerror = event => {
    if (event?.charIndex > 0) progressObserved = true;
    const error = event?.error ?? "unknown";
    if (error === "canceled" || error === "interrupted") {
      if (finished) return;
      const stateAtEvent = state();
      finish();
      if (started) reportTerminal("cancelled", error, stateAtEvent);
      else reportStart("cancelled", error, stateAtEvent);
    } else if (started) failTerminal("native_error", error);
    else failStartup("speech_error", error);
  };
  startupTimer = window.setTimeout(() => failStartup("startup_timeout"), 5_000);
  try {
    // Older engines may not expose state; keep their defensive cancellation.
    if (synth.speaking !== false || synth.pending !== false) synth.cancel();
    // W3C cancel does not reset paused. Recover only a genuinely paused engine.
    if (synth.paused === true && typeof synth.resume === "function") synth.resume();
    nativeRequestedAt = performance.now();
    synth.speak(utterance);
  } catch { failStartup("speak_exception", "unknown"); }
  return { done, get failed() { return failed; }, get canRecoverStartup() { return recoverableStartup; }, stop: () => {
    if (finished) return;
    const stateAtEvent = state(); // Sample before cancel, including native pending/speaking bits.
    cancelNative();
    if (started) reportTerminal("cancelled", undefined, stateAtEvent);
    else reportStart("cancelled", undefined, stateAtEvent);
  } };
}
function playUrl(url: string, onStarted: (durationMs: number) => void): Speaking {
  const audio = new Audio(url);
  let failed = false, finished = false, started = false;
  let playRequestedAt = 0;
  let settle: () => void = () => {};
  const done = new Promise<void>(resolve => { settle = resolve; });
  const cleanup = () => {
    if (finished) return;
    finished = true;
    audio.onplaying = audio.onended = audio.onerror = null;
    URL.revokeObjectURL(url);
    settle();
  };
  audio.onplaying = () => {
    if (finished || started) return;
    started = true;
    onStarted(performance.now() - playRequestedAt);
  };
  audio.onended = cleanup;
  audio.onerror = () => { failed = true; cleanup(); };
  try { playRequestedAt = performance.now(); void audio.play().catch(() => { failed = true; cleanup(); }); }
  catch { failed = true; cleanup(); }
  return { done, get failed() { return failed; }, stop: () => {
    if (finished) return;
    try { audio.pause(); } finally { cleanup(); }
  } };
}
async function fetchKokoroUrl(text: string, speed: number | null): Promise<string> {
  const { synthesizeWithKokoro } = await import("./localSpeech/kokoro");
  const output = await synthesizeWithKokoro(text, 0.8 + ((speed ?? 50) / 100) * 0.4);
  return URL.createObjectURL(float32ToWavBlob(output.audio, output.sampleRate));
}
let current: Speaking | null = null;

export interface SpeechPreparation {
  consume: () => ReturnType<typeof discoverBrowserVoice> | undefined;
  dispose: () => void;
}
/** Browser voice discovery only; never owns playback or synthesizes text. */
export function prepareSpeech(signal?: AbortSignal): SpeechPreparation {
  const controller = new AbortController();
  let consumed = false;
  const dispose = () => { controller.abort(); signal?.removeEventListener("abort", dispose); };
  if (signal?.aborted) dispose();
  else signal?.addEventListener("abort", dispose, {once: true});
  const discovery = discoverBrowserVoice(controller.signal);
  return {dispose, consume: () => {
    if (consumed || controller.signal.aborted) return undefined;
    consumed = true;
    return discovery;
  }};
}
export interface SpeechContext {
  preparation?: SpeechPreparation;
  interactionId?: string;
  submittedAt?: number;
}
export function createSpeechQueue(_scenarioId?: string, interactionId = newInteractionId(), context?: SpeechContext): SpeechQueue {
  current?.stop();
  const requestedAt = performance.now();
  const settings = useVoice.getState();
  const playback = beginSpeechPlayback(settings.engine);
  let buffered = "", noMore = false, stopped = false, settled = false, failed = false;
  let firstAt: number | undefined, finalTextAt: number | undefined;
  let engine: "browser" | "local" | "unknown" = "unknown";
  let transport: "local" | "unknown" = "unknown";
  let active: Speaking | null = null;
  let earlyEnabled = false, earlyText = "";
  let releaseEarly: () => void = () => {};
  const earlyReady = new Promise<void>(resolve => { releaseEarly = resolve; });
  const controller = new AbortController();
  bindInteraction(controller.signal, interactionId);
  // Discovery overlaps model generation; synthesis still requires final text.
  // Local remains opt-in and prepares the same browser fallback if unavailable.
  const preparation = context?.preparation;
  controller.signal.addEventListener("abort", () => preparation?.dispose(), {once: true});
  const preparedDiscovery = preparation?.consume() ?? discoverBrowserVoice(controller.signal);
  let provideText: (text: string) => void = () => {};
  const finalText = new Promise<string>(resolve => { provideText = resolve; });
  let markStarted: () => void = () => {};
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let cancel: () => void = () => {};
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  const didStart = () => {
    if (stopped || firstAt !== undefined) return;
    firstAt = performance.now();
    playback.update({phase:"speaking"});
    reportTiming("speech.first_audio", firstAt - requestedAt, {engine, transport, interactionId});
    if (context?.submittedAt !== undefined) reportTiming("speech.request_to_audio", firstAt - context.submittedAt, {engine, transport, interactionId});
    if (finalTextAt !== undefined && firstAt >= finalTextAt) reportTiming("speech.final_text_to_audio", firstAt - finalTextAt, {engine, transport, interactionId});
    markStarted();
  };
  const reportNativeStart = (duration: number, diagnostic: NativeDiagnostic, outcome: "ok" | "error" | "cancelled") => {
    if (outcome === "cancelled") stopped = true;
    reportTiming("speech.native_start", duration, {engine: "browser", transport: "unknown", interactionId, outcome, ...diagnostic});
  };
  const reportNativeEnd = (duration: number, diagnostic: NativeEndDiagnostic, outcome: "ok" | "error" | "cancelled") => {
    if (outcome === "cancelled") stopped = true;
    reportTiming("speech.native_end", duration, {engine: "browser", transport: "unknown", interactionId, outcome, ...diagnostic});
  };
  let browserRecovery: NativeDiagnostic | undefined;
  let fallbackVoiceURI: string | undefined;
  let voiceAvailability: VoiceAvailability | undefined;
  let failureStage: NonNullable<SpeechCompletionDiagnostic["speech_failure_stage"]> = "queue";
  const speechDiagnostics: SpeechCompletionDiagnostic = {};
  const captureFallbackFailure = (diagnostic: NativeDiagnostic | NativeEndDiagnostic, outcome: string) => {
    const reason = diagnostic.reason;
    if (outcome !== "error" || !reason || reason === "started" || reason === "end" || reason === "cancelled") return;
    speechDiagnostics.speech_fallback_failure = reason;
    speechDiagnostics.speech_fallback_error_code = diagnostic.error_code;
  };
  const reportFallbackStart: typeof reportNativeStart = (duration, diagnostic, outcome) => {
    captureFallbackFailure(diagnostic, outcome);
    reportNativeStart(duration, diagnostic, outcome);
  };
  const reportFallbackEnd: typeof reportNativeEnd = (duration, diagnostic, outcome) => {
    captureFallbackFailure(diagnostic, outcome);
    reportNativeEnd(duration, diagnostic, outcome);
  };
  const resolveBrowserVoice = async () => {
    failureStage = "voice_discovery";
    const start = performance.now();
    const { mode, diagnostic } = await preparedDiscovery;
    Object.assign(speechDiagnostics, diagnostic);
    if (stopped) return null;
    let list = browserVoiceList();
    if (!list.voices.length && mode.kind === "browser") {
      // The OS may replace its list between preparation and playback.
      const { diagnostic: retry } = await discoverBrowserVoice(controller.signal);
      speechDiagnostics.voice_recheck_ms =
        (speechDiagnostics.voice_recheck_ms ?? 0) + (retry.voice_discovery_ms ?? 0);
      speechDiagnostics.voice_recheck_trigger = retry.voice_discovery_trigger;
      if (stopped) return null;
      list = browserVoiceList();
    }
    voiceAvailability = list.unavailable;
    const voice = pickBrowserVoice(list.voices, settings.browserVoiceURI);
    reportTiming("speech.voice_resolution", performance.now() - start, {
      engine: voice ? "browser" : "unknown", transport: "unknown", interactionId,
    });
    return voice;
  };
  const playBrowser = async (text: string, voice: SpeechSynthesisVoice): Promise<{voice: SpeechSynthesisVoice; failed: boolean}> => {
    failureStage = "native_start";
    const onStarted = () => {
      failureStage = "native_end";
      playback.update({phase: "speaking"});
      didStart();
    };
    // Report the initial failure on the playback result if a backup runs.
    const startup: {error?: [number, NativeDiagnostic, "error"]} = {};
    const captureStart = (duration: number, diagnostic: NativeDiagnostic, outcome: "ok" | "error" | "cancelled") => {
      if (outcome === "error") startup.error = [duration, diagnostic, "error"];
      else reportNativeStart(duration, diagnostic, outcome);
    };
    const continuingFallback = fallbackVoiceURI === voice.voiceURI;
    const first = speakBrowser(text, settings, voice, onStarted,
      continuingFallback ? reportFallbackStart : captureStart, continuingFallback ? reportFallbackEnd : reportNativeEnd);
    active = first;
    await first.done;
    const flushStartError = () => { if (startup.error) reportNativeStart(...startup.error); };
    // Edge can end even a standard local voice without starting it. Bound
    // recovery to one alternate per reply, before this segment has spoken.
    if (stopped) return {voice, failed: Boolean(first.failed)};
    if (!first.canRecoverStartup || browserRecovery) {
      flushStartError();
      return {voice, failed: Boolean(first.failed)};
    }
    const fallback = backupVoice(voice, settings);
    if (!fallback) {
      if (!speechDiagnostics.speech_fallback) speechDiagnostics.speech_fallback = "no_local_voice";
      flushStartError();
      return {voice, failed: Boolean(first.failed)};
    }
    // Attach the original failure to the single playback result. A recovered
    // startup remains diagnosable without adding a second failed playback.
    browserRecovery = startup.error?.[1] ?? {};
    fallbackVoiceURI = fallback.voiceURI;
    speechDiagnostics.speech_fallback = "attempted";
    failureStage = "native_start";
    playback.update({phase: "preparing", voice: fallback.name, fallbackReason: "browser-voice-unavailable",
      fallbackOnline: fallback.localService !== true});
    if (stopped) return {voice, failed: false};
    active = speakBrowser(text, settings, fallback, onStarted, reportFallbackStart, reportFallbackEnd);
    await active.done;
    return {voice: fallback, failed: Boolean(active.failed)};
  };
  const consumer = (async () => {
    let completed = false;
    try {
      await earlyReady;
      if (stopped) return;
      const early = earlyText.trim();
      if (early) {
        // The first complete sentence can start while the model is still
        // streaming. Resolve the browser voice before speaking it, then speak
        // only the remaining text once the final reply arrives.
        let browserVoice = await resolveBrowserVoice();
        if (browserVoice) {
          preparation?.dispose();
          engine = "browser"; transport = "unknown";
          playback.update({effectiveEngine:"browser",voice:browserVoice.name,
            fallbackReason:settings.engine === "local" ? "local-unavailable" : null});
          const earlyPlayback = await playBrowser(early, browserVoice);
          browserVoice = earlyPlayback.voice;
          if (stopped) return;
          if (earlyPlayback.failed) {
            failed = true;
            return;
          }
          const final = (await finalText).trim();
          const remainder = final.startsWith(early) ? final.slice(early.length).trim() : final.trim();
          if (remainder && !stopped) {
            const remainderPlayback = await playBrowser(remainder, browserVoice);
            failed = remainderPlayback.failed && !stopped;
          }
          completed = !stopped && !failed;
          return;
        }
        // No browser voice: fall through and use the normal whole-reply path.
      }
      const text = (await finalText).trim();
      if (stopped || !text) return;
      playback.update({phase:"preparing"});
      let url: string | undefined;
      let localSynthesisFailed = false;
      if (settings.engine === "local" && isLocalSpeechModelReady("kokoro")) {
        try {
          engine = "local"; transport = "local";
          playback.update({effectiveEngine:"local",voice:"Kokoro · Heart"});
          url = await fetchKokoroUrl(text, settings.speed);
        } catch (error) {
          localSynthesisFailed = true;
          localSpeechCoordinator.markError("kokoro",error);
          if (stopped) return;
        }
      }
      const browserVoice = url ? null : await resolveBrowserVoice();
      if (stopped) { if (url) URL.revokeObjectURL(url); return; }
      if (browserVoice) {
        preparation?.dispose();
        engine = "browser"; transport = "unknown";
        playback.update({effectiveEngine:"browser",voice:browserVoice.name,
          fallbackReason:settings.engine === "local" ? "local-unavailable" : null});
        const result = await playBrowser(text, browserVoice);
        failed = result.failed && !stopped;
      } else if (url) {
        failureStage = "local_playback";
        preparation?.dispose();
        if (stopped) { URL.revokeObjectURL(url); return; }
        active = playUrl(url, duration => {
          reportTiming("speech.play_start", duration, {engine, transport, interactionId});
          didStart();
        });
        await active.done;
        failed = Boolean(active.failed) && !stopped;
      } else {
        failed = true;
        if (localSynthesisFailed) failureStage = "local_synthesis";
        playback.update({effectiveEngine:null,voice:null,
          fallbackReason:voiceAvailability === "unsupported" ? "browser-unsupported" : "browser-unavailable"});
        return;
      }
      completed = !stopped;
    } catch (error) {
      failed = !stopped;
      if (!stopped) throw error;
    } finally {
      controller.abort(); // Also releases unused/pending browser discovery.
      settled = true;
      if (!stopped && failed && engine === "browser" && firstAt === undefined) {
        playback.update({fallbackReason:"browser-start-failed"});
      }
      playback.update({phase:stopped ? "cancelled" : failed || (buffered.trim() && firstAt === undefined) ? "error" : "completed"});
      if (buffered.trim()) {
        const finishedAt = performance.now();
        const outcome = stopped ? "cancelled" : completed && firstAt !== undefined && !failed ? "ok" : "error";
        if (firstAt !== undefined) reportTiming("speech.playback", finishedAt - firstAt, {engine, transport, interactionId, outcome});
        reportTiming("speech.complete", finishedAt - requestedAt, {
          engine, transport, interactionId, outcome, playback_started: firstAt !== undefined, voice_availability: voiceAvailability,
          speechDiagnostics: { ...speechDiagnostics, speech_failure_stage: outcome === "error" ? failureStage : undefined },
          reason: browserRecovery?.reason, error_code: browserRecovery?.error_code, voice_type: browserRecovery?.voice_type,
        });
      }
    }
  })();
  void consumer.catch(() => undefined);
  const done = Promise.race([consumer, cancelled]);
  void done.catch(() => undefined);
  const armEarly = () => {
    if (!earlyEnabled || earlyText || stopped || noMore) return;
    const sentence = firstCompleteSentence(buffered);
    if (sentence) {
      earlyText = sentence;
      releaseEarly();
    }
  };
  const queue: SpeechQueue = {
    get status() { return playback.status; },
    feed: full => {
      if (stopped || noMore) return;
      buffered = full;
      armEarly();
    },
    startEarly: () => {
      if (earlyEnabled || stopped || noMore || settled || settings.engine !== "browser") return;
      earlyEnabled = true;
      armEarly();
    },
    end: full => {
      if (!stopped && !noMore) { noMore = true; buffered = full; finalTextAt = performance.now(); provideText(full); }
      releaseEarly();
      return done;
    },
    started,
    get failed() { return failed; },
    stop: () => {
      if (stopped || settled) return;
      stopped = true; controller.abort();
      playback.update({phase:"cancelled"});
      releaseEarly();
      try { active?.stop(); } catch { /* cancellation must always settle */ }
      provideText(""); cancel();
    },
  };
  current = {done: consumer.catch(() => undefined), stop: queue.stop};
  return queue;
}
export function speakText(text: string, scenarioId?: string, context?: SpeechContext): Speaking {
  const queue = createSpeechQueue(scenarioId, context?.interactionId, context);
  return {done: queue.end(text).catch(() => undefined), stop: queue.stop, get failed() { return queue.failed; }, get status() { return queue.status; }};
}
export function stopSpeaking(): void {
  current?.stop();
  current = null;
}
