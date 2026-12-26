import { useRef, useState } from "react";
import type { ChatMessage } from "../lib/api";
import { ASR_QUOTA_MESSAGE, isAsrQuotaError } from "../lib/asrQuota";
import { MAX_RECORDING_MS } from "../lib/audioLimits";
import { startVoiceCall, type CallPhase, type VoiceCall } from "../lib/call";
import type { UserTurnMeta } from "../lib/conversationTurns";
import {
  createSpeechQueue, prepareSpeech, speakText, type Speaking, type SpeechContext, type SpeechQueue,
} from "../lib/speech";
import { startSpeechRecording, type SpeechRecording } from "../lib/speechRecording";
import { bindInteraction, getInteraction, newInteractionId } from "../lib/telemetry";
import { IncompleteTranscriptionError, isMoonshineTranscriptionReady, transcribeSpeech } from "../lib/transcribe";
import type { ConversationTurns } from "./useConversationTurns";

type MicPhase = "idle" | "starting" | "recording" | "transcribing";
interface RecordingOperation {
  controller: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
  capture: SpeechRecording | null;
}

export interface CallPlayback {
  feed: (text: string) => void;
  beforeFallback: () => void;
  onRejected: () => void;
}

interface VoiceOptions {
  id: string;
  canInteract: () => boolean;
  canStart: () => boolean;
  turns: Pick<ConversationTurns, "read" | "append" | "validTurn" | "editDraft" | "setPartial" | "setError" | "setCanRetry">;
  sendRecording: (text: string, meta: UserTurnMeta, interactionId?: string) => void;
  requestReply: (
    messages: ChatMessage[], signal: AbortSignal, live: () => boolean, playback: CallPlayback,
  ) => Promise<string | undefined>;
}

/** The call, push-to-talk recorder and speech playback share one lifetime.
 * Reserve capture before awaiting permission so a second action cannot race it. */
export function useConversationVoice({ id, canInteract, canStart, turns, sendRecording, requestReply }: VoiceOptions) {
  const [micPhase, setMicPhase] = useState<MicPhase>("idle");
  const [callPhase, setCallPhase] = useState<CallPhase | null>(null);
  const [callStarting, setCallStarting] = useState(false);
  const [liveCaption, setLiveCaption] = useState("");
  const [muted, setMuted] = useState(false);
  const mutedRef = useRef(false);
  const recording = useRef<RecordingOperation | null>(null);
  const callAttempt = useRef<AbortController | null>(null);
  const call = useRef<VoiceCall | null>(null);
  const activeReply = useRef<AbortSignal | null>(null);
  const speaking = useRef<Speaking | null>(null);
  const pendingSpeech = useRef<SpeechContext | null>(null);
  const callQueue = useRef<SpeechQueue | null>(null);

  function stopQueue(queue: SpeechQueue | null) {
    if (!queue || queue !== callQueue.current) return;
    callQueue.current = null;
    queue.stop();
  }

  function stopPlayback() {
    pendingSpeech.current?.preparation?.dispose();
    // Muting releases discovery. If unmuted before completion the pending
    // reply can still play using fresh discovery.
    if (pendingSpeech.current) pendingSpeech.current.preparation = undefined;
    speaking.current?.stop();
    speaking.current = null;
    stopQueue(callQueue.current);
  }

  function toggleMuted() {
    mutedRef.current = !mutedRef.current;
    if (mutedRef.current) stopPlayback();
    setMuted(mutedRef.current);
  }

  function playTts(text: string, context?: SpeechContext) {
    if (!canInteract()) return;
    speaking.current?.stop();
    speaking.current = speakText(text, id, context);
  }

  // Start discovery before chat. Only a completed, learner-initiated reply
  // may autoplay. A manual replay never consumes this preparation.
  function prepareReply(signal: AbortSignal) {
    stopPlayback();
    const context: SpeechContext = {
      submittedAt: performance.now(), interactionId: getInteraction(signal),
      preparation: mutedRef.current ? undefined : prepareSpeech(signal),
    };
    pendingSpeech.current = context;
    return (reply?: string) => {
      if (pendingSpeech.current !== context) return;
      pendingSpeech.current = null;
      if (reply && !signal.aborted && !mutedRef.current && canInteract()) playTts(reply, context);
      else context.preparation?.dispose();
    };
  }

  function cancelRecording() {
    const operation = recording.current;
    if (!operation) return;
    recording.current = null;
    if (operation.timer !== null) clearTimeout(operation.timer);
    operation.controller.abort();
    operation.capture?.live?.close();
  }

  async function handleMic() {
    if (!canStart() || callAttempt.current) return;
    const current = recording.current;
    if (current) {
      if (current.capture && current.timer !== null) {
        clearTimeout(current.timer);
        current.timer = null;
        await finishRecording(current, current.capture);
      }
      return;
    }
    const operation: RecordingOperation = { controller: new AbortController(), timer: null, capture: null };
    recording.current = operation;
    bindInteraction(operation.controller.signal, newInteractionId());
    setMicPhase("starting");
    turns.setCanRetry(false);
    turns.setError(null);
    const limitRecording = () => {
      if (recording.current !== operation) return;
      cancelRecording();
      if (canInteract()) {
        setMicPhase("idle");
        turns.setError("录音最长180秒，请缩短后再试。");
      }
    };
    try {
      stopPlayback();
      const capture = await startSpeechRecording(operation.controller.signal, limitRecording);
      if (!canInteract() || recording.current !== operation) {
        capture.live?.close();
        await capture.stop();
        return;
      }
      operation.capture = capture;
      operation.timer = setTimeout(() => {
        if (operation.timer !== null) limitRecording();
      }, MAX_RECORDING_MS);
      setMicPhase("recording");
    } catch {
      if (recording.current !== operation) return;
      cancelRecording();
      if (canInteract()) {
        setMicPhase("idle");
        turns.setError("无法使用麦克风，请允许权限后重试，或直接打字。");
      }
    }
  }

  async function finishRecording(operation: RecordingOperation, capture: SpeechRecording) {
    const active = () => canInteract() && recording.current === operation;
    const { signal } = operation.controller;
    const prefix = turns.read().input.trim();
    const combine = (text: string) => prefix ? `${prefix} ${text}` : text;
    setMicPhase("transcribing");
    try {
      // Let the recorder publish its tail before completing recognition.
      const pcm = await capture.stop();
      if (!active()) return;
      const spokenText = (await transcribeSpeech(pcm, signal, capture.mode, capture.live)).trim();
      if (!active()) return;
      if (!spokenText) {
        turns.setError("没听清，再说一次试试？");
        return;
      }
      sendRecording(combine(spokenText), { source: prefix ? "mixed" : "voice", spokenText, pcm }, getInteraction(signal));
    } catch (error) {
      if (!active()) return;
      if (error instanceof IncompleteTranscriptionError) {
        turns.editDraft(combine(error.partialText), error.message);
      } else if (isAsrQuotaError(error)) {
        const partial = error.partialText?.trim();
        if (partial) turns.editDraft(combine(partial), ASR_QUOTA_MESSAGE);
        else turns.setError(ASR_QUOTA_MESSAGE);
      } else {
        turns.setError("语音识别失败，请检查网络后重新录音，或直接打字。");
      }
    } finally {
      if (recording.current === operation) {
        recording.current = null;
        capture.live?.close();
        if (canInteract()) setMicPhase("idle");
      }
    }
  }

  function cancelCall(reason?: "user") {
    const attempt = callAttempt.current;
    callAttempt.current = null;
    activeReply.current = null;
    call.current?.end(reason);
    call.current = null;
    attempt?.abort();
  }

  function interrupt() {
    activeReply.current = null;
    turns.setPartial(null);
    stopPlayback();
  }

  function endCall() {
    cancelCall("user");
    interrupt();
    setCallStarting(false);
    setCallPhase(null);
    setLiveCaption("");
  }

  async function replyInCall(
    userText: string, pcm: ArrayBuffer, onSpeaking: () => void, signal: AbortSignal, current: () => boolean,
  ): Promise<void | "cancelled"> {
    if (signal.aborted || !current()) return "cancelled";
    if (!turns.validTurn(userText)) {
      endCall();
      return "cancelled";
    }
    stopPlayback();
    activeReply.current = signal;
    const live = () => current() && !signal.aborted && activeReply.current === signal;
    const interactionId = getInteraction(signal);
    const submitted = turns.append(userText, { source: "voice", spokenText: userText, pcm, interactionId }, false);

    function openQueue(context?: SpeechContext) {
      const queue = createSpeechQueue(id, interactionId, context);
      callQueue.current = queue;
      void queue.started.then(() => {
        if (live() && callQueue.current === queue) onSpeaking();
      });
      return queue;
    }

    let queue = openQueue();
    queue.startEarly?.();
    // Abort and the controller's interrupt callback can arrive in either order.
    // Neither should be able to stop a newer reply or restore stale text.
    const cancelSpeech = () => {
      if (activeReply.current === signal && current()) interrupt();
      else stopQueue(queue);
    };
    signal.addEventListener("abort", cancelSpeech, { once: true });
    let fallback: SpeechContext | undefined;
    try {
      const full = await requestReply(submitted, signal, live, {
        feed: text => { if (!mutedRef.current && callQueue.current === queue) queue.feed(text); },
        beforeFallback: () => {
          stopQueue(queue);
          fallback = { preparation: mutedRef.current ? undefined : prepareSpeech(signal) };
          pendingSpeech.current = fallback;
        },
        onRejected: endCall,
      });
      if (!live() || full === undefined) {
        stopQueue(queue);
        return "cancelled";
      }
      if (fallback) queue = openQueue(fallback);
      await queue.end(mutedRef.current ? "" : full);
      if (!live() || queue.status?.phase === "cancelled") return "cancelled";
      if (queue.failed) throw new Error("语音播放失败，请点击回复旁的朗读按钮重试。");
    } catch (error) {
      stopQueue(queue);
      if (!live()) return "cancelled";
      throw error;
    } finally {
      signal.removeEventListener("abort", cancelSpeech);
      if (callQueue.current === queue) callQueue.current = null;
      if (activeReply.current === signal) activeReply.current = null;
      fallback?.preparation?.dispose();
      if (pendingSpeech.current === fallback) pendingSpeech.current = null;
    }
  }

  async function startCall() {
    if (!canStart() || callAttempt.current || recording.current) return;
    const attempt = new AbortController();
    callAttempt.current = attempt;
    const current = () => canInteract() && attempt === callAttempt.current;
    setCallStarting(true);
    stopPlayback();
    turns.setError(null);
    try {
      const connected = await startVoiceCall({
        onPhase: phase => {
          if (!current()) return;
          setCallPhase(phase);
          if (phase !== "listening") setLiveCaption("");
        },
        preferLocalAsr: isMoonshineTranscriptionReady,
        transcribe: (pcm, engine, signal, liveFailure) => {
          if (!current()) return Promise.reject(new DOMException("Call ended", "AbortError"));
          return transcribeSpeech(pcm, signal, engine, undefined, liveFailure);
        },
        onPartial: text => { if (current()) setLiveCaption(text); },
        reply: (text, pcm, onSpeaking, signal) => replyInCall(text, pcm, onSpeaking, signal, current),
        interrupt: () => { if (current()) interrupt(); },
        onError: (message, status) => {
          if (!current()) return;
          if (status === "ended") endCall();
          turns.setError(message);
        },
      }, attempt.signal);
      if (!current()) {
        connected.end();
        return;
      }
      call.current = connected;
      setCallPhase("listening");
    } catch {
      if (current()) {
        callAttempt.current = null;
        setCallPhase(null);
        setLiveCaption("");
        turns.setError("无法开始通话，请允许麦克风权限，或用打字 / 点击录音。");
      }
    } finally {
      if (canInteract() && (!callAttempt.current || current())) setCallStarting(false);
    }
  }

  function resetControls() {
    turns.setPartial(null);
    setMicPhase("idle");
    setCallStarting(false);
    setCallPhase(null);
    setLiveCaption("");
  }

  function stop(reset: boolean) {
    cancelRecording();
    cancelCall();
    stopPlayback();
    pendingSpeech.current = null;
    if (reset) resetControls();
  }

  return {
    muted, toggleMuted, playTts, prepareReply, stop, cancelConnection: () => stop(true),
    micPhase, callPhase, callStarting, liveCaption, startCall, endCall, handleMic,
    isOccupied: () => Boolean(callAttempt.current || recording.current),
  };
}
