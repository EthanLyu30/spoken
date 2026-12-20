import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, ArrowUpRight, BookOpen, Check, Clock, Plus, RotateCcw, Search, Trash2, Volume2, X } from "lucide-react";
import { BottomNav } from "../components/BottomNav";
import { Buddy } from "../components/Buddy";
import { ApiError, OwnerTransitionError, type Word, type WordDefinitionEdit, type WordFilters } from "../lib/api";
import { useWordPage } from "../hooks/useWordPage";
import { MAX_WORD_CHARS } from "../lib/apiContract";
import { useWords } from "../store/words";
import { speakText } from "../lib/speech";
import { getScenario } from "../data/scenarios";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { familiarityOf, sameWord, type ReviewMode } from "../lib/wordReview";
import { awaitingLearning, indexLibrary, kindOf, searchTerm, studyPlan, topicOf, unclassified } from "../lib/wordLibrary";
import {
  batch, readStudyPosition, remainingCards, resumeBatch, saveStudyPosition, studyKinds, type StudyDeck, type StudyKind,
} from "../lib/wordStudy";
import { SceneBookmarks } from "../components/SceneBookmarks";
import { WordReviewDeck } from "../components/WordReviewDeck";
import { NextReview, ReviewDue } from "../components/WordReviewSummary";
import { WordReviewContext } from "../components/WordReviewContext";
import { WordRetest } from "../components/WordRetest";
import { WordBagArtwork, WordBagMotionProvider } from "../components/WordBagArtwork";
import { WordBagFilters, type WordBagKind } from "../components/WordBagFilters";
import { WordBagTopics } from "../components/WordBagTopics";
import "./WordBagStudy.css";

const familiarityLabels = { new: "待学习", familiar: "熟悉", uncertain: "模糊", forgot: "遗忘" };
const resumeLabels = { learn: "继续上次学习", due: "继续上次复习", early: "继续提前复习" };
const pageSize = 30;
const emptyList: Word[] = [];
type AddNotice = { status: "saved" | "duplicate"; word: Word } | { status: "error"; reason: string };

function saveErrorReason(error: unknown) {
  if (error instanceof OwnerTransitionError) return "账号数据正在同步，请稍后再试。";
  if (error && typeof error === "object" && "name" in error && error.name === "TimeoutError")
    return "保存超时，请稍后重试。";
  if (error instanceof TypeError) return "网络连接失败，请检查网络后重试。";
  if (error instanceof ApiError) {
    if (error.code === "word_changed") return "这条收藏已更新，请重新打开后再保存。";
    if (error.code === "word_topic_changed") return "话题已经变更，请重新选择保存位置。";
    if (error.message === "guest_data_claimed") return "游客记录已迁入账号，请回到对应账号后再试。";
    if (error.status === 401) return "登录已过期，请先复制原文，再重新登录。";
    if (error.status === 403) return "当前账号没有保存权限。";
    if (error.status === 408 || error.status === 504) return "保存超时，请稍后重试。";
    if (error.status === 429) return "请求太频繁，请稍后重试。";
    if (error.status === 400 || error.status === 422) return "内容不符合保存要求，请检查后重试。";
    if (error.status >= 500) return "服务暂时无法保存，请稍后重试。";
  }
  return "暂时无法确认保存，请重试。";
}

function inferKind(text: string): "word" | "sentence" {
  if (!/\S\s+\S/.test(text)) return "word";
  const endsWithPunctuation = /[.!?…]["”’')\]]*$/.test(text);
  const startsWithSubject = /^(?:i|you|we|they|he|she|it)(?:['’][a-z]+)?\s+/i.test(text);
  const startsWithQuestion = /^(?:can|could|would|will|do|does|did|have|has|is|are|was|were|should)\s+(?:i|you|we|they|he|she|it|this|that|the)\b/i.test(text);
  return endsWithPunctuation || startsWithSubject || startsWithQuestion ? "sentence" : "word";
}

export default function WordBag() {
  return <WordBagMotionProvider><WordBagContent /></WordBagMotionProvider>;
}

function WordBagContent() {
  const { pathname, hash, key: locationKey, search, state } = useLocation();
  const navigate = useNavigate();
  const words = useWords((s) => s.words);
  const declaredTopics = useWords(s => s.topics);
  const fetchedOnce = useWords((s) => s.fetchedOnce);
  const refreshing = useWords((s) => s.refreshing);
  const error = useWords((s) => s.error);
  const ensureLoaded = useWords((s) => s.ensureLoaded);
  const collect = useWords((s) => s.collect);
  const define = useWords(s => s.define);
  const refreshTopics = useWords(s => s.refreshTopics);
  const removeWord = useWords((s) => s.remove);
  const toggleMaster = useWords((s) => s.toggleMaster);
  const reviewWordId = useWords((s) => s.review);
  const generation = useSyncExternalStore(subscribeAuthGeneration, getAuthGeneration, getAuthGeneration);

  const [open, setOpen] = useState<Word | null>(null);
  const [deck, setDeck] = useState<StudyDeck | null>(null);
  const [memoryOnly, setMemoryOnly] = useState(false);
  const [groupSize, setGroupSize] = useState(10);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [retesting, setRetesting] = useState(false);
  const [kind, setKind] = useState<WordBagKind>("all");
  const [newWord, setNewWord] = useState("");
  const [addKind, setAddKind] = useState<"auto" | "word" | "sentence">("auto");
  const [addTopic, setAddTopic] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [addNotice, setAddNotice] = useState<AddNotice>();
  const inFlight = useRef(false);
  const [topic, setTopic] = useState("");
  const [familiarity, setFamiliarity] = useState("");
  const [preferredMode, setPreferredMode] = useState<ReviewMode | null>(null);
  const [topicNotice, setTopicNotice] = useState("");
  const [managedTopic, setManagedTopic] = useState("");
  const [now, updateClock] = useState(Date.now);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const entriesHeading = useRef<HTMLHeadingElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const openedShortcut = useRef<string>();
  const reviewPlan = useRef<HTMLElement>(null);
  const returnFocus = useRef(false);
  const jumpTo = useRef<number>();
  const lastRefreshRef = useRef(Date.now());
  const viewingList = !deck && !retesting;
  const filters = useMemo<WordFilters>(() => ({
    ...(topic && { topic }), ...(kind !== "all" && { kind }), ...(familiarity && { familiarity }),
    ...(query.trim() && { query: query.trim() }), ...(preferredMode && { mode: preferredMode }),
  }), [topic, kind, familiarity, query, preferredMode]);
  const { library, move, fetchDeck, message, loading, blocked, stale } = useWordPage(filters, viewingList, generation, now);

  useEffect(() => {
    if (!viewingList || !returnFocus.current) return;
    returnFocus.current = false;
    listHeading.current?.focus();
  }, [viewingList]);

  useEffect(() => {
    if (hash === "#wordbag-review") reviewPlan.current?.focus();
  }, [hash, locationKey]);

  useEffect(() => {
    const study = new URLSearchParams(search).get("study");
    ensureLoaded(study === "learn" || study === "review");
  }, [ensureLoaded, locationKey, search]);
  useEffect(() => {
    const controller = new AbortController();
    void refreshTopics(controller.signal);
    return () => controller.abort();
  }, [generation, refreshTopics]);
  useEffect(() => {
    if (open === null || jumpTo.current !== open.id) return;
    const entry = document.getElementById(`wordbag-entry-${open.id}`);
    if (entry) { jumpTo.current = undefined; entry.focus(); }
  }, [open, topic, kind, familiarity, query, library]);
  useEffect(() => {
    const revalidate = () => {
      if (!viewingList || document.visibilityState !== "visible") return;
      updateClock(Date.now());
      if (Date.now() - lastRefreshRef.current < 60_000) return;
      if (useWords.getState().refreshing) return;
      lastRefreshRef.current = Date.now();
      void useWords.getState().refresh();
      void useWords.getState().refreshTopics();
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    const timer = window.setInterval(() => updateClock(Date.now()), 60_000);
    return () => {
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
      window.clearInterval(timer);
    };
  }, [viewingList]);
  useEffect(() => subscribeAuthGeneration(() => {
    setDeck(null); setRetesting(false); setOpen(null); setTopic(""); setFamiliarity(""); setTopicNotice(""); setPreferredMode(null);
    setPage(0); setQuery(""); setGroupSize(10);
    setKind("all"); setNewWord(""); setAddKind("auto"); setAddTopic(undefined); setAddNotice(undefined);
    setAdding(false); inFlight.current = false; jumpTo.current = undefined; setManagedTopic("");
  }), []);

  function resetPage() {
    setPage(0);
    move({});
    setOpen(null);
  }
  function selectTopic(next: string) {
    setTopic(next);
    setAddTopic(undefined);
    setManagedTopic("");
    setTopicNotice("");
    resetPage();
  }

  const saveTo = addTopic ?? (topic || unclassified);
  function showAddFailure(error: unknown) {
    if (error instanceof ApiError && error.code === "word_topic_changed") {
      void useWords.getState().refresh();
      void refreshTopics();
    }
    setAddNotice({ status: "error", reason: saveErrorReason(error) });
  }

  async function addWord(event: FormEvent) {
    event.preventDefault();
    const text = newWord.trim();
    if (!text || inFlight.current) return;
    const existing = useWords.getState().words.find(word => word.id > 0 && word.text === text);
    if (existing) {
      setAddNotice({ status: "duplicate", word: existing });
      return;
    }
    inFlight.current = true;
    setAdding(true);
    setAddNotice(undefined);
    const submittingGeneration = getAuthGeneration();
    let failure: unknown;
    try {
      if (library) {
        const [duplicate] = await useWords.getState().lookup([text]);
        if (submittingGeneration !== getAuthGeneration()) return;
        if (duplicate) {
          setAddNotice({ status: "duplicate", word: duplicate });
          return;
        }
      }
      const word = await collect({
        text, kind: addKind === "auto" ? inferKind(text) : addKind, defer_definition: true,
        ...(saveTo !== unclassified ? { topic: saveTo, require_topic: true } : {}),
      }, error => { failure = error; });
      if (submittingGeneration !== getAuthGeneration()) return;
      if (!word) {
        showAddFailure(failure);
        return;
      }
      setNewWord("");
      setAddKind("auto");
      setAddNotice({ status: "saved", word });
      if (!word.meaning || !word.example) void define(word).catch(() => undefined);
    } catch (error) {
      if (submittingGeneration === getAuthGeneration()) showAddFailure(error);
    } finally {
      if (submittingGeneration === getAuthGeneration()) {
        inFlight.current = false;
        setAdding(false);
      }
    }
  }

  function showSavedWord(word: Word) {
    const current = words.find(row => sameWord(word, row)) ?? (library ? word : undefined);
    if (!current) return;
    if (topic && topicOf(current) !== topic) selectTopic(topicOf(current));
    if (kind !== "all" && kindOf(current) !== kind) setKind("all");
    if (familiarity && (familiarity === "new" ? !awaitingLearning(current) : familiarityOf(current) !== familiarity)) setFamiliarity("");
    if (term && !searchIndex.get(current.id)?.includes(term)) setQuery("");
    if (library) move({ locate: current.id });
    setOpen(current);
    if (open && sameWord(open, current)) document.getElementById(`wordbag-entry-${current.id}`)?.focus();
    else jumpTo.current = current.id;
  }

  // Before the first successful list request the store may contain only
  // lookups for another screen, never a complete local library.
  const listedWords = viewingList && fetchedOnce ? words : emptyList;
  const { all, topicCounts, topics, removableTopics, searchIndex } =
    useMemo(() => indexLibrary(listedWords, declaredTopics, library), [listedWords, declaredTopics, library]);
  const total = library?.total ?? all.length;
  const hasCache = total > 0;
  const showLoading = (!fetchedOnce || stale) && !error;
  const showError = error && (!!library || (!hasCache && addNotice?.status !== "error"));
  const showEmpty = !hasCache && fetchedOnce && !showError && !stale;
  const term = searchTerm(query);
  const topicWords = useMemo(() => topic ? all.filter(word => topicOf(word) === topic) : all, [all, topic]);
  const active = useMemo(() => {
    if (library) {
      const live = new Map(all.map(row => [row.id, row]));
      return library.items.flatMap(row => {
        const entry = live.get(row.id);
        return entry && sameWord(entry, row) ? [entry] : [];
      });
    }
    return topicWords.filter(word =>
      (kind === "all" || kindOf(word) === kind) &&
      (!familiarity || (familiarity === "new" ? awaitingLearning(word) : familiarityOf(word) === familiarity)) &&
      (!term || searchIndex.get(word.id)?.includes(term)));
  }, [library, all, topicWords, kind, familiarity, term, searchIndex]);
  const local = useMemo(() => studyPlan(library ? emptyList : active, familiarity === "familiar", preferredMode, now),
    [library, active, familiarity, preferredMode, now]);
  const mode = preferredMode ?? library?.mode ?? local.mode;
  const recallCount = library?.recall_count ?? local.recallCount;
  const learnCount = library?.learn ?? local.newWords.length;
  const dueCount = library?.due ?? local.due.length;
  const earlyCount = library?.early ?? local.early.length;
  const nextDue = library?.next_due_at ?? local.nextDue?.due_at;
  const count = library?.filtered ?? active.length;
  const pages = Math.ceil(count / pageSize);
  const openIndex = open ? active.findIndex(word => sameWord(open, word)) : -1;
  const currentPage = library ? Math.floor(library.offset / pageSize) :
    openIndex >= 0 ? Math.floor(openIndex / pageSize) : Math.min(page, Math.max(0, pages - 1));
  const visible = library ? active : active.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const hasPrevious = library ? !!library.before : currentPage > 0;
  const hasNext = library ? !!library.after : currentPage + 1 < pages;
  const range = library && (library.offset % pageSize || (hasNext && visible.length < pageSize))
    ? `第 ${library.offset + 1}–${library.offset + visible.length} 条，共 ${count} 条`
    : `第 ${currentPage + 1} / ${pages} 页`;
  function changePage(next: number) {
    setOpen(null);
    if (library) {
      if (next > currentPage && library.after) move({ after: library.after });
      if (next < currentPage && library.before) move({ before: library.before });
    } else setPage(next);
    entriesHeading.current?.focus();
  }

  function startRound(pool: Word[], kind: StudyKind) {
    if (library) void fetchDeck({ ...filters, activity: kind, size: groupSize }, mode, setDeck);
    else if (pool.length) setDeck(batch(pool, groupSize, mode, kind));
    setOpen(null);
  }

  // Consume the Home shortcut in history too. Back or reload must preserve
  // the learner's bookmark instead of immediately starting another group.
  useEffect(() => {
    if (!fetchedOnce || !viewingList || openedShortcut.current === locationKey || error || blocked ||
        refreshing || useWords.getState().refreshing) return;
    openedShortcut.current = locationKey;
    const params = new URLSearchParams(search);
    const study = params.get("study");
    if (study !== "learn" && study !== "review") return;
    const requested = Number(params.get("size"));
    const size = [5, 8, 10, 20].includes(requested) ? requested : 10;
    params.delete("study");
    params.delete("size");
    navigate({ pathname, hash, search: params.toString() }, { replace: true, state });
    const activity = study === "learn" ? "learn" : "due";
    const pool = activity === "learn" ? local.newWords : local.due;
    const saved = resumeBatch(words, activity);
    if (!saved && !(activity === "learn" ? learnCount : dueCount)) return;
    setGroupSize(size);
    if (saved) setDeck(saved);
    else if (library) void fetchDeck({ ...filters, activity, size }, mode, setDeck);
    else setDeck(batch(pool, size, mode, activity));
  }, [fetchedOnce, refreshing, error, viewingList, locationKey, pathname, hash, search, state, navigate, words,
    local, learnCount, dueCount, mode, blocked, fetchDeck, filters, library]);

  const nextPool = useMemo(() => deck?.remaining.length ? remainingCards(deck.remaining, words, deck.kind, now) : [],
    [deck, words, now]);
  const bookmarks = useMemo(() => !fetchedOnce || !listedWords.length ? [] : studyKinds.flatMap(activity => {
    const saved = readStudyPosition(listedWords, now, activity);
    return saved ? [saved] : [];
  }), [fetchedOnce, listedWords, now]);
  useEffect(() => {
    if (deck) setMemoryOnly(!saveStudyPosition(deck, 0, deck.secondTry, true));
  }, [deck]);

  function closeRetest(focus?: "forgot" | "uncertain") {
    returnFocus.current = true;
    setRetesting(false);
    if (focus) { setFamiliarity(focus); selectTopic(""); setKind("all"); setQuery(""); }
    if (!library) void useWords.getState().refresh();
    else useWords.setState({ libraryDirty: true });
  }

  function closeDeck() {
    returnFocus.current = true;
    setDeck(null);
  }

  if (deck || retesting) {
    const title = retesting ? "重测已有收藏" : deck?.kind === "learn" ? "学习新收藏" : deck?.kind === "early" ? "提前复习" : "到期复习";
    return <div className="min-h-screen pb-24">
      <main className="mx-auto wordbag-focus">
        <header className="wordbag-focus-header">
          <button type="button" className="ui-secondary" onClick={() => retesting ? closeRetest() : closeDeck()}>
            <ArrowLeft aria-hidden="true" /> 返回列表
          </button>
          {!retesting && <h1>{title}</h1>}
        </header>
        {deck && memoryOnly && <p role="status" className="wordbag-mode-note">本地存储受限，刷新或关闭页面后可能无法继续本组练习。</p>}
        {loading && <p role="status">正在加载下一组…</p>}
        {message && <p role="alert">{message}</p>}
        {retesting ? <WordRetest onClose={closeRetest} onFocus={closeRetest} /> : deck && <WordReviewDeck key={deck.id}
          deck={deck.words} mode={deck.mode} activity={deck.kind === "learn" ? "learn" : "review"}
          initialSecondTry={deck.secondTry}
          onFirstMiss={index => setMemoryOnly(!saveStudyPosition(deck, index, true))}
          onAdvance={index => setMemoryOnly(!saveStudyPosition(deck, index, false))}
          nextCount={deck.next?.count ?? Math.min(groupSize, nextPool.length)}
          onContinue={() => deck.next ? void fetchDeck(deck.next.query, deck.mode, setDeck)
            : setDeck(batch(nextPool, groupSize, deck.mode, deck.kind))}
          review={(word, choice, intentId, activityOverride, recall) => reviewWordId(word, choice, intentId,
            deck.kind === "learn" ? "learn_confirm" : activityOverride ?? deck.kind, recall)} onDone={closeDeck} />}
      </main>
      <BottomNav />
    </div>;
  }

  const artworkScene = topic ? library?.scene_id ?? topicWords.find(word => getScenario(word.scenario_id))?.scenario_id : undefined;
  const scope = [topic || "全部收藏", kind === "sentence" ? "句子" : kind === "word" ? "单词与短语" : "",
    familiarityLabels[familiarity as keyof typeof familiarityLabels], term && `「${query.trim()}」`].filter(Boolean).join(" · ");

  return (
    <div className="min-h-screen pb-24">
      <main className="mx-auto wordbag-page">
        <section className="wordbag-hero" aria-labelledby="wordbag-title">
          <div className="wordbag-hero-copy">
            <p className="wordbag-hero-kicker">生词本 <span aria-hidden="true">/</span> 今日安排</p>
            <h1 id="wordbag-title" ref={listHeading} tabIndex={-1}><span>把好表达，</span><span>留给下次用。</span></h1>
            <section id="wordbag-review" ref={reviewPlan} tabIndex={-1} className="wordbag-plan" aria-label="学习与复习">
              <p className="wordbag-scope">当前范围 · {scope}</p>
              {bookmarks.length > 0 && <div className="flex flex-wrap gap-x-4">
                {bookmarks.map(bookmark => <button key={bookmark.kind} type="button" disabled={blocked} className="wordbag-resume ui-link" onClick={() => {
                  const saved = resumeBatch(words, bookmark.kind);
                  if (saved) setDeck(saved);
                  else updateClock(Date.now());
                }}>{resumeLabels[bookmark.kind]} · 剩 {bookmark.pool.length} 条</button>)}
              </div>}
              {(fetchedOnce || hasCache) && <div className="wordbag-queue-actions">
                <button type="button" className={learnCount ? "ui-button" : "ui-secondary"}
                  onClick={() => startRound(local.newWords, "learn")} disabled={blocked || !learnCount}>
                  <BookOpen aria-hidden="true" /> 学习新收藏 <span>{stale ? "…" : learnCount}</span>
                </button>
                <button type="button" className={!learnCount && dueCount ? "ui-button" : "ui-secondary"}
                  onClick={() => startRound(local.due, "due")} disabled={blocked || !dueCount}>
                  <Clock aria-hidden="true" /> 复习到期表达 <span>{stale ? "…" : dueCount}</span>
                </button>
              </div>}
              {loading && <p role="status">正在加载这一组…</p>}
              {message && <p role="alert">{message}</p>}
              {!stale && !dueCount && nextDue && <NextReview dueAt={nextDue} />}
              {(fetchedOnce || hasCache) && <div className="wordbag-plan-links">
                {hasCache && <label className="wordbag-batch-size">每组
                  <select aria-label="每组条数" value={groupSize} onChange={event => setGroupSize(Number(event.target.value))}>
                    {[5, 8, 10, 20].map(count => <option key={count} value={count}>{count} 条</option>)}
                  </select>
                </label>}
                {!stale && !dueCount && earlyCount > 0 && <button type="button" className="ui-link" disabled={blocked}
                  onClick={() => startRound(local.early, "early")}>提前复习 {earlyCount}</button>}
                <button type="button" className="ui-link" onClick={() => setRetesting(true)}><RotateCcw size={15} aria-hidden="true" /> 重测已有收藏</button>
              </div>}
            </section>
          </div>
          <WordBagArtwork scenarioId={artworkScene} />
        </section>
        <div className="wordbag-library">
          <WordBagTopics key={generation} topics={topics} counts={topicCounts} removableTopics={removableTopics} selected={topic}
            total={total} onSelect={selectTopic} onManage={next => {
              selectTopic(next);
              setManagedTopic(next);
            }} />
          <section className="wordbag-entries" aria-labelledby="wordbag-entries-title">
            <div className="wordbag-library-tools">
              <h2 id="wordbag-entries-title" ref={entriesHeading} tabIndex={-1}>{topic || "全部收藏"} <small aria-live="polite">{stale ? "…" : count} 条</small></h2>
              {(hasCache || query) && <div className="wordbag-search">
                <Search size={17} aria-hidden="true" />
                <input type="search" ref={searchField} value={query} aria-label="搜索收藏" maxLength={160}
                  placeholder="搜索英文、释义、来源或话题"
                  onChange={event => { setQuery(event.target.value); resetPage(); }} />
                {query && <button type="button" aria-label="清空搜索" onClick={() => {
                  setQuery(""); resetPage(); searchField.current?.focus();
                }}><X size={17} aria-hidden="true" /></button>}
              </div>}
              <WordBagFilters topics={topics} topic={topic} kind={kind} familiarity={familiarity} mode={mode}
                onTopic={selectTopic} onKind={next => { setKind(next); resetPage(); }}
                onFamiliarity={next => { setFamiliarity(next); resetPage(); }} onMode={setPreferredMode} />
            </div>
            <form className="wordbag-composer" onSubmit={addWord}>
              <div className="wordbag-add">
                <input
                  aria-label="添加表达"
                  value={newWord}
                  maxLength={MAX_WORD_CHARS}
                  readOnly={adding}
                  onChange={(event) => {
                    setNewWord(event.target.value);
                    setAddNotice(undefined);
                  }}
                  placeholder="输入想收藏的单词、短语或句子"
                />
                <button type="submit" className="ui-button" disabled={adding || !newWord.trim()}>
                  <Plus aria-hidden="true" />
                  {adding ? "添加中…" : addNotice?.status === "error" ? "重试" : "添加"}
                </button>
              </div>
              <div className="wordbag-composer-options">
                <label>保存到 <select aria-label="保存到话题" value={saveTo} disabled={adding}
                  onChange={event => setAddTopic(event.target.value)}>
                  {[...new Set([saveTo, ...topics])].map(name => <option key={name} value={name}>{name}</option>)}
                </select></label>
                <label>类型 <select aria-label="添加表达类型" value={addKind} disabled={adding}
                  onChange={event => setAddKind(event.target.value as typeof addKind)}>
                  <option value="auto">自动</option>
                  <option value="word">单词与短语</option>
                  <option value="sentence">句子</option>
                </select></label>
              </div>
              {addNotice?.status === "error" && <p className="wordbag-add-feedback" role="alert">{addNotice.reason} 已保留输入。</p>}
              {addNotice && addNotice.status !== "error" && <div className="wordbag-add-feedback">
                <p role="status">{addNotice.status === "duplicate" ? "已收藏过" : "已收藏"} · {addNotice.word.text}</p>
                <button type="button" className="ui-link" onClick={() => showSavedWord(addNotice.word)}>查看收藏</button>
              </div>}
            </form>
            {!stale && recallCount > 0 && <p className="wordbag-mode-note">本组有 {recallCount} 条可翻卡回忆，暂不定级。</p>}
            {topic && topics.includes(topic) && <TopicGroupEditor key={`${topic}:${managedTopic}`}
              source={topic} topics={topics} expanded={managedTopic === topic} removable={removableTopics.has(topic)}
              count={topicCounts.get(topic) ?? 0} onSaved={(target, count, removed) => {
                resetPage();
                setTopic(current => current === topic ? target ?? "" : current);
                setAddTopic(current => current === topic ? target ?? undefined : current);
                setManagedTopic("");
                setTopicNotice(removed ? (count ? `已移除话题，${count} 条收藏已移到「${target}」。` : "已移除话题。")
                  : count ? `已更新 ${count} 条表达的话题。` : "已更新话题。");
              }} />}
            {topicNotice && <p className="wordbag-topic-notice" role="status">{topicNotice}</p>}
            <SceneBookmarks />
            {showLoading && (
              <p role="status" className="wordbag-state">
                正在加载你的收藏…
              </p>
            )}
            {showError && (
              <section className="wordbag-state">
                <p role="alert">暂时无法读取收藏，请稍后重试。</p>
                <button
                  type="button"
                  className="ui-secondary"
                  onClick={() => void useWords.getState().refresh()}
                >
                  重试读取
                </button>
              </section>
            )}
            {showEmpty && (
              <section className="wordbag-state">
                <Buddy mood="happy" size={90} />
                <h2>还没有收藏</h2>
                <p>添加第一个表达，或去每日金句收藏喜欢的表达。</p>
                <Link to="/daily" className="ui-link">
                  去看看金句
                </Link>
              </section>
            )}
            {hasCache && !stale &&
              (active.length === 0 ? (
                <p className="wordbag-state">
                  {term ? "当前范围内没有匹配的收藏。" : topic && !topicCounts.get(topic) ? "这个话题还没有收藏。" : "这个筛选下还没有收藏。"}
                </p>
              ) : (
                <ul className="space-y-3">
                  {visible.map((w) => {
                    const isOpen = !!open && sameWord(open, w);
                    return (
                      <li key={`${w.id}:${w.created_at}`} className="card overflow-hidden p-0">
                        <button
                          type="button"
                          id={`wordbag-entry-${w.id}`}
                          aria-expanded={isOpen}
                          onClick={() => { setPage(currentPage); setOpen(isOpen ? null : w); }}
                          className="flex w-full items-center justify-between gap-3 px-5 py-4 text-left"
                        >
                          <span
                            className="font-display font-semibold text-ink"
                            style={
                              w.mastered
                                ? {
                                    textDecoration: "line-through",
                                    opacity: 0.55,
                                  }
                                : undefined
                            }
                          >
                            {w.text}
                          </span>
                          <span className="wordbag-entry-meta">
                            {w.id > 0 && awaitingLearning(w) && <span className="wordbag-new-label">待学习</span>}
                            {w.mastered && (
                              <Check className="h-4 w-4 text-leaf" />
                            )}
                            <span className="wordbag-entry-meaning">
                              {w.meaning}
                            </span>
                          </span>
                        </button>
                        {isOpen && (
                          <div className="border-t border-border bg-surface-2 px-5 py-4">
                            {w.meaning && (
                              <p className="text-sm text-ink">
                                <span className="font-bold">释义：</span>
                                {w.meaning}
                              </p>
                            )}
                            {w.example && (
                              <p className="mt-1 text-sm text-ink">
                                <span className="font-bold">例句：</span>
                                {w.example}
                              </p>
                            )}
                            {(!w.meaning || !w.example) && <WordDefinitionButton word={w} />}
                            <WordDefinitionEditor key={`${w.id}:${w.created_at}`} word={w} />
                            <WordReviewContext word={w} showConversation />
                            <ReviewDue word={w} />
                            <WordTopicEditor key={w.id} word={w} topics={topics} onChange={(next) => {
                              if (topic && next !== topic) {
                                selectTopic(next);
                                if (library) move({ locate: w.id });
                                setOpen(w);
                              }
                            }} />
                            <div className="mt-3 flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => speakText(w.text)}
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink"
                              >
                                <Volume2 className="h-3.5 w-3.5" /> 朗读
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleMaster(w)}
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-ink"
                              >
                                <Check className="h-3.5 w-3.5" />{" "}
                                {w.mastered ? "取消掌握" : "标记掌握"}
                              </button>
                              <button
                                type="button"
                                onClick={() => removeWord(w)}
                                className="inline-flex items-center gap-1 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-semibold text-[#e6503d]"
                              >
                                <Trash2 className="h-3.5 w-3.5" /> 删除
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ))}
          {!stale && (hasPrevious || hasNext) && <nav className="wordbag-pagination" aria-label="收藏翻页">
            <button type="button" className="ui-secondary" disabled={blocked || !hasPrevious} onClick={() => changePage(currentPage - 1)}>上一页</button>
            <span aria-live="polite">{range}</span>
            <button type="button" className="ui-secondary" disabled={blocked || !hasNext} onClick={() => changePage(currentPage + 1)}>下一页</button>
          </nav>}
          {hasCache && <div className="wordbag-scene-link">
            <Link className="ui-link" to="/scenes">去场景里试试 <ArrowUpRight size={15} aria-hidden="true" /></Link>
          </div>}
          </section>
        </div>
      </main>
      <BottomNav />
    </div>
  );
}

function WordDefinitionButton({ word }: { word: Word }) {
  const define = useWords(s => s.define);
  const pending = useWords(s => s.defining.has(word.id));
  const [failed, setFailed] = useState(false);
  return <div className="wordbag-definition">
    <button type="button" className="ui-link" disabled={pending} onClick={() => {
      setFailed(false);
      void define(word).catch(() => setFailed(true));
    }}>{pending ? "补全中…" : "补全释义和例句"}</button>
    {failed && <p role="alert">暂时无法补全，可以稍后重试。</p>}
  </div>;
}

function WordDefinitionEditor({ word }: { word: Word }) {
  const save = useWords(s => s.saveDefinition);
  const [draft, setDraft] = useState<WordDefinitionEdit | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const changes: WordDefinitionEdit = {
    ...(draft?.meaning !== undefined && draft.meaning.trim() !== word.meaning ? { meaning: draft.meaning } : {}),
    ...(draft?.example !== undefined && draft.example.trim() !== word.example ? { example: draft.example } : {}),
  };
  const changed = Object.keys(changes).length > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || !changed || pending) return;
    const generation = getAuthGeneration();
    setPending(true);
    setError("");
    try {
      await save(word, changes);
      if (generation === getAuthGeneration()) {
        setDraft(null);
        setSaved(true);
      }
    } catch (failure) {
      if (generation === getAuthGeneration()) setError(saveErrorReason(failure));
    } finally {
      if (generation === getAuthGeneration()) setPending(false);
    }
  }

  if (!draft) return <div className="wordbag-definition">
    <button type="button" className="ui-link" onClick={() => {
      setDraft({});
      setSaved(false);
      setError("");
    }}>手动编辑释义和例句</button>
    {saved && <p role="status">已保存释义和例句。</p>}
  </div>;

  return <form className="wordbag-definition-editor" onSubmit={submit}>
    <label>释义<textarea rows={2} maxLength={1200} value={draft.meaning ?? word.meaning} disabled={pending}
      onChange={event => setDraft({ ...draft, meaning: event.target.value })} /></label>
    <label>例句<textarea rows={2} maxLength={1200} value={draft.example ?? word.example} disabled={pending}
      onChange={event => setDraft({ ...draft, example: event.target.value })} /></label>
    {error && <p className="wordbag-add-feedback" role="alert">{error} 已保留输入。</p>}
    <div>
      <button type="button" className="ui-link" disabled={pending} onClick={() => setDraft(null)}>取消</button>
      <button type="submit" className="ui-secondary" disabled={!changed || pending}>
        {pending ? "保存中…" : "保存释义和例句"}
      </button>
    </div>
  </form>;
}

function WordTopicEditor({ word, topics, onChange }: { word: Word; topics: string[]; onChange: (topic: string) => void }) {
  const save = useWords(s => s.setTopic);
  const [value, setValue] = useState<string>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return <form className="wordbag-topic-editor" onSubmit={async event => {
    event.preventDefault();
    if (pending || value === undefined) return;
    setPending(true); setFailed(false);
    const generation = getAuthGeneration();
    try {
      await save(word, value.trim() || null);
      if (generation === getAuthGeneration()) { setValue(undefined); onChange(topicOf({ ...word, topic: value.trim() })); }
    } catch { if (generation === getAuthGeneration()) setFailed(true); }
    finally { if (generation === getAuthGeneration()) setPending(false); }
  }}>
    <label>话题名称<input list={`word-topics-${word.id}`} maxLength={48} value={value ?? word.topic ?? ""}
      placeholder={topicOf({ ...word, topic: null })} onChange={e => setValue(e.target.value)} disabled={word.id < 1 || pending} /></label>
    <datalist id={`word-topics-${word.id}`}>{topics.map(name => <option key={name} value={name} />)}</datalist>
    <button type="submit" className="ui-secondary" disabled={word.id < 1 || pending || value === undefined}>保存话题</button>
    <small>留空使用原场景分组</small>
    {failed && <p role="alert">话题未保存，请重试。</p>}
  </form>;
}

function TopicGroupEditor({ source, topics, count, expanded, removable, onSaved }: {
  source: string;
  topics: string[];
  count: number;
  expanded: boolean;
  removable: boolean;
  onSaved: (target: string | null, changed: number, removed: boolean) => void;
}) {
  const edit = useWords(s => s.editTopic);
  const remove = useWords(s => s.removeTopic);
  const [name, setName] = useState(source);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [destination, setDestination] = useState("");
  const target = name.trim();
  const merges = target !== source && topics.includes(target);

  async function save(value: string | null, removed = false) {
    if (pending) return;
    const generation = getAuthGeneration();
    setPending(true);
    setError(false);
    try {
      const changed = await (removed ? remove(source, value) : edit(source, value));
      if (generation === getAuthGeneration()) onSaved(value, changed, removed);
    } catch {
      if (generation === getAuthGeneration()) setError(true);
    } finally {
      if (generation === getAuthGeneration()) setPending(false);
    }
  }

  return <details className="wordbag-group-editor" open={expanded || undefined}>
    <summary>编辑整组话题 · {count} 条表达</summary>
    {!removing ? <form className="wordbag-topic-editor" onSubmit={event => {
      event.preventDefault();
      if (target && target !== source) void save(target);
    }}>
      <label>整组话题名称<input value={name} list="wordbag-group-targets" maxLength={48} disabled={pending}
        onChange={event => setName(event.target.value)} /></label>
      <datalist id="wordbag-group-targets">{topics.filter(topic => topic !== source).map(topic => <option key={topic} value={topic} />)}</datalist>
      <button type="submit" className="ui-secondary" disabled={pending || !target || target === source}>{merges ? "合并到已有话题" : "重命名整组"}</button>
      <button type="button" className="ui-link" disabled={pending} onClick={() => void save(null)}>恢复按原场景归组</button>
      {removable && <button type="button" className="ui-link" disabled={pending} onClick={() => {
        setError(false);
        setRemoving(true);
      }}>移除话题</button>}
    </form> : <form className="wordbag-topic-editor" onSubmit={event => {
      event.preventDefault();
      if (!count || destination) void save(destination || null, true);
    }}>
      {count > 0 && <>
        <small>选择这 {count} 条收藏要移到的话题。</small>
        <label>移到话题 <select value={destination} disabled={pending} onChange={event => setDestination(event.target.value)}>
          <option value="">选择话题</option>
          {topics.filter(topic => topic !== source).map(topic => <option key={topic}>{topic}</option>)}
        </select></label>
      </>}
      <button type="button" className="ui-link" disabled={pending} onClick={() => setRemoving(false)}>取消</button>
      <button type="submit" className="ui-secondary" disabled={pending || (count > 0 && !destination)}>
        {count ? "移动收藏并移除话题" : "确认移除空话题"}
      </button>
    </form>}
    {error && <p className="wordbag-add-feedback" role="alert">话题更新失败，请重试。</p>}
  </details>;
}
