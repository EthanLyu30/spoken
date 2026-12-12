// Generated from FastAPI OpenAPI by backend/scripts/frontend_contract.py.

export const MAX_MESSAGE_CHARS = 2000;
export const MAX_INTERVIEW_CHARS = 4000;
export const MAX_EXPRESSION_CHARS = 180;
export const MAX_WORD_CHARS = 600;

export type ChatRole = "user" | "assistant";
export type CorrectionCategory = "articles" | "tense" | "agreement" | "word_order" | "sentence_structure" | "prepositions" | "word_choice";
export type WordReviewActivity = "learn" | "learn_confirm" | "due" | "early";
export type WordRecall = "first" | "second" | "guided" | "missed" | "skipped";
export type WordRetestRating = "familiar" | "uncertain" | "forgot" | "unavailable" | "reinforced";
