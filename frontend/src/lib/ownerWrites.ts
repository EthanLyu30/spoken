import { getToken, subscribeAuthGeneration } from "./authToken";
import { getClientId } from "./clientId";
import { invalidateProgress } from "./progressCache";
import { isDeletedPractice } from "./practiceRecordStatus";
import { withTimeout } from "./requestTimeout";
import { deviceTimezone } from "./learningDay";
import { BASE_URL, DEFAULT_TIMEOUT, requestError, wordLearningHeader } from "./httpCommon";

export const pendingWrites = new Map<Promise<void>, { error: unknown | null; receipt?: string }>();
subscribeAuthGeneration(() => pendingWrites.clear());
const OWNER_TRANSITION_KEY = "spoken-owner-transition";
const OWNER_OUTCOME_KEY = "spoken-owner-transition-outcome";
const OWNER_QUEUE_KEY = "spoken-owner-pending-writes";
let localTransition: OwnerTransition | null = null;
let lateClaimRetryScheduled = false;
let lateClaimRetryRequested = false;
const externalTransitions = new Map<string, Promise<OwnerTransitionOutcome>>();
const queuedWrites = new Map<string, StoredOwnerWrite>();
const inflightWrites = new Map<string, Promise<unknown>>();
const freshQueuedWrites = new Set<string>();

type OwnerTransitionOutcome = {
  id: string;
  status: "success" | "failed" | "unknown";
  targetUserId?: number;
  error?: string;
  claimedGuestId?: string;
};
type OwnerTransition = {
  id: string;
  guestId: string;
  startedAt: number;
  queueWrites: boolean;
  sessionReceipts?: string[];
  outcome: Promise<OwnerTransitionOutcome>;
  settle: (outcome: OwnerTransitionOutcome) => void;
};
type TransitionDescriptor = Pick<OwnerTransition, "id" | "guestId" | "startedAt" | "queueWrites" | "sessionReceipts">;
type StoredOwnerWrite = {
  id: string;
  transitionId: string;
  guestId: string;
  path: string;
  method: string;
  body: string | null;
  headers: Record<string, string>;
  createdAt: number;
};

/** A queued save is safe on disk but its ownership is not confirmed yet. */
export class OwnerTransitionError extends Error {
  readonly code = "owner_transition_pending";
  constructor(message = "身份确认尚未完成，记录已保留，可稍后重试") {
    super(message);
    this.name = "OwnerTransitionError";
  }
}

function randomId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function tokenSubject(token: string | null): string | null {
  if (!token) return null;
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4))) as { sub?: unknown };
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

function transitionDescriptor(): TransitionDescriptor | null {
  try {
    const raw = localStorage.getItem(OWNER_TRANSITION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TransitionDescriptor>;
    if (typeof parsed.id !== "string" || typeof parsed.guestId !== "string" || typeof parsed.startedAt !== "number") return null;
    const sessionReceipts = Array.isArray(parsed.sessionReceipts)
      ? parsed.sessionReceipts.filter(key => typeof key === "string") : undefined;
    return { id: parsed.id, guestId: parsed.guestId, startedAt: parsed.startedAt, queueWrites: parsed.queueWrites !== false, sessionReceipts };
  } catch {
    return null;
  }
}

function publishTransitionDescriptor({ id, guestId, startedAt, queueWrites, sessionReceipts }: TransitionDescriptor): void {
  try { localStorage.setItem(OWNER_TRANSITION_KEY, JSON.stringify({ id, guestId, startedAt, queueWrites, sessionReceipts })); }
  catch { /* the in-memory transition still protects this tab */ }
}

export function latestTransitionOutcome(): OwnerTransitionOutcome | null {
  try {
    const raw = localStorage.getItem(OWNER_OUTCOME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OwnerTransitionOutcome>;
    if (typeof parsed.id !== "string" || (parsed.status !== "success" && parsed.status !== "failed" && parsed.status !== "unknown")) return null;
    return { ...parsed, id: parsed.id, status: parsed.status };
  } catch {
    return null;
  }
}

function readTransitionOutcome(id: string): OwnerTransitionOutcome | null {
  const outcome = latestTransitionOutcome();
  return outcome?.id === id ? outcome : null;
}

function writeTransitionOutcome(outcome: OwnerTransitionOutcome): void {
  try { localStorage.setItem(OWNER_OUTCOME_KEY, JSON.stringify(outcome)); } catch { /* RAM-only */ }
}

function clearTransitionDescriptor(id?: string): void {
  if (id) {
    const descriptor = transitionDescriptor();
    if (descriptor && descriptor.id !== id) return;
  }
  try { localStorage.removeItem(OWNER_TRANSITION_KEY); } catch { /* RAM-only transition */ }
}

function loadQueuedWrites(): void {
  try {
    const raw = localStorage.getItem(OWNER_QUEUE_KEY);
    if (!raw) {
      for (const id of [...queuedWrites.keys()]) {
        if (!freshQueuedWrites.has(id)) queuedWrites.delete(id);
      }
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return;
    const stored = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Partial<StoredOwnerWrite>;
      if (typeof row.id !== "string" || typeof row.transitionId !== "string" || typeof row.guestId !== "string"
        || typeof row.path !== "string" || typeof row.method !== "string" || typeof row.createdAt !== "number") continue;
      stored.add(row.id);
      queuedWrites.set(row.id, {
        id: row.id,
        transitionId: row.transitionId,
        guestId: row.guestId,
        path: row.path,
        method: row.method,
        body: typeof row.body === "string" ? row.body : null,
        headers: row.headers && typeof row.headers === "object" ? row.headers as Record<string, string> : {},
        createdAt: row.createdAt,
      });
    }
    for (const id of [...queuedWrites.keys()]) {
      if (!stored.has(id) && !freshQueuedWrites.has(id)) queuedWrites.delete(id);
    }
  } catch { /* ignore corrupt local queue */ }
}

function mergeQueuedWrites(): void {
  // Merge with what other tabs/module instances already persisted. Callers
  // hold the cross-tab queue lock so a simultaneous enqueue cannot overwrite
  // a record that was written between the read and this write.
  const merged = new Map<string, StoredOwnerWrite>();
  try {
    const raw = localStorage.getItem(OWNER_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : [];
    if (Array.isArray(parsed)) {
      for (const row of parsed) {
        if (row && typeof row === "object" && typeof (row as StoredOwnerWrite).id === "string") {
          merged.set((row as StoredOwnerWrite).id, row as StoredOwnerWrite);
        }
      }
    }
  } catch { /* ignore corrupt persisted queue */ }
  for (const row of [...queuedWrites.values()]) {
    if (merged.has(row.id) || freshQueuedWrites.has(row.id)) {
      merged.set(row.id, row);
    } else {
      // Another module/tab confirmed and removed this record. Do not write the
      // stale in-memory copy back into the shared queue.
      queuedWrites.delete(row.id);
    }
  }
  try {
    localStorage.setItem(OWNER_QUEUE_KEY, JSON.stringify([...merged.values()]));
    freshQueuedWrites.clear();
  } catch { /* the in-memory copy still protects this page */ }
}

const LEASE_BUSY = Symbol("owner-write-lease-busy");

function withQueueLock(work: () => void | Promise<void>): Promise<void> {
  const locks = (globalThis.navigator as unknown as { locks?: { request: (name: string, options: { mode: string }, cb: () => Promise<void>) => Promise<void> } }).locks;
  if (locks?.request) {
    return locks.request("spoken-owner-write-queue", { mode: "exclusive" }, async () => { await work(); });
  }
  if (typeof indexedDB !== "undefined") {
    return (async () => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        const acquired = await withIndexedDbLease("queue", async () => {
          await work();
          return true;
        });
        if (acquired !== LEASE_BUSY) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("owner write queue lock timeout");
    })();
  }
  return Promise.resolve().then(work);
}

/**
 * Cross-tab send lease. Web Locks is authoritative where available. Without
 * it, an IndexedDB readwrite transaction is the atomic arbiter across tabs;
 * the localStorage path is only for environments without IndexedDB (for
 * example jsdom in unit tests).
 */
function withRecordSendLock<T>(id: string, work: () => Promise<T>): Promise<T | typeof LEASE_BUSY> {
  const locks = (globalThis.navigator as unknown as { locks?: { request: (name: string, options: { mode: string }, cb: () => Promise<T>) => Promise<T> } }).locks;
  if (locks?.request) {
    return locks.request(`spoken-owner-write-send:${id}`, { mode: "exclusive" }, work);
  }
  if (typeof indexedDB !== "undefined") return withIndexedDbLease(`send:${id}`, work);
  return withLocalStorageSendLease(id, work);
}

function withIndexedDbLease<T>(id: string, work: () => Promise<T>): Promise<T | typeof LEASE_BUSY> {
  const token = randomId();
  return new Promise<T | typeof LEASE_BUSY>((resolve, reject) => {
    const open = indexedDB.open("spoken-owner-write-locks", 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains("leases")) open.result.createObjectStore("leases", { keyPath: "id" });
    };
    open.onerror = () => reject(open.error ?? new Error("could not open owner lease"));
    open.onsuccess = () => {
      const db = open.result;
      const release = () => {
        try {
          const tx = db.transaction("leases", "readwrite");
          const store = tx.objectStore("leases");
          const get = store.get(id);
          get.onsuccess = () => {
            const row = get.result as { token?: string } | undefined;
            if (row?.token === token) store.delete(id);
          };
          tx.oncomplete = () => db.close();
          tx.onerror = () => db.close();
        } catch { db.close(); }
      };
      const tx = db.transaction("leases", "readwrite");
      const store = tx.objectStore("leases");
      const get = store.get(id);
      get.onsuccess = () => {
        const row = get.result as { token?: string; expires?: number } | undefined;
        if (row && (row.expires ?? 0) > Date.now()) {
          tx.abort();
          db.close();
          resolve(LEASE_BUSY);
          return;
        }
        store.put({ id, token, expires: Date.now() + 120_000 });
      };
      tx.oncomplete = () => {
        void work().then(resolve, reject).finally(release);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error ?? new Error("could not acquire owner lease"));
      };
      tx.onabort = () => {
        db.close();
        resolve(LEASE_BUSY);
      };
    };
  });
}

function withLocalStorageSendLease<T>(id: string, work: () => Promise<T>): Promise<T | typeof LEASE_BUSY> {
  const key = `spoken-owner-write-send:${id}`;
  const token = randomId();
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const lease = JSON.parse(raw) as { at?: number };
      if (Date.now() - (lease.at ?? 0) < 120_000) return Promise.resolve(LEASE_BUSY);
    }
    localStorage.setItem(key, JSON.stringify({ token, at: Date.now() }));
    const verified = JSON.parse(localStorage.getItem(key) || "{}") as { token?: string };
    if (verified.token !== token) return Promise.resolve(LEASE_BUSY);
  } catch {
    return Promise.resolve(LEASE_BUSY);
  }
  return work().finally(() => {
    try {
      const raw = localStorage.getItem(key);
      if (raw && (JSON.parse(raw) as { token?: string }).token === token) localStorage.removeItem(key);
    } catch { /* lease expires */ }
  });
}

async function persistQueuedWrites(): Promise<void> {
  await withQueueLock(mergeQueuedWrites);
}

async function removeQueuedWrite(id: string): Promise<void> {
  queuedWrites.delete(id);
  freshQueuedWrites.delete(id);
  await withQueueLock(() => {
    try {
      const raw = localStorage.getItem(OWNER_QUEUE_KEY);
      const parsed = raw ? JSON.parse(raw) as unknown : [];
      if (Array.isArray(parsed)) {
        localStorage.setItem(OWNER_QUEUE_KEY, JSON.stringify(parsed.filter((row) =>
          !row || typeof row !== "object" || (row as StoredOwnerWrite).id !== id)));
      }
    } catch { /* in-memory deletion still applies */ }
  });
}

loadQueuedWrites();

function waitExternalOutcome(id: string): Promise<OwnerTransitionOutcome> {
  const existing = readTransitionOutcome(id);
  if (existing) return Promise.resolve(existing);
  const cached = externalTransitions.get(id);
  if (cached) return cached;
  const promise = new Promise<OwnerTransitionOutcome>((resolve) => {
    let done = false;
    const finish = (outcome: OwnerTransitionOutcome) => {
      if (done) return;
      done = true;
      window.removeEventListener("storage", onStorage);
      clearTimeout(timer);
      resolve(outcome);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === OWNER_OUTCOME_KEY) {
        const outcome = readTransitionOutcome(id);
        if (outcome) finish(outcome);
        return;
      }
      // A removed marker without a success/failure outcome is inconclusive;
      // keep the record queued instead of sending it as the old guest.
      if (event.key === OWNER_TRANSITION_KEY && !transitionDescriptor()) {
        finish({ id, status: "unknown", error: "transition ended without an outcome" });
      }
    };
    const timer = setTimeout(() => finish({ id, status: "unknown", error: "transition outcome timed out" }), 60_000);
    window.addEventListener("storage", onStorage);
  });
  externalTransitions.set(id, promise);
  return promise;
}

function discardStaleTransition(): void {
  const descriptor = transitionDescriptor();
  if (descriptor && Date.now() - descriptor.startedAt > 60_000) clearTransitionDescriptor();
}

export function currentTransition(receipt?: string): { id: string; guestId: string; outcome: Promise<OwnerTransitionOutcome> } | null {
  const matches = (transition: TransitionDescriptor) =>
    transition.queueWrites || (receipt && transition.sessionReceipts?.includes(receipt));
  if (localTransition) return matches(localTransition) ? localTransition : null;
  discardStaleTransition();
  const descriptor = transitionDescriptor();
  if (!descriptor || !matches(descriptor)) return null;
  const outcome = waitExternalOutcome(descriptor.id);
  return { id: descriptor.id, guestId: descriptor.guestId, outcome };
}

/** Block concurrent registration before deciding whether its writes can be queued. */
export function beginOwnerTransition(queueWrites = true): { id: string; guestId: string } {
  discardStaleTransition();
  if (localTransition) {
    throw new OwnerTransitionError("已有注册正在进行，请等待当前注册完成");
  }
  if (transitionDescriptor()) {
    throw new OwnerTransitionError("另一个标签页正在注册，请等待其完成");
  }
  const id = randomId();
  const guestId = getClientId();
  let settle!: (outcome: OwnerTransitionOutcome) => void;
  const outcome = new Promise<OwnerTransitionOutcome>((resolve) => { settle = resolve; });
  localTransition = { id, guestId, startedAt: Date.now(), queueWrites, outcome, settle };
  publishTransitionDescriptor(localTransition);
  return { id, guestId };
}

export function enableOwnerWriteQueue(transitionId: string, sessionIds?: string[]): void {
  const active = localTransition;
  const stored = transitionDescriptor();
  if (active?.id !== transitionId || (stored && stored.id !== transitionId)) {
    throw new OwnerTransitionError("注册操作已变化，请重试");
  }
  // Without a claim ticket, hold only upgrades to confirmed guest sessions.
  // The original row can already be migrated while /register is in flight.
  active.queueWrites = sessionIds === undefined;
  active.sessionReceipts = sessionIds?.map(id => "/api/sessions:" + id);
  publishTransitionDescriptor(active);
}

/** Record the outcome of the specific registration transaction. */
export function completeOwnerTransition(
  status: OwnerTransitionOutcome["status"],
  targetUserId?: number,
  error?: string,
  transitionId?: string,
  claimed = false,
): void {
  if (!localTransition) return;
  if (transitionId && localTransition.id !== transitionId) return;
  const outcome: OwnerTransitionOutcome = {
    id: localTransition.id, status, targetUserId, error,
    claimedGuestId: status === "success" && claimed ? localTransition.guestId : undefined,
  };
  localTransition.settle(outcome);
  writeTransitionOutcome(outcome);
  clearTransitionDescriptor(localTransition.id);
  localTransition = null;
}

/** Compatibility helper for callers that only signal failure. */
export function endOwnerTransition(): void {
  completeOwnerTransition("failed", undefined, "registration ended without a confirmed owner");
}

function headersForStored(record: StoredOwnerWrite, token: string): Record<string, string> {
  return {
    ...record.headers,
    "Content-Type": "application/json",
    "X-Client-Id": record.guestId,
    "X-Timezone": deviceTimezone(),
    ...wordLearningHeader(record.path),
    Authorization: `Bearer ${token}`,
  };
}

async function sendStoredWrite<T>(record: StoredOwnerWrite, token: string): Promise<T> {
  const response = await fetch(`${BASE_URL}${record.path}`, {
    method: record.method,
    headers: headersForStored(record, token),
    body: record.body,
    signal: withTimeout(undefined, DEFAULT_TIMEOUT),
  });
  if (!response.ok) throw await requestError(response, record.path, record.method);
  if (response.status === 204) {
    if (/^\/api\/(sessions|practice|words)(\/|$)/.test(record.path)) invalidateProgress();
    return undefined as T;
  }
  const data = await response.json() as T;
  if (/^\/api\/(sessions|practice|words)(\/|$)/.test(record.path)) invalidateProgress();
  return data;
}

export async function queuedWrite<T>(
  transition: { id: string; guestId: string; outcome: Promise<OwnerTransitionOutcome> },
  path: string,
  init?: RequestInit,
): Promise<T> {
  const record: StoredOwnerWrite = {
    id: randomId(),
    transitionId: transition.id,
    guestId: transition.guestId,
    path,
    method: init?.method ?? "POST",
    body: typeof init?.body === "string" ? init.body : null,
    headers: init?.headers && typeof init.headers === "object"
      ? init.headers as Record<string, string>
      : {},
    createdAt: Date.now(),
  };
  queuedWrites.set(record.id, record);
  freshQueuedWrites.add(record.id);
  await persistQueuedWrites();
  const outcome = await transition.outcome;
  if (outcome.status !== "success" || !outcome.targetUserId) {
    throw new OwnerTransitionError(outcome.error ?? "注册未确认成功，记录已保留，可稍后重试");
  }
  const token = getToken();
  if (tokenSubject(token) !== String(outcome.targetUserId)) {
    throw new OwnerTransitionError("当前登录账号不是该注册记录的目标账号，记录已保留");
  }
  const result = await sendOnce<T>(record, token!);
  if (result.status === "sent") return result.data;
  if (result.status === "deferred") {
    throw new OwnerTransitionError("保存正在另一标签处理，记录已保留，可稍后重试");
  }
  throw new OwnerTransitionError("保存已由另一标签确认，请刷新账号数据");
}

type SendResult<T> =
  | { status: "sent"; data: T; counted: boolean }
  | { status: "deferred" }
  | { status: "already-confirmed" };

async function sendOnce<T>(record: StoredOwnerWrite, token: string): Promise<SendResult<T>> {
  const existing = inflightWrites.get(record.id) as Promise<SendResult<T>> | undefined;
  if (existing) {
    const result = await existing;
    return result.status === "sent" ? { ...result, counted: false } : result;
  }
  const promise = (async (): Promise<SendResult<T>> => {
    // A different tab may have confirmed and removed this record while this
    // tab was waiting for the send lease. Re-read after taking the lease.
    const result = await withRecordSendLock(record.id, async (): Promise<SendResult<T>> => {
      loadQueuedWrites();
      if (!queuedWrites.has(record.id)) return { status: "already-confirmed" };
      let data: T;
      try { data = await sendStoredWrite<T>(record, token); }
      catch (error) {
        if (isDeletedPractice(error)) await removeQueuedWrite(record.id);
        throw error;
      }
      await removeQueuedWrite(record.id);
      return { status: "sent", data, counted: true };
    });
    return result === LEASE_BUSY ? { status: "deferred" } : result;
  })();
  inflightWrites.set(record.id, promise);
  try {
    return await promise;
  } finally {
    inflightWrites.delete(record.id);
  }
}

export function scheduleLateClaimRetry(): void {
  if (lateClaimRetryScheduled) {
    lateClaimRetryRequested = true;
    return;
  }
  lateClaimRetryScheduled = true;
  void Promise.resolve()
    .then(() => retryPendingOwnerWrites())
    .catch(() => 0)
    .finally(() => {
      lateClaimRetryScheduled = false;
      if (lateClaimRetryRequested) {
        lateClaimRetryRequested = false;
        scheduleLateClaimRetry();
      }
    });
}

/** Retry records that can be proven to belong to the currently signed-in account. */
export async function retryPendingOwnerWrites(): Promise<number> {
  const token = getToken();
  if (!token) return 0;
  const subject = tokenSubject(token);
  const outcome = latestTransitionOutcome();
  let sent = 0;
  loadQueuedWrites();
  for (const record of [...queuedWrites.values()]) {
    if (inflightWrites.has(record.id)) continue;
    const targetMatches = outcome?.status === "success" && outcome.id === record.transitionId
      && String(outcome.targetUserId) === subject;
    let allowed = targetMatches;
    if (!allowed) {
      // Lost registration response: ask the server whether this guest was
      // claimed by *this* account before sending anything.
      try {
        const response = await fetch(`${BASE_URL}/api/auth/guest-claim?guest_id=${encodeURIComponent(record.guestId)}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: withTimeout(undefined, 5_000),
        });
        if (response.ok) {
          const status = await response.json() as { claimed?: boolean; mine?: boolean };
          allowed = status.claimed === true && status.mine === true;
        }
      } catch { /* keep queued */ }
    }
    if (!allowed) continue;
    try {
      const result = await sendOnce(record, token);
      if (result.status === "sent" && result.counted) sent++;
    } catch {
      // Keep this record recoverable and continue with later records. A missing
      // delete (404) must not block unrelated saves behind it.
    }
  }
  return sent;
}

export function isOwnerWrite(path: string, init?: RequestInit): boolean {
  if (path.startsWith("/api/scene-cues/")) return init?.method === "PATCH";
  if (isWordPreparation(path)) return false;
  return Boolean(init?.method && init.method !== "GET" && /^\/api\/(sessions|practice|words|practice-rewards)(\/|$)/.test(path));
}

// Optional study aids can be abandoned when a card closes. They never
// represent a user's unsaved change that registration needs to wait for.
export function isWordPreparation(path: string): boolean {
  return /^\/api\/words\/(?:query|lookup|study|\d+\/(?:translation|translation-prompt|definition))$/.test(path);
}

export function historyReceipt(path: string, init?: RequestInit): string | undefined {
  if (init?.method !== "POST" || typeof init.body !== "string" ||
      (path !== "/api/sessions" && path !== "/api/practice" && !/^\/api\/words\/\d+\/review$/.test(path))) return;
  try {
    const body = JSON.parse(init.body);
    const key = path === "/api/sessions" ? body?.client_session_id : body?.client_request_id;
    return typeof key === "string" && key ? path + ":" + key : undefined;
  } catch { return undefined; }
}

export function bindsHistoryIdentity(path: string, init?: RequestInit): boolean {
  return (init?.method === "DELETE" && /^\/api\/(sessions|practice)\/\d+\?/.test(path)) || !!historyReceipt(path, init);
}

/**
 * Wait until every owner-scoped write that started before registration has
 * reached the server and succeeded. When the claim protocol is available,
 * subsequent writes are queued until their registration outcome is confirmed.
 */
export async function flushPendingWrites(): Promise<void> {
  while (pendingWrites.size > 0) {
    const entries = [...pendingWrites.entries()];
    await Promise.all(entries.map(([settled]) => settled));
    const failed = entries.filter(([key, result]) => pendingWrites.has(key) && result.error !== null);
    if (failed.length > 0) {
      for (const [settled] of failed) pendingWrites.delete(settled);
      throw failed[0][1].error;
    }
  }
}

function stableLateWriteId(path: string, method: string, body: string | null, guestId: string): string {
  let hash = 2166136261;
  const text = `${guestId}\n${method}\n${path}\n${body ?? ""}`;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `late-${(hash >>> 0).toString(16)}`;
}

export async function retainLateClaimedWrite(path: string, init: RequestInit | undefined, guestId: string, transitionId: string): Promise<void> {
  const body = typeof init?.body === "string" ? init.body : null;
  const method = init?.method ?? "POST";
  const id = stableLateWriteId(path, method, body, guestId);
  const record: StoredOwnerWrite = {
    id,
    transitionId,
    guestId,
    path,
    method,
    body,
    headers: init?.headers && typeof init.headers === "object"
      ? init.headers as Record<string, string>
      : {},
    createdAt: Date.now(),
  };
  queuedWrites.set(id, record);
  freshQueuedWrites.add(id);
  await persistQueuedWrites();
}
