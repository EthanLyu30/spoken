import type { InterviewDeck, InterviewScore } from "./api";
import { MAX_INTERVIEW_CHARS } from "./apiContract";
import { draftKey, readAttempt, removeDraft, writeDraft } from "./practiceDraft";

export interface InterviewDraft {
  writer?: string;
  owner: string;
  practiceId: string;
  mode: "practice" | "simulation";
  deck: InterviewDeck;
  answers: string[];
  review: string | null;
  result: InterviewScore | null;
}

const key = (owner: string) => "spoken-interview-v1:" + owner;
const text = (value: unknown, length: number) =>
  typeof value === "string" && value.trim() !== "" && Array.from(value).length <= length;

export function validInterviewDeck(deck: InterviewDeck): boolean {
  return !!deck && text(deck.set_id, 100) && text(deck.topic, 190) &&
    (deck.collection === "ets" || deck.collection === "inspire") &&
    (deck.episode === null || Number.isInteger(deck.episode)) &&
    [deck.topic_en, deck.intro, deck.source_title, deck.source_kind, deck.reviewed_at, deck.source_url]
      .every(item => typeof item === "string") &&
    Array.isArray(deck.questions) && deck.questions.length === 4 && deck.questions.every(q => text(q, 400)) &&
    Array.isArray(deck.hints) && deck.hints.length <= 4 && deck.hints.every(hint => typeof hint === "string");
}

function validScore(score: InterviewScore, deck: InterviewDeck, answers: string[]): boolean {
  return !!score && Number.isFinite(score.overall) && score.overall >= 0 && score.overall <= 5 &&
    Array.isArray(score.results) && score.results.length === 4 &&
    score.results.every((item, index) => !!item &&
      item.question === deck.questions[index] && item.answer === answers[index] &&
      Number.isInteger(item.score) && item.score >= 0 && item.score <= 5 &&
      [item.feedback, item.level, item.sample_answer].every(value => typeof value === "string") &&
      [item.sample_word_count, item.sample_estimated_seconds].every(value =>
        value === undefined || (Number.isSafeInteger(value) && value >= 0)) &&
      (item.reference_notes == null || typeof item.reference_notes === "string") &&
      (item.reference_answers === undefined || (Array.isArray(item.reference_answers) &&
        item.reference_answers.every(answer => typeof answer === "string"))));
}

export function readInterviewDraft(owner: string, practiceId?: string): InterviewDraft | null {
  if (!owner) return null;
  return readAttempt(key(owner), value => decodeInterviewDraft(value, owner), draft => draft.answers.length === 4, practiceId);
}

function decodeInterviewDraft(value: unknown, owner: string): InterviewDraft | null {
  const draft = value as InterviewDraft | null;
  if (!draft || draft.owner !== owner || !text(draft.practiceId, 80) ||
      (draft.mode !== "practice" && draft.mode !== "simulation") || !validInterviewDeck(draft.deck) ||
      !Array.isArray(draft.answers) || draft.answers.length > 4 || !draft.answers.every(answer => text(answer, MAX_INTERVIEW_CHARS))) return null;
  if (draft.review !== null && (draft.mode !== "practice" || draft.answers.length === 4 ||
      typeof draft.review !== "string" || Array.from(draft.review).length > MAX_INTERVIEW_CHARS)) return null;
  if (draft.result !== null && (draft.answers.length !== 4 || !validScore(draft.result, draft.deck, draft.answers))) return null;
  return draft;
}

export function saveInterviewDraft(draft: InterviewDraft): boolean {
  return !!draft.owner && writeDraft(draftKey(key(draft.owner), draft.practiceId), draft);
}

/** A delayed acknowledgement from an earlier attempt must not erase a new one. */
export function clearInterviewDraft(owner: string, practiceId: string) {
  if (owner && practiceId && readInterviewDraft(owner, practiceId)) removeDraft(draftKey(key(owner), practiceId));
}
