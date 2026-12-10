import { useEffect, useRef, useState } from "react";
import { Volume2 } from "lucide-react";
import { checkWordTranslation, prepareWordTranslation, type ReviewChoice, type TranslationGrade, type Word, type WordReviewActivity } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import { isLearningWord, matchesReviewAnswer, reviewDueAt, reviewModeForWord, reviewModeLabels, reviewPrompt, usableReviewTranslation, type ReviewMode } from "../lib/wordReview";
import { playCafeChime, useRewardEquipped } from "../lib/rewards";
import { createPracticeId } from "../lib/sessionSave";
import { speakText } from "../lib/speech";
import { isWordReviewStale, useWords, type RetestFeedback } from "../store/words";
import { Buddy } from "./Buddy";
import { Button } from "./ui/Button";
import { WordReviewContext } from "./WordReviewContext";
import { WordBagArtwork } from "./WordBagArtwork";
import { WordGuidedPractice } from "./WordGuidedPractice";

const choiceText = (choice: ReviewChoice) => choice === "uncertain" ? "模糊" : choice ? "熟悉" : "遗忘";
const dateLabel = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function ReviewDue({ word }: { word: Word }) {
  if (!word.mastered && isLearningWord(word)) return <p className="wordbag-due">待学习 · 确认熟悉后安排复习</p>;
  const due = reviewDueAt(word.due_at);
  const label = word.mastered ? "已掌握" : !due || due.getTime() <= Date.now() ? "现在可练" : dateLabel.format(due);
  return <p className="wordbag-due">下次复习 · {label}</p>;
}

type ReviewAction =
  | { kind: "rating"; word: Word; choice: ReviewChoice; intentId: string; correction?: Feedback; keepBox?: true }
  | { kind: "skip"; word: Word }
  | { kind: "reinforce"; word: Word; correction?: RetestFeedback };
type FailedAction = { action: ReviewAction; unavailable: boolean };
type Feedback = { title: string; detail?: string; choice?: ReviewChoice };
type Assessment = { suggestion: ReviewChoice; feedback: Feedback };
const gradeTitles: Record<TranslationGrade["verdict"], string> = { equivalent: "合理改写", partial: "意思接近，可以再改一处", different: "和题意有出入" };

export function WordReviewDeck({ deck, mode, activity = "review", review, onDone, reinforcement = false, onReinforce,
  onSkip, initialSecondTry = false, onFirstMiss, onRetestFeedbackContinue }: {
  deck: Word[]; mode: ReviewMode; activity?: "learn" | "review" | "retest";
  review: (word: Word, choice: ReviewChoice, intentId: string, activityOverride?: WordReviewActivity) => Promise<true | void>; onDone: () => void;
  reinforcement?: boolean; onReinforce?: (word: Word, feedback?: RetestFeedback) => Promise<true | void>;
  onSkip?: (word: Word) => Promise<void>;
  initialSecondTry?: boolean; onFirstMiss?: () => void;
  onRetestFeedbackContinue?: () => void;
}) {
  const learning = activity === "learn";
  const retesting = activity === "retest";
  const savedWords = useWords(s => s.words);
  const confirmedReceipts = useWords(s => s.confirmedReviewReceipts);
  const chime = useRewardEquipped("cafe-chime");
  const [i, setI] = useState(0);
  const [seen, setSeen] = useState<number | null>(null);
  const [missed, setMissed] = useState<number[]>([]);
  const [lastTwoAnswered, setLastTwoAnswered] = useState<number[]>([]);
  const [secondTry, setSecondTry] = useState(initialSecondTry);
  const [flipped, setFlipped] = useState(false);
  const [input, setInput] = useState("");
  const [checking, setChecking] = useState(false);
  const [gradingError, setGradingError] = useState("");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [assessment, setAssessment] = useState<Assessment | null>(null);
  const [guiding, setGuiding] = useState(false);
  const [translations, setTranslations] = useState<Map<string, string | null>>(() => new Map());
  const [choices, setChoices] = useState<Map<number, ReviewChoice>>(() => new Map());
  const [pending, setPending] = useState<Set<number>>(() => new Set());
  const [failed, setFailed] = useState<FailedAction[]>([]);
  const [retrying, setRetrying] = useState<number | null>(null);
  const resolved = useRef(false);
  const guided = useRef(false);
  const ratingCommitted = useRef(false);
  const mounted = useRef(true);
  const deckGeneration = useRef(getAuthGeneration());
  const stepLabel = useRef<HTMLParagraphElement>(null);
  const completionTitle = useRef<HTMLHeadingElement>(null);
  const revealedAnswer = useRef<HTMLElement | null>(null);
  const answerInput = useRef<HTMLInputElement>(null);
  const checkRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; checkRequest.current?.abort(); };
  }, []);
  useEffect(() => {
    resolved.current = false;
    const target = secondTry ? answerInput.current : stepLabel.current ?? completionTitle.current;
    target?.focus({ preventScroll: true });
  }, [i, seen, secondTry]);
  useEffect(() => {
    if (!guiding && (flipped || feedback || assessment)) revealedAnswer.current?.focus();
  }, [flipped, feedback, assessment, guiding]);
  const inFollowup = reinforcement || i >= deck.length;
  // A missed expression can return only after at least two other answered cards.
  const cutoff = lastTwoAnswered.at(-2) ?? -1;
  const followups = missed.filter(index => index < cutoff);
  const sourceIndex = i < deck.length ? i : followups[i - deck.length];
  const word = deck[sourceIndex];
  const wordId = word?.id;
  const wordText = word?.text;
  const createdAt = word?.created_at;
  const translationKey = word && JSON.stringify([word.id, word.created_at, word.text]);
  const translation = translationKey === undefined ? undefined : translations.get(translationKey);
  const translationUnavailable = mode === "translate" && translation === null;
  const cardMode = word ? reviewModeForWord(word, translationUnavailable ? "cloze" : mode) : mode;
  const prompt = word && reviewPrompt(translation ? { ...word, review_translation: translation } : word, cardMode);
  const preparing = !!word && cardMode === "translate" && !prompt;
  const preview = learning && !inFollowup && seen !== i;
  const waitForSave = !!word && (pending.has(word.id) || failed.some(item => item.action.word.id === word.id));

  useEffect(() => {
    if (preview || !preparing || wordId === undefined || !wordText || createdAt === undefined || !translationKey ||
      deckGeneration.current !== getAuthGeneration()) return;
    const controller = new AbortController();
    const prepare = async () => {
      let translation: string | null = null;
      try {
        const result = await prepareWordTranslation(wordId, createdAt, controller.signal);
        const candidate = result.translation?.trim();
        if (candidate && usableReviewTranslation(candidate, wordText)) translation = candidate;
      } catch { /* A saved expression can still be practiced with a different prompt. */ }
      if (!controller.signal.aborted && deckGeneration.current === getAuthGeneration()) {
        setTranslations(items => new Map(items).set(translationKey, translation));
      }
    };
    void prepare();
    return () => controller.abort();
  }, [createdAt, preparing, preview, translationKey, wordId, wordText]);

  function nextCard() {
    const answered = !inFollowup && feedback?.choice !== undefined ? [...lastTwoAnswered.slice(-1), sourceIndex] : lastTwoAnswered;
    if (answered !== lastTwoAnswered) setLastTwoAnswered(answered);
    checkRequest.current?.abort();
    checkRequest.current = null;
    setChecking(false);
    setGradingError("");
    setFlipped(false);
    setSecondTry(false);
    setFeedback(null);
    setAssessment(null);
    setGuiding(false);
    guided.current = false;
    ratingCommitted.current = false;
    setInput("");
    if (chime && i + 1 === deck.length + missed.filter(index => index < (answered.at(-2) ?? -1)).length) void playCafeChime();
    setI(i + 1);
  }

  useEffect(() => {
    if (retesting || deckGeneration.current !== getAuthGeneration()) return;
    const recovered = failed.filter(({ action, unavailable }) => !unavailable && action.kind === "rating"
      && action.word.id !== retrying && confirmedReceipts.has(action.intentId));
    if (!recovered.length) return;
    setFailed(items => items.filter(item => !recovered.includes(item)));
    setChoices(items => {
      const next = new Map(items);
      for (const { action } of recovered) if (action.kind === "rating") next.set(action.word.id, action.choice);
      return next;
    });
  }, [confirmedReceipts, failed, retrying, retesting]);

  function writeAction(action: ReviewAction) {
    if (action.kind === "rating") {
      return action.keepBox ? review(action.word, action.choice, action.intentId, "early") : review(action.word, action.choice, action.intentId);
    }
    const request = action.kind === "skip" ? onSkip?.(action.word) : onReinforce?.(action.word, action.correction);
    return request ?? Promise.reject(new Error("Missing retest action"));
  }

  function currentDeck() {
    return mounted.current && deckGeneration.current === getAuthGeneration();
  }

  async function save(action: ReviewAction, retry = false) {
    if (!currentDeck() || (retry && retrying !== null)) return;
    const id = action.word.id;
    if (retry) setRetrying(id);
    setPending(items => new Set(items).add(id));
    try {
      const showFeedback = await writeAction(action);
      if (currentDeck()) {
        setFailed(items => items.filter(item => item.action !== action));
        if (action.kind === "rating") {
          setChoices(items => new Map(items).set(id, action.choice));
        }
        if (retesting && onRetestFeedbackContinue && showFeedback && action.kind !== "skip" && action.correction) {
          setFeedback(action.correction);
        }
      }
    } catch (error) {
      if (currentDeck()) {
        const unavailable = !retesting && isWordReviewStale(error);
        setFailed(items => [...items.filter(item => item.action !== action), { action, unavailable }]);
        if (unavailable) void useWords.getState().refresh();
      }
    } finally {
      if (currentDeck()) {
        setPending(items => {
          const remaining = new Set(items);
          remaining.delete(id);
          return remaining;
        });
        if (retry) setRetrying(null);
      }
    }
  }

  function resolveAttempt(passed: boolean, outcome: Feedback) {
    if (!word || resolved.current || !currentDeck()) return;
    resolved.current = true;
    setGradingError("");
    if (inFollowup) {
      if (retesting) {
        const correction = passed || !prompt ? undefined : {
          title: outcome.title, detail: outcome.detail?.trim() || "把参考表达和题意对照读一遍。", reference: prompt.answer,
        };
        void save({ kind: "reinforce", word, correction });
      } else setFeedback(outcome);
      return;
    }
    if (!passed && !secondTry) {
      try { onFirstMiss?.(); }
      catch {
        resolved.current = false;
        setGradingError("暂时无法保存本题进度，请重试。");
        return;
      }
      setInput("");
      setSecondTry(true);
      return;
    }
    const suggestion: ReviewChoice = passed ? (secondTry ? "uncertain" : true) : false;
    const firstReason = outcome.detail?.trim().split(/[。！？\n]/u, 1)[0]?.trim();
    setAssessment({ suggestion, feedback: passed ? outcome : {
      ...outcome,
      detail: firstReason ? `${firstReason}。`
        : "对照参考表达，再试着写出来。",
    } });
    if (!passed) startGuidance();
  }

  function startGuidance() {
    guided.current = true;
    setFlipped(false);
    setGuiding(true);
  }

  function confirmRating(choice: ReviewChoice) {
    if (!word || !assessment || guiding || ratingCommitted.current || !currentDeck()) return;
    if (choice === false && !guided.current) {
      startGuidance();
      return;
    }
    ratingCommitted.current = true;
    const result = { ...assessment.feedback, choice };
    if (choice === false && !retesting && !learning) {
      // Random insertion is equivalent to shuffling once after the main pass.
      const position = Math.floor(Math.random() * (missed.length + 1));
      setMissed([...missed.slice(0, position), sourceIndex, ...missed.slice(position)]);
    }
    setAssessment(null);
    if (!retesting) setFeedback(result);
    void save({ kind: "rating", word, choice, intentId: createPracticeId(), correction: choice === false ? result : undefined,
      ...(choice === true && (assessment.suggestion !== true || guided.current) ? { keepBox: true } : {}) });
  }

  async function checkAnswer() {
    const answer = input.trim();
    if (!word || !prompt || !answer || feedback || assessment || checkRequest.current || resolved.current || !currentDeck()) return;
    if (matchesReviewAnswer(answer, prompt.answer)) {
      resolveAttempt(true, { title: "与参考一致" });
      return;
    }
    if (cardMode === "cloze") {
      resolveAttempt(false, { title: "与目标表达不同" });
      return;
    }
    const controller = new AbortController();
    const current = () => currentDeck() && !controller.signal.aborted;
    checkRequest.current = controller;
    setGradingError("");
    setChecking(true);
    try {
      const grade = await checkWordTranslation(word.id, answer, controller.signal, word.created_at || undefined);
      if (current()) resolveAttempt(grade.verdict === "equivalent", { title: gradeTitles[grade.verdict], detail: grade.feedback });
    } catch {
      if (current()) setGradingError("暂时无法检查答案。已保留你的作答，可以重试。");
    } finally {
      if (checkRequest.current === controller) checkRequest.current = null;
      if (current()) setChecking(false);
    }
  }

  function skipCard() {
    if (!word || resolved.current || !currentDeck()) return;
    resolved.current = true;
    if (retesting) void save({ kind: inFollowup ? "reinforce" : "skip", word });
    else nextCard();
  }

  const saveStatus = <>
    {pending.size > 0 && <p role="status">正在保存复习进度…</p>}
    {failed.map(({ action, unavailable }) => <div key={action.word.id} role="alert" className="wordbag-save-error">
      {unavailable ? <>
        <span>「{action.word.text}」已更新，原卡片的定级不能保存。</span>
        {word?.id === action.word.id && <Button onClick={nextCard}>跳过这条</Button>}
      </> : <>
        <span>{retesting ? "本题" : `「${action.word.text}」的`}{action.kind === "rating" ? `${choiceText(action.choice)}定级` : "进度"}尚未确认保存。</span>
        <Button disabled={retrying !== null} onClick={() => void save(action, true)}>重试保存</Button>
      </>}
    </div>)}
  </>;
  if (!word) {
    const remembered = [...choices.values()].filter(choice => choice === true).length;
    const uncertain = [...choices.values()].filter(choice => choice === "uncertain").length;
    const deferred = missed.filter(index => index >= cutoff && choices.get(deck[index].id) === false).length;
    return <section className="card grid place-items-center gap-3 p-8 text-center">
      <Buddy mood="cheer" size={120} />
      <h3 className="font-display text-xl font-semibold text-ink" ref={completionTitle} tabIndex={-1}>{learning ? "学习完成！" : "复习完成！"}</h3>
      <p className="text-sm text-muted">记得 {remembered} · 待加强 {choices.size - remembered}</p>
      <p className="text-xs text-muted">熟悉 {remembered} · 模糊 {uncertain} · 遗忘 {choices.size - remembered - uncertain}</p>
      {deferred > 0 && <p className="text-sm text-muted">{deferred} 条表达间隔不足，定级半小时后再复习。</p>}
      <ul className="wordbag-review-dates">{deck.map(entry => {
        const stored = savedWords.find(candidate => candidate.id === entry.id && candidate.created_at === entry.created_at && candidate.text === entry.text);
        return stored && choices.has(entry.id) && !pending.has(entry.id) && !failed.some(item => item.action.word.id === entry.id) &&
          <li key={entry.id}><strong lang="en">{entry.text}</strong><ReviewDue word={stored} /></li>;
      })}</ul>
      {saveStatus}
      <Button onClick={onDone}>回到列表</Button>
    </section>;
  }

  const step = (
    <p className="wordbag-attempt" ref={stepLabel} tabIndex={-1}>
      {learning && !inFollowup && <strong>{preview ? "先学这条" : "收起内容，试着回忆"}</strong>}
      {!retesting && !inFollowup && <span>第 {sourceIndex + 1} / {deck.length} 条</span>}
      {secondTry && !assessment && <span className="wordbag-repeat" role="status">立即再试 · 第 2 次作答</span>}
      {inFollowup && <strong>组末补练{!retesting && ` · ${i - deck.length + 1} / ${followups.length}`}</strong>}
    </p>
  );
  if (preview) return <section className="card wordbag-learn" aria-label="学习新收藏">
    {step}
    <WordBagArtwork scenarioId={word.scenario_id} compact />
    <WordReviewContext word={word} showConversation />
    <div className="wordbag-learn-expression">
      <h3 lang="en">{word.text}</h3>
      {word.meaning && <p>{word.meaning}</p>}
      {word.example.trim() && word.example.trim() !== word.text.trim() && <p className="wordbag-learn-example" lang="en">{word.example}</p>}
    </div>
    <div className="wordbag-learn-controls">
      <Button variant="soft" onClick={() => speakText(word.text, word.scenario_id)}><Volume2 size={16} /> 朗读</Button>
      <Button onClick={() => setSeen(i)}>试着回忆</Button>
    </div>
  </section>;

  if (guiding) return <section className="card wordbag-question grid place-items-center gap-4 p-8 text-center">
    {step}
    <WordBagArtwork scenarioId={word.scenario_id} compact />
    <WordGuidedPractice key={i} word={word} prompt={prompt?.prompt ?? word.meaning}
      onDone={() => setGuiding(false)} onDefer={() => setGuiding(false)} />
  </section>;

  const result = feedback ?? assessment?.feedback;
  return <section className="card wordbag-question grid place-items-center gap-4 p-8 text-center">
    {step}
    <WordBagArtwork scenarioId={word.scenario_id} compact />
    <WordReviewContext key={i} word={word} showConversation={flipped || !!result}
      hiddenAnswers={flipped || result ? [] : [word.text, prompt?.answer ?? ""]} />
    <div className="wordbag-card-mode">
      <p>{reviewModeLabels[cardMode]}</p>
      {translationUnavailable && <p>这次未能准备中文题面。</p>}
    </div>
    {preparing ? <p className="wordbag-review-status" role="status">正在准备中文题面…</p> :
      prompt ? <form className="wordbag-review-output" onSubmit={event => { event.preventDefault(); void checkAnswer(); }}>
      <p className="wordbag-review-prompt" lang={cardMode === "cloze" ? "en" : "zh-CN"}>{prompt.prompt}</p>
      <label>输入英文<input ref={answerInput} value={input} readOnly={!!result || checking || (retesting && waitForSave)}
        onChange={event => setInput(event.target.value)} lang="en" maxLength={1200} enterKeyHint="done" autoComplete="off" spellCheck={false} /></label>
      {!result && <div className="wordbag-output-actions">
        <Button type="submit" disabled={!input.trim() || checking || (retesting && waitForSave)}>检查答案</Button>
        <Button type="button" variant="ghost" disabled={checking || (retesting && waitForSave)}
          onClick={event => { if (event.detail <= 1 && !checkRequest.current) resolveAttempt(false, { title: "这次没有想起来" }); }}>想不起来</Button>
        {secondTry && !inFollowup && <Button type="button" variant="soft" disabled={checking || (retesting && waitForSave)}
          onClick={() => resolveAttempt(false, { title: "这次没有想起来" })}>带提示练习</Button>}
      </div>}
      {checking && <p role="status">正在判断表达是否和题意一致…</p>}
      {gradingError && <p role="alert">{gradingError}</p>}
    </form> : !result && <div className="wordbag-learn-recall">
      <p>{mode === "flip" ? "翻卡回忆不更新熟悉度。" : "这条暂时没有可用的作答题面。"}</p>
      {!retesting && (flipped ? <div><strong ref={revealedAnswer} tabIndex={-1} lang="en">{word.text}</strong>
        {word.meaning && <p>{word.meaning}</p>}
        {word.example && word.example !== word.text && <p lang="en">{word.example}</p>}
      </div> : <Button variant="soft" onClick={() => setFlipped(true)}>显示原文</Button>)}
      {!inFollowup && <Button variant="soft" disabled={waitForSave} onClick={() => {
        setAssessment({ suggestion: false, feedback: { title: "按本次练习确认熟悉度" } });
        startGuidance();
      }}>带提示写一遍</Button>}
      <Button variant="ghost" disabled={waitForSave} onClick={skipCard}>{mode === "flip" && flipped ? "下一条" : "跳过这条"}</Button>
    </div>}
    {result && <div className="wordbag-review-output wordbag-check-result" role="status">
      {result.choice !== undefined && <span className="wordbag-check-rating" data-rating={String(result.choice)}>{choiceText(result.choice)}</span>}
      <strong>{result.title}</strong>{result.detail && <p>{result.detail}</p>}
      <p className="wordbag-reference" ref={element => { revealedAnswer.current = element; }} tabIndex={-1} lang="en">
        {assessment?.suggestion === false || result.choice === false ? word.text : prompt?.answer ?? word.text}
      </p>
      {result.choice === false && (learning || (retesting && isLearningWord(word)) ? <p>这条仍在待学习，可以先学下一条。</p>
        : <p>隔两道已作答的题再补练，间隔不足就半小时后再复习。</p>)}
    </div>}
    {assessment && <fieldset className="wordbag-output-actions min-w-0 border-0 p-0">
      <legend className="mb-2 w-full text-center text-sm text-muted">建议：{choiceText(assessment.suggestion)}</legend>
      <Button type="button" variant={assessment.suggestion === true ? "primary" : "soft"} onClick={() => confirmRating(true)}>标记为熟悉</Button>
      <Button type="button" variant={assessment.suggestion === "uncertain" ? "primary" : "soft"} onClick={() => confirmRating("uncertain")}>标记为模糊</Button>
      <Button type="button" variant={assessment.suggestion === false ? "primary" : "soft"} onClick={() => confirmRating(false)}>标记为遗忘</Button>
    </fieldset>}
    {(result || flipped) && <div className="flex flex-wrap items-center justify-center gap-3">
      <button type="button" onClick={() => speakText(word.text)}
        className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink">
        <Volume2 className="h-3.5 w-3.5" /> 朗读
      </button>
      {feedback && !retesting && <Button disabled={learning && waitForSave} onClick={nextCard}>下一条</Button>}
      {feedback && onRetestFeedbackContinue && <Button onClick={onRetestFeedbackContinue}>下一条</Button>}
    </div>}
    {saveStatus}
  </section>;
}
