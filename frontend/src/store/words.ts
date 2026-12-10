import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import { getAuthGeneration, getToken, tokenCacheIdentity } from "../lib/authToken";
import { getClientId } from "../lib/clientId";
import { resilientStorage } from "../lib/resilientStorage";
import {
  deleteWord, deleteWordTopic, fillWordDefinition, getWords, getWordTopics, patchWord, patchWordTopic,
  patchWordDefinition, patchWordTopicGroup, postWord, postWordTopic, rateWordRetest, reviewWord,
  type ReviewChoice, type Word, type WordCreate, type WordDefinitionEdit, type WordRetestRating, type WordRetestRound,
  type WordRetestLearningSnapshot, type WordReviewActivity,
} from "../lib/api";
let tempSeq = -1;
let ownerGeneration = 0;
let revision = 0;
let refreshRevision = 0;
let topicReadRevision = 0;
let topicWrites: Promise<unknown> = Promise.resolve();
interface CollectionIntent {
  desired: boolean;
  row: Word;
  payload: WordCreate;
  running: boolean;
  request?: Promise<Word | undefined>;
  onFailure?: (error: unknown) => void;
}
const collections = new Map<string, CollectionIntent>();
const definitionEdits = new Map<number, Set<keyof WordDefinitionEdit>>();
const mutations = new Map<string, {
  revision: number;
  pending: number;
}>();
const queues = new Map<number, Promise<unknown>>();
const mastery = new Map<number, {
  row: Word;
  revision: number;
  confirmed: boolean;
  pending: number;
}>();
type WordIdentity = Pick<Word, "id" | "created_at" | "text">;
type ReviewIntent = WordIdentity & {
  remembered: ReviewChoice;
  key: string;
  order: number;
  activity?: WordReviewActivity;
};
type ReviewScope = { owner: string; generation: number; auth: number };
type ReviewReceipt = { intent: ReviewIntent; scope: ReviewScope };
const recentReviewReceiptLimit = 256;

function sameWord(left: WordIdentity, right?: WordIdentity): boolean {
  return !!right && left.id === right.id && left.created_at === right.created_at && left.text === right.text;
}
function reviewOwner(): string | null {
  const token = getToken();
  if (!token) return `guest:${getClientId()}`;
  const claims = tokenCacheIdentity(token);
  // Include account version so a reused numeric user id cannot load an old queue.
  return claims ? `account:${claims.subject}:${claims.version}` : null;
}
function reviewScope(): ReviewScope | null {
  const owner = reviewOwner();
  return owner ? { owner, generation: ownerGeneration, auth: getAuthGeneration() } : null;
}
function scopeIsCurrent(scope: ReviewScope): boolean {
  const owner = reviewOwner();
  return scope.owner === owner && scope.generation === ownerGeneration && scope.auth === getAuthGeneration();
}
function assertReviewScope(scope: ReviewScope) {
  if (!scopeIsCurrent(scope)) throw new DOMException("Owner changed", "AbortError");
}
type RetestRatingIntent = { rating: WordRetestRating; learningSnapshot?: WordRetestLearningSnapshot };
type RetestProgress = RetestRatingIntent | { rating: "second_attempt"; learningSnapshot?: never };
const retestStoragePrefix = (owner: string) => `spoken-word-retest:${encodeURIComponent(owner)}:`;
const retestStorageKey = (owner: string, word: WordIdentity, roundId: string, position: number, phase: "assessment" | "reinforcement") =>
  retestStoragePrefix(owner) + JSON.stringify([roundId, position, phase, word.id, word.created_at]);
export type RetestFeedback = { title: string; detail: string; reference: string };
type RetestCorrectionTarget = { roundId: string; position: number; word: Pick<WordIdentity, "id" | "created_at">; rating?: "reinforced" };
export type RetestCorrection = RetestCorrectionTarget & { word: WordIdentity; confirmed: boolean; feedback?: RetestFeedback;
  learningSnapshot?: WordRetestLearningSnapshot };
const correctionPrefix = (owner: string) => `spoken-word-retest-correction:${encodeURIComponent(owner)}:`;
const correctionKey = (owner: string, { roundId, position, word, rating }: RetestCorrectionTarget) =>
  correctionPrefix(owner) + JSON.stringify([roundId, position, word.id, word.created_at, ...(rating ? [rating] : [])]);
const inFlightRetests = new Map<string, Promise<WordRetestRound>>();

function requireRetestScope(): ReviewScope {
  const scope = reviewScope();
  if (!scope) throw new Error("账号还未确认，请刷新后重试。");
  return scope;
}

function isRetestRating(value: unknown): value is WordRetestRating {
  return value === "familiar" || value === "uncertain" || value === "forgot" || value === "unavailable" || value === "reinforced";
}

function isLearningSnapshot(value: unknown): value is WordRetestLearningSnapshot {
  return !!value && typeof value === "object" && "learning" in value && typeof value.learning === "boolean"
    && "last_reviewed" in value && (value.last_reviewed === null || typeof value.last_reviewed === "string");
}

function readRetestProgress(raw?: string | null): RetestProgress | undefined {
  // Existing clients stored a rating or second-attempt marker as a bare string.
  if (raw === "second_attempt" || isRetestRating(raw)) return { rating: raw };
  if (!raw) return;
  try {
    const intent = JSON.parse(raw) as Partial<RetestRatingIntent> | null;
    if (isRetestRating(intent?.rating) && isLearningSnapshot(intent.learningSnapshot))
      return { rating: intent.rating, learningSnapshot: intent.learningSnapshot };
  } catch { /* Ignore malformed local progress. */ }
}

function clearRetestProgress(key: string, expected: string) {
  try {
    if (localStorage.getItem(key) === expected) localStorage.removeItem(key);
  } catch { /* A later server read can reconcile an acknowledged receipt. */ }
}

function readRetestCorrectionEntries(owner: string) {
  const prefix = correctionPrefix(owner);
  const receipts: { key: string; raw: string; roundId: string; correction?: RetestCorrection }[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const raw = localStorage.getItem(key);
    if (!raw) continue;
    try {
      const entry = JSON.parse(raw) as (Partial<RetestCorrection> & { acknowledged?: true }) | null;
      if (typeof entry?.roundId !== "string" || typeof entry.position !== "number" ||
          !Number.isSafeInteger(entry.position) || entry.position < 0 ||
          typeof entry.word?.id !== "number" || typeof entry.word.created_at !== "string" ||
          (entry.rating !== undefined && entry.rating !== "reinforced") ||
          correctionKey(owner, entry as RetestCorrectionTarget) !== key) continue;
      if (entry.acknowledged === true) {
        receipts.push({ key, raw, roundId: entry.roundId });
        continue;
      }
      const feedback = entry.feedback;
      const validFeedback = entry.rating === "reinforced"
        ? typeof feedback?.title === "string" && typeof feedback.detail === "string" && typeof feedback.reference === "string"
        : feedback === undefined;
      if (typeof entry.confirmed === "boolean" && typeof entry.word.text === "string" && validFeedback &&
          (entry.learningSnapshot === undefined || isLearningSnapshot(entry.learningSnapshot)))
        receipts.push({ key, raw, roundId: entry.roundId, correction: entry as RetestCorrection });
    } catch { /* Ignore malformed local progress. */ }
  }
  return receipts;
}

export function captureRetestCorrection() {
  const scope = requireRetestScope();
  const before = readRetestCorrectionEntries(scope.owner);
  return (roundId?: string): RetestCorrection | undefined => {
    assertReviewScope(scope);
    for (const entry of before)
      if (entry.roundId !== roundId) clearRetestProgress(entry.key, entry.raw);
    return readRetestCorrectionEntries(scope.owner)
      .flatMap(entry => entry.roundId === roundId && entry.correction ? [entry.correction] : [])
      .sort((a, b) => a.position - b.position)[0];
  };
}

export function acknowledgeRetestCorrection({ roundId, position, word, rating }: RetestCorrectionTarget) {
  const scope = requireRetestScope();
  const identity = { roundId, position, word: { id: word.id, created_at: word.created_at }, rating };
  // Drop the feedback text while guarding against an older tab replaying this card.
  try { localStorage.setItem(correctionKey(scope.owner, identity), JSON.stringify({ ...identity, acknowledged: true })); }
  catch { /* Keep the correction available after reload if acknowledgment cannot be stored. */ }
}

export function isRetestCorrectionAcknowledged(target: RetestCorrectionTarget): boolean {
  const scope = requireRetestScope();
  try {
    const receipt = localStorage.getItem(correctionKey(scope.owner, target));
    return receipt !== null && JSON.parse(receipt)?.acknowledged === true;
  } catch { return false; }
}

export function captureRetestProgress() {
  const scope = requireRetestScope();
  const prefix = retestStoragePrefix(scope.owner);
  const before = new Map<string, string>();
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const value = localStorage.getItem(key);
    if (value !== null) before.set(key, value);
  }
  return (round: WordRetestRound | null): RetestProgress | undefined => {
    assertReviewScope(scope);
    const item = round?.next_item;
    const current = round && item ? retestStorageKey(scope.owner, item.word, round.id, item.position, item.phase ?? "assessment") : null;
    // Only discard receipts that were already present before the authoritative read.
    for (const [key, value] of before) if (key !== current) clearRetestProgress(key, value);
    // An in-flight save can clear its receipt after the GET took its snapshot.
    return current ? readRetestProgress(localStorage.getItem(current) ?? before.get(current)) : undefined;
  };
}

function writeRetestProgress<Progress extends RetestProgress>(key: string, progress: Progress) {
  const raw = localStorage.getItem(key);
  const existing = readRetestProgress(raw);
  if (raw && existing && existing.rating !== "second_attempt") return { progress: existing, raw };
  const next = progress.learningSnapshot ? JSON.stringify(progress) : progress.rating;
  if (raw !== next) localStorage.setItem(key, next);
  return { progress, raw: next };
}

export function saveRetestFirstMiss(word: Word, roundId: string, position: number) {
  const scope = requireRetestScope();
  writeRetestProgress(retestStorageKey(scope.owner, word, roundId, position, "assessment"), { rating: "second_attempt" });
}

const reviewStoragePrefix = (owner: string) => `spoken-word-rating:${encodeURIComponent(owner)}:`;
const reviewStorageKey = (owner: string, key: string) => reviewStoragePrefix(owner) + encodeURIComponent(key);
const knownReviewStorageKeys = new Set<string>();
function readReviewIntents(owner: string): ReviewIntent[] {
  const prefix = reviewStoragePrefix(owner);
  const keys = new Set([...knownReviewStorageKeys].filter(key => key.startsWith(prefix)));
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) keys.add(key);
    }
  } catch { /* Keep the current page functional when durable storage is unavailable. */ }
  const intents: ReviewIntent[] = [];
  for (const key of keys) {
    try {
      const raw = resilientStorage.getItem(key);
      if (!raw) { knownReviewStorageKeys.delete(key); continue; }
      const item = JSON.parse(raw) as Partial<ReviewIntent> | null;
      if (item && typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0 &&
          typeof item.created_at === "string" && typeof item.text === "string" &&
          typeof item.key === "string" && reviewStorageKey(owner, item.key) === key &&
          typeof item.order === "number" && Number.isFinite(item.order) &&
          (item.activity === undefined || item.activity === "learn" || item.activity === "learn_confirm" || item.activity === "due" || item.activity === "early") &&
          (typeof item.remembered === "boolean" || item.remembered === "uncertain")) {
        knownReviewStorageKeys.add(key);
        intents.push(item as ReviewIntent);
      }
    } catch { /* A malformed entry must not block another pending rating. */ }
  }
  return intents.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
}
function writeReviewIntent(owner: string, intent: ReviewIntent) {
  // Acknowledging an older receipt must not overwrite a new choice another
  // tab just selected. Store and remove each immutable intent separately.
  const key = reviewStorageKey(owner, intent.key);
  knownReviewStorageKeys.add(key);
  resilientStorage.setItem(key, JSON.stringify(intent));
}
function removeReviewIntents(owner: string, remove: (intent: ReviewIntent) => boolean) {
  const matches = readReviewIntents(owner).filter(remove);
  for (const intent of matches) {
    const key = reviewStorageKey(owner, intent.key);
    resilientStorage.removeItem(key);
    knownReviewStorageKeys.delete(key);
  }
  return matches.length > 0;
}
function wordChanged() {
  return Object.assign(new Error("这条收藏已更新，请返回列表重新打开。"), { code: "word_changed" });
}
export function isWordReviewStale(error: unknown): boolean {
  return !!error && typeof error === "object" && (
    ("code" in error && error.code === "word_changed") || ("status" in error && error.status === 404));
}
function mutation(text: string, delta: number) {
  const previous = mutations.get(text);
  mutations.set(text, { revision: ++revision, pending: (previous?.pending ?? 0) + delta });
}
/** Serialize writes before dispatch, so the server also observes the last intent. */
function enqueue<T>(id: number, generation: number, action: () => Promise<T>): Promise<T> {
  const previous = queues.get(id);
  const run = async () => {
    if (generation !== ownerGeneration)
      throw new DOMException("Owner changed", "AbortError");
    return action();
  };
  const next = previous ? previous.catch(() => undefined).then(run) : run();
  queues.set(id, next);
  void next.finally(() => {
    if (queues.get(id) === next)
      queues.delete(id);
  }).catch(() => undefined);
  return next;
}
function enqueueTopic<T>(generation: number, action: () => Promise<T>): Promise<T> {
  const operation = topicWrites.catch(() => undefined).then(() => {
    if (generation !== ownerGeneration) throw new DOMException("Owner changed", "AbortError");
    return action();
  });
  topicWrites = operation;
  return operation;
}
interface WordsState {
  words: Word[];
  topics: string[];
  topicsError: boolean;
  defining: ReadonlySet<number>;
  confirmedReviewReceipts: ReadonlyMap<string, ReviewReceipt>;
  fetchedOnce: boolean;
  refreshing: boolean;
  error: boolean;
  ensureLoaded: () => void;
  refresh: (signal?: AbortSignal) => Promise<void>;
  collect: (payload: WordCreate, onFailure?: (error: unknown) => void) => Promise<Word | undefined> | undefined;
  define: (word: Word) => Promise<void>;
  saveDefinition: (word: Word, changes: WordDefinitionEdit) => Promise<void>;
  remove: (id: number) => void;
  toggleMaster: (id: number) => void;
  review: (word: Word, remembered: ReviewChoice, intentId: string, activity?: WordReviewActivity) => Promise<void>;
  rateRetest: (word: WordIdentity, roundId: string, position: number, rating: WordRetestRating,
    feedback?: RetestFeedback, learningSnapshot?: WordRetestLearningSnapshot) => Promise<WordRetestRound>;
  setTopic: (id: number, topic: string | null) => Promise<void>;
  editTopic: (source: string, target: string | null) => Promise<number>;
  refreshTopics: (signal?: AbortSignal) => Promise<void>;
  createTopic: (name: string) => Promise<string>;
  removeTopic: (source: string, target: string | null) => Promise<number>;
  reset: () => void;
}
export const useWords = create<WordsState>()(persist((set, get) => {
  const replace = (text: string, row?: Word) => set(s => ({
    words: row
      ? [row, ...s.words.filter(w => w.text !== text && w.id !== row.id)]
      : s.words.filter(w => w.text !== text)
  }));
  const liveWord = (word: WordIdentity) => get().words.find(candidate => sameWord(word, candidate));
  function enqueueReview<T>(target: WordIdentity, scope: ReviewScope, action: () => Promise<T>): Promise<T> {
    mutation(target.text, 1);
    return enqueue(target.id, scope.generation, async () => {
      assertReviewScope(scope);
      return action();
    }).finally(() => {
      if (scope.generation === ownerGeneration) mutation(target.text, -1);
    });
  }
  async function settleReviewIntents(intents: ReviewIntent[], scope: ReviewScope, requireCachedWord: boolean) {
    for (const intent of intents) {
      assertReviewScope(scope);
      if (requireCachedWord && !liveWord(intent)) throw wordChanged();
      const { id, key, remembered, created_at, activity } = intent;
      // Another tab may already have acknowledged the same durable receipt.
      if (!readReviewIntents(scope.owner).some(item => item.key === key)) continue;
      // Confirm the older receipt before issuing the next decision. A failed
      // attempt leaves every unsent decision on disk with its original key.
      let row: Word;
      try {
        row = await reviewWord(id, remembered, undefined, key, created_at, activity);
        assertReviewScope(scope);
        if (!sameWord(intent, row)) throw wordChanged();
      } catch (error) {
        if (scopeIsCurrent(scope) && isWordReviewStale(error))
          removeReviewIntents(scope.owner, item => sameWord(intent, item));
        throw error;
      }
      // Another tab may have already advanced the schedule. Confirm the exact
      // receipt, but don't replace the cache from an out-of-date response.
      const acknowledgedHere = removeReviewIntents(scope.owner, item => item.key === key);
      const masteryEdit = mastery.get(id);
      const optimisticMastery = masteryEdit && masteryEdit.pending > 0 && sameWord(intent, masteryEdit.row);
      // Any matching edit is serialized behind this review. Its rollback
      // should restore the server's new mastery even while its choice is visible.
      if (acknowledgedHere && optimisticMastery) masteryEdit.confirmed = row.mastered;
      set(s => {
        const confirmedReviewReceipts = new Map(s.confirmedReviewReceipts).set(key, { intent, scope });
        if (confirmedReviewReceipts.size > recentReviewReceiptLimit) {
          const oldest = confirmedReviewReceipts.keys().next().value;
          if (oldest !== undefined) confirmedReviewReceipts.delete(oldest);
        }
        return { confirmedReviewReceipts, ...(acknowledgedHere ? { words: s.words.map(word => sameWord(intent, word) ? {
          ...word, box: row.box, due_at: row.due_at, last_reviewed: row.last_reviewed, familiarity: row.familiarity,
          learning_pending: row.learning_pending ?? word.learning_pending,
          mastered: optimisticMastery ? word.mastered : row.mastered,
        } : word) } : {}) };
      });
    }
  }
  function replayReviews(target: WordIdentity, scope: ReviewScope, until?: string): Promise<void> {
    const intents = readReviewIntents(scope.owner).filter(item => sameWord(target, item));
    const end = until ? intents.findIndex(item => item.key === until) + 1 : intents.length;
    if (!end) return Promise.resolve();
    return enqueueReview(target, scope, () => settleReviewIntents(intents.slice(0, end), scope, true));
  }
  function resumeReviews() {
    const scope = reviewScope();
    if (!scope) return;
    const rows = new Map<number, ReviewIntent>();
    for (const item of readReviewIntents(scope.owner))
      if (liveWord(item)) rows.set(item.id, item);
    for (const row of rows.values()) void replayReviews(row, scope).catch(() => undefined);
  }
  async function syncCollection(text: string, intent: CollectionIntent, generation: number) {
    if (intent.running)
      return;
    intent.running = true;
    mutation(text, 1);
    try {
      while (generation === ownerGeneration) {
        if (intent.desired && intent.row.id < 0) {
          const real = await postWord({ ...intent.payload, text });
          if (generation !== ownerGeneration)
            return;
          intent.row = real;
          if (intent.desired)
            replace(text, real);
        }
        else if (!intent.desired && intent.row.id > 0) {
          const scope = reviewScope();
          await enqueue(intent.row.id, generation, () => deleteWord(intent.row.id));
          if (generation !== ownerGeneration)
            return;
          if (scope && scopeIsCurrent(scope)) removeReviewIntents(scope.owner, item => sameWord(intent.row, item));
          if (sameWord(intent.row, mastery.get(intent.row.id)?.row)) mastery.delete(intent.row.id);
          intent.row = { ...intent.row, id: tempSeq-- };
          if (intent.desired)
            replace(text, intent.row);
        }
        else
          break;
      }
      if (generation === ownerGeneration && intent.desired && intent.row.id > 0)
        return intent.row;
    }
    catch (error) {
      if (generation !== ownerGeneration)
        return;
      // Roll back only the failed operation's still-current intent.
      if (intent.row.id < 0 && intent.desired)
        replace(text);
      else if (intent.row.id > 0 && !intent.desired)
        replace(text, intent.row);
      if (intent.onFailure) intent.onFailure(error);
      else set({ error: true });
    }
    finally {
      if (generation === ownerGeneration) {
        intent.running = false;
        collections.delete(text);
        mutation(text, -1);
      }
    }
  }
  function applyTopicChanges(updated: Word[]) {
    const changed = new Map(updated.map(word => [word.id, word]));
    for (const word of updated) mutation(word.text, 0);
    set(s => ({ words: s.words.map(word => {
      const row = changed.get(word.id);
      return row && sameWord(word, row) ? { ...word, topic: row.topic } : word;
    }) }));
  }
  return {
    words: [], topics: [], topicsError: false, defining: new Set(),
    confirmedReviewReceipts: new Map(), fetchedOnce: false, refreshing: false, error: false,
    ensureLoaded: () => {
      if (!get().fetchedOnce && !get().refreshing)
        void get().refresh();
      else if (!get().refreshing) resumeReviews();
    },
    refresh: async (signal) => {
      const scope = reviewScope(), generation = ownerGeneration, started = revision, request = ++refreshRevision;
      set({ refreshing: true, error: false });
      try {
        const rows = await getWords(signal);
        if ((scope && !scopeIsCurrent(scope)) || generation !== ownerGeneration || request !== refreshRevision)
          return;
        set(s => {
          const protectedTexts = new Set([...mutations].filter(([, m]) => m.pending > 0 || m.revision > started).map(([text]) => text));
          const local = s.words.filter(w => protectedTexts.has(w.text));
          const protectedIds = new Set(local.map(w => w.id));
          const words = [...local, ...rows.filter(w => !protectedTexts.has(w.text) && !protectedIds.has(w.id))];
          // An authoritative row can replace an old SQLite id. Retire only
          // missing incarnations, never pending receipts for the live row.
          if (scope) removeReviewIntents(scope.owner, item =>
            !protectedTexts.has(item.text) && !words.some(word => sameWord(item, word)));
          for (const [id, status] of mastery) {
            if (!status.pending && !protectedTexts.has(status.row.text)) mastery.delete(id);
          }
          return { words, fetchedOnce: true, refreshing: false };
        });
        if (scope && scopeIsCurrent(scope)) resumeReviews();
      }
      catch {
        if (generation === ownerGeneration && request === refreshRevision)
          set({ refreshing: false, ...(!signal?.aborted ? { error: true } : {}) });
      }
    },
    collect: (payload, onFailure) => {
      const text = payload.text.trim();
      if (!text || get().words.some(w => w.text === text))
        return;
      const existing = collections.get(text);
      if (existing) {
        existing.desired = true;
        mutation(text, 0);
        replace(text, existing.row);
        return existing.request;
      }
      const row: Word = { id: tempSeq--, text, meaning: payload.meaning ?? "", example: payload.example ?? "", scenario_id: payload.scenario_id ?? "",
        source: payload.source, topic: payload.topic, kind: payload.kind ?? "word", mastered: false, created_at: new Date().toISOString() };
      const intent: CollectionIntent = { desired: true, row, payload, running: false, onFailure };
      collections.set(text, intent);
      replace(text, row);
      return intent.request = syncCollection(text, intent, ownerGeneration);
    },
    define: async word => {
      const target = liveWord(word);
      if (!target || target.id < 1 || (target.meaning && target.example) || get().defining.has(target.id)) return;
      const generation = ownerGeneration;
      const edited = new Set<keyof WordDefinitionEdit>();
      definitionEdits.set(target.id, edited);
      mutation(target.text, 1);
      set(s => ({ defining: new Set(s.defining).add(target.id) }));
      try {
        const updated = await fillWordDefinition(target);
        if (generation !== ownerGeneration || !sameWord(target, updated)) return;
        set(s => ({ words: s.words.map(row => sameWord(target, row) ? {
          ...row,
          meaning: target.meaning || edited.has("meaning") ? row.meaning : row.meaning || updated.meaning,
          example: target.example || edited.has("example") ? row.example : row.example || updated.example,
        } : row) }));
      } finally {
        if (generation === ownerGeneration) {
          definitionEdits.delete(target.id);
          mutation(target.text, -1);
          set(s => {
            const defining = new Set(s.defining);
            defining.delete(target.id);
            return { defining };
          });
        }
      }
    },
    saveDefinition: async (word, changes) => {
      const target = liveWord(word);
      if (!target || target.id < 1) throw wordChanged();
      const generation = ownerGeneration;
      mutation(target.text, 1);
      try {
        await enqueue(target.id, generation, async () => {
          if (!liveWord(target)) throw wordChanged();
          const updated = await patchWordDefinition(target, changes);
          if (generation !== ownerGeneration || !sameWord(target, updated)) throw wordChanged();
          if ((changes.meaning !== undefined && updated.meaning !== changes.meaning.trim()) ||
              (changes.example !== undefined && updated.example !== changes.example.trim()))
            throw new Error("Saved definition could not be confirmed");
          const enriching = definitionEdits.get(target.id);
          if (changes.meaning !== undefined) enriching?.add("meaning");
          if (changes.example !== undefined) enriching?.add("example");
          const saved = {
            ...(changes.meaning !== undefined ? { meaning: updated.meaning } : {}),
            ...(changes.example !== undefined ? { example: updated.example } : {}),
          };
          set(s => ({ words: s.words.map(row => sameWord(target, row) ? { ...row, ...saved } : row) }));
        });
      } finally {
        if (generation === ownerGeneration) mutation(target.text, -1);
      }
    },
    remove: id => {
      const row = get().words.find(w => w.id === id);
      if (!row)
        return;
      replace(row.text);
      const existing = collections.get(row.text);
      if (existing) {
        existing.desired = false;
        mutation(row.text, 0);
        return;
      }
      const { text, meaning, example, kind, scenario_id, source, topic } = row;
      const intent: CollectionIntent = { desired: false, row, payload: { text, meaning, example, kind, scenario_id, source, topic }, running: false };
      collections.set(row.text, intent);
      intent.request = syncCollection(row.text, intent, ownerGeneration);
    },
    toggleMaster: id => {
      const generation = ownerGeneration, target = get().words.find(w => w.id === id);
      if (!target || id < 0)
        return;
      const previous = mastery.get(id);
      const status = previous && sameWord(target, previous.row) ? previous : { row: target, revision: 0, confirmed: target.mastered, pending: 0 };
      mastery.set(id, status);
      status.pending++;
      const current = ++status.revision, mastered = !target.mastered;
      mutation(target.text, 1);
      set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered } : w) }));
      void enqueue(id, generation, () => {
        if (!sameWord(target, get().words.find(w => w.id === id))) throw new DOMException("Word changed", "AbortError");
        return patchWord(id, mastered);
      }).then(row => {
        if (generation !== ownerGeneration || mastery.get(id) !== status || !sameWord(target, get().words.find(w => w.id === id)))
          return;
        status.confirmed = row.mastered;
        if (current === status.revision)
          set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered: row.mastered } : w) }));
      }).catch(() => {
        if (generation === ownerGeneration && mastery.get(id) === status && current === status.revision && sameWord(target, get().words.find(w => w.id === id)))
          set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered: status.confirmed } : w) }));
      }).finally(() => {
        if (generation === ownerGeneration) {
          mutation(target.text, -1);
          status.pending--;
          // Idle writes no longer own a rollback baseline. The next toggle
          // starts from whichever row the user can currently see.
          if (!status.pending && mastery.get(id) === status) mastery.delete(id);
        }
      });
    },
    setTopic: async (id, topic) => {
      const target = get().words.find(w => w.id === id);
      if (!target || id < 0) throw new Error("请先保存表达。");
      const generation = ownerGeneration;
      mutation(target.text, 1);
      try {
        await enqueueTopic(generation, async () => {
          if (!sameWord(target, get().words.find(w => w.id === id))) throw new DOMException("Word changed", "AbortError");
          const row = await patchWordTopic(id, topic);
          if (generation === ownerGeneration) set(s => ({ words: s.words.map(w => sameWord(target, w) ? { ...w, topic: row.topic } : w) }));
        });
      } finally {
        if (generation === ownerGeneration) mutation(target.text, -1);
      }
    },
    editTopic: (source, target) => {
      const generation = ownerGeneration;
      return enqueueTopic(generation, async () => {
        const updated = await patchWordTopicGroup(source, target);
        if (generation !== ownerGeneration) throw new DOMException("Owner changed", "AbortError");
        applyTopicChanges(updated);
        await Promise.all([get().refreshTopics(), ...(!updated.length ? [get().refresh()] : [])]);
        return updated.length;
      });
    },
    refreshTopics: async signal => {
      const generation = ownerGeneration;
      const request = ++topicReadRevision;
      const current = () => !signal?.aborted && generation === ownerGeneration && request === topicReadRevision;
      try {
        const topics = await getWordTopics(signal);
        if (current()) set({ topics, topicsError: false });
      } catch {
        if (current()) set({ topicsError: true });
      }
    },
    createTopic: name => {
      const generation = ownerGeneration;
      return enqueueTopic(generation, async () => {
        const created = await postWordTopic(name);
        if (generation !== ownerGeneration) throw new DOMException("Owner changed", "AbortError");
        topicReadRevision++;
        set(s => ({ topics: [...new Set([...s.topics, created])] }));
        void get().refreshTopics();
        return created;
      });
    },
    removeTopic: (source, target) => {
      const generation = ownerGeneration;
      return enqueueTopic(generation, async () => {
        const updated = await deleteWordTopic(source, target);
        if (generation !== ownerGeneration) throw new DOMException("Owner changed", "AbortError");
        topicReadRevision++;
        set(s => ({ topics: s.topics.filter(name => name !== source) }));
        applyTopicChanges(updated);
        void get().refreshTopics();
        if (!updated.length) await get().refresh();
        return updated.length;
      });
    },
    review: async (word, remembered, intentId, activity) => {
      if (word.id < 0)
        throw new Error("请等待单词保存后再复习。");
      const scope = reviewScope();
      if (!scope) throw new Error("账号还未确认，请刷新后重试。");
      if (!liveWord(word)) throw wordChanged();
      const confirmed = get().confirmedReviewReceipts.get(intentId);
      const intents = readReviewIntents(scope.owner);
      const existing = intents.find(item => item.key === intentId);
      const acknowledged = confirmed && scopeIsCurrent(confirmed.scope) ? confirmed.intent : undefined;
      const prior = existing ?? acknowledged;
      if (prior && (!sameWord(word, prior) || prior.remembered !== remembered || prior.activity !== activity))
        throw new Error("这次保存的复习记录与先前不同。");
      if (acknowledged) return;
      if (!existing) {
        const { id, created_at, text } = word;
        const order = Math.max(Date.now(), (intents.at(-1)?.order ?? 0) + 1);
        writeReviewIntent(scope.owner, { id, created_at, text, remembered, key: intentId, order, activity });
      }
      await replayReviews(word, scope, intentId);
    },
    rateRetest: async (word, roundId, position, rating, feedback, learningSnapshot) => {
      const scope = requireRetestScope();
      const key = retestStorageKey(scope.owner, word, roundId, position, rating === "reinforced" ? "reinforcement" : "assessment");
      const requestKey = JSON.stringify([key, scope.generation, scope.auth]);
      const pending = inFlightRetests.get(requestKey);
      if (pending) return pending;
      const { progress, raw } = writeRetestProgress(key, { rating, learningSnapshot });
      const action = progress.rating;
      const correction: RetestCorrection | undefined = action === "forgot" || (action === "reinforced" && feedback) ? {
        roundId, position, word: { id: word.id, created_at: word.created_at, text: word.text }, confirmed: false,
        ...(action === "reinforced" ? { rating: action, feedback } : {}),
        ...(progress.learningSnapshot ? { learningSnapshot: progress.learningSnapshot } : {}),
      } : undefined;
      const receipt = correction ? correctionKey(scope.owner, correction) : null;
      const pendingCorrection = correction ? JSON.stringify(correction) : "";
      if (receipt && !localStorage.getItem(receipt)) localStorage.setItem(receipt, pendingCorrection);
      const earlier = readReviewIntents(scope.owner).filter(intent => sameWord(word, intent));
      const request = enqueueReview(word, scope, async () => {
        try {
          // The retest can contain server-added rows that aren't cached yet.
          await settleReviewIntents(earlier, scope, false);
        } catch (error) {
          assertReviewScope(scope);
          // Let the retest endpoint handle a deleted/changed incarnation. A
          // transient receipt failure must instead leave this retest retryable.
          if (!isWordReviewStale(error)) throw Object.assign(new Error("上一次复习还未确认保存。"), { cause: error });
        }
        assertReviewScope(scope);
        let result: WordRetestRound;
        try {
          result = progress.learningSnapshot ? await rateWordRetest(roundId, position, action, progress.learningSnapshot)
            : await rateWordRetest(roundId, position, action);
        } catch (error) {
          assertReviewScope(scope);
          if (error && typeof error === "object" && "status" in error && (error.status === 404 || error.status === 409)) {
            const staleSnapshot = error.status === 409 && "code" in error && error.code === "retest_word_changed";
            if (receipt) clearRetestProgress(receipt, pendingCorrection);
            if (receipt || staleSnapshot) clearRetestProgress(key, raw);
          }
          throw error;
        }
        assertReviewScope(scope);
        if (receipt && correction && result.confirmed_rating === action) {
          // Keep a pending receipt after storage failure so reopening can verify again.
          try {
            if (localStorage.getItem(receipt) === pendingCorrection)
              localStorage.setItem(receipt, JSON.stringify({ ...correction, confirmed: true }));
          } catch { /* The successful response can still show the correction. */ }
        } else if (receipt) clearRetestProgress(receipt, pendingCorrection);
        clearRetestProgress(key, raw);
        return result;
      });
      inFlightRetests.set(requestKey, request);
      try { return await request; }
      finally { inFlightRetests.delete(requestKey); }
    },
    reset: () => {
      ownerGeneration++;
      refreshRevision++;
      collections.clear();
      definitionEdits.clear();
      mutations.clear();
      queues.clear();
      topicWrites = Promise.resolve();
      mastery.clear();
      set({ words: [], topics: [], topicsError: false, defining: new Set(), confirmedReviewReceipts: new Map(),
        fetchedOnce: false, refreshing: false, error: false });
    },
  };
}, { name: "spoken-words", skipHydration: true, storage: createJSONStorage(() => resilientStorage), partialize: s => ({ words: s.words.filter(w => w.id > 0) }) }));
