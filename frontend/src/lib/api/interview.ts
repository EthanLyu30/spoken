import { request } from "../httpClient";

export interface InterviewResult {
  question: string;
  answer: string;
  score: number;
  level: string;
  feedback: string;
  sample_answer: string;
  sample_source?: "video_reference" | "ai_generated";
  sample_source_url?: string | null;
  sample_word_count?: number;
  sample_estimated_seconds?: number;
  reference_notes?: string | null;
  reference_answers?: string[];
}

export interface InterviewScore {
  overall: number;
  results: InterviewResult[];
  score_max?: 5 | 6;
  scoring_version?: string;
  scoring_basis?: "transcript";
}

export type InterviewCollection = "inspire" | "ets";
export type InterviewSource = InterviewCollection | "all";
export interface InterviewSetSummary {
  id: string;
  collection: InterviewCollection;
  episode: number | null;
  topic: string;
  topic_en: string;
  intro: string;
  question_count: number;
  source_title: string;
  source_url: string;
  source_kind: string;
  reviewed_at: string;
}
export interface InterviewDeck extends Omit<InterviewSetSummary, "id" | "question_count"> {
  set_id: string;
  questions: string[];
  hints: string[];
}
const INTERVIEW_SETS_TTL_MS = 5 * 60_000;
let interviewSetsCache: { at: number; sets: InterviewSetSummary[] } | null = null;
export function getInterviewSets(signal?: AbortSignal): Promise<InterviewSetSummary[]> {
  if (interviewSetsCache && Date.now() - interviewSetsCache.at < INTERVIEW_SETS_TTL_MS) {
    return Promise.resolve(interviewSetsCache.sets);
  }
  return request<{ sets: InterviewSetSummary[] }>("/api/interview/sets", { signal }).then(r => {
    interviewSetsCache = { at: Date.now(), sets: r.sets };
    return r.sets;
  });
}
export function getInterviewSet(
  setId?: string,
  signal?: AbortSignal,
  source: InterviewSource = "inspire",
): Promise<InterviewDeck> {
  const params = new URLSearchParams({ n: "4", ai: "false", source });
  if (setId) params.set("set_id", setId);
  return request<InterviewDeck>("/api/interview/questions?" + params.toString(), { signal, cache: setId ? "default" : "no-store" });
}

/** Take an Interview questions for the timed four-question drill. */
export function getInterviewQuestions(n = 4, signal?: AbortSignal): Promise<string[]> {
  return request<{ questions: string[] }>(`/api/interview/questions?n=${n}`, { signal, cache: "no-store" }).then(
    (r) => r.questions,
  );
}

/** Evaluate transcript language and organization; return practice feedback and samples. */
export function scoreInterview(
  items: { question: string; answer: string }[],
  signal?: AbortSignal,
  setId?: string,
): Promise<InterviewScore> {
  return request<InterviewScore>("/api/interview/score", {
    method: "POST",
    body: JSON.stringify({ items, set_id: setId }),
    signal,
  });
}
