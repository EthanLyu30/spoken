import type { ChatMessage, Correction, CustomScene } from "./api";
import { getAuthGeneration } from "./authToken";
import { isCorrectionCategory } from "./practiceCorrections";
import { draftKey, draftWriter, practiceDraftOwner, readAttempt, removeDraft, writeDraft } from "./practiceDraft";
import { isDeletedPractice } from "./practiceRecordStatus";
import { createPracticeId } from "./sessionSave";

import { MAX_EXPRESSION_CHARS, MAX_MESSAGE_CHARS } from "./apiContract";
export { MAX_MESSAGE_CHARS };

export interface ConversationDraft {
  writer?: string;
  practiceId: string;
  input: string;
  inputMode: "voice" | "text";
  messages: ChatMessage[];
  marked: Correction[];
  practiceExpression?: string;
  submitted?: "background" | "report";
}

export const conversationPrefix = (owner: string) => "spoken-conversation-v1:" + owner + ":";

export function conversationScope(id: string, custom: CustomScene | null) {
  const owner = practiceDraftOwner();
  if (!owner || !id || (id === "custom" && !custom)) return null;
  const identity = JSON.stringify([owner, id, custom]);
  // Use a compact storage key. Always compare the full identity on reads.
  let hash = 2166136261;
  for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 16777619);
  return { key: conversationPrefix(owner) + (hash >>> 0).toString(16), identity };
}

export type ConversationScope = ReturnType<typeof conversationScope>;

export function readConversationDraft(scope: ConversationScope, practiceId?: string): ConversationDraft | null {
  if (!scope) return null;
  return readAttempt(scope.key, value => decodeConversationDraft(value, scope.identity), draft => !!draft.submitted, practiceId);
}

function decodeConversationDraft(value: unknown, identity: string): ConversationDraft | null {
  const draft = value as (ConversationDraft & { identity: string }) | null;
  if (!draft || draft.identity !== identity || typeof draft.practiceId !== "string" ||
      !draft.practiceId || draft.practiceId.length > 64 || typeof draft.input !== "string" ||
      (draft.practiceExpression !== undefined && (typeof draft.practiceExpression !== "string" ||
        Array.from(draft.practiceExpression).length > MAX_EXPRESSION_CHARS)) ||
      (draft.inputMode !== "voice" && draft.inputMode !== "text") ||
      !Array.isArray(draft.messages) || draft.messages.length > 1000 ||
      (draft.submitted !== undefined && draft.submitted !== "report" && draft.submitted !== "background") ||
      (draft.submitted && !draft.messages.some(message => message?.role === "user")) ||
      (!draft.messages.length && !draft.input.trim()) ||
      !draft.messages.every(turn => (turn?.role === "user" || turn?.role === "assistant") &&
        typeof turn.content === "string" && turn.content.trim() && Array.from(turn.content).length <= MAX_MESSAGE_CHARS) ||
      !Array.isArray(draft.marked) || !draft.marked.every(mark =>
        typeof mark?.turn_index === "number" && draft.messages[mark.turn_index]?.role === "user" &&
        [mark.original, mark.suggestion, mark.note].every(value => typeof value === "string") &&
        (mark.self_marked || isCorrectionCategory(mark.category ?? null)))) return null;
  return draft;
}

export function clearConversationDraft(scope: ConversationScope, practiceId: string) {
  if (scope && readConversationDraft(scope, practiceId)) removeDraft(draftKey(scope.key, practiceId));
}

export function saveConversationDraft(scope: ConversationScope, draft: ConversationDraft): boolean {
  if (!scope) return false;
  if (!draft.messages.length && !draft.input.trim()) {
    clearConversationDraft(scope, draft.practiceId);
    return true;
  }
  return writeDraft(draftKey(scope.key, draft.practiceId), { ...draft, identity: scope.identity, writer: draftWriter });
}

// A returning learner must see the last confirmed favorite before editing a
// paused draft, or wait for a background submission to settle before retrying.
const pending = new Map<string, Promise<void>>();
export const pendingConversationSave = (practiceId: string) => pending.get(practiceId);

export function trackConversationWrites(practiceId: string, writes: Promise<void>) {
  const task = writes.finally(() => {
    if (pending.get(practiceId) === task) pending.delete(practiceId);
  });
  pending.set(practiceId, task);
  return task;
}

export function settleSubmittedDraft(scope: ConversationScope, practiceId: string) {
  const current = readConversationDraft(scope, practiceId);
  if (!current?.submitted) return;
  if (current.input.trim()) {
    saveConversationDraft(scope, {
      practiceId: createPracticeId(), input: current.input, inputMode: "text", messages: [], marked: [],
      practiceExpression: current.practiceExpression,
    });
  }
  clearConversationDraft(scope, practiceId);
}

export function trackConversationSave(
  scope: ConversationScope, draft: ConversationDraft, generation: number, request: Promise<unknown>,
) {
  const { practiceId } = draft;
  saveConversationDraft(scope, { ...draft, submitted: "background" });
  return trackConversationWrites(practiceId, request.then(() => {
    if (generation === getAuthGeneration()) settleSubmittedDraft(scope, practiceId);
  }, error => {
    if (isDeletedPractice(error)) clearConversationDraft(scope, practiceId);
  }));
}
