import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getWordRetest, startWordRetest, type WordRetestLearningSnapshot, type WordRetestRating,
  type WordRetestRound, type WordRetestState } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import { isLearningWord } from "../lib/wordReview";
import { acknowledgeRetestCorrection, captureRetestCorrection, captureRetestProgress, isRetestCorrectionAcknowledged, saveRetestFirstMiss, useWords,
  type RetestCorrection, type RetestFeedback } from "../store/words";
import { WordReviewDeck } from "./WordReviewDeck";
import { WordBagArtwork, WordBagMotionProvider } from "./WordBagArtwork";

type Focus = "uncertain" | "forgot";

type RetestProps = { onClose: () => void; onFocus: (focus: Focus) => void };
type RetestSaveOptions = { waitForFeedback?: boolean; correction?: RetestCorrection; feedback?: RetestFeedback;
  learningSnapshot?: WordRetestLearningSnapshot };
type RetestReplay = { rating: WordRetestRating; failed: boolean; correction?: RetestCorrection;
  learningSnapshot?: WordRetestLearningSnapshot };

export function WordRetest(props: RetestProps) {
  return <WordBagMotionProvider><WordRetestContent {...props} /></WordBagMotionProvider>;
}

function WordRetestContent({ onClose, onFocus }: RetestProps) {
  const storageLimited = useWords(s => s.retestStorageLimited);
  const [state, setState] = useState<WordRetestState | null>(null);
  const [includeScene, setIncludeScene] = useState(false);
  const [running, setRunning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [staleWord, setStaleWord] = useState(false);
  const [scopePending, setScopePending] = useState(false);
  const [scopeError, setScopeError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [initialSecondTry, setInitialSecondTry] = useState(false);
  const [replay, setReplay] = useState<RetestReplay | null>(null);
  const [restoredCorrection, setRestoredCorrection] = useState<RetestCorrection | null>(null);
  const active = useRef(false);
  const confirmedNextRound = useRef<WordRetestRound | null>(null);
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const correctionAnswer = useRef<HTMLParagraphElement>(null);
  const generation = useRef(getAuthGeneration());
  const current = useCallback(() => active.current && generation.current === getAuthGeneration(), []);

  const round = state?.round;
  const item = round?.next_item;
  const phase = item?.phase ?? "assessment";
  const rated = round ? round.familiar + round.uncertain + round.forgot : 0;
  const total = round ? round.words + round.sentences : 0;
  const deferred = round?.reinforcement_deferred ?? 0;
  const learningPending = round?.learning_pending_count ?? 0;
  const continueRound = Boolean(item);
  const sceneCount = includeScene ? state?.unadded_scene ?? 0 : 0;
  const completed = Boolean(round && !item && !restoredCorrection && !replay);

  useEffect(() => { pageHeading.current?.focus(); }, []);
  useEffect(() => {
    if (running && completed) resultHeading.current?.focus();
  }, [running, completed]);
  useEffect(() => {
    if (restoredCorrection) correctionAnswer.current?.focus();
  }, [restoredCorrection]);

  const refreshScope = useCallback(async (completedId: string) => {
    setScopePending(true);
    setScopeError(false);
    try {
      const latest = await getWordRetest();
      if (!current()) return;
      setState(previous => previous?.round?.id === completedId ? latest : previous);
      if (latest.round?.id !== completedId) setRunning(false);
    } catch {
      if (current()) setScopeError(true);
    } finally {
      if (current()) setScopePending(false);
    }
  }, [current]);

  const advanceRound = useCallback((saved: WordRetestRound) => {
    if (!current()) return;
    confirmedNextRound.current = null;
    setStaleWord(false);
    setInitialSecondTry(false);
    setState(previous => previous && { ...previous, round: saved });
    if (!saved.next_item) void refreshScope(saved.id);
  }, [current, refreshScope]);

  const record = useCallback(async (target: WordRetestRound, rating: WordRetestRating,
    { waitForFeedback, correction, feedback = correction?.feedback,
      learningSnapshot = correction?.learningSnapshot }: RetestSaveOptions = {}): Promise<true | void> => {
    const candidate = correction ?? target.next_item;
    const candidatePhase = rating === "reinforced" ? "reinforcement" : "assessment";
    if (!candidate || !current()) throw new DOMException("Identity changed", "AbortError");
    let saved: WordRetestRound;
    try {
      saved = await useWords.getState().rateRetest(candidate.word, target.id, candidate.position, rating, feedback, learningSnapshot);
    } catch (cause) {
      if (!(cause instanceof ApiError) || ![404, 409].includes(cause.status) || !current()) throw cause;
      if (cause.status === 409 && cause.code === "retest_word_changed") {
        confirmedNextRound.current = null;
        setInitialSecondTry(false);
        setReplay(null);
        setRestoredCorrection(null);
        setStaleWord(true);
        setError("");
        setState(null);
        setAttempt(value => value + 1);
        return;
      }
      const reconcile = captureRetestProgress();
      const refreshed = await getWordRetest();
      if (current()) {
        if (refreshed.round?.id === target.id && refreshed.round.next_item?.position === candidate.position &&
            (refreshed.round.next_item.phase ?? "assessment") === candidatePhase) throw cause;
        setInitialSecondTry(reconcile(refreshed.round)?.rating === "second_attempt");
        setState(refreshed);
        setError("重测进度已在另一处更新，已同步最新题目。");
      }
      return;
    }
    if (!current()) throw new DOMException("Identity changed", "AbortError");
    if (saved.confirmed_rating === rating && (correction || waitForFeedback || feedback)) {
      const identity = { roundId: target.id, position: candidate.position, word: candidate.word,
        rating: rating === "reinforced" ? "reinforced" as const : undefined };
      if (!isRetestCorrectionAcknowledged(identity)) {
        if (correction) {
          setRestoredCorrection({ ...correction, confirmed: true });
          return;
        }
        confirmedNextRound.current = saved;
        return true;
      }
    }
    advanceRound(saved);
  }, [current, advanceRound]);

  function continueAfterFeedback() {
    if (!current()) return;
    if (restoredCorrection) {
      acknowledgeRetestCorrection(restoredCorrection);
      setRestoredCorrection(null);
      setState(null);
      setAttempt(value => value + 1);
      return;
    }
    const saved = confirmedNextRound.current;
    if (saved && round && item) {
      acknowledgeRetestCorrection({ roundId: round.id, position: item.position, word: item.word,
        rating: phase === "reinforcement" ? "reinforced" : undefined });
      advanceRound(saved);
    }
  }

  const replaySave = useCallback(async (target: WordRetestRound, rating: WordRetestRating, correction?: RetestCorrection,
    learningSnapshot = correction?.learningSnapshot) => {
    const item = target.next_item;
    const savedCorrection = correction ?? (rating === "forgot" && item ? {
      roundId: target.id, position: item.position, word: item.word, confirmed: false, learningSnapshot,
    } : undefined);
    const action = { rating, failed: false, correction: savedCorrection, learningSnapshot };
    setReplay(action);
    try {
      await record(target, rating, { correction: savedCorrection, learningSnapshot });
      if (current()) setReplay(previous => previous === action ? null : previous);
    } catch {
      if (current()) setReplay(previous => previous === action ? { ...action, failed: true } : previous);
    }
  }, [current, record]);

  useEffect(() => {
    const controller = new AbortController();
    active.current = true;
    async function load() {
      try {
        const reconcile = captureRetestProgress();
        const reconcileCorrection = captureRetestCorrection();
        const result = await getWordRetest(controller.signal);
        if (controller.signal.aborted || !current()) return;
        const saved = reconcile(result.round);
        const correction = reconcileCorrection(result.round?.id);
        setState(result);
        setInitialSecondTry(saved?.rating === "second_attempt");
        if (result.round && correction) {
          setRunning(true);
          if (correction.confirmed) setRestoredCorrection(correction);
          else void replaySave(result.round, correction.rating ?? "forgot", correction);
        } else if (result.round && saved && saved.rating !== "second_attempt") {
          setRunning(true);
          void replaySave(result.round, saved.rating, undefined, saved.learningSnapshot);
        }
      } catch {
        if (!controller.signal.aborted && current()) setError("暂时无法读取重测进度。");
      }
    }
    void load();
    return () => { active.current = false; controller.abort(); };
  }, [attempt, current, replaySave]);

  async function start() {
    if (!state || starting || !current()) return;
    setStarting(true);
    setError("");
    try {
      const result = await startWordRetest(includeScene, round?.id);
      // Starting a round can import scene bookmarks even if navigation closed
      // this view before the server confirmed the import.
      if (includeScene && generation.current === getAuthGeneration()) void useWords.getState().refresh();
      if (!current()) return;
      setInitialSecondTry(false);
      setState(previous => previous && { ...previous, round: result });
      setIncludeScene(false);
      setRunning(true);
      if (!result.next_item) void refreshScope(result.id);
    } catch (cause) {
      if (current()) setError(cause instanceof ApiError && cause.status === 422 ? cause.message : "暂时无法开始重测，请重试。");
    } finally {
      if (current()) setStarting(false);
    }
  }

  return <section className="wordbag-retest" aria-label="重测已有收藏">
    <div className="wordbag-retest-intro">
      <h1 ref={pageHeading} tabIndex={-1}>重测已有收藏</h1>
      {round ? <>
        <p>本轮 · {round.words} 条单词与短语 · {round.sentences} 句收藏</p>
        <p role="status">已测 {rated} / {total} 条{round.skipped > 0 && ` · 已跳过 ${round.skipped} 条收藏`}</p>
        <progress value={rated + round.skipped} max={Math.max(total, 1)} aria-label="本轮重测进度" />
        {phase === "reinforcement" && round.reinforcement_remaining !== undefined &&
          <p role="status">剩余 {round.reinforcement_remaining} 条补练</p>}
      </> : null}
    </div>
    {storageLimited && <p role="status" className="wordbag-retest-error">
      本地存储受限，刷新或关闭页面后可能丢失未同步的作答和待查看的讲解。已保存的定级不受影响。
    </p>}
    {error && <p role="alert" className="wordbag-retest-error">{error}</p>}
    {staleWord && <p role="alert" className="wordbag-retest-error">这条收藏的学习进度已更新，请重新作答。</p>}
    {!state ? error ? <button type="button" className="ui-secondary" onClick={() => { setError(""); setAttempt(n => n + 1); }}>重试读取</button>
      : <p role="status">正在读取收藏和重测进度…</p> : <>
      {round && completed && <div className="wordbag-retest-result">
        <h3 ref={resultHeading} tabIndex={-1}>重测完成</h3>
        <dl><div><dt>熟悉</dt><dd>{round.familiar}</dd></div><div><dt>模糊</dt><dd>{round.uncertain}</dd></div><div><dt>遗忘</dt><dd>{round.forgot}</dd></div></dl>
        {deferred > 0 && <p>有 {deferred} 条遗忘表达安排在定级 30 分钟后复习。</p>}
        {learningPending > 0 && <p>有 {learningPending} 条表达仍在待学习，确认熟悉后会安排复习。</p>}
        <div className="wordbag-retest-actions">
          {round.forgot > 0 && <button type="button" className="ui-secondary" onClick={() => onFocus("forgot")}>查看遗忘的表达</button>}
          {round.uncertain > 0 && <button type="button" className="ui-secondary" onClick={() => onFocus("uncertain")}>查看模糊的表达</button>}
        </div>
      </div>}
      {restoredCorrection ? <section className="card wordbag-question grid place-items-center gap-4 p-8 text-center">
        <div className="wordbag-check-result" role="status">
          {!restoredCorrection.feedback && <span className="wordbag-check-rating" data-rating="false">遗忘</span>}
          <strong>{restoredCorrection.feedback?.title ?? "上次重测的参考表达"}</strong>
          <p className="wordbag-reference" ref={correctionAnswer} tabIndex={-1} lang="en">
            {restoredCorrection.feedback?.reference ?? restoredCorrection.word.text}
          </p>
          <p>{restoredCorrection.feedback?.detail ?? "先读一遍参考表达，再继续重测。"}</p>
        </div>
        <button type="button" className="ui-button" onClick={continueAfterFeedback}>下一条</button>
      </section> : round && replay ? replay.failed ? <div role="alert" className="wordbag-save-error">
        <span>上次重测进度尚未确认保存。</span>
        <button type="button" className="ui-button" onClick={() => void replaySave(round, replay.rating, replay.correction,
          replay.learningSnapshot)}>重试保存</button>
      </div> : <p role="status">正在保存上次重测进度…</p>
      : round && item && running ? <WordReviewDeck key={`${round.id}:${phase}:${item.position}:${attempt}`} deck={[item.word]} activity="retest"
        mode="translate" reinforcement={phase === "reinforcement"} initialSecondTry={initialSecondTry}
        onFirstMiss={() => {
          if (!current()) throw new DOMException("Identity changed", "AbortError");
          saveRetestFirstMiss(item.word, round.id, item.position);
        }}
        review={(word, choice, _intent, _activity, recall) => record(round, choice === "uncertain" ? choice : choice ? "familiar" : "forgot", {
          waitForFeedback: choice === false,
          learningSnapshot: { learning: isLearningWord(word), last_reviewed: word.last_reviewed ?? null, recall },
        })}
        onRetestFeedbackContinue={continueAfterFeedback}
        onReinforce={(_word, feedback) => record(round, "reinforced", { feedback })}
        onSkip={async () => { await record(round, "unavailable"); }} onDone={onClose} />
      : <div className="wordbag-retest-prep">
          <div className="wordbag-retest-options">
            {continueRound ? <p>沿用本轮已选的收藏。后来加入的表达会进下一轮。</p>
              : scopePending ? <p role="status">正在读取当前收藏…</p>
              : scopeError && round ? <p role="alert">暂时无法确认下一轮范围。 <button type="button" className="ui-link" onClick={() => void refreshScope(round.id)}>重试</button></p>
              : <>
                {round && <h2 className="wordbag-round-size">下一轮范围</h2>}
                <p className="wordbag-round-size" role="status">共 {state.words + state.sentences + sceneCount} 条</p>
                <p>{state.words} 条单词与短语 · {state.sentences + sceneCount} 句收藏</p>
                <p>包含已掌握和未到期的表达。</p>
                {state.unadded_scene > 0 && <label><input type="checkbox" checked={includeScene}
                  onChange={event => setIncludeScene(event.target.checked)} disabled={starting} /> 将 {state.unadded_scene} 条场景收藏加入生词本并纳入重测</label>}
              </>}
            <button type="button" className="ui-button" disabled={starting || scopePending || scopeError || (!continueRound && !state.words && !state.sentences && !includeScene)}
              onClick={() => continueRound ? setRunning(true) : void start()}>
              {starting ? "正在准备…" : continueRound ? "继续重测" : round ? "开始新一轮" : "开始重测"}
            </button>
          </div>
          <WordBagArtwork compact />
        </div>}
    </>}
  </section>;
}
