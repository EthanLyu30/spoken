import { getScenario } from "../data/scenarios";
import type { CustomScene } from "./api";
import { getAuthGeneration, subscribeAuthGeneration } from "./authToken";
import { clearConversationDraft, conversationPrefix, conversationScope, readConversationDraft, settleSubmittedDraft } from "./conversationDraft";
import { draftEntries, draftKey, practiceDraftOwner } from "./practiceDraft";
import { persistSessionOnce, unscoredSession } from "./sessionSave";
import { isDeletedPractice } from "./practiceRecordStatus";

/** A refreshed /report/:practiceId has no scene in the URL. Only explicitly
 * submitted snapshots may restart scoring, never paused or unsent work. */
export function pendingReport(practiceId: string) {
  const owner = practiceDraftOwner();
  if (!owner || !practiceId || practiceId.length > 64) return null;
  for (const { draft, scenarioId, custom } of submittedConversations(owner, practiceId)) {
    if (draft.submitted === "report") return { practiceId, scenarioId, messages: draft.messages,
      markedCorrections: draft.marked, custom, practiceExpression: draft.practiceExpression };
  }
  return null;
}

function* submittedConversations(owner: string, onlyId?: string) {
  for (const [key, raw] of draftEntries(conversationPrefix(owner))) {
    try {
      const row = JSON.parse(raw);
      const practiceId = row?.practiceId;
      if (typeof practiceId !== "string" || (onlyId && practiceId !== onlyId) || !row.submitted) continue;
      const [savedOwner, scenarioId, custom] = JSON.parse(row.identity) as [string, string, CustomScene | null];
      if (savedOwner !== owner || typeof scenarioId !== "string") continue;
      if (scenarioId === "custom") {
        if (!custom || ![custom.title, custom.title_zh, custom.partner_role, custom.goal, custom.persona,
            custom.opening_line].every(value => typeof value === "string")) continue;
      } else if (custom !== null || !getScenario(scenarioId)) continue;
      const scope = conversationScope(scenarioId, custom);
      if (!scope || draftKey(scope.key, practiceId) !== key) continue;
      const draft = readConversationDraft(scope, practiceId);
      if (draft?.submitted) yield { draft, scenarioId, custom, scope };
    } catch { /* Damaged browser data cannot authorize a report request. */ }
  }
}

/** A reload can leave a submission without a pending HTTP request. Save under
 * the original guest before registration. Do not move editable drafts or text. */
export async function flushGuestConversations(guestId: string, generation: number) {
  const owner = "guest:" + guestId;
  const confirmed = new Map<string, () => void>();
  if (practiceDraftOwner() === owner) {
    for (const { draft, scenarioId, custom, scope } of submittedConversations(owner)) {
      if (generation !== getAuthGeneration() || practiceDraftOwner() !== owner) break;
      try {
        await persistSessionOnce(scenarioId, draft.messages, unscoredSession(draft.marked), draft.practiceId, generation, custom);
        confirmed.set(draft.practiceId, () => settleSubmittedDraft(scope, draft.practiceId));
      } catch (error) {
        if (!isDeletedPractice(error)) throw error;
        clearConversationDraft(scope, draft.practiceId);
      }
    }
  }
  return confirmed;
}

// Only the latest report in this tab needs a route back to its saved record.
const latest = "spoken-latest-report-v1";
interface Receipt { id?: number; createdAt?: string }

function forgetLatest() {
  try { sessionStorage.removeItem(latest); } catch { /* unavailable */ }
}
subscribeAuthGeneration(forgetLatest);

export function latestReport(practiceId: string): Receipt | null {
  const owner = practiceDraftOwner();
  if (!owner) return null;
  try {
    const link = JSON.parse(sessionStorage.getItem(latest) ?? "null");
    if (link?.owner !== owner || link.practiceId !== practiceId) return null;
    if (Number.isSafeInteger(link.id) && link.id > 0 && typeof link.createdAt === "string" && link.createdAt)
      return { id: link.id, createdAt: link.createdAt };
    return {};
  } catch { return null; }
}

export function rememberReport(practiceId: string, receipt?: Receipt) {
  const owner = practiceDraftOwner();
  if (!owner) return;
  try {
    sessionStorage.setItem(latest, JSON.stringify({ owner, practiceId, id: receipt?.id, createdAt: receipt?.createdAt }));
  } catch { /* The saved record remains available through history. */ }
}

export function forgetReport(practiceId: string) {
  if (latestReport(practiceId)) forgetLatest();
}

export function settleReport(
  generation: number, practiceId: string, scenarioId: string, custom: CustomScene | null,
  receipt: Receipt | undefined | "deleted",
) {
  if (generation !== getAuthGeneration()) return;
  const scope = conversationScope(scenarioId, custom);
  if (generation !== getAuthGeneration()) return;
  clearConversationDraft(scope, practiceId);
  if (!latestReport(practiceId)) return;
  if (receipt === "deleted") forgetLatest();
  else if (receipt?.id && receipt.createdAt) rememberReport(practiceId, receipt);
}
