/**
 * Per-device identity (no login). A stable random id is stored in localStorage
 * and sent as the X-Client-Id header so each browser sees only its own word bag,
 * history and stats. Clearing site data or using another browser starts fresh.
 */
export const CLIENT_ID_KEY = "spoken-client-id";
const KEY = CLIENT_ID_KEY;
const GUEST_HISTORY_PREFIX = "spoken-guest-history:";
// Hold unarchived IDs separately from the credential, including through a tab
// reload when sessionStorage is available but localStorage is full.
const pendingHistory = new Map<string, number>();
let currentId: string | null = null;
let memoryOnly = false;
// A failed replacement can leave a readable, retired guest ID on disk.
let retiredId: string | null = null;
const listeners = new Set<() => void>();
/** Observed durable guest changes invalidate old work before a request is sent. */
export function subscribeClientId(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const newId = () => typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
  ? crypto.randomUUID() : `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

function validGuestId(id: string | undefined): id is string {
  return !!id && id.length <= 64 && id.toLowerCase() !== "anon" && !id.toLowerCase().startsWith("u:");
}

function readHistory(storage: Storage, history: Map<string, number>) {
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(GUEST_HISTORY_PREFIX)) continue;
    const id = key.slice(GUEST_HISTORY_PREFIX.length);
    if (validGuestId(id)) history.set(id, Math.max(history.get(id) ?? 0, Number(storage.getItem(key)) || 0));
  }
}
try { readHistory(sessionStorage, pendingHistory); } catch { /* Tab storage is optional. */ }

function archiveGuest(id: string, at: number) {
  const key = GUEST_HISTORY_PREFIX + id;
  try { localStorage.setItem(key, String(at)); }
  catch {
    if (!pendingHistory.has(id)) {
      pendingHistory.set(id, at);
      try { sessionStorage.setItem(key, String(at)); } catch { /* Keep this tab's in-memory copy. */ }
    }
    return;
  }
  if (pendingHistory.delete(id)) {
    try { sessionStorage.removeItem(key); } catch { /* History reads deduplicate both copies. */ }
  }
}

export function getClientId(): string {
  const previous = currentId;
  try {
    const id = localStorage.getItem(KEY)?.trim();
    if (validGuestId(id) && id !== retiredId && !pendingHistory.has(id) &&
        localStorage.getItem(GUEST_HISTORY_PREFIX + id) === null) {
      memoryOnly = false;
      retiredId = null;
      return currentId = id;
    }
    if (!memoryOnly || id === currentId) currentId = newId();
    currentId ??= newId();
    memoryOnly = true;
    localStorage.setItem(KEY, currentId);
    memoryOnly = false;
    retiredId = null;
    return currentId;
  } catch {
    // Storage restrictions must not merge unrelated people into one owner.
    memoryOnly = true;
    return currentId ??= newId();
  } finally {
    if (!memoryOnly) for (const [id, at] of pendingHistory) archiveGuest(id, at);
    if (previous !== null && currentId !== previous) {
      for (const listener of listeners) listener();
    }
  }
}

/** A claimed guest id must not be reused after logout. */
export function rotateClientId(): string {
  let previous = memoryOnly ? currentId : null;
  try {
    const stored = localStorage.getItem(KEY)?.trim();
    if (validGuestId(stored) && stored !== retiredId) previous = stored;
  } catch { previous = currentId; }
  if (previous) archiveGuest(previous, Date.now());
  currentId = newId();
  memoryOnly = false;
  retiredId = null;
  try { localStorage.setItem(KEY, currentId); }
  catch {
    memoryOnly = true;
    retiredId = previous;
    // Quota may still allow removal. Never remove a newer tab's guest.
    try {
      if (previous && localStorage.getItem(KEY)?.trim() === previous) localStorage.removeItem(KEY);
    } catch { /* Ignore this ID in memory and retry persistence on the next read. */ }
  }
  for (const listener of listeners) listener();
  return currentId;
}

/** IDs stay on this browser and are used only for explicitly requested guest reads. */
export function browserGuestHistoryIds(): string[] {
  const active = getClientId();
  const previous = new Map(pendingHistory);
  try { readHistory(localStorage, previous); } catch { /* In-memory history remains accessible. */ }
  previous.delete(active);
  return [active, ...[...previous].sort((a, b) => b[1] - a[1]).map(([id]) => id)];
}
