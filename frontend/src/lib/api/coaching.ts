import { request } from "../httpClient";
import type { CorrectionCategory } from "../apiContract";
import type { CustomScene, PracticeExercise } from "./conversation";
import type { Correction } from "./sessions";

export interface CoachingExample {
  session_id: number;
  created_at?: string | null;
  turn_index: number;
  scenario_id: string;
  original: string;
  previous_partner_message: string;
  corrections: Correction[];
}

export interface CoachingPattern {
  kind: CorrectionCategory | "article_missing" | "article_choice" | "article_extra";
  category: CorrectionCategory;
  sessions: number;
  sentences: number;
  occurrences: number;
}

export interface CoachingSnapshot {
  revision: string;
  practice_expression?: string | null;
  examples: CoachingExample[];
  queued_examples?: CoachingExample[];
  patterns: CoachingPattern[];
  can_generate_plan?: boolean;
}

export type GrammarKind = CoachingPattern["kind"] | "past_simple" | "present_perfect"
  | "verb_object_collocation" | "verb_object_structure" | "embedded_question" | "reason"
  | "time_preposition" | "fixed_preposition";

export interface GrammarGroup {
  kind: GrammarKind;
  occurrences: number;
  sentences: number;
  examples: CoachingExample[];
}

export interface GrammarStatistics {
  sessions_analyzed: number;
  session_limit: number;
  example_limit: number;
  groups: GrammarGroup[];
  unattributed_corrections?: number;
}

export function getGrammarStatistics(signal?: AbortSignal): Promise<GrammarStatistics> {
  return request("/api/progress/grammar", { signal });
}

export interface CoachingPlan {
  revision: string;
  focus: CoachingPattern;
  summary: string;
  evidence: CoachingExample[];
  scene: CustomScene & { practice_exercises: PracticeExercise[] };
}

export function getCoaching(signal?: AbortSignal, scene?: string, custom?: CustomScene | null): Promise<CoachingSnapshot> {
  if (scene === "custom" && custom) {
    return request("/api/progress/coaching/custom/lookup", { method: "POST", body: JSON.stringify({ custom }), signal });
  }
  return request(`/api/progress/coaching${scene ? `?scene=${encodeURIComponent(scene)}` : ""}`, { signal });
}

export function postCoachingPlan(revision: string, signal?: AbortSignal): Promise<CoachingPlan> {
  return request(`/api/progress/coaching/plan?revision=${encodeURIComponent(revision)}`, { method: "POST", signal }, 30_000);
}
