import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { postChat, streamChat, type ChatMessage, type CustomScene } from "../lib/api";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { chatRejectionMessage } from "../lib/chatStream";
import type { ConversationDraft, ConversationScope } from "../lib/conversationDraft";
import type { UserTurnMeta } from "../lib/conversationTurns";
import { selectedExpression } from "../lib/sceneExpression";
import { bindInteraction, getInteraction, newInteractionId } from "../lib/telemetry";
import { useConversationSave } from "./useConversationSave";
import { useConversationTurns } from "./useConversationTurns";
import { useConversationVoice, type CallPlayback } from "./useConversationVoice";

interface SessionOptions {
  id: string;
  scope: ConversationScope;
  restored: ConversationDraft | null;
  customScene: CustomScene | null;
}

interface SendOptions {
  text?: string;
  meta?: UserTurnMeta;
  interactionId?: string;
  retry?: boolean;
}

/** Coordinate one route's identity, text requests and exclusive microphone use. */
export function useConversationSession({ id, scope, restored, customScene }: SessionOptions) {
  const location = useLocation();
  const [practiceExpression] = useState(() => restored ? restored.practiceExpression
    : selectedExpression(location.state?.practiceKey, id, customScene));
  const [generation] = useState(getAuthGeneration);
  const mounted = useRef(true);
  const isCurrent = () => mounted.current && generation === getAuthGeneration();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);

  const turns = useConversationTurns(id, customScene, restored, isCurrent);
  const save = useConversationSave({ id, scope, restored, customScene, practiceExpression, generation, isCurrent }, turns);
  const canStart = () => save.canInteract() && Boolean(id) && !turns.booting && !request.current;
  const voice = useConversationVoice({
    id, turns, canStart, canInteract: save.canInteract, requestReply,
    sendRecording: (text, meta, interactionId) => void send({ text, meta, interactionId }),
  });

  function stop() {
    request.current?.abort();
    voice.stop(isCurrent());
  }

  useEffect(() => {
    mounted.current = true;
    const unsubscribe = subscribeAuthGeneration(stop);
    return () => {
      mounted.current = false;
      unsubscribe();
      stop();
      turns.releaseAudio();
      save.onExit();
    };
    // Resources and the latest draft live in refs for the whole route lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Typed, push-to-talk and hands-free turns share a transport and rejection
  // policy. Only a hands-free reply may already have spoken a streamed prefix.
  async function requestReply(
    submitted: ChatMessage[], signal: AbortSignal, live: () => boolean, playback?: CallPlayback,
  ): Promise<string | undefined> {
    const custom = customScene ?? undefined;
    let started = false;
    let reading = true;
    const onText = (text: string) => {
      if (!reading || !live()) return;
      started = true;
      turns.setPartial(text);
      playback?.feed(text);
    };
    let full: string;
    try {
      try {
        full = await streamChat(id, submitted, onText, signal, custom, practiceExpression);
        reading = false;
      } catch (error) {
        reading = false;
        if (!live()) return;
        if (chatRejectionMessage(error) || (playback && started)) throw error;
        playback?.beforeFallback();
        full = (await postChat(id, submitted, signal, custom, practiceExpression)).reply;
      }
    } catch (error) {
      if (!live()) return;
      turns.setPartial(null);
      const reason = chatRejectionMessage(error);
      if (reason) {
        save.removeMarks(submitted.length - 1);
        turns.reject(submitted, reason);
        playback?.onRejected();
        return;
      }
      if (playback) throw error;
      turns.setCanRetry(true);
      turns.setError(started ? "回复中断，请重试。" : "发送失败，请检查网络后重试。");
      return;
    }
    if (!live()) return;
    turns.accept(submitted, full);
    return full;
  }

  async function send({ text: textArg, meta = { source: "typed" }, interactionId, retry }: SendOptions = {}): Promise<void> {
    if (!canStart() || (meta.source === "typed" && voice.isOccupied())) return;
    const { input, messages } = turns.read();
    const last = messages.at(-1);
    if (retry && last?.role !== "user") return;
    const text = (retry ? last?.content : textArg ?? input)?.trim();
    if (!text || !turns.validTurn(text)) return;

    const ctrl = new AbortController();
    request.current = ctrl;
    const live = () => !ctrl.signal.aborted && save.canInteract() && request.current === ctrl;
    bindInteraction(ctrl.signal, interactionId ?? newInteractionId());
    const playReply = voice.prepareReply(ctrl.signal);
    const submitted = retry ? messages : turns.append(text, {
      ...meta, ...(meta.source !== "typed" ? { interactionId: getInteraction(ctrl.signal) } : {}),
    }, true);
    turns.setCanRetry(false);
    turns.setError(null);
    setLoading(true);
    let reply: string | undefined;
    try {
      reply = await requestReply(submitted, ctrl.signal, live);
    } finally {
      if (request.current === ctrl) request.current = null;
      if (isCurrent()) setLoading(false);
      playReply(reply);
    }
  }

  const { micPhase, callPhase, callStarting } = voice;
  return {
    messages: turns.messages, turnMeta: turns.turnMeta,
    input: turns.confirmed.input, inputMode: turns.confirmed.inputMode,
    setInput: turns.setInput, setInputMode: turns.setInputMode,
    hasUserTurn: turns.confirmed.messages.some(message => message.role === "user"),
    loading, streaming: loading && turns.hasPartial, booting: turns.booting, error: turns.error, canRetry: turns.canRetry,
    send: () => send(), retry: () => send({ retry: true }),
    memoryOnly: save.memoryOnly, savingFavorites: save.savingFavorites,
    markedCorrections: save.markedCorrections, toggleMark: save.toggleMark, saveFavorite: save.saveFavorite,
    finish: (pause = false) => save.finish(pause, stop, voice.muted),
    muted: voice.muted, toggleMuted: voice.toggleMuted, playTts: voice.playTts,
    micPhase, callPhase, callStarting, liveCaption: voice.liveCaption,
    inCall: callPhase !== null, recording: micPhase === "recording", transcribing: micPhase === "transcribing",
    connecting: callStarting || micPhase === "starting",
    micBusy: save.savingFavorites || callStarting || micPhase !== "idle",
    startCall: voice.startCall, endCall: voice.endCall, handleMic: voice.handleMic, cancelConnection: voice.cancelConnection,
  };
}
