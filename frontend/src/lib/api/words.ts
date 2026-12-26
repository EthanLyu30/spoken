import { request } from "../httpClient";
import { submitGuestReceipt, type GuestRetry } from "./guestReceipt";
import { recordCreationQuery } from "../practiceRecordStatus";
import type { CustomScene } from "./conversation";
import type { WordRecall, WordRetestRating, WordReviewActivity } from "../apiContract";

export interface WordSource {
  key: string;
  title?: string;
  previous_partner_message?: string;
}

export interface WordCollectionOrigin {
  scenario_id?: string;
  source?: WordSource | null;
  custom_scene?: CustomScene;
  previous_partner_message?: string;
}

export interface WordCreate extends WordCollectionOrigin {
  text: string;
  topic?: string | null;
  meaning?: string;
  example?: string;
  kind?: string;
  defer_definition?: boolean;
  require_topic?: boolean;
}

export interface Word {
  id: number;
  text: string;
  meaning: string;
  review_translation?: string | null;
  example: string;
  scenario_id: string;
  source?: WordSource | null;
  topic?: string | null;
  familiarity?: "familiar" | "uncertain" | "forgot" | null;
  learning_pending?: boolean;
  kind: string; // "word" | "sentence"
  mastered: boolean;
  created_at: string;
  box?: number; // spaced-repetition Leitner box
  due_at?: string | null;
  last_reviewed?: string | null;
}

export type WordCursor = { stamp: string | null; id: number };
export type WordFilters = {
  topic?: string; kind?: "all" | "word" | "sentence"; familiarity?: string;
  query?: string; mode?: "translate" | "cloze" | "flip";
};
export type WordPageQuery = WordFilters & {
  after?: WordCursor; before?: WordCursor; locate?: number;
};
export type WordPage = {
  items: Word[]; total: number; filtered: number; word_count: number; offset: number;
  after: WordCursor | null; before: WordCursor | null;
  topics: { name: string; count: number; inferred: boolean }[];
  scene_id: string | null;
  learn: number; due: number; early: number; next_due_at: string | null;
  mode: "translate" | "cloze" | "flip"; recall_count: number;
};
export type StudyQuery = WordFilters & {
  activity: "learn" | "due" | "early"; size: number; after?: WordCursor; as_of?: string;
};
export type StudyPage = { items: Word[]; after: WordCursor | null; as_of: string; next_count: number };
export const WORD_PAGE_SIZE = 30;

// The original GET remains available for older clients. New readers never
// concatenate pages. Keep free text and word selections out of access logs.
export function getWords(signal?: AbortSignal, query?: WordPageQuery): Promise<WordPage | Word[]> {
  if (!query) return request(`/api/words?limit=${WORD_PAGE_SIZE}`, { signal, cache: "no-store" });
  return request("/api/words/query", {
    method: "POST", body: JSON.stringify({ ...query, limit: WORD_PAGE_SIZE }), signal, cache: "no-store",
  });
}

export function getStudyWords(query: StudyQuery, signal?: AbortSignal): Promise<StudyPage> {
  return request("/api/words/study", { method: "POST", body: JSON.stringify(query), signal, cache: "no-store" });
}

export function lookupWords(body: { texts?: string[]; ids?: number[]; insensitive?: boolean }, signal?: AbortSignal): Promise<Word[]> {
  return request("/api/words/lookup", { method: "POST", body: JSON.stringify(body), signal, cache: "no-store" });
}

export function postWord(payload: WordCreate, signal?: AbortSignal): Promise<Word> {
  return request<Word>("/api/words", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  });
}

export function fillWordDefinition(word: Pick<Word, "id" | "created_at">): Promise<Word> {
  return request(`/api/words/${word.id}/definition`, {
    method: "POST", body: JSON.stringify({ created_at: word.created_at }),
  }, 15_000);
}

/** Previously rated expressions whose spaced-repetition review is due. */
export function getDueWords(kind?: string, signal?: AbortSignal): Promise<Word[]> {
  const q = kind ? `?kind=${kind}` : "";
  return request<Word[]>(`/api/words/due${q}`, { signal });
}

export type ReviewChoice = boolean | "uncertain";
export type WordRetestLearningSnapshot = { learning: boolean; last_reviewed: string | null; recall?: WordRecall };

export interface WordRetestRound {
  id: string;
  words: number;
  sentences: number;
  familiar: number;
  uncertain: number;
  forgot: number;
  skipped: number;
  reinforcement_remaining?: number;
  reinforcement_deferred?: number;
  learning_pending_count?: number;
  confirmed_rating?: WordRetestRating | null;
  updated_word?: Word | null;
  next_item: { position: number; word: Word; phase?: "assessment" | "reinforcement" } | null;
}

export interface WordRetestState {
  words: number;
  sentences: number;
  unadded_scene: number;
  round: WordRetestRound | null;
}

export function getWordRetest(signal?: AbortSignal): Promise<WordRetestState> {
  return request("/api/words/retest?spaced=true", { signal, cache: "no-store" });
}

export function startWordRetest(includeScene: boolean, replaceId?: string): Promise<WordRetestRound> {
  return request("/api/words/retest", {
    method: "POST", body: JSON.stringify({ include_scene: includeScene, replace_id: replaceId, spaced: true }),
  });
}

export function rateWordRetest(id: string, position: number, rating: WordRetestRating,
  learningSnapshot?: WordRetestLearningSnapshot): Promise<WordRetestRound> {
  const assessmentSnapshot = rating === "unavailable" || rating === "reinforced" ? undefined : learningSnapshot;
  return request(`/api/words/retest/${encodeURIComponent(id)}/items/${position}`, {
    method: "PATCH", body: JSON.stringify({ rating, spaced: true, recall: assessmentSnapshot?.recall,
      learning_snapshot: assessmentSnapshot && { learning: assessmentSnapshot.learning, last_reviewed: assessmentSnapshot.last_reviewed },
      followup: rating === "forgot" ? true : undefined }),
  });
}

export function reviewWord(id: number, choice: ReviewChoice, signal?: AbortSignal, clientRequestId?: string,
  createdAt?: string, activity?: WordReviewActivity, recall?: WordRecall, guest?: GuestRetry): Promise<Word> {
  const path = `/api/words/${id}/review`;
  const body = JSON.stringify({ remembered: choice === true, client_request_id: clientRequestId, created_at: createdAt,
    activity, recall, ...(choice === "uncertain" ? { uncertain: true } : {}) });
  return guest ? submitGuestReceipt(guest, path, body) : request(path, { method: "POST", body, signal });
}

export function patchWord(word: Pick<Word, "id" | "created_at">, mastered: boolean, signal?: AbortSignal): Promise<Word> {
  return request<Word>(`/api/words/${word.id}`, {
    method: "PATCH",
    body: JSON.stringify({ mastered, created_at: word.created_at }),
    signal,
  });
}

export function patchWordTopic(word: Pick<Word, "id" | "created_at">, topic: string | null): Promise<Word> {
  return request<Word>(`/api/words/${word.id}`, { method: "PATCH", body: JSON.stringify({ topic, created_at: word.created_at }) });
}

export type WordDefinitionEdit = Partial<Pick<Word, "meaning" | "example">>;

export function patchWordDefinition(word: Pick<Word, "id" | "created_at">, changes: WordDefinitionEdit): Promise<Word> {
  return request<Word>(`/api/words/${word.id}`, {
    method: "PATCH", body: JSON.stringify({ ...changes, created_at: word.created_at }),
  });
}

export function patchWordTopicGroup(source: string, target: string | null): Promise<Word[] | { changed: number }> {
  return request("/api/words/topics", { method: "PATCH", body: JSON.stringify({ source, target, compact: true }) });
}

export function getWordTopics(signal?: AbortSignal): Promise<string[]> {
  return request("/api/words/topics", { signal, cache: "no-store" }, 12_000);
}

export function postWordTopic(name: string): Promise<string> {
  return request("/api/words/topics", { method: "POST", body: JSON.stringify({ name }) });
}

export function deleteWordTopic(source: string, target: string | null): Promise<Word[] | { changed: number }> {
  return request("/api/words/topics", { method: "DELETE", body: JSON.stringify({ source, target, compact: true }) });
}

export interface TranslationGrade {
  verdict: "equivalent" | "partial" | "different";
  feedback: string;
}

export function prepareWordTranslation(id: number, createdAt: string, signal: AbortSignal): Promise<{ translation: string | null }> {
  return request(`/api/words/${id}/translation-prompt`, {
    method: "POST", body: JSON.stringify({ created_at: createdAt }), signal,
  }, 15_000);
}

export function checkWordTranslation(id: number, answer: string, signal: AbortSignal, createdAt: string, expectedPrompt: string): Promise<TranslationGrade> {
  const prompt = Array.from(expectedPrompt.trim()).slice(0, 1200).join("");
  return request<TranslationGrade>(`/api/words/${id}/translation`, {
    method: "POST", body: JSON.stringify({ answer, created_at: createdAt, expected_prompt: prompt }), signal,
  }, 15_000);
}

export async function deleteWord(word: Pick<Word, "id" | "created_at">, signal?: AbortSignal): Promise<void> {
  await request<void>(`/api/words/${word.id}${recordCreationQuery(word.created_at)}`, { method: "DELETE", signal });
}
