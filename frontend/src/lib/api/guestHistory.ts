import { ApiError, BASE_URL, wordLearningHeader } from "../httpCommon";
import { withTimeout } from "../requestTimeout";
import { WORD_PAGE_SIZE, type Word, type WordPage, type WordCursor } from "./words";
import type { SessionSummary } from "./sessions";
import type { PracticeRecord } from "./progress";

async function guestRead<T>(guestId: string, signal: AbortSignal, path: string): Promise<T> {
  const response = await fetch(BASE_URL + path, {
    headers: { "X-Client-Id": guestId, ...wordLearningHeader(path) },
    credentials: "omit",
    cache: "no-store",
    signal: withTimeout(signal, 12_000),
  });
  if (!response.ok) throw new ApiError("无法读取游客记录", response.status);
  return response.json() as Promise<T>;
}

export async function getGuestWords(guestId: string, signal: AbortSignal, after?: WordCursor) {
  const params = new URLSearchParams({ limit: String(WORD_PAGE_SIZE) });
  if (after?.stamp) {
    params.set("before_time", after.stamp);
    params.set("before_id", String(after.id));
  }
  const page = await guestRead<WordPage | Word[]>(guestId, signal, `/api/words?${params}`);
  return Array.isArray(page) ? { words: page, nextWords: null } : { words: page.items, nextWords: page.after };
}

/** Explicit guest read, independent of the account store and its progress cache. */
export async function readGuestHistory(guestId: string, signal: AbortSignal) {
  const [sessions, practice, bag] = await Promise.all([
    guestRead<SessionSummary[]>(guestId, signal, "/api/sessions"),
    guestRead<PracticeRecord[]>(guestId, signal, "/api/practice?limit=100"),
    getGuestWords(guestId, signal),
  ]);
  return { sessions, practice, ...bag };
}
