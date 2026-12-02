import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ArrowLeft,
  Loader2,
  Mic,
  Phone,
  PhoneOff,
  Send,
  Settings2,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
} from "lucide-react";
import { getScenario } from "../data/scenarios";
import { ConversationReferences } from "../components/ConversationReferences";
import { scenarioIcons } from "../lib/icons";
import { themeFor, type ScenarioTheme } from "../lib/theme";
import { sceneWordOrigin } from "../lib/wordOrigin";
import { DictionarySceneContext } from "../components/dictionary/DictionaryContext";
import {
  postChat,
  postFeedback,
  streamChat,
  type ChatMessage,
  type Correction,
  type TurnCorrectionIssue,
} from "../lib/api";
import {
  appendUserTurn,
  previousPartnerMessage,
  type UserTurnMeta,
  type UserTurnMetaMap,
} from "../lib/conversationTurns";
import { createPracticeId, persistSessionOnce, unscoredSession } from "../lib/sessionSave";
import { correctionDrills, correctionKey, includeMarkedCorrections, isCorrectionCategory } from "../lib/practiceCorrections";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { playCafeChime, useRewardEquipped } from "../lib/rewards";
import {
  speakText,
  prepareSpeech,
  type SpeechContext,
  createSpeechQueue,
  type Speaking,
  type SpeechQueue,
} from "../lib/speech";
import { useSession } from "../store/session";
import { useCustomScene } from "../store/custom";
import { useVoice, type VoiceEngine } from "../store/voice";
import { SpeechPlaybackStatus } from "../components/SpeechPlaybackStatus";
import { startRecording, type ActiveRecorder } from "../lib/recorder";
import { startVoiceCall, type CallPhase, type VoiceCall } from "../lib/call";
import { getInteraction, bindInteraction, newInteractionId } from "../lib/telemetry";
import {
  createLiveTranscription,
  IncompleteTranscriptionError,
  isMoonshineTranscriptionReady,
  transcribeSpeech,
  type LiveTranscription,
} from "../lib/transcribe";
import { ASR_QUOTA_MESSAGE, isAsrQuotaError } from "../lib/asrQuota";
import { Buddy, type BuddyMood } from "../components/Buddy";
import { ChatBubble } from "../components/ChatBubble";
import { Wordmark } from "../components/Wordmark";
import { cn } from "../lib/utils";
import { MAX_AUDIO_BYTES, MAX_RECORDING_MS } from "../lib/audioLimits";

const localOpeners: Record<string, string> = {
  interview:
    "Hi, thanks for coming in! Could you tell me a little about yourself?",
  cafe: "Hi there, welcome in! What can I get started for you today?",
  standup: "Morning! What did you work on yesterday?",
  airport: "Good morning! May I see your passport, please?",
  doctor: "Hello, come on in and take a seat. So, what brings you in today?",
  party: "Hey! I don't think we've met yet — how do you know everyone here?",
};

const desktopQuery = "(min-width: 901px)";
const hasSidebar = () => window.matchMedia?.(desktopQuery).matches ?? window.innerWidth > 900;
function subscribeLayout(update: () => void) {
  const media = window.matchMedia?.(desktopQuery);
  media?.addEventListener("change", update);
  return () => media?.removeEventListener("change", update);
}

export default function Conversation() {
  const generation = useRef(getAuthGeneration()).current;
  const chime = useRewardEquipped("cafe-chime");
  const { scenarioId } = useParams();
  const [search] = useSearchParams();
  const focusId = search.get("focus");
  const focus = isCorrectionCategory(focusId) ? correctionDrills[focusId] : null;
  const isCustom = scenarioId === "custom";
  const [customScene] = useState(() => isCustom ? useCustomScene.getState().scene : null);
  const scenario =
    scenarioId && !isCustom ? getScenario(scenarioId) : undefined;
  const id = isCustom ? "custom" : (scenario?.id ?? "");
  const t = {
    ...themeFor(id),
    base: "var(--coral)",
    soft: "var(--surface-2)",
    deep: "var(--coral-deep)",
  };
  const ScenarioIcon = scenario
    ? scenarioIcons[scenario.icon]
    : isCustom
      ? Sparkles
      : null;
  const fallbackOpener =
    (isCustom ? customScene?.opening_line : id ? localOpeners[id] : "") ||
    "Hi! Whenever you're ready, just say hello.";

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [turnMeta, setTurnMeta] = useState<UserTurnMetaMap>({});
  const [input, setInput] = useState("");
  const replyInput = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false); // awaiting Pip's reply (text)
  const [streaming, setStreaming] = useState(false); // reply is streaming in
  const [booting, setBooting] = useState(true); // fetching the opener
  const [error, setError] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [callPhase, setCallPhase] = useState<CallPhase | null>(null);
  const [liveCaption, setLiveCaption] = useState(""); // streaming ASR preview while speaking
  const sidebar = useSyncExternalStore(subscribeLayout, hasSidebar, () => false);
  const [markedCorrections, setMarkedCorrections] = useState<Correction[]>([]);
  const marksRef = useRef<Correction[]>([]);
  const favoriteWrites = useRef(new Set<Promise<void>>());
  const waitingForFavorites = useRef(false);
  const [savingFavorites, setSavingFavorites] = useState(false);

  const [canRetry, setCanRetry] = useState(false);
  const [callStarting, setCallStarting] = useState(false);
  const [inputMode, setInputMode] = useState<"voice" | "text">("voice");
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const voiceEngine = useVoice((state) => state.engine);
  const setVoiceEngine = useVoice((state) => state.setEngine);

  const endRef = useRef<HTMLDivElement>(null);
  const speakingRef = useRef<Speaking | null>(null);
  const replyPreparationRef = useRef<(SpeechContext & {index: number; controller: AbortController}) | null>(null);
  const callQueueRef = useRef<SpeechQueue | null>(null);
  const callPreparationRef = useRef<ReturnType<typeof prepareSpeech> | null>(null);
  const lastSpokenRef = useRef(-1);
  // Never autoplay the scripted opener: a freshly opened page has no user
  // activation, and browsers can reject speechSynthesis with `not-allowed`.
  // Replies become auto-speakable after a learner action (send/record/call).
  const autoSpeakAllowedRef = useRef(false);
  const recorderRef = useRef<ActiveRecorder | null>(null);
  const recordingLiveRef = useRef<LiveTranscription | null>(null);
  const recordingOperationRef = useRef<{
    controller: AbortController;
    timer: ReturnType<typeof setTimeout> | null;
    bytes: number;
    limited: boolean;
  } | null>(null);
  const callRef = useRef<VoiceCall | null>(null);
  const messagesRef = useRef<ChatMessage[]>(messages);
  const partialReply = useRef<number | null>(null);
  const activeVoiceReply = useRef<AbortSignal | null>(null);
  const turnMetaRef = useRef<UserTurnMetaMap>(turnMeta);
  const goingToReportRef = useRef(false); // true when leaving via 看小结 (report saves)
  const practiceIdRef = useRef(createPracticeId());
  const requestControllerRef = useRef<AbortController | null>(null);
  const transcriptionControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const callAttemptRef = useRef(0);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const navigate = useNavigate();
  const setSession = useSession((s) => s.setSession);
  const hasUserTurn = messages.some((m) => m.role === "user");
  const inCall = callPhase !== null;
  const isCurrent = () => mountedRef.current && generation === getAuthGeneration();

  function cancelRecordingOperation() {
    const operation = recordingOperationRef.current;
    recordingOperationRef.current = null;
    recordingLiveRef.current?.close();
    recordingLiveRef.current = null;
    if (operation?.timer) clearTimeout(operation.timer);
    operation?.controller.abort();
  }

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  useEffect(() => {
    turnMetaRef.current = turnMeta;
  }, [turnMeta]);

  async function finish() {
    if (!id || goingToReportRef.current || waitingForFavorites.current || !isCurrent()) return;
    if (favoriteWrites.current.size) {
      waitingForFavorites.current = true;
      setSavingFavorites(true);
      while (favoriteWrites.current.size && isCurrent()) await Promise.all(favoriteWrites.current);
      waitingForFavorites.current = false;
      if (mountedRef.current) setSavingFavorites(false);
      if (!isCurrent()) return;
    }
    goingToReportRef.current = true; // the report page will save this session
    callRef.current?.end();
    requestControllerRef.current?.abort();
    callQueueRef.current?.stop();
    speakingRef.current?.stop();
    if (chime && !muted && messages.some(message => message.role === "user")) void playCafeChime();
    setSession(id, transcriptForSave(), practiceIdRef.current, marksRef.current, customScene);
    navigate(`/report/${practiceIdRef.current}`);
  }

  // Fetch the scene opener once.
  useEffect(() => {
    setBooting(true);
    setError(null);
    setTurnMeta({});
    turnMetaRef.current = {};
    // Custom scenes carry their opener with them — no catalogue / model call.
    if (isCustom) {
      if (!customScene) {
        navigate("/custom", { replace: true });
        return;
      }
      setMessages([{ role: "assistant", content: customScene.opening_line }]);
      setBooting(false);
      return;
    }
    const ctrl = new AbortController();
    if (!id) {
      setMessages([{ role: "assistant", content: fallbackOpener }]);
      setBooting(false);
      return;
    }
    // Show a usable opener immediately. The server opener is scripted, but the
    // first paint should not wait for an HTTP round trip before the learner can
    // see (and, once the request settles, start) the conversation.
    setMessages([{ role: "assistant", content: fallbackOpener }]);
    setBooting(false);
    postChat(id, [], ctrl.signal)
      .then((r) => {
        if (!isCurrent() || ctrl.signal.aborted) return;
        // Do not overwrite a turn the learner already started while the
        // scripted opener was in flight.
        if (messagesRef.current.length === 1 && messagesRef.current[0].role === "assistant") {
          setMessages([{ role: "assistant", content: r.reply }]);
        }
      })
      .catch(() => {
        // The local opener is already visible; a failed opener refresh should
        // not block the learner from trying the conversation or auto-speak.
      });
    return () => ctrl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Keep the latest message in view.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading, callPhase]);

  // Auto-speak Pip's newest line once it's complete. In call mode the call
  // drives speech itself; while a reply is streaming we wait for the full text.
  useEffect(() => {
    const idx = messages.length - 1;
    if (
      idx < 0 ||
      messages[idx].role !== "assistant" ||
      idx <= lastSpokenRef.current
    ) {
      return;
    }
    if (!messages[idx].content || streaming || !autoSpeakAllowedRef.current)
      return;
    lastSpokenRef.current = idx;
    if (callPhase) return;
    const pending = replyPreparationRef.current;
    replyPreparationRef.current = null;
    if (!muted && isCurrent()) {
      const context = pending?.index === idx && !pending.controller.signal.aborted ? pending : undefined;
      if (!context) pending?.preparation?.dispose();
      void playTts(messages[idx].content, context);
    } else pending?.preparation?.dispose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, muted, callPhase, streaming]);

  // Stop audio / recording / call on unmount. If the learner had a real
  // exchange but left without opening the debrief, still save the session in
  // the background so the practice counts.
  useEffect(() => {
    mountedRef.current = true;
    const unsubscribeIdentity = subscribeAuthGeneration(() => {
      callRef.current?.end();
      cancelRecordingOperation();
      transcriptionControllerRef.current?.abort();
      requestControllerRef.current?.abort();
      replyPreparationRef.current?.preparation?.dispose();
      replyPreparationRef.current = null;
      speakingRef.current?.stop();
      callQueueRef.current?.stop();
    });
    const practiceId = practiceIdRef.current;
    const pendingFavorites = favoriteWrites.current;
    return () => {
      mountedRef.current = false;
      unsubscribeIdentity();
      transcriptionControllerRef.current?.abort();
      callAttemptRef.current += 1;
      requestControllerRef.current?.abort();
      replyPreparationRef.current?.preparation?.dispose();
      replyPreparationRef.current = null;
      speakingRef.current?.stop();
      callQueueRef.current?.stop();
      cancelRecordingOperation();
      recorderRef.current?.stop().catch(() => undefined);
      callRef.current?.end();
      turnMetaRef.current = {};
      if (!goingToReportRef.current && id && generation === getAuthGeneration()) {
        const msgs = transcriptForSave();
        if (msgs.some((m) => m.role === "user")) {
          const custom = isCustom ? (customScene ?? undefined) : undefined;
          const grade = postFeedback(id, msgs, undefined, custom).catch(() => undefined);
          Promise.all([grade, ...pendingFavorites])
            .then(([feedback]) => feedback ? includeMarkedCorrections(feedback, marksRef.current) : unscoredSession(marksRef.current))
            .then((result) => persistSessionOnce(id, msgs, result, practiceId, generation, custom))
            .catch(() => undefined);
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Play a line of Pip's speech; resolves when playback finishes.
  function playTts(text: string, context?: SpeechContext): Promise<void> {
    if (!isCurrent()) return Promise.resolve();
    speakingRef.current?.stop();
    const s = speakText(text, id, context);
    speakingRef.current = s;
    return s.done;
  }

  function transcriptForSave() {
    const index = partialReply.current;
    const transcript = messagesRef.current;
    return index !== null && transcript[index]?.role === "assistant"
      ? transcript.filter((_, position) => position !== index)
      : transcript;
  }

  function discardPartialReply() {
    const transcript = transcriptForSave();
    partialReply.current = null;
    if (transcript !== messagesRef.current) {
      messagesRef.current = transcript;
      setMessages(transcript);
    }
  }

  function putReply(index: number, content: string) {
    const next = [...messagesRef.current];
    if (index > next.length || (next[index] && next[index].role !== "assistant")) return;
    next[index] = { role: "assistant", content };
    messagesRef.current = next;
    setMessages(next);
  }

  async function send(
    textArg?: string,
    meta: UserTurnMeta = { source: "typed" },
    retry = false,
    interactionId?: string,
  ) {
    if (!isCurrent()) return;
    let lastUser = messagesRef.current.length - 1;
    while (lastUser >= 0 && messagesRef.current[lastUser].role !== "user")
      lastUser--;
    const text = (
      retry
        ? (messagesRef.current[lastUser]?.content ?? "")
        : (textArg ?? input)
    ).trim();
    if (
      !text ||
      loading ||
      requestControllerRef.current ||
      booting ||
      !id ||
      inCall
    )
      return;
    const ctrl = new AbortController();
    const live = () => !ctrl.signal.aborted && isCurrent() && requestControllerRef.current === ctrl;
    bindInteraction(ctrl.signal, interactionId ?? newInteractionId());
    const turnInteractionId = getInteraction(ctrl.signal);
    const submittedAt = performance.now();
    replyPreparationRef.current?.preparation?.dispose();
    const preparation = mutedRef.current ? undefined : prepareSpeech(ctrl.signal);
    requestControllerRef.current = ctrl;
    autoSpeakAllowedRef.current = false;
    speakingRef.current?.stop();
    setCanRetry(false);
    const appended = retry
      ? {
          messages: messagesRef.current.slice(0, lastUser + 1),
          meta: turnMetaRef.current,
        }
      : appendUserTurn(messagesRef.current, turnMetaRef.current, text, {
          ...meta,
          ...(meta.source !== "typed" && turnInteractionId ? { interactionId: turnInteractionId } : {}),
        });
    const next = appended.messages;
    replyPreparationRef.current = {preparation, controller: ctrl, index: next.length, interactionId: getInteraction(ctrl.signal), submittedAt};
    messagesRef.current = next;
    turnMetaRef.current = appended.meta;
    setTurnMeta(appended.meta);
    setMessages(next);
    setInput("");
    setError(null);
    setLoading(true);
    const custom = isCustom ? (customScene ?? undefined) : undefined;
    let accepted = false;
    let started = false;
    let readingStream = true;
    const onText = (t: string) => {
      if (!readingStream || !live()) return;
      if (!started) {
        started = true;
        setStreaming(true);
      }
      partialReply.current = next.length;
      putReply(next.length, t);
    };
    try {
      // Stream the reply token-by-token for lower perceived latency.
      const full = await streamChat(id, next, onText, ctrl.signal, custom);
      readingStream = false;
      if (!live()) return;
      accepted = true;
      autoSpeakAllowedRef.current = true;
      setStreaming(false);
      partialReply.current = null;
      putReply(next.length, full);
    } catch {
      readingStream = false;
      if (!live()) return;
      // Recover the whole turn through the plain endpoint if the stream fails.
      try {
        const r = await postChat(id, next, ctrl.signal, custom);
        if (!live()) return;
        accepted = true;
        autoSpeakAllowedRef.current = true;
        setStreaming(false);
        partialReply.current = null;
        putReply(next.length, r.reply);
      } catch {
        if (!live()) return;
        discardPartialReply();
        setStreaming(false);
        setCanRetry(true);
        setError(
          started
            ? "回复中断，请重试。"
            : "发送失败，请确认后端在运行后重试。",
        );
      }
    } finally {
      if (!accepted) {
        preparation?.dispose();
        if (replyPreparationRef.current?.controller === ctrl) replyPreparationRef.current = null;
      }
      if (requestControllerRef.current === ctrl)
        requestControllerRef.current = null;
      if (isCurrent()) setLoading(false);
    }
  }

  // Push-to-talk: record one clip, transcribe into the input box.
  async function handleMic() {
    if (!isCurrent() || transcribing || booting || inCall || loading || callStarting) return;
    if (recording) {
      setRecording(false);
      const rec = recorderRef.current;
      recorderRef.current = null;
      const recordingOperation = recordingOperationRef.current;
      recordingOperationRef.current = null;
      const live = recordingLiveRef.current;
      recordingLiveRef.current = null;
      if (recordingOperation?.timer) clearTimeout(recordingOperation.timer);
      if (!rec) {
        live?.close();
        return;
      }
      setTranscribing(true);
      setError(null);
      const controller = new AbortController();
      bindInteraction(
        controller.signal,
        getInteraction(recordingOperation?.controller.signal) ?? newInteractionId(),
      );
      transcriptionControllerRef.current = controller;
      try {
        const pcm = await rec.stop();
        if (!isCurrent()) {
          live?.close();
          return;
        }
        const spokenText = (await transcribeSpeech(pcm, controller.signal, "auto", live ?? undefined)).trim();
        if (!isCurrent()) return;
        if (spokenText) {
          // Speaking app: send the recognized speech right away (combining any
          // already-typed text) instead of making the learner tap send. The box
          // stays for typing / fixing a misheard word. send() clears it.
          const typedPrefix = input.trim();
          const combined = typedPrefix
            ? `${typedPrefix} ${spokenText}`
            : spokenText;
          void send(combined, {
            source: typedPrefix ? "mixed" : "voice",
            spokenText,
            pcm,
          }, false, getInteraction(controller.signal));
        } else {
          setError("没听清，再说一次试试？");
        }
      } catch (error) {
        if (isCurrent()) {
          if (error instanceof IncompleteTranscriptionError) {
            const typedPrefix = input.trim();
            setInput(typedPrefix ? `${typedPrefix} ${error.partialText}` : error.partialText);
            setInputMode("text");
            setError(error.message);
          } else if (isAsrQuotaError(error)) {
            const partial = error.partialText?.trim();
            if (partial) {
              const typedPrefix = input.trim();
              setInput(typedPrefix ? `${typedPrefix} ${partial}` : partial);
              setInputMode("text");
            }
            setError(ASR_QUOTA_MESSAGE);
          } else {
            setError("语音识别失败，请检查麦克风权限或后端，或直接打字。");
          }
        }
      } finally {
        live?.close();
        if (transcriptionControllerRef.current === controller) transcriptionControllerRef.current = null;
        if (isCurrent()) setTranscribing(false);
      }
    } else {
      setError(null);
      const operation = { controller: new AbortController(), timer: null as ReturnType<typeof setTimeout> | null, bytes: 0, limited: false };
      bindInteraction(operation.controller.signal, newInteractionId());
      recordingOperationRef.current = operation;
      const live = createLiveTranscription(operation.controller.signal);
      recordingLiveRef.current = live;
      const limitRecording = () => {
        if (operation.limited) return;
        operation.limited = true;
        if (operation.timer) clearTimeout(operation.timer);
        recordingOperationRef.current = null;
        recordingLiveRef.current = null;
        live.close();
        recorderRef.current = null;
        operation.controller.abort();
        if (isCurrent()) {
          setRecording(false);
          setError("录音最长180秒，请缩短后再试。");
        }
      };
      try {
        speakingRef.current?.stop();
        const rec = await startRecording(pcm => {
          if (recordingOperationRef.current !== operation) return;
          operation.bytes += pcm.byteLength;
          live.send(pcm);
          if (operation.bytes > MAX_AUDIO_BYTES) limitRecording();
        }, operation.controller.signal);
        if (!isCurrent() || operation.limited) {
          live.close();
          recordingLiveRef.current = null;
          await rec.stop();
          return;
        }
        recorderRef.current = rec;
        operation.timer = setTimeout(limitRecording, MAX_RECORDING_MS);
        setRecording(true);
      } catch {
        live.close();
        recordingLiveRef.current = null;
        if (operation.timer) clearTimeout(operation.timer);
        recordingOperationRef.current = null;
        recorderRef.current = null;
        if (isCurrent() && !operation.limited) setError("无法使用麦克风，请允许权限后重试，或直接打字。");
      }
    }
  }

  // Hands-free call mode: listen -> ASR -> reply -> speak -> repeat.
  async function startCall() {
    if (!isCurrent()) return;
    if (
      !id ||
      booting ||
      inCall ||
      callStarting ||
      loading ||
      recording ||
      transcribing
    )
      return;
    const attempt = ++callAttemptRef.current;
    autoSpeakAllowedRef.current = false;
    setCallStarting(true);
    speakingRef.current?.stop();
    setError(null);
    try {
      const call = await startVoiceCall({
        onPhase: (p) => {
          if (!isCurrent() || attempt !== callAttemptRef.current) return;
          setCallPhase(p);
          if (p !== "listening") setLiveCaption(""); // user finished this turn
        },
        preferLocalAsr: isMoonshineTranscriptionReady,
        transcribe: (pcm, engine, signal, liveFailure) => {
          if (!isCurrent()) return Promise.reject(new DOMException("Identity changed", "AbortError"));
          return transcribeSpeech(pcm, signal, engine === "cloud" ? "cloud" : "auto", undefined, liveFailure);
        },
        onPartial: (t) => { if (isCurrent()) setLiveCaption(t); },
        reply: async (userText, pcm, onSpeaking, signal) => {
          if (signal.aborted || !isCurrent() || attempt !== callAttemptRef.current) return "cancelled";
          activeVoiceReply.current = signal;
          const live = () => isCurrent() && !signal.aborted &&
            activeVoiceReply.current === signal && attempt === callAttemptRef.current;
          callQueueRef.current?.stop();
          discardPartialReply();
          const appended = appendUserTurn(
            messagesRef.current,
            turnMetaRef.current,
            userText,
            {
              source: "voice",
              spokenText: userText,
              pcm,
              interactionId: getInteraction(signal),
            },
          );
          const next = appended.messages;
          messagesRef.current = next;
          turnMetaRef.current = appended.meta;
          setTurnMeta(appended.meta);
          setMessages(next);
          const custom = isCustom ? (customScene ?? undefined) : undefined;

          // Stream the text bubble, then speak the complete final reply once.
          const queue = createSpeechQueue(id, getInteraction(signal));
          queue.startEarly?.();
          callQueueRef.current = queue;
          void queue.started.then(() => {
            if (live()) onSpeaking();
          });
          const cancelSpeech = () => queue.stop();
          signal.addEventListener("abort", cancelSpeech, { once: true });

          let started = false;
          let readingStream = true;
          const onText = (txt: string) => {
            if (!readingStream || !live()) return;
            started = true;
            partialReply.current = next.length;
            putReply(next.length, txt);
            if (!mutedRef.current) queue.feed(txt);
          };
          try {
            const full = await streamChat(id, next, onText, signal, custom);
            readingStream = false;
            if (!live()) return "cancelled";
            partialReply.current = null;
            putReply(next.length, full);
            await queue.end(mutedRef.current ? "" : full);
            if (queue.status?.phase === "cancelled") return "cancelled";
            if (queue.failed) throw new Error("语音播放失败，请点击回复旁的朗读按钮重试。");
          } catch (err) {
            readingStream = false;
            queue.stop();
            if (!live()) return "cancelled";
            if (started) {
              discardPartialReply();
              throw err;
            }
            // Streaming unavailable -> plain endpoint; speak the whole reply.
            const preparation = mutedRef.current ? undefined : prepareSpeech(signal);
            callPreparationRef.current?.dispose();
            callPreparationRef.current = preparation ?? null;
            try {
              const r = await postChat(id, next, signal, custom);
              if (!live()) return "cancelled";
              partialReply.current = null;
              putReply(next.length, r.reply);
              const fallback = createSpeechQueue(id, getInteraction(signal), {preparation});
              callQueueRef.current = fallback;
              const cancelFallback = () => fallback.stop();
              signal.addEventListener("abort", cancelFallback, { once: true });
              void fallback.started.then(() => {
                if (live()) onSpeaking();
              });
              try {
                await fallback.end(mutedRef.current ? "" : r.reply);
                if (fallback.status?.phase === "cancelled") return "cancelled";
                if (fallback.failed) throw new Error("语音播放失败，请点击回复旁的朗读按钮重试。");
              } finally {
                signal.removeEventListener("abort", cancelFallback);
                if (callQueueRef.current === fallback)
                  callQueueRef.current = null;
              }
            } finally {
              preparation?.dispose();
              if (callPreparationRef.current === preparation) callPreparationRef.current = null;
            }
          } finally {
            signal.removeEventListener("abort", cancelSpeech);
            if (callQueueRef.current === queue) callQueueRef.current = null;
            if (activeVoiceReply.current === signal) activeVoiceReply.current = null;
          }
        },
        interrupt: () => {
          // User talked over Pip — cut the read-aloud so they can take the turn.
          if (!isCurrent() || attempt !== callAttemptRef.current) return;
          discardPartialReply();
          callQueueRef.current?.stop();
          callQueueRef.current = null;
          speakingRef.current?.stop();
        },
        onError: (msg) => {
          if (isCurrent()) setError(msg);
        },
      });
      if (!isCurrent() || attempt !== callAttemptRef.current) {
        call.end();
        return;
      }
      callRef.current = call;
      setCallPhase("listening");
    } catch {
      if (isCurrent())
        setError("无法开始通话，请允许麦克风权限，或用打字 / 点击录音。");
    } finally {
      if (isCurrent()) setCallStarting(false);
    }
  }

  function endCall() {
    callAttemptRef.current += 1;
    callRef.current?.end("user");
    callRef.current = null;
    discardPartialReply();
    setCallPhase(null);
    setLiveCaption("");
    callQueueRef.current?.stop();
    callQueueRef.current = null;
    speakingRef.current?.stop();
  }

  function toggleMark(turnIndex: number, issue: TurnCorrectionIssue) {
    if (!issue.category) return;
    toggleCorrection({
      turn_index: turnIndex, category: issue.category, marked: true,
      original: issue.original, suggestion: issue.replacement, note: issue.note,
    });
  }

  function toggleCorrection(entry: Correction) {
    if (!isCurrent()) return;
    const key = correctionKey(entry);
    const current = marksRef.current;
    const next = current.some((mark) => correctionKey(mark) === key)
      ? current.filter((mark) => correctionKey(mark) !== key)
      : [...current, entry];
    marksRef.current = next;
    setMarkedCorrections(next);
  }

  function saveFavorite(turnIndex: number, original: string, confirmation: Promise<string | undefined>) {
    if (!isCurrent() || goingToReportRef.current) return;
    const pending = favoriteWrites.current;
    const write = confirmation.then(suggestion => {
      const turn = messagesRef.current[turnIndex];
      if (!suggestion || generation !== getAuthGeneration() || turn?.role !== "user" || turn.content !== original) return;
      const entry: Correction = { turn_index: turnIndex, original, suggestion, note: "", marked: true, self_marked: true };
      const key = correctionKey(entry);
      if (marksRef.current.some(mark => correctionKey(mark) === key)) return;
      marksRef.current = [...marksRef.current, entry];
      if (mountedRef.current) setMarkedCorrections(marksRef.current);
    }, () => undefined).finally(() => { pending.delete(write); });
    pending.add(write);
  }

  const reference = <ConversationReferences scenarioId={id} custom={customScene} messages={messages}
    waiting={booting || loading || streaming || callPhase === "thinking" || callPhase === "speaking"}
    canInsert={!inCall && !recording && !transcribing && !callStarting && !booting && !loading}
    insert={sentence => {
      setInput(sentence);
      setInputMode("text");
      window.requestAnimationFrame(() => replyInput.current?.focus());
    }} />;

  const stageMood: BuddyMood =
    callPhase === "speaking"
      ? "talking"
      : callPhase === "thinking"
        ? "idle"
        : callPhase === "listening"
          ? "listening"
          : loading
            ? "talking"
            : booting
              ? "idle"
              : "listening";

  const stageStatus = callPhase ? {
    speaking: "Pip 在说…",
    thinking: "Pip 正在想…",
    listening: "在听你说…（说完停顿一下我就接话）",
  }[callPhase] : callStarting ? "正在连接麦克风…"
    : recording ? "正在录音，结束后开始识别。"
    : transcribing ? "正在识别录音…"
    : loading ? "Pip 正在想怎么回答…"
    : booting ? "正在连接 Pip…"
    : "准备好了就开口，Pip 会陪你聊下去";

  return (
    <DictionarySceneContext.Provider value={sceneWordOrigin(id, customScene)}><div
      className="conversation-page flex h-screen flex-col"
      style={{ height: "100dvh" }}
    >
      <header className="focus-header">
        <Wordmark />
        <div className="flex shrink-0 items-center gap-2">
          <Link
            to="/scenes"
            className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-4 py-2 text-sm font-semibold text-ink shadow-soft transition-transform hover:-translate-y-0.5"
          >
            <ArrowLeft className="h-4 w-4" /> 返回
          </Link>
          <button
            type="button"
            onClick={() => {
              if (!muted) {
                replyPreparationRef.current?.preparation?.dispose();
                callPreparationRef.current?.dispose();
                speakingRef.current?.stop();
                callQueueRef.current?.stop();
              }
              mutedRef.current = !muted;
              setMuted(!muted);
            }}
            aria-label={muted ? "开启朗读" : "关闭朗读"}
            title={muted ? "开启朗读" : "关闭朗读"}
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface text-ink shadow-soft transition-transform hover:-translate-y-0.5"
          >
            {muted ? (
              <VolumeX className="h-4 w-4" />
            ) : (
              <Volume2 className="h-4 w-4" />
            )}
          </button>
          <button
            type="button"
            onClick={() => setShowVoiceSettings((value) => !value)}
            aria-label="语音设置"
            aria-expanded={showVoiceSettings}
            disabled={inCall || callStarting}
            className="grid h-10 w-10 place-items-center rounded-full border border-border bg-surface text-ink shadow-soft disabled:opacity-40"
          >
            <Settings2 className="h-4 w-4" />
          </button>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate rounded-full px-4 py-2 text-sm font-bold shadow-soft"
            style={{ background: t.soft, color: t.deep }}
          >
            {scenario
              ? `${scenario.titleZh} · ${scenario.title}`
              : isCustom
                ? customScene?.title_zh || "自定义场景"
                : "Practice"}
          </span>
          {hasUserTurn && (
            <button
              type="button"
              onClick={() => void finish()}
              disabled={savingFavorites}
              className="shrink-0 rounded-full bg-coral px-4 py-2 text-sm font-bold text-primary-fg shadow-pop transition-transform active:translate-y-0.5"
            >
              {savingFavorites ? "正在保存收藏…" : "看小结"}
            </button>
          )}
        </div>
      </header>

      <div className="conversation-workspace">
        <div className="conversation-chat">
          <div className="conversation-status">
            <div className="relative">
              <Buddy mood={stageMood} size={34} color={t.base} />
              {ScenarioIcon && (
                <span
                  className="hidden absolute bottom-1 right-1 grid h-9 w-9 place-items-center rounded-full border-2 border-bg shadow-soft"
                  style={{ background: t.soft, color: t.deep }}
                >
                  <ScenarioIcon className="h-5 w-5" strokeWidth={2.4} />
                </span>
              )}
            </div>
            <p
              role="status"
              aria-atomic="true"
              className="mt-1 font-display text-base font-semibold text-ink"
            >
              {stageStatus}
            </p>
            {focus && <p className="mt-1 text-xs font-semibold text-ink">本轮复练 · {focus.label}</p>}
              <SpeechPlaybackStatus suppressInlineErrors />
            {showVoiceSettings && (
              <div className="mt-3 w-full rounded-2xl border border-border bg-surface p-3 text-left shadow-soft">
                <label
                  htmlFor="conversation-voice"
                  className="mb-1 block text-sm font-bold"
                >
                  语音播放方式
                </label>
                <select
                  id="conversation-voice"
                  value={voiceEngine}
                  onChange={(event) =>
                    setVoiceEngine(event.target.value as VoiceEngine)
                  }
                  className="w-full rounded-xl border border-border bg-surface-2 p-2 text-sm"
                >
                  <option value="browser">浏览器语音 · 整段朗读（默认）</option>
                  <option value="local">本地模型 · 实验功能，首次需下载</option>
                </select>
                <Link
                  to="/me?tab=voice"
                  className="mt-2 inline-block text-xs font-semibold underline"
                >
                  调整音色与语速
                </Link>
              </div>
            )}
            {inCall && liveCaption && (
              <p className="mt-2 max-w-xl rounded-2xl bg-surface px-4 py-2 text-sm italic text-ink/70 shadow-soft">
                <span className="sr-only">实时转写预览 </span><span lang="en">{liveCaption}</span>
              </p>
            )}
          </div>

          <main id="spoken-main" tabIndex={-1} aria-label="对话记录" className="practice-log min-h-0 flex-1 space-y-5 overflow-y-auto">
            {messages.map((m, i) => (
              <ChatBubble
                key={i}
                role={m.role}
                text={m.content}
                theme={t}
                onSpeak={
                  m.role === "assistant"
                    ? () => void playTts(m.content)
                    : undefined
                }
                correction={
                  m.role === "user"
                    ? {
                        scenarioId: id,
                        text: m.content,
                        previousPartnerMessage:
                          previousPartnerMessage(messages, i) ?? "",
                        custom: isCustom
                          ? (customScene ?? undefined)
                          : undefined,
                        meta: turnMeta[i] ?? { source: "typed" },
                        markedIssues: markedCorrections.filter((entry) => entry.turn_index === i),
                        onToggleMark: (issue) => toggleMark(i, issue),
                        onSaveFavorite: (confirmation) => saveFavorite(i, m.content, confirmation),
                        onUseSuggestion: (suggestion) => {
                          setInput(suggestion);
                          setInputMode("text");
                        },
                      }
                    : undefined
                }
              />
            ))}
            {((loading && !streaming) || callPhase === "thinking") && (
              <TypingBubble theme={t} />
            )}
            {error && (
              <div
                role="alert"
                className="mx-auto w-fit rounded-full bg-[#ffe8e3] px-4 py-2 text-center text-xs font-semibold text-[#e6503d]"
              >
                {error}
                {canRetry && !inCall && (
                  <button
                    type="button"
                    onClick={() => void send(undefined, undefined, true)}
                    disabled={loading}
                    className="ml-2 font-bold underline"
                  >
                    重试回复
                  </button>
                )}
              </div>
            )}
            <div ref={endRef} />
          </main>

          <footer
            className="practice-composer w-full shrink-0 pt-2"
            style={{ paddingBottom: "max(16px, env(safe-area-inset-bottom))" }}
          >
            {inCall ? (
              <div className="flex flex-col items-center gap-2">
                <button
                  type="button"
                  onClick={endCall}
                  className="inline-flex items-center gap-2 rounded-full px-6 py-3 font-display font-bold text-white shadow-pop transition-transform active:translate-y-0.5"
                  style={{ background: "var(--danger)" }}
                >
                  <PhoneOff className="h-5 w-5" /> 结束通话
                </button>
                <p className="text-xs text-muted">
                  {callPhase === "listening"
                    ? "开口说英文，说完停顿一下我就接话"
                    : callPhase === "thinking"
                      ? "Pip 正在思考…"
                      : "Pip 正在说…"}
                </p>
              </div>
            ) : (
              <>
                <div
                  role="group"
                  aria-label="练习输入方式"
                  className="mb-3 flex justify-center gap-2"
                >
                  {(["voice", "text"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={inputMode === mode}
                      onClick={() => setInputMode(mode)}
                      disabled={recording || transcribing || callStarting}
                      className={cn(
                        "min-h-10 rounded-full px-5 text-sm font-bold",
                        inputMode === mode
                          ? "bg-surface text-ink shadow-soft"
                          : "text-muted",
                      )}
                    >
                      {mode === "voice" ? "语音练习" : "文字练习"}
                    </button>
                  ))}
                </div>
                {inputMode === "voice" && (
                  <button
                    type="button"
                    onClick={startCall}
                    disabled={
                      booting ||
                      loading ||
                      recording ||
                      transcribing ||
                      callStarting
                    }
                    className="practice-call mb-3 flex w-full items-center justify-center gap-2 px-5 py-3 font-bold disabled:opacity-50"
                  >
                    {callStarting ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : (
                      <Phone className="h-5 w-5" />
                    )}
                    {callStarting ? "正在连接麦克风…" : "开始语音对话"}
                  </button>
                )}
                <div className="flex items-center gap-2 rounded-full border border-border bg-surface p-2 shadow-pop">
                  <button
                    type="button"
                    onClick={handleMic}
                    disabled={
                      transcribing || booting || loading || callStarting
                    }
                    aria-label={recording ? "结束录音" : "开始录音"}
                    title={recording ? "结束录音" : "按一下说，再按结束"}
                    className={cn(
                      "grid h-11 w-11 shrink-0 place-items-center rounded-full text-[#271a16] shadow-soft transition-transform active:scale-95 disabled:opacity-50",
                      recording && "animate-pulse",
                    )}
                    style={{ background: recording ? "var(--danger)" : t.base }}
                  >
                    {transcribing ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : recording ? (
                      <Square className="h-4 w-4" />
                    ) : (
                      <Mic className="h-5 w-5" />
                    )}
                  </button>
                  {inputMode === "text" ? (
                    <input
                      ref={replyInput}
                      aria-label="英文回复"
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") send();
                      }}
                      placeholder={
                        recording
                          ? "正在聆听…点停止结束"
                          : transcribing
                            ? "识别中…"
                            : booting
                              ? "正在连接…"
                              : "用英文打字回复 Pip…"
                      }
                      disabled={booting || recording || transcribing}
                      className="min-w-0 flex-1 bg-transparent px-2 text-ink outline-none placeholder:text-muted"
                    />
                  ) : (
                    <p className="min-w-0 flex-1 px-2 text-sm text-muted">
                      {recording
                        ? "正在录音，再点一次结束"
                        : transcribing
                          ? "正在识别…"
                          : "也可点击麦克风录一句"}
                    </p>
                  )}
                  {inputMode === "text" && (
                    <button
                      type="button"
                      onClick={() => send()}
                      disabled={
                        loading ||
                        booting ||
                        recording ||
                        transcribing ||
                        !input.trim()
                      }
                      aria-label="发送"
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-full text-[#271a16] shadow-soft transition-transform active:scale-95 disabled:opacity-40"
                      style={{ background: t.base }}
                    >
                      <Send className="h-5 w-5" strokeWidth={2.4} />
                    </button>
                  )}
                </div>
                <div className="mt-2 flex items-center justify-center gap-3">
                  <p className="text-xs text-muted">
                    {inputMode === "voice"
                      ? "通话自动接话 · 点击录音，再点结束"
                      : "按 Enter 发送 · 点英文可查词"}
                  </p>
                </div>
              </>
            )}
            {!sidebar && reference}
          </footer>
        </div>
        <aside className="practice-context" data-scene={id}>
          <p className="eyebrow">YOUR SCENE</p>
          <h2>
            {ScenarioIcon && <ScenarioIcon />}
            {scenario?.titleZh || customScene?.title_zh || "自由对话"}
          </h2>
          <p>
            {scenario?.subtitle ||
              customScene?.partner_role ||
              "和 Pip 练一段真实对话。"}
          </p>
          <section>
            <h3>这次试着做到</h3>
            <p className="scene-goal">
              {scenario?.goal ||
                customScene?.goal ||
                "用自己的方式展开对话，试着把想法说完整。"}
            </p>
          </section>
          <section>
            <h3>{focus ? `本轮复练 · ${focus.label}` : "场景句型"}</h3>
            {focus && <p>{focus.task}</p>}
            {sidebar && reference}
          </section>
          <p>点击英文单词可以查释义、听发音并收藏。</p>
        </aside>
      </div>
    </div></DictionarySceneContext.Provider>
  );
}

function TypingBubble({ theme }: { theme: ScenarioTheme }) {
  return (
    <div className="flex justify-start">
      <div
        className="flex items-center gap-1.5 rounded-3xl rounded-tl-md px-5 py-4 shadow-soft"
        style={{ background: theme.soft }}
      >
        {["0s", "0.15s", "0.3s"].map((d) => (
          <span
            key={d}
            className="h-2 w-2 animate-bob rounded-full"
            style={{
              background: "var(--muted)",
              animationDuration: "0.9s",
              animationDelay: d,
            }}
          />
        ))}
      </div>
    </div>
  );
}
