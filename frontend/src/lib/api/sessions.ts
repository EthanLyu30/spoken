import { readMetadata, request } from "../httpClient";
import { recordCreationQuery } from "../practiceRecordStatus";
import type { ChatMessage, CustomScene } from "./conversation";
import type { CorrectionCategory } from "../apiContract";

export interface SkillScore {
  key: string;
  label_en: string;
  label_zh: string;
  score: number;
}

export interface Correction {
  original: string;
  suggestion: string;
  note: string;
  category?: CorrectionCategory | null;
  turn_index?: number | null;
  marked?: boolean;
  self_marked?: boolean;
}

export interface Phrase {
  text: string;
  note: string;
}

export interface FeedbackResponse {
  scenario_id: string;
  overall: number;
  summary: string;
  scores: SkillScore[];
  corrections: Correction[];
  phrases: Phrase[];
  tip: string;
}

/** Post-session feedback on a text conversation (scores, corrections, tips). */
export function postFeedback(
  scenarioId: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  custom?: CustomScene,
): Promise<FeedbackResponse> {
  const offset = Math.max(0, messages.length - 60);
  return request<FeedbackResponse>("/api/feedback", {
    method: "POST",
    body: JSON.stringify({ scenario_id: scenarioId, messages: messages.slice(offset), custom }),
    signal,
  }, 30_000).then((feedback) => offset === 0 ? feedback : {
    ...feedback,
    corrections: feedback.corrections.map((entry) => entry.turn_index == null ? entry : {
      ...entry, turn_index: entry.turn_index + offset,
    }),
  });
}

export interface SessionSummary {
  id: number;
  scenario_id: string;
  overall: number | null;
  created_at: string;
}

export interface SessionDetail extends SessionSummary {
  client_session_id?: string | null;
  custom?: CustomScene | null;
  summary: string;
  tip: string;
  scores: SkillScore[];
  messages: ChatMessage[];
  corrections?: Correction[];
}

export interface SaveSessionPayload {
  client_session_id?: string;
  scenario_id: string;
  messages: ChatMessage[];
  overall: number | null;
  summary: string;
  tip: string;
  scores: SkillScore[];
  corrections?: Correction[];
  custom?: CustomScene;
}

/** Persist a finished session (transcript + feedback) for history/trends. */
export function postSession(
  payload: SaveSessionPayload,
  signal?: AbortSignal,
  leaving = false,
): Promise<SessionDetail> {
  const body = JSON.stringify(payload);
  return request<SessionDetail>("/api/sessions", {
    method: "POST",
    body,
    ...(leaving && new TextEncoder().encode(body).byteLength <= 48 * 1024 ? {keepalive:true} : {}),
    signal,
  });
}

/** Recent sessions, newest first. */
export function getSessions(signal?: AbortSignal, force = false): Promise<SessionSummary[]> {
  return readMetadata<SessionSummary[]>("/api/sessions", signal, force);
}

export function getSession(id: number, signal?: AbortSignal, createdAt?: string): Promise<SessionDetail> {
  return request<SessionDetail>(`/api/sessions/${id}${recordCreationQuery(createdAt)}`, { signal });
}

export function setCorrectionPractice(id: number, createdAt: string, correction: Correction, marked: boolean, signal?: AbortSignal): Promise<Correction[]> {
  const { original, suggestion, category = null, turn_index = null } = correction;
  return request<Correction[]>(`/api/sessions/${id}/corrections/practice`, {
    method: "PATCH", body: JSON.stringify({ created_at: createdAt, original, suggestion, category, turn_index, marked }), signal,
  });
}
