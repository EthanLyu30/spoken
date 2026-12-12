import { getToken, tokenCacheIdentity } from "./authToken";
import { getClientId } from "./clientId";
import { createResilientStorage } from "./resilientStorage";
import { createPracticeId } from "./sessionSave";

// Tabs can both continue the same local snapshot. Their editable answers
// need separate receipts, while an already submitted retry keeps its ID.
export const draftWriter = createPracticeId();
export function continueEditable<T extends { practiceId: string; writer?: string }>(draft: T): T {
  if (draft.writer === draftWriter) return draft;
  return { ...draft, writer: draftWriter, practiceId: createPracticeId() };
}

/** Scope local drafts to a guest or a particular version of an account.
 * An unresolved account must never fall back to the guest's drafts. */
export function practiceDraftOwner(): string {
  const token = getToken();
  if (!token) return "guest:" + getClientId();
  const claims = tokenCacheIdentity(token);
  return claims ? "account:" + JSON.stringify([claims.subject, claims.version]) : "";
}

let memoryOnly = false;
const storage = createResilientStorage(() => { memoryOnly = true; });

export const draftKey = (scope: string, practiceId: string) => scope + ":" + practiceId;

function parse(raw: string | null): unknown {
  if (!raw) return null;
  try { return JSON.parse(raw); }
  catch { return null; }
}

export function readDraft(key: string): unknown {
  return parse(storage.getItem(key));
}

/** Acknowledgements and retries target one attempt. When entering from a
 * scene or the interview library, recover unsaved submissions first. */
export function readAttempt<T extends { practiceId: string }>(
  scope: string, decode: (value: unknown) => T | null, submitted: (draft: T) => boolean, practiceId?: string,
): T | null {
  if (practiceId !== undefined) {
    const draft = decode(readDraft(draftKey(scope, practiceId)));
    return draft?.practiceId === practiceId ? draft : null;
  }
  let editable: T | null = null;
  for (const [key, raw] of storage.entries(scope + ":")) {
    const draft = decode(parse(raw));
    if (!draft || key !== draftKey(scope, draft.practiceId)) continue;
    if (submitted(draft)) return draft;
    editable ??= draft;
  }
  return editable;
}

export function writeDraft(key: string, draft: unknown): boolean {
  memoryOnly = false;
  storage.setItem(key, JSON.stringify(draft));
  return !memoryOnly;
}

export const removeDraft = storage.removeItem;
export const draftEntries = storage.entries;
