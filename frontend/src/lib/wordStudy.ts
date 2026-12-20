import type { StudyQuery, Word } from "./api";
import { practiceDraftOwner, readDraft, removeDraft, writeDraft } from "./practiceDraft";
import { createPracticeId } from "./sessionSave";
import { awaitingLearning, dueTime } from "./wordLibrary";
import { familiarityOf, isLearningWord, type ReviewMode } from "./wordReview";

export const studyKinds = ["learn", "due", "early"] as const;
export type StudyKind = typeof studyKinds[number];
type CardRef = Pick<Word, "id" | "created_at" | "last_reviewed">;
type StudyDraft = { id: string; kind: StudyKind; mode: ReviewMode; cards: CardRef[]; secondTry: boolean };
export type StudyDeck = Omit<StudyDraft, "cards"> & {
  owner: string; words: Word[]; remaining: Word[];
  next?: { query: StudyQuery; count: number };
};
function bookmarkKey(owner: string, kind: StudyKind) {
  // Finish an existing single bookmark in place. Each other activity gets
  // its own key, so advancing one tab cannot overwrite another activity.
  const original = "spoken-word-study-v1:" + owner;
  return (readDraft(original) as StudyDraft | null)?.kind === kind
    ? original : `spoken-word-study-v1:${kind}:${owner}`;
}

export function batch(pool: Word[], size: number, mode: ReviewMode, kind: StudyKind, secondTry = false): StudyDeck {
  return { owner: practiceDraftOwner(), id: createPracticeId(), words: pool.slice(0, size), remaining: pool.slice(size),
    mode, kind, secondTry };
}

// Only the unfinished cards in this group belong in a bookmark. A submitted
// rating already has its own durable receipt and must not be asked for again.
export function saveStudyPosition(deck: StudyDeck, from = 0, secondTry = deck.secondTry, starting = false): boolean {
  if (!deck.owner || deck.owner !== practiceDraftOwner()) return false;
  const name = bookmarkKey(deck.owner, deck.kind);
  if (!starting && (readDraft(name) as StudyDraft | null)?.id !== deck.id) return true;
  if (from >= deck.words.length) {
    removeDraft(name);
    return true;
  }
  const cards = deck.words.slice(from).map(({ id, created_at, last_reviewed }) => ({ id, created_at, last_reviewed }));
  return writeDraft(name, { id: deck.id, mode: deck.mode, kind: deck.kind, cards, secondTry } satisfies StudyDraft);
}

export function remainingCards(cards: CardRef[], words: Word[], kind: StudyKind, now: number) {
  const current = new Map(words.map(word => [word.id, word]));
  const remaining: Word[] = [];
  for (const card of cards) {
    const row = current.get(card?.id);
    if (!row || row.id < 1 || row.created_at !== card.created_at || (row.last_reviewed ?? null) !== (card.last_reviewed ?? null)) continue;
    current.delete(card.id);
    if (kind === "learn" ? awaitingLearning(row) : !isLearningWord(row) && (kind === "due"
      ? !row.mastered && dueTime(row) <= now : familiarityOf(row) !== "forgot" || dueTime(row) <= now)) remaining.push(row);
  }
  return remaining;
}

function savedGroup(kind: StudyKind) {
  const owner = practiceDraftOwner();
  if (!owner) return null;
  const draft = readDraft(bookmarkKey(owner, kind)) as StudyDraft | null;
  if (!draft || draft.kind !== kind || typeof draft.id !== "string" || typeof draft.secondTry !== "boolean" ||
      (draft.mode !== "translate" && draft.mode !== "flip" && draft.mode !== "cloze") ||
      !Array.isArray(draft.cards) || !draft.cards.length || draft.cards.length > 20) return null;
  return draft;
}

export function studyBookmarkIds() {
  return studyKinds.flatMap(kind => savedGroup(kind)?.cards.map(card => card?.id) ?? [])
    .filter(id => Number.isSafeInteger(id) && id > 0 && id <= 2147483647);
}

export function readStudyPosition(words: Word[], now: number, kind: StudyKind) {
  const draft = savedGroup(kind);
  if (!draft) return null;
  const pool = remainingCards(draft.cards, words, draft.kind, now);
  if (!pool.length) return null;
  return { pool, kind: draft.kind, mode: draft.mode, secondTry: draft.secondTry && draft.cards[0]?.id === pool[0].id };
}

export function resumeBatch(words: Word[], kind: StudyKind) {
  const saved = readStudyPosition(words, Date.now(), kind);
  return saved && batch(saved.pool, saved.pool.length, saved.mode, saved.kind, saved.secondTry);
}
