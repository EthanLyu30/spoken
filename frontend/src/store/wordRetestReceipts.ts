import type { Word, WordRetestLearningSnapshot, WordRetestRating, WordRetestRound } from "../lib/api";
import { createResilientStorage } from "../lib/resilientStorage";
import { isWordRecall, type WordIdentity } from "../lib/wordReview";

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

function isRetestRating(value: unknown): value is WordRetestRating {
  return value === "familiar" || value === "uncertain" || value === "forgot" || value === "unavailable" || value === "reinforced";
}

function isLearningSnapshot(value: unknown): value is WordRetestLearningSnapshot {
  return !!value && typeof value === "object" && "learning" in value && typeof value.learning === "boolean"
    && (!("recall" in value) || isWordRecall(value.recall))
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

// Scope guards stay with the word store so an in-flight read cannot replay or
// discard the receipts of a different guest or signed-in account.
export function createRetestReceipts<Scope extends { owner: string }>(
  requireRetestScope: () => Scope, assertReviewScope: (scope: Scope) => void, onFallback: () => void,
) {
  const storage = createResilientStorage(onFallback);

  function clearRetestProgress(key: string, expected: string) {
    if (storage.getItem(key) === expected) storage.removeItem(key);
  }

  function readRetestCorrectionEntries(owner: string) {
    const prefix = correctionPrefix(owner);
    const receipts: { key: string; raw: string; roundId: string; correction?: RetestCorrection }[] = [];
    for (const [key, raw] of storage.entries(prefix)) {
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

  function captureRetestCorrection() {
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

  function acknowledgeRetestCorrection({ roundId, position, word, rating }: RetestCorrectionTarget) {
    const scope = requireRetestScope();
    const identity = { roundId, position, word: { id: word.id, created_at: word.created_at }, rating };
    // Drop the feedback text while guarding against an older tab replaying this card.
    storage.setItem(correctionKey(scope.owner, identity), JSON.stringify({ ...identity, acknowledged: true }));
  }

  function isRetestCorrectionAcknowledged(target: RetestCorrectionTarget): boolean {
    const scope = requireRetestScope();
    try {
      const receipt = storage.getItem(correctionKey(scope.owner, target));
      return receipt !== null && JSON.parse(receipt)?.acknowledged === true;
    } catch { return false; }
  }

  function captureRetestProgress() {
    const scope = requireRetestScope();
    const prefix = retestStoragePrefix(scope.owner);
    const before = storage.entries(prefix);
    return (round: WordRetestRound | null): RetestProgress | undefined => {
      assertReviewScope(scope);
      const item = round?.next_item;
      const current = round && item ? retestStorageKey(scope.owner, item.word, round.id, item.position, item.phase ?? "assessment") : null;
      // Only discard receipts that were already present before the authoritative read.
      for (const [key, value] of before) if (key !== current) clearRetestProgress(key, value);
      // An in-flight save can clear its receipt after the GET took its snapshot.
      return current ? readRetestProgress(storage.getItem(current) ?? before.get(current)) : undefined;
    };
  }

  function writeRetestProgress<Progress extends RetestProgress>(key: string, progress: Progress) {
    const raw = storage.getItem(key);
    const existing = readRetestProgress(raw);
    if (raw && existing && existing.rating !== "second_attempt") return { progress: existing, raw };
    const next = progress.learningSnapshot ? JSON.stringify(progress) : progress.rating;
    if (raw !== next) storage.setItem(key, next);
    return { progress, raw: next };
  }

  function saveRetestFirstMiss(word: Word, roundId: string, position: number) {
    const scope = requireRetestScope();
    writeRetestProgress(retestStorageKey(scope.owner, word, roundId, position, "assessment"), { rating: "second_attempt" });
  }

  function begin(owner: string, key: string, word: WordIdentity, roundId: string, position: number, rating: WordRetestRating,
    feedback?: RetestFeedback, learningSnapshot?: WordRetestLearningSnapshot) {
    const { progress, raw } = writeRetestProgress(key, { rating, learningSnapshot });
    const action = progress.rating;
    const correction: RetestCorrection | undefined = action === "forgot" || (action === "reinforced" && feedback) ? {
      roundId, position, word: { id: word.id, created_at: word.created_at, text: word.text }, confirmed: false,
      ...(action === "reinforced" ? { rating: action, feedback } : {}),
      ...(progress.learningSnapshot ? { learningSnapshot: progress.learningSnapshot } : {}),
    } : undefined;
    const receipt = correction ? correctionKey(owner, correction) : null;
    const pendingCorrection = correction ? JSON.stringify(correction) : "";
    if (receipt && !storage.getItem(receipt)) storage.setItem(receipt, pendingCorrection);

    return {
      progress,
      reject(staleSnapshot: boolean) {
        if (receipt) clearRetestProgress(receipt, pendingCorrection);
        if (receipt || staleSnapshot) clearRetestProgress(key, raw);
      },
      confirm(result: WordRetestRound) {
        if (receipt && correction && result.confirmed_rating === action) {
          // A different tab may already have acknowledged this correction.
          if (storage.getItem(receipt) === pendingCorrection)
            storage.setItem(receipt, JSON.stringify({ ...correction, confirmed: true }));
        } else if (receipt) clearRetestProgress(receipt, pendingCorrection);
        clearRetestProgress(key, raw);
      },
    };
  }

  return { begin, retestStorageKey, captureRetestCorrection, captureRetestProgress, acknowledgeRetestCorrection,
    isRetestCorrectionAcknowledged, saveRetestFirstMiss };
}
