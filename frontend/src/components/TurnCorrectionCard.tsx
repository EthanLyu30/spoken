import { useEffect, useRef, useState } from "react";
import {
  Bookmark,
  Check,
  Copy,
  Loader2,
  RotateCcw,
  Sparkles,
  Volume2,
} from "lucide-react";
import {
  postPronunciation,
  postTurnCorrection,
  type Correction,
  type CustomScene,
  type PronunciationResult,
  type TurnCorrectionIssue,
  type TurnCorrectionResponse,
} from "../lib/api";
import { copyText } from "../lib/clipboard";
import type { UserTurnMeta } from "../lib/conversationTurns";
import { speakText } from "../lib/speech";
import { InteractiveEnglishText } from "./dictionary/InteractiveEnglishText";
import { sceneWordOrigin } from "../lib/wordOrigin";
import { PronunciationFeedback } from "./PronunciationFeedback";
import { getAuthGeneration } from "../lib/authToken";
import { bindInteraction, getInteraction, reportTiming } from "../lib/telemetry";
import { correctionDrills, isCorrectionCategory } from "../lib/practiceCorrections";
import { useWordLookup } from "../hooks/useWordLookup";
import { useWords } from "../store/words";

type LoadState<T> =
  | { status: "idle" | "loading" | "error"; data?: undefined }
  | { status: "ready"; data: T };

export interface TurnCorrectionCardProps {
  scenarioId: string;
  text: string;
  previousPartnerMessage: string;
  custom?: CustomScene;
  meta: UserTurnMeta;
  onUseSuggestion: (suggestion: string) => void;
  markedIssues?: Correction[];
  onToggleMark?: (issue: TurnCorrectionIssue) => void;
  onSaveFavorite?: (confirmation: Promise<string | undefined>) => void;
}

export function TurnCorrectionCard(props: TurnCorrectionCardProps) {
  const [open, setOpen] = useState(false);
  const [textState, setTextState] =
    useState<LoadState<TurnCorrectionResponse>>({ status: "idle" });
  const [pronunciationState, setPronunciationState] =
    useState<LoadState<PronunciationResult>>({ status: "idle" });
  const [copied, setCopied] = useState(false);
  const [attemptedSave, setAttemptedSave] = useState("");
  const owner = useRef(getAuthGeneration()).current;
  const mountedRef = useRef(true);
  const controllersRef = useRef<{ text?: AbortController; pronunciation?: AbortController }>({});
  const revisionsRef = useRef({ text: 0, pronunciation: 0 });

  useEffect(() => {
    mountedRef.current = true;
    const controllers = controllersRef.current;
    return () => {
      mountedRef.current = false;
      controllers.text?.abort();
      controllers.pronunciation?.abort();
    };
  }, []);

  const canAssessPronunciation = Boolean(props.meta.spokenText && props.meta.pcm);
  const suggestion = textState.data?.suggestion.trim() ?? "";
  const saved = useWords(state => suggestion ? state.words.find(word => word.text === suggestion) : undefined);
  const saveable = suggestion.length > 0 && Array.from(suggestion).length <= 600;
  const favorite = props.markedIssues?.some(mark => mark.self_marked && (mark.suggestion || mark.original) === suggestion);
  const existingSentence = saved && saved.id > 0 && saved.kind === "sentence";
  const canAttach = !!props.onSaveFavorite && existingSentence && !favorite;

  const lookup = useWordLookup(open && saveable && !favorite && owner === getAuthGeneration() ? suggestion : "");

  useEffect(() => {
    if (saved && saved.id > 0) setAttemptedSave("");
  }, [saved]);

  function saveSuggestion() {
    if (!lookup.ready || !saveable || favorite || owner !== getAuthGeneration()) return;
    const existing = useWords.getState().words.find(word => word.text === suggestion);
    if (existing) {
      if (existing.id > 0 && existing.kind === "sentence") props.onSaveFavorite?.(Promise.resolve(suggestion));
      return;
    }
    const customTitle = props.custom?.title_zh?.trim() || props.custom?.title?.trim();
    const confirmation = useWords.getState().collect({
      text: suggestion,
      example: suggestion,
      ...sceneWordOrigin(props.scenarioId, props.custom, props.previousPartnerMessage),
      kind: "sentence",
      ...(customTitle ? { topic: Array.from(customTitle).slice(0, 48).join("") } : {}),
    });
    if (!confirmation) return;
    props.onSaveFavorite?.(confirmation.then(word =>
      word && word.id > 0 && word.kind === "sentence" && word.text === suggestion && owner === getAuthGeneration()
        ? word.text : undefined));
    setAttemptedSave(suggestion);
  }

  function beginRequest(stage: "text" | "pronunciation") {
    controllersRef.current[stage]?.abort();
    const controller = new AbortController();
    bindInteraction(controller.signal, props.meta.interactionId);
    controllersRef.current[stage] = controller;
    const revision = ++revisionsRef.current[stage];
    return { controller, revision, generation: getAuthGeneration() };
  }

  function isCurrent(stage: "text" | "pronunciation", controller: AbortController, revision: number, generation: number) {
    return mountedRef.current && controllersRef.current[stage] === controller &&
      revisionsRef.current[stage] === revision && generation === getAuthGeneration() && !controller.signal.aborted;
  }

  function cancelRequest(stage: "text" | "pronunciation") {
    controllersRef.current[stage]?.abort();
    delete controllersRef.current[stage];
  }

  async function loadText(force = false) {
    if (!force && (textState.status === "ready" || textState.status === "loading")) return;
    const { controller, revision, generation } = beginRequest("text");
    setTextState({ status: "loading" });
    try {
      const data = await postTurnCorrection({
        scenario_id: props.scenarioId,
        text: props.text,
        previous_partner_message: props.previousPartnerMessage,
        custom: props.custom,
      }, controller.signal);
      if (isCurrent("text", controller, revision, generation)) setTextState({ status: "ready", data });
    } catch {
      if (isCurrent("text", controller, revision, generation)) setTextState({ status: "error" });
    } finally {
      if (controllersRef.current.text === controller) delete controllersRef.current.text;
    }
  }

  async function loadPronunciation(force = false) {
    if (!canAssessPronunciation) return;
    if (!force && (pronunciationState.status === "ready" || pronunciationState.status === "loading")) return;
    const { controller, revision, generation } = beginRequest("pronunciation");
    const startedAt = performance.now();
    const pcm = props.meta.pcm as ArrayBuffer;
    let reported = false;
    const report = (outcome: "ok" | "error" | "cancelled") => {
      if (reported) return;
      reported = true;
      reportTiming("pronunciation.click_to_result", performance.now() - startedAt, {
        engine: "xfyun", transport: "buffered", interactionId: getInteraction(controller.signal),
        entry: "turn_correction", audio_bytes: pcm.byteLength, outcome,
      });
    };
    setPronunciationState({ status: "loading" });
    try {
      const data = await postPronunciation(
        props.meta.spokenText as string,
        pcm,
        controller.signal,
        "turn_correction",
      );
      const current = isCurrent("pronunciation", controller, revision, generation);
      if (current) setPronunciationState({ status: "ready", data });
      report(current ? "ok" : "cancelled");
    } catch {
      const current = isCurrent("pronunciation", controller, revision, generation);
      if (current) setPronunciationState({ status: "error" });
      report(current ? "error" : "cancelled");
    } finally {
      if (controllersRef.current.pronunciation === controller) delete controllersRef.current.pronunciation;
    }
  }

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) {
      void loadText();
      void loadPronunciation();
    } else {
      cancelRequest("text");
      cancelRequest("pronunciation");
      setTextState(previous => previous.status === "loading" ? { status: "idle" } : previous);
      setPronunciationState(previous => previous.status === "loading" ? { status: "idle" } : previous);
    }
  }

  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button
        type="button"
        onClick={toggle}
        aria-label={open ? "收起即时纠错" : "即时纠错"}
        aria-expanded={open}
        className="inline-flex items-center gap-1 text-[0.66rem] font-bold uppercase tracking-wide opacity-75 transition-opacity hover:opacity-100"
      >
        <Sparkles className="h-3.5 w-3.5" />
        {open ? "收起纠错" : "即时纠错"}
        </button>
        {!open && props.markedIssues?.some((mark) => !mark.self_marked) && <span className="text-xs font-semibold">已标记复练</span>}
      </div>

      {open && (
        <section className="mt-2 rounded-2xl bg-surface-2 p-3 text-left text-ink shadow-soft">
          {textState.status === "loading" && (
            <p
              aria-live="polite"
              className="flex items-center gap-2 text-xs text-muted"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              正在分析语法和表达…
            </p>
          )}

          {textState.status === "error" && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 text-xs"
            >
              <span className="text-[#e6503d]">纠错失败，请重试</span>
              <button
                type="button"
                onClick={() => void loadText(true)}
                className="inline-flex items-center gap-1 font-bold"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重试
              </button>
            </div>
          )}

          {textState.status === "ready" && (
            <>
              <p className="text-[0.62rem] font-bold uppercase text-muted">原句</p>
              <p className="text-sm">
                <InteractiveEnglishText text={textState.data.original} />
              </p>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3">
                <p className="text-[0.62rem] font-bold text-leaf-deep">推荐表达</p>
                {lookup.failed ? <button type="button" className="ui-link text-xs" onClick={lookup.retry}>
                  重试读取收藏
                </button> : saveable && <button type="button" onClick={saveSuggestion} disabled={!lookup.ready || favorite || (!!saved && !canAttach)}
                  className="inline-flex min-h-8 items-center gap-1.5 text-xs font-semibold text-coral-deep disabled:text-muted">
                  <Bookmark size={14} aria-hidden="true" fill={favorite || existingSentence ? "currentColor" : "none"} />
                  {!lookup.ready ? "正在读取收藏…" : favorite ? "已收藏" : canAttach ? "在小结中收藏" : existingSentence ? "已收藏" :
                    saved ? saved.id > 0 ? "生词本已有同文" : "收藏中…" : "收藏推荐表达"}
                </button>}
              </div>
              <p className="text-sm font-bold text-leaf-deep">
                <InteractiveEnglishText text={textState.data.suggestion} />
              </p>
              {suggestion && !saveable && <p className="mt-1 text-xs text-muted">这条表达超出生词本的 600 字符上限。</p>}
              {attemptedSave === suggestion && !!attemptedSave && !saved && <p role="alert" className="mt-1 text-xs text-coral-deep">收藏失败，请重试。</p>}

              {textState.data.natural ? (
                <p className="mt-2 text-xs text-muted">表达自然，无需修改。</p>
              ) : (
                <ul className="mt-2 space-y-2">
                  {textState.data.issues.map((issue, index) => {
                    const categoryId = issue.category ?? null;
                    const category = isCorrectionCategory(categoryId) ? correctionDrills[categoryId] : null;
                    const original = issue.original.trim().toLowerCase();
                    const canMark = props.onToggleMark && category && original && props.text.toLowerCase().includes(original);
                    const marked = props.markedIssues?.some((mark) =>
                      mark.category === issue.category && mark.original.trim().toLowerCase() === original,
                    ) ?? false;
                    return (
                      <li key={`${issue.kind}-${issue.original}-${index}`} className="rounded-xl bg-surface p-2">
                        <p className="text-xs font-bold text-coral-deep">
                          {category?.label ?? (issue.kind === "grammar" ? "语法" : "表达")}
                        </p>
                        <p className="text-xs">
                          <InteractiveEnglishText text={issue.original} className="line-through text-muted" />
                          {" → "}
                          <InteractiveEnglishText text={issue.replacement} className="font-bold text-leaf-deep" />
                        </p>
                        <p className="text-xs text-muted">{issue.note}</p>
                        {canMark && (
                          <button type="button" className="mt-1 min-h-8 text-xs font-bold text-ink underline underline-offset-2"
                            aria-pressed={marked} onClick={() => props.onToggleMark?.(issue)}>
                            {marked ? "已标记复练" : "标记复练"}
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              <p className="mt-2 text-xs text-muted">
                {textState.data.explanation}
              </p>
              <div className="mt-3 flex flex-wrap gap-3">
                <button
                  type="button"
                  onClick={() =>
                    speakText(textState.data.suggestion, props.scenarioId)
                  }
                  className="inline-flex items-center gap-1 text-xs font-bold"
                >
                  <Volume2 className="h-3.5 w-3.5" />
                  朗读
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void copyText(textState.data.suggestion).then(() => {
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1200);
                    });
                  }}
                  className="inline-flex items-center gap-1 text-xs font-bold"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? "已复制" : "复制"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    props.onUseSuggestion(textState.data.suggestion)
                  }
                  className="text-xs font-bold text-coral-deep"
                >
                  放入输入框
                </button>
              </div>
            </>
          )}

          {props.meta.source === "typed" && (
            <p className="mt-3 text-xs text-muted">
              本句为文字输入，无法评测发音
            </p>
          )}
          {props.meta.source !== "typed" && !props.meta.pcm && (
            <p className="mt-3 text-xs text-muted">
              这轮录音已释放，无法评测发音
            </p>
          )}
          {canAssessPronunciation &&
            pronunciationState.status === "loading" && (
              <p aria-live="polite" className="mt-3 text-xs text-muted">
                正在上传音频并等待评分，期间可继续聊天…
              </p>
            )}
          {canAssessPronunciation &&
            pronunciationState.status === "error" && (
              <div
                role="alert"
                className="mt-3 flex items-center justify-between gap-2 text-xs"
              >
                <span className="text-[#e6503d]">
                  发音评测失败，可单独重试
                </span>
                <button
                  type="button"
                  onClick={() => void loadPronunciation(true)}
                  className="font-bold"
                >
                  重试
                </button>
              </div>
            )}
          {pronunciationState.status === "ready" && (
            <>
              {props.meta.source === "mixed" && (
                <p className="mt-3 text-xs text-muted">
                  评测语音片段：{props.meta.spokenText}
                </p>
              )}
              <PronunciationFeedback result={pronunciationState.data} />
              <p className="mt-1 text-[0.6rem] text-muted">
                基于讯飞评测与识别文本，仅作练习参考。
              </p>
            </>
          )}
        </section>
      )}
    </div>
  );
}
