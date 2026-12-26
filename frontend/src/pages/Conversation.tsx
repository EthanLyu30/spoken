import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useConversationSession } from "../hooks/useConversationSession";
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
import { ConversationResume } from "../components/ConversationResume";
import { scenarioIcons } from "../lib/icons";
import { themeFor, type ScenarioTheme } from "../lib/theme";
import { sceneWordOrigin } from "../lib/wordOrigin";
import { DictionarySceneContext } from "../components/dictionary/DictionaryContext";
import type { CustomScene } from "../lib/api";
import type { ConversationDraft, ConversationScope } from "../lib/conversationDraft";
import { previousPartnerMessage } from "../lib/conversationTurns";
import { correctionDrills, isCorrectionCategory } from "../lib/practiceCorrections";
import { useCustomScene } from "../store/custom";
import { useVoice, type VoiceEngine } from "../store/voice";
import { SpeechPlaybackStatus } from "../components/SpeechPlaybackStatus";
import { Buddy, type BuddyMood } from "../components/Buddy";
import { ChatBubble } from "../components/ChatBubble";
import { Wordmark } from "../components/Wordmark";
import { cn } from "../lib/utils";

const desktopQuery = "(min-width: 901px)";
const hasSidebar = () => window.matchMedia?.(desktopQuery).matches ?? window.innerWidth > 900;
function subscribeLayout(update: () => void) {
  const media = window.matchMedia?.(desktopQuery);
  media?.addEventListener("change", update);
  return () => media?.removeEventListener("change", update);
}

export default function Conversation() {
  const { scenarioId } = useParams();
  const [custom] = useState(() => scenarioId === "custom" ? useCustomScene.getState().scene : null);
  return (
    <ConversationResume id={scenarioId ?? ""} custom={custom}>
      {(scope, restored) => <ConversationSession scope={scope} restored={restored} customScene={custom} />}
    </ConversationResume>
  );
}

function ConversationSession({ scope, restored, customScene }: {
  scope: ConversationScope;
  restored: ConversationDraft | null;
  customScene: CustomScene | null;
}) {
  const { scenarioId } = useParams();
  const [search] = useSearchParams();
  const focusId = search.get("focus");
  const focus = isCorrectionCategory(focusId) ? correctionDrills[focusId] : null;
  const isCustom = scenarioId === "custom";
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

  const {
    messages, turnMeta, input, inputMode, setInput, setInputMode, hasUserTurn,
    booting, loading, streaming, error, canRetry, send, retry,
    memoryOnly, savingFavorites, markedCorrections, toggleMark, saveFavorite, finish,
    muted, toggleMuted, playTts, micPhase, callPhase, callStarting, liveCaption,
    inCall, recording, transcribing, connecting, micBusy, startCall, endCall, handleMic, cancelConnection,
  } = useConversationSession({ id, scope, restored, customScene });

  const sidebar = useSyncExternalStore(subscribeLayout, hasSidebar, () => false);
  const [showVoiceSettings, setShowVoiceSettings] = useState(false);
  const voiceEngine = useVoice((state) => state.engine);
  const setVoiceEngine = useVoice((state) => state.setEngine);
  const replyInput = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading, callPhase]);

  const reference = <ConversationReferences scenarioId={id} custom={customScene} messages={messages}
    waiting={booting || loading || streaming || callPhase === "thinking" || callPhase === "speaking"}
    canInsert={!inCall && !micBusy && !booting && !loading}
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
    reconnecting: "麦克风已断开，正在重连…",
    speaking: "Pip 在说…",
    thinking: "Pip 正在想…",
    listening: "在听你说…（说完停顿一下我就接话）",
  }[callPhase] : connecting ? "正在连接麦克风…"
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
            onClick={toggleMuted}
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
            disabled={inCall || micBusy}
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
            {memoryOnly && <p className="learning-notice" role="status">浏览器未能保存进度，刷新或关闭此页会丢失草稿。</p>}
            {error && (
              <div
                role="alert"
                className="mx-auto w-fit rounded-full bg-[#ffe8e3] px-4 py-2 text-center text-xs font-semibold text-[#e6503d]"
              >
                {error}
                {canRetry && !inCall && messages.at(-1)?.role === "user" && (
                  <button
                    type="button"
                    onClick={() => void retry()}
                    disabled={loading || micBusy}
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
                      : callPhase === "reconnecting" ? "连接恢复后，请再说一遍刚才的话" : "Pip 正在说…"}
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
                      disabled={micBusy}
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
                    disabled={booting || loading || micBusy}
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
                    disabled={transcribing || booting || loading || connecting || savingFavorites}
                    aria-label={recording ? "结束录音" : "开始录音"}
                    title={recording ? "结束录音" : "按一下说，再按结束"}
                    className={cn(
                      "grid h-11 w-11 shrink-0 place-items-center rounded-full text-[#271a16] shadow-soft transition-transform active:scale-95 disabled:opacity-50",
                      recording && "animate-pulse",
                    )}
                    style={{ background: recording ? "var(--danger)" : t.base }}
                  >
                    {transcribing || micPhase === "starting" ? (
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
                        if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) void send();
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
                      disabled={booting || micBusy}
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
                        micBusy ||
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
                  {connecting ? (
                    <button type="button" className="text-xs font-semibold text-ink underline" onClick={cancelConnection}>
                      取消连接
                    </button>
                  ) : (hasUserTurn || input.trim()) && scope && (
                    <button type="button" className="text-xs font-semibold text-ink underline"
                      disabled={savingFavorites || micBusy} onClick={() => void finish(true)}>
                      暂停练习
                    </button>
                  )}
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
