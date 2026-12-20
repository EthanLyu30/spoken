import { savePractice, type GuestRetry } from "./api";
import { assertAuthGeneration, getAuthGeneration, subscribeAuthGeneration } from "./authToken";
import { draftEntries, practiceDraftOwner, readDraft, removeDraft, writeDraft } from "./practiceDraft";
import { isDeletedPractice } from "./practiceRecordStatus";
import { createPracticeId } from "./sessionSave";

// Keep only what POST /practice needs. Never retain a recording or a provider response.
const prefix = "spoken-pronunciation-save-v1:";
const ownerPrefix = (owner: string) => prefix + encodeURIComponent(owner) + ":";
type Score = { owner: string; key: string; text: string; score: number };
export type PendingScore = Score & { generation: number; memoryOnly: boolean };
const storageKey = (row: Score) => ownerPrefix(row.owner) + row.key;
const sending = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
const volatile = new Set<string>();
let snapshot: { generation: number; owner: string; rows: PendingScore[] } | undefined;

export function subscribeScores(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

// A dialogue can contain many follow-reading buttons. They share one read
// per owner and revision; actual retries always re-read storage.
export function scoreSnapshot(): PendingScore[] {
  const owner = practiceDraftOwner();
  const generation = getAuthGeneration();
  if (snapshot?.generation !== generation || snapshot.owner !== owner) {
    snapshot = { owner, generation, rows: pendingScores() };
  }
  return snapshot.rows;
}

export function pendingScores(): PendingScore[] {
  return scoresFor(practiceDraftOwner());
}

function scoresFor(owner: string): PendingScore[] {
  if (!owner) return [];
  const generation = getAuthGeneration();
  const rows: PendingScore[] = [];
  for (const [name, raw] of draftEntries(ownerPrefix(owner))) {
    try {
      const row = JSON.parse(raw) as Score;
      if (row?.owner !== owner || typeof row.key !== "string" || !/^[\w-]{1,80}$/.test(row.key) ||
          name !== storageKey(row) || typeof row.text !== "string" || !row.text.trim() ||
          Array.from(row.text).length > 2000 || !Number.isFinite(row.score) || row.score < 0 || row.score > 100) continue;
      rows.push({ owner, key: row.key, text: row.text, score: row.score, generation, memoryOnly: volatile.has(name) });
    } catch { /* Ignore damaged entries. */ }
  }
  return rows;
}

export function queueScore(text: string, score: number, generation: number): PendingScore {
  const owner = practiceDraftOwner();
  assertAuthGeneration(generation);
  const row = { owner, key: createPracticeId(), text, score };
  const memoryOnly = !owner || !writeDraft(storageKey(row), row);
  if (owner && memoryOnly) volatile.add(storageKey(row));
  notify();
  return { ...row, generation, memoryOnly };
}

export async function sendScore(row: PendingScore): Promise<void> {
  if (practiceDraftOwner() !== row.owner) throw new DOMException("Owner changed", "AbortError");
  return submitScore(row);
}

export function pendingGuestScoreCount(guestId: string) {
  return scoresFor("guest:" + guestId).length;
}

export async function retryGuestScores(guest: GuestRetry) {
  for (const row of scoresFor("guest:" + guest.guestId)) {
    assertAuthGeneration(guest.generation, guest.signal);
    if (practiceDraftOwner() === row.owner) await sendScore(row);
    else await submitScore(row, guest);
  }
}

async function submitScore(row: PendingScore, guest?: GuestRetry): Promise<void> {
  assertAuthGeneration(row.generation);
  const name = storageKey(row);
  const id = row.generation + ":" + name;
  const inflight = sending.get(id);
  if (inflight) return inflight;
  if (row.owner && !readDraft(name)) return; // acknowledged in another tab
  const reference = Array.from(row.text);
  const title = reference.slice(0, 200).join("");
  const detail = reference.length > 200 ? JSON.stringify({ reference_text: row.text }) : "";
  const args = ["pronunciation", row.score, title, detail, undefined, row.key] as const;
  const attempt = (guest ? savePractice(...args, guest) : savePractice(...args))
    .catch(error => { if (!isDeletedPractice(error)) throw error; })
    .then(() => {
      if (row.owner) removeDraft(name);
      volatile.delete(name);
    })
    .finally(() => { sending.delete(id); notify(); });
  sending.set(id, attempt);
  return attempt;
}

export async function retryScores(onReconnect = false): Promise<void> {
  const rows = pendingScores();
  for (const row of rows) {
    if (row.generation !== getAuthGeneration()) break;
    // An upload started before the online event may reject just after it.
    // Coalesce reconnects, then give that receipt one new network attempt.
    if (onReconnect) {
      const pending = sending.get(row.generation + ":" + storageKey(row));
      if (pending) {
        try { await pending; continue; } catch { /* retry below, under the original identity */ }
      }
    }
    await sendScore(row).catch(() => undefined);
  }
}

export function initializeScoreRecovery() {
  const retry = () => { void retryScores(); };
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key.startsWith(prefix)) notify();
  };
  const unsubscribe = subscribeAuthGeneration(() => {
    notify();
    // Logout rotates the guest ID in the same stack. Never read it mid-transition.
    queueMicrotask(retry);
  });
  const online = () => { void retryScores(true); };
  window.addEventListener("online", online);
  window.addEventListener("storage", onStorage);
  retry();
  return () => {
    unsubscribe();
    window.removeEventListener("online", online);
    window.removeEventListener("storage", onStorage);
  };
}
