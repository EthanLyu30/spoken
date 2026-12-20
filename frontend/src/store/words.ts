import { create } from "zustand";
import { studyBookmarkIds } from "../lib/wordStudy";
import { getAuthGeneration, getToken, tokenCacheIdentity } from "../lib/authToken";
import { getClientId } from "../lib/clientId";
import { resilientStorage } from "../lib/resilientStorage";
import { isWordRecall, sameWord, type WordIdentity } from "../lib/wordReview";
import { createRetestReceipts, type RetestFeedback } from "./wordRetestReceipts";
import {
  deleteWord, deleteWordTopic, fillWordDefinition, getWords, getWordTopics, patchWord, patchWordTopic,
  getStudyWords, lookupWords, type GuestRetry, type StudyPage, type StudyQuery, type WordPage, type WordPageQuery,
  patchWordDefinition, patchWordTopicGroup, postWord, postWordTopic, rateWordRetest, reviewWord,
  type ReviewChoice, type Word, type WordCreate, type WordDefinitionEdit, type WordRetestRating, type WordRetestRound,
  type WordRecall, type WordRetestLearningSnapshot, type WordReviewActivity,
} from "../lib/api";
export type { RetestCorrection, RetestFeedback } from "./wordRetestReceipts";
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
  confirmed: Word;
  revision: number;
  pending: number;
}>();
type ReviewIntent = WordIdentity & {
  remembered: ReviewChoice;
  key: string;
  order: number;
  activity?: WordReviewActivity;
  recall?: WordRecall;
};
type ReviewScope = { owner: string; generation: number; auth: number };
type ReviewReceipt = { intent: ReviewIntent; scope: ReviewScope };
const recentReviewReceiptLimit = 256;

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
const inFlightRetests = new Map<string, Promise<WordRetestRound>>();

function requireRetestScope(): ReviewScope {
  const scope = reviewScope();
  if (!scope) throw new Error("账号还未确认，请刷新后重试。");
  return scope;
}

const receipts = createRetestReceipts(requireRetestScope, assertReviewScope, () => {
  if (!useWords.getState().retestStorageLimited) useWords.setState({ retestStorageLimited: true });
});
export const { captureRetestCorrection, captureRetestProgress, acknowledgeRetestCorrection,
  isRetestCorrectionAcknowledged, saveRetestFirstMiss } = receipts;

const reviewStoragePrefix = (owner: string) => `spoken-word-rating:${encodeURIComponent(owner)}:`;
const reviewStorageKey = (owner: string, key: string) => reviewStoragePrefix(owner) + encodeURIComponent(key);
function readReviewIntents(owner: string): ReviewIntent[] {
  const intents: ReviewIntent[] = [];
  for (const [key, raw] of resilientStorage.entries(reviewStoragePrefix(owner))) {
    try {
      const item = JSON.parse(raw) as Partial<ReviewIntent> | null;
      if (item && typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0 &&
          typeof item.created_at === "string" && typeof item.text === "string" &&
          typeof item.key === "string" && reviewStorageKey(owner, item.key) === key &&
          typeof item.order === "number" && Number.isFinite(item.order) &&
          (item.recall === undefined || isWordRecall(item.recall)) &&
          (item.activity === undefined || item.activity === "learn" || item.activity === "learn_confirm" || item.activity === "due" || item.activity === "early") &&
          (typeof item.remembered === "boolean" || item.remembered === "uncertain")) {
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
  resilientStorage.setItem(key, JSON.stringify(intent));
}
function removeReviewIntents(owner: string, remove: (intent: ReviewIntent) => boolean) {
  const matches = readReviewIntents(owner).filter(remove);
  for (const intent of matches) {
    const key = reviewStorageKey(owner, intent.key);
    resilientStorage.removeItem(key);
  }
  return matches.length > 0;
}
function wordChanged() {
  return Object.assign(new Error("这条收藏已更新，请返回列表重新打开。"), { code: "word_changed" });
}

export function pendingGuestRatingCount(guestId: string) {
  return readReviewIntents("guest:" + guestId).length;
}

// An archived guest never borrows the current account's store or credentials.
export async function retryGuestRatings(guest: GuestRetry) {
  const owner = "guest:" + guest.guestId;
  if (reviewOwner() === owner) {
    return useWords.getState().flushGuestReviews(guest.guestId, guest.generation, guest.signal);
  }
  for (const intent of readReviewIntents(owner)) {
    const { id, remembered, key, created_at, activity, recall } = intent;
    try {
      const row = await reviewWord(id, remembered, undefined, key, created_at, activity, recall, guest);
      if (!sameWord(intent, row)) throw wordChanged();
    } catch (error) {
      if (!isWordReviewStale(error)) throw error;
    }
    removeReviewIntents(owner, item => item.key === key);
  }
}
export function isWordReviewStale(error: unknown): boolean {
  return !!error && typeof error === "object" && (
    ("code" in error && error.code === "word_changed") || ("status" in error && error.status === 404));
}
function mutation(text: string, delta: number) {
  const previous = mutations.get(text);
  mutations.set(text, { revision: ++revision, pending: (previous?.pending ?? 0) + delta });
}
// A schedule response can predate local topic or definition edits.
function withSchedule(word: Word, row: Word, mastered = row.mastered): Word {
  return {
    ...word, box: row.box, due_at: row.due_at, last_reviewed: row.last_reviewed, familiarity: row.familiarity,
    learning_pending: row.learning_pending ?? word.learning_pending, mastered,
  };
}
// Keep newer mastery choices visible while updating their rollback baseline.
function mergeSchedule(words: Word[], row: Word) {
  const edit = mastery.get(row.id);
  const optimistic = edit && edit.pending > 0 && sameWord(row, edit.confirmed);
  if (optimistic) edit.confirmed = row;
  return words.map(word => sameWord(row, word) ? withSchedule(word, row, optimistic ? word.mastered : row.mastered) : word);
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
  retestStorageLimited: boolean;
  words: Word[];
  library: WordPage | null;
  libraryDirty: boolean;
  pageQuery?: WordPageQuery;
  loadedQuery?: WordPageQuery;
  lookup: (texts: string[], insensitive?: boolean, signal?: AbortSignal) => Promise<Word[]>;
  study: (query: StudyQuery, signal?: AbortSignal) => Promise<StudyPage>;
  topics: string[];
  topicsError: boolean;
  defining: ReadonlySet<number>;
  confirmedReviewReceipts: ReadonlyMap<string, ReviewReceipt>;
  fetchedOnce: boolean;
  refreshing: boolean;
  error: boolean;
  ensureLoaded: (revalidate?: boolean) => void;
  flushGuestReviews: (guestId: string, generation: number, signal?: AbortSignal) => Promise<void>;
  refresh: (signal?: AbortSignal, query?: WordPageQuery) => Promise<void>;
  collect: (payload: WordCreate, onFailure?: (error: unknown) => void) => Promise<Word | undefined> | undefined;
  define: (word: Word) => Promise<void>;
  saveDefinition: (word: Word, changes: WordDefinitionEdit) => Promise<void>;
  remove: (word: WordIdentity) => void;
  toggleMaster: (word: WordIdentity) => void;
  review: (word: Word, remembered: ReviewChoice, intentId: string, activity?: WordReviewActivity, recall?: WordRecall) => Promise<void>;
  rateRetest: (word: WordIdentity, roundId: string, position: number, rating: WordRetestRating,
    feedback?: RetestFeedback, learningSnapshot?: WordRetestLearningSnapshot) => Promise<WordRetestRound>;
  setTopic: (word: WordIdentity, topic: string | null) => Promise<void>;
  editTopic: (source: string, target: string | null) => Promise<number>;
  refreshTopics: (signal?: AbortSignal) => Promise<void>;
  createTopic: (name: string) => Promise<string>;
  removeTopic: (source: string, target: string | null) => Promise<number>;
  reset: () => void;
}
// Server snapshots are read on demand. Only pending operations and bookmarks
// need durable storage, independently keyed by learner and receipt.
export const useWords = create<WordsState>()((set, get) => {
  const activeLookups = new Set<(word: Word) => boolean>();
  let studyIds = new Set<number>();
  let legacyRead: Promise<void> | undefined;
  function invalidate() {
    if (get().library || get().refreshing) set({ libraryDirty: true });
  }
  function retained() {
    const scope = reviewScope();
    const ids = new Set([...studyBookmarkIds(), ...studyIds, ...(get().library?.items.map(w => w.id) ?? [])]);
    if (scope) for (const intent of readReviewIntents(scope.owner)) ids.add(intent.id);
    return (w: Word) => ids.has(w.id) || !!mutations.get(w.text)?.pending ||
      [...activeLookups].some(matches => matches(w));
  }
  function readGuard(signal?: AbortSignal) {
    const generation = ownerGeneration, auth = getAuthGeneration(), scope = reviewScope();
    return () => {
      if (signal?.aborted || generation !== ownerGeneration || auth !== getAuthGeneration() ||
          (scope && !scopeIsCurrent(scope))) throw new DOMException("Read superseded", "AbortError");
    };
  }
  function protectedText(text: string, started: number) {
    const entry = mutations.get(text);
    return !!entry && (entry.pending > 0 || entry.revision > started);
  }
  // Only replace rows actually covered by the read. Deletions and optimistic
  // edits that started after the request take precedence over its response.
  function mergeRead(rows: Word[], started: number, replaces: (word: Word) => boolean) {
    const ids = new Set(rows.map(w => w.id));
    const kept = get().words.filter(w => protectedText(w.text, started) || (!ids.has(w.id) && !replaces(w)));
    const keptIds = new Set(kept.map(w => w.id));
    const incoming = rows.filter(w => !protectedText(w.text, started) && !keptIds.has(w.id));
    set({ words: [...kept, ...incoming] });
  }
  // A text can be shared by existing entries from different scenes. Only
  // replace the row that belongs to this optimistic collection.
  const putWord = (row: Word, previous?: WordIdentity) => set(s => ({
    words: [row, ...s.words.filter(w => w.id !== row.id && !sameWord(w, previous))],
  }));
  const hideWord = (target: WordIdentity) => set(s => ({ words: s.words.filter(row => !sameWord(target, row)) }));
  const liveWord = (word: WordIdentity) => get().words.find(candidate => sameWord(word, candidate));
  // A read started during an optimistic write protects the local row. Reconcile
  // conflicts only after the last competing write has released that protection.
  const refreshAfterWrites = new Set<string>();
  function finishMutation(text: string, changed = true) {
    mutation(text, -1);
    if (changed) invalidate();
    if (!mutations.get(text)?.pending && refreshAfterWrites.delete(text)) void get().refresh();
  }
  function retireStaleWord(target: WordIdentity, generation: number, error: unknown) {
    if (generation !== ownerGeneration || !isWordReviewStale(error)) return false;
    refreshAfterWrites.add(target.text);
    hideWord(target);
    return true;
  }
  function enqueueReview<T>(target: WordIdentity, scope: ReviewScope, action: () => Promise<T>): Promise<T> {
    mutation(target.text, 1);
    return enqueue(target.id, scope.generation, async () => {
      assertReviewScope(scope);
      return action();
    }).finally(() => {
      if (scope.generation === ownerGeneration) finishMutation(target.text, false);
    });
  }
  async function settleReviewIntents(intents: ReviewIntent[], scope: ReviewScope, requireCachedWord: boolean,
    recoverySignal?: AbortSignal) {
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
        row = await reviewWord(id, remembered, recoverySignal, key, created_at, activity, intent.recall);
        assertReviewScope(scope);
        if (!sameWord(intent, row)) throw wordChanged();
      } catch (error) {
        // A learning confirmation can expire while a later review of the
        // same word remains valid. Only retire the rejected operation.
        if (scopeIsCurrent(scope) && !recoverySignal?.aborted && isWordReviewStale(error)) {
          removeReviewIntents(scope.owner, item => item.key === key);
          if (requireCachedWord) retireStaleWord(intent, scope.generation, error);
          else invalidate();
        }
        throw error;
      }
      // Another tab may have already advanced the schedule. Confirm the exact
      // receipt, but don't replace the cache from an out-of-date response.
      const acknowledgedHere = removeReviewIntents(scope.owner, item => item.key === key);
      invalidate();
      set(s => {
        const confirmedReviewReceipts = new Map(s.confirmedReviewReceipts).set(key, { intent, scope });
        if (confirmedReviewReceipts.size > recentReviewReceiptLimit) {
          const oldest = confirmedReviewReceipts.keys().next().value;
          if (oldest !== undefined) confirmedReviewReceipts.delete(oldest);
        }
        return { confirmedReviewReceipts, ...(acknowledgedHere ? { words: mergeSchedule(s.words, row) } : {}) };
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
    // A deletion can hide an optimistic toggle. Keep its confirmation even
    // after the earlier writes finish and leave the per-word queue.
    const pendingMastery = mastery.get(intent.row.id);
    mutation(text, 1);
    try {
      while (generation === ownerGeneration) {
        if (intent.desired && intent.row.id < 0) {
          const temporary = intent.row;
          const real = await postWord({ ...intent.payload, text });
          if (generation !== ownerGeneration)
            return;
          intent.row = real;
          if (intent.desired)
            putWord(real, temporary);
        }
        else if (!intent.desired && intent.row.id > 0) {
          const scope = reviewScope();
          await enqueue(intent.row.id, generation, () => deleteWord(intent.row));
          if (generation !== ownerGeneration)
            return;
          if (scope && scopeIsCurrent(scope)) removeReviewIntents(scope.owner, item => sameWord(intent.row, item));
          if (sameWord(intent.row, mastery.get(intent.row.id)?.confirmed)) mastery.delete(intent.row.id);
          const removed = intent.row;
          intent.row = { ...removed, id: tempSeq-- };
          if (intent.desired)
            putWord(intent.row, removed);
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
      if (intent.row.id > 0 && retireStaleWord(intent.row, generation, error)) return;
      // Roll back only the failed operation's still-current intent.
      if (intent.row.id < 0 && intent.desired)
        hideWord(intent.row);
      else if (intent.row.id > 0 && !intent.desired)
        putWord(pendingMastery && sameWord(intent.row, pendingMastery.confirmed)
          ? withSchedule(intent.row, pendingMastery.confirmed) : intent.row);
      if (intent.onFailure) intent.onFailure(error);
      else set({ error: true });
    }
    finally {
      if (generation === ownerGeneration) {
        intent.running = false;
        if (collections.get(text) === intent) collections.delete(text);
        finishMutation(text);
      }
    }
  }
  function applyTopicChanges(updated: Word[] | { changed: number }) {
    invalidate();
    if (!Array.isArray(updated)) return updated.changed;
    const changed = new Map(updated.map(word => [word.id, word]));
    for (const word of updated) mutation(word.text, 0);
    set(s => ({ words: s.words.map(word => {
      const row = changed.get(word.id);
      return row && sameWord(word, row) ? { ...word, topic: row.topic } : word;
    }) }));
    return updated.length;
  }
  return {
    words: [], library: null, libraryDirty: false, topics: [], topicsError: false, defining: new Set(), retestStorageLimited: false,
    confirmedReviewReceipts: new Map(), fetchedOnce: false, refreshing: false, error: false,
    flushGuestReviews: async (guestId, generation, signal) => {
      const scope = reviewScope();
      if (scope?.owner !== "guest:" + guestId || scope.auth !== generation) return;
      // Registration can start immediately after reload, with no library page
      // in memory. The server checks both owner and the original creation time.
      for (const intent of readReviewIntents(scope.owner)) {
        signal?.throwIfAborted();
        assertReviewScope(scope);
        try {
          await enqueueReview(intent, scope, () => settleReviewIntents([intent], scope, false, signal));
        } catch (error) {
          if (!isWordReviewStale(error)) throw error;
        }
      }
    },
    ensureLoaded: (revalidate = false) => {
      if ((revalidate || get().libraryDirty || !get().fetchedOnce) && !get().refreshing)
        void get().refresh();
      else if (!get().refreshing) resumeReviews();
    },
    lookup: async (texts, insensitive = false, signal) => {
      const check = readGuard(signal), started = revision;
      const values = [...new Set(texts.filter(Boolean))];
      const wanted = new Set(insensitive ? values.map(t => t.toLowerCase()) : values);
      const matches = (w: Word) => wanted.has(insensitive ? w.text.toLowerCase() : w.text);
      const rows: Word[] = [];
      try {
        for (let i = 0; i < values.length; i += 64) {
          check();
          rows.push(...await lookupWords({ texts: values.slice(i, i + 64), insensitive }, signal));
        }
      } catch (error) {
        check();
        // Only older servers missing the route may return a complete array.
        // Never turn a transient lookup error into a false "not saved".
        if (get().library || !error || typeof error !== "object" || !("status" in error) ||
            (error.status !== 404 && error.status !== 405)) throw error;
        const fallback = legacyRead ??= get().refresh();
        try { await fallback; }
        finally { if (legacyRead === fallback) legacyRead = undefined; }
        check();
        if (!get().fetchedOnce || get().library || get().error) throw error;
        return get().words.filter(matches);
      }
      check();
      if (signal) {
        activeLookups.add(matches);
        signal.addEventListener("abort", () => {
          if (!activeLookups.delete(matches) || (get().fetchedOnce && !get().library)) return;
          const keep = retained();
          const words = get().words.filter(w => !matches(w) || keep(w));
          if (words.length !== get().words.length) set({ words });
        }, { once: true });
      }
      mergeRead([...new Map(rows.map(w => [w.id, w])).values()], started, matches);
      return get().words.filter(matches);
    },
    study: async (query, signal) => {
      const check = readGuard(signal), started = revision;
      const page = await getStudyWords(query, signal);
      check();
      const previous = studyIds;
      studyIds = new Set(page.items.map(w => w.id));
      const keep = retained();
      mergeRead(page.items, started, w => previous.has(w.id) && !keep(w));
      return { ...page, items: page.items.flatMap(word => liveWord(word) ?? []) };
    },
    refresh: async (signal, query = get().pageQuery) => {
      const scope = reviewScope(), generation = ownerGeneration, started = revision, request = ++refreshRevision;
      const check = readGuard(signal);
      set({ refreshing: true, error: false, libraryDirty: false, pageQuery: query });
      try {
        const result = await getWords(signal, query);
        check();
        if (request !== refreshRevision) return;
        const library = Array.isArray(result) ? null : result;
        const rows = Array.isArray(result) ? result : [...result.items];
        const checked = new Set(rows.map(w => w.id));
        if (library) {
          // Never treat the absence of a receipt target from a page as a
          // deletion. Check the exact id and incarnation before replaying.
          const pending = scope ? readReviewIntents(scope.owner).map(i => i.id) : [];
          const missing = [...new Set([...pending, ...studyBookmarkIds()])].filter(id => !checked.has(id));
          for (let i = 0; i < missing.length; i += 64) {
            const ids = missing.slice(i, i + 64);
            rows.push(...await lookupWords({ ids }, signal));
            check();
            if (request !== refreshRevision) return;
            ids.forEach(id => checked.add(id));
          }
        }
        set(s => {
          const protectedTexts = new Set([...mutations].filter(([, m]) => m.pending > 0 || m.revision > started).map(([text]) => text));
          const local = s.words.filter(w => protectedTexts.has(w.text) ||
            (library && !checked.has(w.id) && [...activeLookups].some(matches => matches(w))));
          const protectedIds = new Set(local.map(w => w.id));
          const words = [...local, ...rows.filter(w => !protectedTexts.has(w.text) && !protectedIds.has(w.id))];
          // An authoritative row can replace an old SQLite id. Retire only
          // missing incarnations, never pending receipts for the live row.
          if (scope) removeReviewIntents(scope.owner, item =>
            (!library || checked.has(item.id)) && !protectedTexts.has(item.text) && !words.some(word => sameWord(item, word)));
          for (const [id, status] of mastery) {
            if (!status.pending && !protectedTexts.has(status.confirmed.text)) mastery.delete(id);
          }
          return { words, library, loadedQuery: query, fetchedOnce: true, refreshing: false };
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
        putWord(existing.row);
        return existing.request;
      }
      const row: Word = { id: tempSeq--, text, meaning: payload.meaning ?? "", example: payload.example ?? "", scenario_id: payload.scenario_id ?? "",
        source: payload.source, topic: payload.topic, kind: payload.kind ?? "word", mastered: false, created_at: new Date().toISOString() };
      const intent: CollectionIntent = { desired: true, row, payload, running: false, onFailure };
      collections.set(text, intent);
      putWord(row);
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
        if (generation !== ownerGeneration) return;
        if (!sameWord(target, updated)) throw wordChanged();
        set(s => ({ words: s.words.map(row => sameWord(target, row) ? {
          ...row,
          meaning: target.meaning || edited.has("meaning") ? row.meaning : row.meaning || updated.meaning,
          example: target.example || edited.has("example") ? row.example : row.example || updated.example,
        } : row) }));
      } catch (error) {
        retireStaleWord(target, generation, error);
        throw error;
      } finally {
        if (generation === ownerGeneration) {
          definitionEdits.delete(target.id);
          finishMutation(target.text);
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
            ...(changes.meaning !== undefined && target.meaning !== updated.meaning ? { review_translation: null } : {}),
            ...(changes.example !== undefined ? { example: updated.example } : {}),
          };
          set(s => ({ words: s.words.map(row => sameWord(target, row) ? { ...row, ...saved } : row) }));
        });
      } catch (error) {
        retireStaleWord(target, generation, error);
        throw error;
      } finally {
        if (generation === ownerGeneration) finishMutation(target.text);
      }
    },
    remove: word => {
      const row = liveWord(word);
      if (!row)
        return;
      hideWord(row);
      const existing = collections.get(row.text);
      if (existing && sameWord(row, existing.row)) {
        existing.desired = false;
        mutation(row.text, 0);
        return;
      }
      const { text, meaning, example, kind, scenario_id, source, topic } = row;
      const intent: CollectionIntent = { desired: false, row, payload: { text, meaning, example, kind, scenario_id, source, topic }, running: false };
      collections.set(row.text, intent);
      intent.request = syncCollection(row.text, intent, ownerGeneration);
    },
    toggleMaster: word => {
      const { id } = word;
      const scope = reviewScope(), target = liveWord(word);
      if (!scope || !target || id < 0)
        return;
      // Snapshot at click time. A rating chosen while this toggle is queued
      // must run after it, even if an earlier review needs another attempt.
      const earlier = readReviewIntents(scope.owner).filter(intent => sameWord(target, intent));
      const previous = mastery.get(id);
      const status = previous && sameWord(target, previous.confirmed) ? previous : { confirmed: target, revision: 0, pending: 0 };
      mastery.set(id, status);
      status.pending++;
      const current = ++status.revision, mastered = !target.mastered;
      mutation(target.text, 1);
      set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered } : w) }));
      void enqueue(id, scope.generation, async () => {
        if (earlier.length) await settleReviewIntents(earlier, scope, true);
        assertReviewScope(scope);
        if (!liveWord(target)) throw new DOMException("Word changed", "AbortError");
        return patchWord(target, mastered);
      }).then(row => {
        if (!scopeIsCurrent(scope) || mastery.get(id) !== status)
          return;
        if (!sameWord(target, row)) throw wordChanged();
        status.confirmed = row;
        if (current === status.revision && liveWord(target))
          set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered: row.mastered } : w) }));
      }).catch(error => {
        if (!scopeIsCurrent(scope) || mastery.get(id) !== status || !liveWord(target)) return;
        if (retireStaleWord(target, scope.generation, error)) return;
        if (current === status.revision)
          set(s => ({ words: s.words.map(w => w.id === id ? { ...w, mastered: status.confirmed.mastered } : w) }));
      }).finally(() => {
        if (scope.generation === ownerGeneration) {
          finishMutation(target.text);
          status.pending--;
          // Idle writes no longer own a rollback baseline. The next toggle
          // starts from whichever row the user can currently see.
          if (!status.pending && mastery.get(id) === status) mastery.delete(id);
        }
      });
    },
    setTopic: async (word, topic) => {
      const target = liveWord(word);
      if (!target) throw wordChanged();
      if (target.id < 0) throw new Error("请先保存表达。");
      const generation = ownerGeneration;
      mutation(target.text, 1);
      try {
        await enqueueTopic(generation, async () => {
          if (!liveWord(target)) throw new DOMException("Word changed", "AbortError");
          const row = await patchWordTopic(target, topic);
          if (!sameWord(target, row)) throw wordChanged();
          if (generation === ownerGeneration) set(s => ({ words: s.words.map(w => sameWord(target, w) ? { ...w, topic: row.topic } : w) }));
        });
      } catch (error) {
        retireStaleWord(target, generation, error);
        throw error;
      } finally {
        if (generation === ownerGeneration) finishMutation(target.text);
      }
    },
    editTopic: (source, target) => {
      const generation = ownerGeneration;
      return enqueueTopic(generation, async () => {
        const updated = await patchWordTopicGroup(source, target);
        if (generation !== ownerGeneration) throw new DOMException("Owner changed", "AbortError");
        const count = applyTopicChanges(updated);
        await Promise.all([get().refreshTopics(), ...(!get().library && !count ? [get().refresh()] : [])]);
        return count;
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
        const count = applyTopicChanges(updated);
        void get().refreshTopics();
        if (!get().library && !count) await get().refresh();
        return count;
      });
    },
    review: async (word, remembered, intentId, activity, recall) => {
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
      if (prior && (!sameWord(word, prior) || prior.remembered !== remembered || prior.activity !== activity || prior.recall !== recall))
        throw new Error("这次保存的复习记录与先前不同。");
      if (acknowledged) return;
      if (!existing) {
        const { id, created_at, text } = word;
        const order = Math.max(Date.now(), (intents.at(-1)?.order ?? 0) + 1);
        writeReviewIntent(scope.owner, { id, created_at, text, remembered, key: intentId, order, activity, recall });
      }
      await replayReviews(word, scope, intentId);
    },
    rateRetest: async (word, roundId, position, rating, feedback, learningSnapshot) => {
      const scope = requireRetestScope();
      const key = receipts.retestStorageKey(scope.owner, word, roundId, position, rating === "reinforced" ? "reinforcement" : "assessment");
      const requestKey = JSON.stringify([key, scope.generation, scope.auth]);
      const pending = inFlightRetests.get(requestKey);
      if (pending) return pending;
      const receipt = receipts.begin(scope.owner, key, word, roundId, position, rating, feedback, learningSnapshot);
      const { progress } = receipt;
      const action = progress.rating;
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
            receipt.reject(staleSnapshot);
            if (get().fetchedOnce || liveWord(word)) refreshAfterWrites.add(word.text);
          }
          throw error;
        }
        assertReviewScope(scope);
        const updated = result.updated_word;
        invalidate();
        if (result.confirmed_rating === action && updated && sameWord(word, updated) && liveWord(word)) {
          set(s => ({ words: mergeSchedule(s.words, updated) }));
        } else if (!get().library && (get().fetchedOnce || liveWord(word))) {
          // Older servers omit the rated card. Revalidate after all writes, even
          // if the user left the retest via navigation before this response.
          refreshAfterWrites.add(word.text);
        }
        receipt.confirm(result);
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
      refreshAfterWrites.clear();
      studyIds.clear();
      legacyRead = undefined;
      activeLookups.clear();
      queues.clear();
      topicWrites = Promise.resolve();
      mastery.clear();
      set({ words: [], library: null, pageQuery: undefined, loadedQuery: undefined, libraryDirty: false,
        topics: [], topicsError: false, defining: new Set(), confirmedReviewReceipts: new Map(),
        fetchedOnce: false, refreshing: false, error: false, retestStorageLimited: false });
    },
  };
});
