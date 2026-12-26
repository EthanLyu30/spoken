import { readMetadata, request } from "../httpClient";
import { recordCreationQuery } from "../practiceRecordStatus";
import { submitGuestReceipt, type GuestRetry } from "./guestReceipt";
import type { SessionSummary, SkillScore } from "./sessions";
import type { CorrectionCategory } from "../apiContract";

export interface PracticeRecord {
  id: number;
  kind: string;
  score: number;
  score_max?: number;
  title: string;
  created_at: string;
}

export interface PracticeDetail extends PracticeRecord { detail: string; }
export function getPracticeDetail(id: number, signal?: AbortSignal, createdAt?: string): Promise<PracticeDetail> {
  return request<PracticeDetail>(`/api/practice/${id}${recordCreationQuery(createdAt)}`, { signal });
}

export interface Stats {
  earned_badges?: string[];
  timezone?: string;
  local_date?: string;
  streak_days: number;
  today_count: number;
  today_goal: number;
  level: number;
  xp: number;
  xp_to_next: number;
  total_sessions: number;
  total_practice: number;
  words_count: number;
}

/** Save one practice result (pronunciation score / timed-Q&A result). */
export function savePractice(
  kind: string,
  score: number,
  title = "",
  detail = "",
  signal?: AbortSignal,
  clientRequestId?: string,
  guest?: GuestRetry,
): Promise<PracticeRecord> {
  const body = JSON.stringify({ kind, score, title, detail, client_request_id: clientRequestId });
  return guest ? submitGuestReceipt(guest, "/api/practice", body) : request("/api/practice", { method: "POST", body, signal });
}

export function getPractice(kind?: string, limit = 100, signal?: AbortSignal, force = false): Promise<PracticeRecord[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (kind) q.set("kind", kind);
  return readMetadata<PracticeRecord[]>(`/api/practice?${q.toString()}`, signal, force);
}

/** Real activity stats: streak, level/XP, today vs goal, totals. */
export function getStats(signal?: AbortSignal, force = false): Promise<Stats> {
  return readMetadata<Stats>("/api/stats", signal, force);
}

export interface SkillInsight {
  key: string;
  label_zh: string;
  label_en: string;
  avg: number; // mean score over recent sessions, 0-100
  delta: number; // later-half avg minus earlier-half avg (>0 improving)
  samples: number;
}

export interface Insights {
  available: boolean;
  sessions: number;
  overall_delta: number;
  weakest: SkillInsight | null;
  strongest: SkillInsight | null;
  skills: SkillInsight[]; // weakest first
}

/** Cross-session ability analysis: weakest dimension to focus on + per-skill trend. */
export function getInsights(signal?: AbortSignal, force = false): Promise<Insights> {
  return readMetadata<Insights>("/api/stats/insights", signal, force);
}

export interface ProgressSessions {
  sessions: SessionSummary[];
  insights: Insights;
  latest: { id: number; scores: SkillScore[] } | null;
  correction_focus?: { category: CorrectionCategory; sessions: number; turns: number; scenario_id: string }[];
}

export function getProgressSessions(signal?: AbortSignal, force = false): Promise<ProgressSessions> {
  return readMetadata<ProgressSessions>("/api/progress/sessions", signal, force);
}

export interface DailyPlan { learn: number; due: number; scene: string | null; focus: string | null }
interface Recall { first: number; attempts: number }
export interface StudyResults extends Recall {
  second: number; guided: number; retention_7: Recall; retention_30: Recall;
  sessions: number; categories: number; recurring: number; used: number; expressions: number;
}
export function getDailyPlan(signal?: AbortSignal, force = false) {
  return readMetadata<DailyPlan>("/api/progress/study", signal, force, 8_000);
}
export function getStudyResults(signal?: AbortSignal, force = false) {
  return readMetadata<StudyResults>("/api/progress/outcomes", signal, force, 8_000);
}
