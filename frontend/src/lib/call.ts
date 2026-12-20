/**
 * Hands-free "call mode": keep the mic open, detect end-of-utterance with a
 * simple energy-based VAD, then transcribe -> respond -> speak -> resume.
 * Turn-based (not full-duplex): the mic is ignored while Pip thinks/speaks.
 *
 * Resilience: the AudioContext is kept resumed, the mic is re-acquired if its
 * track drops, and each turn has one bounded complete-recording recovery.
 */
import { flatten, floatToPcm16, measureMicStart, resampleTo16k } from "./recorder";
import { openAsrStream, type AsrStream } from "./asrStream";
import { createCaptureProcessor, type CaptureProcessor } from "./audioCapture";
import { bindInteraction, newInteractionId, reportTiming } from "./telemetry";
import { assertAuthGeneration, getAuthGeneration, subscribeAuthGeneration } from "./authToken";
import { asrTurnBudgetMs } from "./transcribe";
import { hasSustainedAudio, summarizeAsrInput } from "./incrementalPcm";
import { ASR_QUOTA_MESSAGE, isAsrQuotaError } from "./asrQuota";
import { asrFailure, asrFallbackReason, AsrUserCancellation, type AsrFallbackReason, type AsrInput } from "./asrDiagnostics";

export type CallPhase = "listening" | "thinking" | "speaking" | "reconnecting";

export interface CallCallbacks {
  onPhase: (p: CallPhase) => void;
  /** Buffered transcription using the engine selected at utterance start. */
  transcribe: (pcm: ArrayBuffer, engine: "local" | "cloud", signal: AbortSignal, liveFailure?: AsrFallbackReason) => Promise<string>;
  /** Read once when speech starts; the selected engine is fixed for that turn. */
  preferLocalAsr?: () => boolean;
  /**
   * Live, growing transcript while the user is still speaking. Best-effort:
   * only fires when streaming ASR is available, so the UI must treat it as a
   * preview that's superseded by the final transcribe/reply.
   */
  onPartial?: (text: string) => void;
  /**
   * Generate Pip's reply to `userText` AND speak it (sentence-by-sentence).
   * Resolves once playback settles, with "cancelled" if it was interrupted. `onSpeaking` fires when
   * the first audio is about to play, so the caller can flip the phase chip from
   * "thinking" to "speaking". Folding generation + speech into one step lets the
   * first sentence play while the rest is still being generated.
   */
  reply: (
    userText: string,
    pcm: ArrayBuffer,
    onSpeaking: () => void,
    signal: AbortSignal,
  ) => Promise<void | "cancelled">;
  /**
   * Stop in-flight speech and discard unfinished reply text on barge-in or a
   * microphone disconnect. Barge-in is only armed when this is provided.
   */
  interrupt?: () => void;
  onError: (message: string, status?: "ended") => void;
}

export interface VoiceCall {
  end: (reason?: "user") => void;
}

const SILENCE_THRESHOLD = 0.012; // RMS below this counts as silence
// Keep a little headroom over natural mid-sentence pauses: the fixed call
// fixture has an 800ms pause between "breakfast sandwich" and "Can I pay by
// card?". At 650ms that pause ended the turn; 900ms keeps it in one utterance
// while adding only 250ms to a normal end-of-turn wait.
const END_SILENCE_MS = 900;
// The whole turn is already retained for recovery if the direct final stalls.
const DIRECT_CALL_FINAL_TIMEOUT_MS = 2_500;
const MIN_SPEECH_MS = 180; // include brief answers such as "yes" and "no"
const MAX_UTTER_MS = 15000; // safety cap
const LEADING_SILENCE_DROP_MS = 4000; // drop long leading silence
const KEEPALIVE_MS = 3000; // poll to resume a suspended context
const MAX_RECONNECT = 3;
// Barge-in: let the user cut in while Pip is speaking. We require a clearly
// LOUDER and SUSTAINED signal than the normal VAD, because the mic still picks
// up some of Pip's own voice from the speakers (even with echo cancellation on);
// a low bar would make Pip interrupt itself. Tune these if real-world testing
// shows misfires (raise) or sluggish cut-ins (lower).
const BARGE_IN_RMS = 0.05; // must be well above residual TTS echo
const BARGE_IN_MS = 240;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function microphoneState(track?: MediaStreamTrack): AsrInput["mic_state"] {
  if (!track) return "unknown";
  if (track.readyState === "ended") return "ended";
  if (track.enabled === false) return "disabled";
  if (track.muted) return "muted";
  return track.readyState === "live" ? "live" : "unknown";
}

export async function startVoiceCall(cb: CallCallbacks, signal?: AbortSignal): Promise<VoiceCall> {
  const identityGeneration = getAuthGeneration();
  const lifetime = new AbortController();
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let unsubscribeIdentity = () => {};
  const AudioCtx: typeof AudioContext =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

  let ended = false;
  let speaking = false; // Pip is currently reading a reply aloud (barge-in armed)
  let bargeMs = 0; // accumulated loud-speech time during Pip's turn
  let reconnecting = false;
  let rate = 16000;
  let graphGeneration = 0;
  // The active turn owns both the mic lock and its asynchronous callbacks.
  let turnController: AbortController | null = null;
  let bargeFrames: Float32Array[] = [];

  // Keep the whole recording available for recovery while sending live frames.
  let asr: AsrStream | null = null;
  let asrOpening: AbortController | null = null;
  let liveError: unknown;
  let partialSeen = false;
  let earlyFinal = false;

  function invalidateCloudStream(error?: unknown): void {
    const opening = asrOpening;
    const active = asr;
    asrOpening = null;
    asr = null;
    opening?.abort(error);
    active?.close(error);
  }

  function ensureStream(interactionId?: string): void {
    if (asr || asrOpening || ended) return;

    const opening = new AbortController();
    const { signal } = opening;
    asrOpening = opening;
    let opened: AsrStream | undefined;
    void (async () => {
      try {
        assertAuthGeneration(identityGeneration, lifetime.signal);
        bindInteraction(signal, interactionId);
        opened = await openAsrStream({
          onPartial: (t) => {
            if (asr !== opened || signal.aborted || ended) return;
            if (t.trim()) partialSeen = true;
            if (!turnController) cb.onPartial?.(t);
          },
          onClose: (error, reason) => {
            if (asr === opened) {
              if (!turnController && started) earlyFinal = reason === "early_final";
              asr = null;
              liveError = error;
            }
          },
        }, "en_us", signal, { directFinalTimeoutMs: DIRECT_CALL_FINAL_TIMEOUT_MS });
        if (ended || signal.aborted || turnController || !started) {
          opened.close();
          return;
        }
        bindInteraction(opened, interactionId);
        asr = opened;
      } catch (error) {
        if (asrOpening === opening) liveError = error;
      } finally {
        if (asrOpening === opening) asrOpening = null;
      }
    })();
  }

  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: CaptureProcessor | null = null;
  let sink: GainNode | null = null;

  // VAD state for the current utterance.
  let collected: Float32Array[] = [];
  let speechMs = 0;
  let silenceMs = 0;
  let utterMs = 0;
  let started = false;
  let utteranceUsesLocalAsr = false;
  let cloudFramesSent = 0;
  let turnInteractionId: string | undefined;
  let turnCaptureStartedAt = 0;

  const reset = () => {
    collected = [];
    speechMs = 0;
    silenceMs = 0;
    utterMs = 0;
    started = false;
    utteranceUsesLocalAsr = false;
    cloudFramesSent = 0;
  };

  const releaseTurn = () => {
    turnController = null;
    speaking = false;
    bargeMs = 0;
    bargeFrames = [];
  };

  const cancelTurn = (reason?: unknown) => {
    const controller = turnController;
    releaseTurn();
    reset();
    controller?.abort(reason);
  };

  const selectAsr = () => {
    turnCaptureStartedAt = performance.now();
    liveError = undefined;
    partialSeen = false;
    earlyFinal = false;
    utteranceUsesLocalAsr = cb.preferLocalAsr?.() ?? false;
    if (utteranceUsesLocalAsr) invalidateCloudStream();
    else if (asr) bindInteraction(asr, turnInteractionId);
    else ensureStream(turnInteractionId);
  };

  const handle = async (pcm: ArrayBuffer, useLocalAsr: boolean, sentLiveAudio: boolean, turnEnd: "limit" | "silence") => {
    if (ended || identityGeneration !== getAuthGeneration()) return;
    const startedAt = performance.now();
    const micState = microphoneState(stream?.getAudioTracks()[0]);
    let emptyInput: AsrInput | undefined;
    const interactionId = turnInteractionId ?? newInteractionId();
    let outcome: "ok" | "error" | "timeout" | "cancelled" = "ok";
    let recognizing = true;
    let firstAudio = false;
    const controller = new AbortController();
    turnController = controller;
    const { signal } = controller;
    bindInteraction(signal, interactionId);
    const asrTimer = setTimeout(() => controller.abort(new DOMException("Recognition deadline", "TimeoutError")), asrTurnBudgetMs(pcm) + 8_000);
    if (asr) bindInteraction(asr, interactionId);
    try {
      cb.onPhase("thinking");
      // Prefer the streaming final (already mid-flight); fall back to a buffered
      // POST if streaming is unavailable or yielded nothing.
      let text = "";
      let streamAttempted = false;
      let streamFailed = false;
      let liveFailure: AsrFallbackReason | undefined = earlyFinal ? "early_final" : sentLiveAudio ? "disconnect" : undefined;
      if (!useLocalAsr && liveError) {
        if (isAsrQuotaError(liveError)) throw liveError;
        liveFailure = asrFallbackReason(asrFailure(liveError).asr_reason);
      }
      if (!useLocalAsr && asrOpening) {
        // The recording ended before live ASR was ready. Retire that handshake
        // before sending the retained clip over HTTP.
        invalidateCloudStream();
        liveFailure = "unavailable";
      }
      if (!useLocalAsr && asr) {
        streamAttempted = true;
        try {
          text = (await asr.finishUtterance()).trim();
          if (!text) liveFailure = "empty";
        } catch (error) {
          if (isAsrQuotaError(error)) throw error;
          streamFailed = true;
          liveFailure = asrFallbackReason(asrFailure(error).asr_reason);
        }
      }
      assertAuthGeneration(identityGeneration, signal);
      // A relay can close or reconnect during recovery. Preserve the evidence
      // from the live attempt that actually led to this retry.
      const liveState = useLocalAsr ? "local" : earlyFinal ? "early_final" :
        streamFailed || liveError ? "failed" : streamAttempted ? "empty_final" : "unavailable";
      const hadPartial = partialSeen;
      if (!text && (!streamAttempted || streamFailed || hasSustainedAudio(pcm))) {
        // Recover at most once from the retained clip, including a live final
        // that lost audible input. Never submit partial captions as answers.
        text = (await cb.transcribe(pcm, useLocalAsr ? "local" : "cloud", signal, liveFailure)).trim();
      }
      assertAuthGeneration(identityGeneration, signal);
      clearTimeout(asrTimer);
      recognizing = false;
      if (text && !ended && !signal.aborted) {
        // reply() generates and speaks the answer; it flips us to "speaking"
        // (via the callback) as soon as the first sentence starts. That's also
        // when we arm barge-in so the user can talk over Pip.
        const playback = await cb.reply(text, pcm, () => {
          if (ended || signal.aborted || turnController !== controller) return;
          if (!firstAudio) {
            firstAudio = true;
            reportTiming("voice.first_audio", performance.now() - startedAt, { interactionId });
          }
          speaking = true;
          bargeMs = 0;
          cb.onPhase("speaking");
        }, signal);
        if (playback === "cancelled") outcome = "cancelled";
      } else if (signal.aborted || ended) outcome = "cancelled";
      else {
        emptyInput = {
          ...summarizeAsrInput(pcm), turn_end: turnEnd, mic_state: micState, partial_seen: hadPartial,
          live_state: liveState,
        };
        outcome = "error";
        cb.onError("这句没有识别出文字，请再说一次。");
      }
    } catch (error) {
      outcome = asrFailure(error, signal, ended).outcome;
      if (turnController !== controller) return;
      if (outcome === "timeout") cb.onError(recognizing ? "语音识别等待超时，请再说一次。" : "回复等待超时，请再试一次。");
      else if (outcome === "error") cb.onError(isAsrQuotaError(error) ? ASR_QUOTA_MESSAGE : "这一句没接上，继续说就好～");
    } finally {
      clearTimeout(asrTimer);
      reportTiming("voice.complete", performance.now() - startedAt, { interactionId,
        ...(emptyInput && !signal.aborted ? { asr_reason: "empty", asr_input: emptyInput } : {}),
        outcome: signal.aborted ? asrFailure(undefined, signal, ended).outcome : outcome });
      if (turnController === controller) {
        releaseTurn();
        if (!ended) cb.onPhase("listening");
      }
    }
  };

  /** Hand the turn back to the user: stop Pip's audio and resume listening. */
  const triggerBargeIn = () => {
    if (ended || !speaking) return;
    const buffered = bargeFrames;
    const speechDuration = bargeMs;
    cancelTurn();
    turnInteractionId = newInteractionId();
    collected = buffered;
    utterMs = buffered.reduce((sum, frame) => sum + frame.length / rate * 1000, 0);
    speechMs = speechDuration;
    started = true;
    selectAsr();
    cb.interrupt?.(); // stop the in-flight read-aloud
    if (!ended) cb.onPhase("listening");
  };

  /** While Pip speaks, watch for a clear, sustained signal the user is cutting in. */
  const detectBargeIn = (rms: number, frameMs: number) => {
    if (rms > BARGE_IN_RMS) {
      bargeMs += frameMs;
      if (bargeMs >= BARGE_IN_MS) triggerBargeIn();
    } else {
      bargeMs = Math.max(0, bargeMs - frameMs); // let isolated echo spikes decay
    }
  };

  const onAudio = (buf: Float32Array) => {
    if (ended || reconnecting || identityGeneration !== getAuthGeneration()) return;
    const frameMs = (buf.length / rate) * 1000;
    let sum = 0;
    for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const rms = Math.sqrt(sum / buf.length);

    if (turnController) {
      // Mic is otherwise ignored while Pip thinks/speaks — but during "speaking"
      // we listen for the user cutting in (barge-in), if the caller supports it.
      if (speaking && cb.interrupt) {
        bargeFrames.push(new Float32Array(buf));
        // Retain the lead-in, including the frame which triggers the handoff.
        while (bargeFrames.length > 1 && bargeFrames.reduce((sum, frame) => sum + frame.length / rate * 1000, 0) > 1_000) bargeFrames.shift();
        detectBargeIn(rms, frameMs);
      }
      return;
    }

    collected.push(new Float32Array(buf));
    utterMs += frameMs;

    if (rms > SILENCE_THRESHOLD) {
      if (!started) {
        turnInteractionId = newInteractionId();
        selectAsr();
      }
      speechMs += frameMs;
      silenceMs = 0;
      started = true;
    } else if (started) {
      silenceMs += frameMs;
    }

    if (!started && utterMs > LEADING_SILENCE_DROP_MS) {
      reset();
      return;
    }

    // Once the user is actually speaking, forward each frame live so iFlytek
    // transcribes in real time (captions) and the final is ready the instant
    // they stop — no separate upload round-trip.
    if (started && asr && !utteranceUsesLocalAsr) {
      const currentStream = asr;
      for (; cloudFramesSent < collected.length; cloudFramesSent++) {
        currentStream.send(floatToPcm16(resampleTo16k(collected[cloudFramesSent], rate)));
      }
    }

    const paused = speechMs > MIN_SPEECH_MS && silenceMs > END_SILENCE_MS;
    if (started && (paused || utterMs > MAX_UTTER_MS)) {
      const pcm = floatToPcm16(resampleTo16k(flatten(collected), rate));
      const useLocalAsr = utteranceUsesLocalAsr;
      const sentLiveAudio = cloudFramesSent > 0;
      reset();
      void handle(pcm, useLocalAsr, sentLiveAudio, paused ? "silence" : "limit");
    }
  };

  async function acquireMic() {
    assertAuthGeneration(identityGeneration, lifetime.signal);
    const generation = graphGeneration;
    const acquired = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    if (ended || generation !== graphGeneration || identityGeneration !== getAuthGeneration()) {
      acquired.getTracks().forEach((track) => track.stop());
      return false;
    }
    stream = acquired;
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (ended || generation !== graphGeneration) return;
        // A replacement can disappear before its audio context has resumed.
        if (reconnecting) teardownGraph();
        else void reconnect();
      };
    }
    return true;
  }

  async function buildGraph() {
    assertAuthGeneration(identityGeneration, lifetime.signal);
    if (!stream) throw new Error("no stream");
    const generation = graphGeneration;
    const audioContext = new AudioCtx({ sampleRate: 16000 });
    ctx = audioContext;
    await audioContext.resume();
    if (ended || generation !== graphGeneration || identityGeneration !== getAuthGeneration()) { await audioContext.close().catch(() => undefined); return false; }
    const audioProcessor = await createCaptureProcessor(audioContext, samples => {
      if (generation === graphGeneration) onAudio(samples);
    });
    if (ended || generation !== graphGeneration || identityGeneration !== getAuthGeneration()) {
      audioProcessor.disconnect();
      await audioContext.close().catch(() => undefined);
      return false;
    }
    rate = audioContext.sampleRate;
    source = audioContext.createMediaStreamSource(stream);
    processor = audioProcessor;
    sink = audioContext.createGain();
    sink.gain.value = 0;
    source.connect(processor.node);
    processor.node.connect(sink);
    sink.connect(audioContext.destination);
    return true;
  }

  function teardownGraph() {
    graphGeneration += 1;
    try {
      processor?.disconnect();
      source?.disconnect();
      sink?.disconnect();
    } catch {
      /* ignore */
    }
    try {
      stream?.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
    } catch {
      /* ignore */
    }
    try {
      void ctx?.close().catch(() => undefined);
    } catch {
      /* ignore */
    }
    processor = null;
    source = sink = null;
    ctx = null;
    stream = null;
  }

  async function reconnect() {
    if (ended || reconnecting) return;
    reconnecting = true;
    // Never join speech, recognition or playback across two microphones.
    const interrupted = turnController !== null;
    const clearCaption = started && partialSeen;
    cancelTurn();
    invalidateCloudStream();
    teardownGraph();
    if (interrupted) cb.interrupt?.();
    if (clearCaption) cb.onPartial?.("");
    cb.onPhase("reconnecting");
    for (let attempt = 1; attempt <= MAX_RECONNECT && !ended; attempt++) {
      try {
        if (await acquireMic() && await buildGraph() && stream) {
          reconnecting = false;
          if (!ended) cb.onPhase("listening");
          return;
        }
      } catch {
        // Retry failed grants and interrupted graph setup within the same limit.
      }
      teardownGraph();
      if (!ended && attempt < MAX_RECONNECT) await delay(700 * attempt);
    }
    reconnecting = false;
    if (!ended) {
      end();
      cb.onError("麦克风重连失败，请切回打字，或重新开始通话。", "ended");
    }
  }

  function end(source?: "user") {
    if (ended) return;
    const reason = source === "user" ? new AsrUserCancellation() : undefined;
    if (reason && started) {
      reportTiming("asr.attempt", performance.now() - turnCaptureStartedAt, {
        interactionId: turnInteractionId, stage: "stream", attempt: asr?.attempt ?? 1,
        engine: utteranceUsesLocalAsr ? "local" : "xfyun", transport: utteranceUsesLocalAsr ? "local" : asr?.transport,
        ...asrFailure(reason),
      });
    }
    ended = true;
    unsubscribeIdentity();
    lifetime.abort(reason);
    cancelTurn(reason);
    clearInterval(keepAlive);
    keepAlive = undefined;
    invalidateCloudStream(reason);
    teardownGraph();
  }
  // Installed before microphone acquisition; a late grant must release tracks
  // even when React has not yet cleaned up the old call component.
  const cancel = () => end();
  unsubscribeIdentity = subscribeAuthGeneration(cancel);
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  // Initial setup (errors propagate to the caller, which shows a hint).
  try {
    await measureMicStart(async () => {
      if (!(await acquireMic()) || !(await buildGraph())) throw new DOMException("Call cancelled", "AbortError");
    }, lifetime.signal);
  } catch (error) {
    end();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
  assertAuthGeneration(identityGeneration, lifetime.signal);
  cb.onPhase("listening");
  assertAuthGeneration(identityGeneration, lifetime.signal);

  // Open cloud ASR at speech onset. An idle direct-provider socket expires
  // before a learner who pauses to think has sent any audio.

  // Keep the context alive: browsers suspend it when backgrounded / on device
  // changes, which would silently freeze the call.
  keepAlive = setInterval(() => {
    if (ended || reconnecting) return;
    if (ctx && ctx.state === "suspended") ctx.resume().catch(() => undefined);
  }, KEEPALIVE_MS);

  return { end };
}
