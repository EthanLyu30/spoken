/**
 * Backend API client.
 *
 * In dev, requests to `/api/*` are proxied to the FastAPI server by Vite
 * (see vite.config.ts). In other environments, set VITE_API_BASE_URL.
 */
import { accountTokenExpired, getToken, getAuthGeneration, assertAuthGeneration, invalidateAccountToken, subscribeAuthGeneration } from "./authToken";
import { deviceTimezone, learningDay } from "./learningDay";
import { getClientId } from "./clientId";
import { readChatStream } from "./chatStream";
import { transcribeDirect } from "./directAsr";
import { withTimeout } from "./requestTimeout";
import { invalidateProgress, progressGeneration, subscribeProgress } from "./progressCache";
import { ReadResource } from "./readResource";
import { traceHeaders, getInteraction, reportTiming } from "./telemetry";
import { assertAudioWithinLimit } from "./audioLimits";
import { hasSustainedAudio } from "./incrementalPcm";
import { AsrQuotaError, asrProviderError, isAsrQuotaCooling, isAsrQuotaError } from "./asrQuota";
import { asrFailure, asrFallbackReason, DirectAsrCooldownError, type AsrFallbackReason } from "./asrDiagnostics";
import { isDeletedPractice, recordCreationQuery } from "./practiceRecordStatus";
export { withTimeout } from "./requestTimeout";

const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "";
const DEFAULT_TIMEOUT = 60_000; // generous: DeepSeek replies can be slow
// These endpoints return public content independent of the learner. Ordinary
// cross-origin GETs can reach them without a CORS preflight.
const PUBLIC_READS = new Set(["/api/health", "/api/scenario-suggestion", "/api/interview/sets", "/api/interview/questions"]);
const metadata = new ReadResource();
subscribeAuthGeneration(() => metadata.clear());
subscribeProgress(() => metadata.clear());

async function readMetadata<T>(path: string, signal?: AbortSignal, force = false): Promise<T> {
  const auth = getAuthGeneration();
  const device = getClientId();
  // getClientId may itself reconcile a changed guest identity.
  assertAuthGeneration(auth, signal);
  const progress = progressGeneration();
  const day = learningDay();
  const valid = () => auth === getAuthGeneration() && progress === progressGeneration()
    && day === learningDay() && device === getClientId() && auth === getAuthGeneration();
  const key = JSON.stringify([auth, device, progress, day, BASE_URL, path]);
  return metadata.read(key, sharedSignal => request<T>(path, { signal: sharedSignal }), valid, signal, force);
}

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message);
    this.name = "ApiError";
  }
}

/** Bearer header when logged in; empty when browsing anonymously. */
function authHeader(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const pendingWrites = new Map<Promise<void>, { error: unknown | null }>();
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
  outcome: Promise<OwnerTransitionOutcome>;
  settle: (outcome: OwnerTransitionOutcome) => void;
};
type TransitionDescriptor = Pick<OwnerTransition, "id" | "guestId" | "startedAt" | "queueWrites">;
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
    return { id: parsed.id, guestId: parsed.guestId, startedAt: parsed.startedAt, queueWrites: parsed.queueWrites !== false };
  } catch {
    return null;
  }
}

function publishTransitionDescriptor({ id, guestId, startedAt, queueWrites }: TransitionDescriptor): void {
  try { localStorage.setItem(OWNER_TRANSITION_KEY, JSON.stringify({ id, guestId, startedAt, queueWrites })); }
  catch { /* the in-memory transition still protects this tab */ }
}

function latestTransitionOutcome(): OwnerTransitionOutcome | null {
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

function currentTransition(): { id: string; guestId: string; outcome: Promise<OwnerTransitionOutcome> } | null {
  if (localTransition) return localTransition.queueWrites ? localTransition : null;
  discardStaleTransition();
  const descriptor = transitionDescriptor();
  if (!descriptor?.queueWrites) return null;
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

export function enableOwnerWriteQueue(transitionId: string): void {
  const active = localTransition;
  const stored = transitionDescriptor();
  if (active?.id !== transitionId || (stored && stored.id !== transitionId)) {
    throw new OwnerTransitionError("注册操作已变化，请重试");
  }
  active.queueWrites = true;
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

function wordLearningHeader(path: string): Record<string, string> {
  return /^\/api\/words(?:[/?]|$)/.test(path) ? { "X-Word-Learning": "1" } : {};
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

async function queuedWrite<T>(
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

function scheduleLateClaimRetry(): void {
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

function isOwnerWrite(path: string, init?: RequestInit): boolean {
  if (path.startsWith("/api/scene-cues/")) return init?.method === "PATCH";
  if (/^\/api\/words\/\d+\/(translation|definition)$/.test(path)) return false;
  return Boolean(init?.method && init.method !== "GET" && /^\/api\/(sessions|practice|words|practice-rewards)(\/|$)/.test(path));
}

function bindsHistoryIdentity(path: string, init?: RequestInit): boolean {
  if (init?.method === "DELETE" && /^\/api\/(sessions|practice)\/\d+\?/.test(path)) return true;
  if (init?.method !== "POST" || (path !== "/api/sessions" && path !== "/api/practice") || typeof init.body !== "string") return false;
  try {
    const body = JSON.parse(init.body);
    return Boolean(body?.client_session_id || body?.client_request_id);
  } catch { return false; }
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
    const failed = entries.filter(([, result]) => result.error !== null);
    if (failed.length > 0) {
      for (const [settled] of failed) pendingWrites.delete(settled);
      throw failed[0][1].error;
    }
  }
}

export interface HealthResponse {
  status: string;
  app: string;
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

async function retainLateClaimedWrite(path: string, init: RequestInit | undefined, guestId: string, transitionId: string): Promise<void> {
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

async function requestError(response: Response, path: string, method = "GET"): Promise<ApiError> {
  let detail = "";
  let code: string | undefined;
  try {
    const data = await response.json();
    if (typeof data?.detail === "string") detail = data.detail;
    else if (typeof data?.detail?.code === "string" && typeof data.detail.message === "string") {
      ({ code, message: detail } = data.detail);
    }
  } catch { /* non-JSON error body */ }
  return new ApiError(detail || `${method} ${path} failed: ${response.status}`, response.status, code);
}

/**
 * Combine the caller's abort signal with a timeout so a hung request fails
 * cleanly (surfaced as an error the UI can show) instead of spinning forever.
 */
export async function request<T>(path: string, init?: RequestInit, timeoutMs = DEFAULT_TIMEOUT): Promise<T> {
  const ownerWrite = isOwnerWrite(path, init);
  const updatesProgress = init?.method && init.method !== "GET" &&
    /^\/api\/(sessions|practice|words)(\/|$)/.test(path) && !path.endsWith("/definition");
  // Only a guest write can be waiting for a guest→account transition. If a
  // token is already present (e.g. account B), keep that write under B and do
  // not adopt someone else's in-flight registration.
  const transition = ownerWrite && !getToken() ? currentTransition() : null;
  // A write from a different guest must never adopt this transition. Account
  // writes also bypass it; they keep their own token identity.
  const matchingTransition = transition && transition.guestId === getClientId() ? transition : null;
  if (matchingTransition) return queuedWrite<T>(matchingTransition, path, init);
  const requestGuestId = getClientId();
  const guestWrite = ownerWrite && !getToken();
  const priorOutcome = guestWrite ? latestTransitionOutcome() : null;
  const generation = getAuthGeneration();
  const checkGeneration = () => { if (generation !== getAuthGeneration()) throw new DOMException("Account changed", "AbortError"); };
  const route = path.split("?", 1)[0];
  const publicRead = (init?.method ?? "GET").toUpperCase() === "GET" && PUBLIC_READS.has(route);
  const accountRequest = !publicRead && (!route.startsWith("/api/auth/") || /^\/api\/auth\/me(\/|$)/.test(route));
  const ownerHeaders: Record<string, string> = publicRead ? {} : {
    "Content-Type": "application/json",
    "X-Client-Id": requestGuestId,
    "X-Timezone": deviceTimezone(),
    ...(guestWrite ? { "X-Claim-Protocol": "1" } : {}),
    ...authHeader(),
  };
  const requestInit: RequestInit = {
    ...init,
    credentials: publicRead ? "omit" : init?.credentials,
    headers: {
      ...ownerHeaders,
      ...wordLearningHeader(route),
      ...traceHeaders(init?.signal),
      ...(init?.headers as Record<string, string> | undefined),
    },
    signal: withTimeout(init?.signal, timeoutMs),
  };
  const token = accountRequest ? getToken() : null;
  const sessionToken = token && new Headers(requestInit.headers).get("Authorization") === `Bearer ${token}` ? token : null;
  const invalidSessionMessage = "未登录或登录已过期";
  if (sessionToken && accountTokenExpired(sessionToken)) {
    if (invalidateAccountToken(sessionToken, generation)) throw new ApiError(invalidSessionMessage, 401);
    checkGeneration();
  }
  let settlePending: ((error?: unknown) => void) | null = null;
  if (ownerWrite) {
    let resolve!: () => void;
    const settled = new Promise<void>((done) => { resolve = done; });
    const entry: { error: unknown | null } = { error: null };
    pendingWrites.set(settled, entry);
    settlePending = (error) => {
      entry.error = generation === getAuthGeneration() ? error ?? null : null;
      if (!entry.error) pendingWrites.delete(settled);
      resolve();
    };
  }
  try {
    checkGeneration();
    const url = BASE_URL + path;
    let res = await fetch(url, requestInit);
    if (!res.ok) {
      const error = await requestError(res, path, init?.method);
      if (guestWrite && error.status === 409 && error.message === "guest_data_claimed") {
        const completed = latestTransitionOutcome();
        if (completed?.claimedGuestId === requestGuestId && completed.id !== priorOutcome?.id) {
          // The claim completed after dispatch. Retain under its original
          // transition before checking whether this tab switched accounts.
          await retainLateClaimedWrite(path, init, requestGuestId, completed.id);
          scheduleLateClaimRetry();
          checkGeneration();
          throw error;
        }
        // Retry in the guest space only while the initiating identity is still
        // current. A claim from another tab can arrive before this response.
        checkGeneration();
        // Without a proven transition, these writes must not be retried
        // against a guest space that may have been reused since the claim.
        if (path === "/api/words/topics" || path.startsWith("/api/words/retest") || path.startsWith("/api/scene-cues/") ||
          path.startsWith("/api/practice-rewards/") || bindsHistoryIdentity(path, init)) throw error;
        const headers = new Headers(requestInit.headers);
        headers.delete("X-Claim-Protocol");
        headers.delete("Authorization");
        res = await fetch(url, { ...requestInit, headers, credentials: "omit" });
        if (!res.ok) {
          const guestError = await requestError(res, path, init?.method);
          checkGeneration();
          throw guestError;
        }
      } else {
        checkGeneration();
        if (sessionToken && error.status === 401 && error.message === invalidSessionMessage &&
            !invalidateAccountToken(sessionToken, generation)) checkGeneration();
        throw error;
      }
    }
    if (res.status === 204) {
      checkGeneration();
      if (updatesProgress) invalidateProgress();
      settlePending?.();
      return undefined as T;
    }
    const data = await res.json() as T;
    checkGeneration();
    if (updatesProgress) invalidateProgress();
    settlePending?.();
    return data;
  } catch (error) {
    settlePending?.(isDeletedPractice(error) ? undefined : error);
    throw error;
  }
}

/** Liveness check used to surface backend connectivity in the UI. */
export function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return request<HealthResponse>("/api/health", { signal, cache: "no-store" });
}

export type ChatRole = "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface ChatResponse {
  scenario_id: string;
  reply: string;
  opening: boolean;
}

export interface PracticeExercise {
  partner_line: string;
  task: string;
  hint: string;
  example: string;
  target?: { kind: string; form: string; context: string; instruction: string } | null;
}

/** A user-defined role-play scene generated by DeepSeek. */
export interface CustomScene {
  title: string;
  title_zh: string;
  partner_role: string;
  goal: string;
  persona: string;
  opening_line: string;
  practice_cues?: { keyword: string; meaning: string; sentence: string }[];
  rehearsal_theme?: string | null;
  practice_exercises?: PracticeExercise[];
  /** Short Chinese theme tag (display-only), e.g. "日常生活·邻里". */
  source?: string;
}

/** Expand a learner's short description into a full role-play scene. */
export function createCustomScene(
  description: string,
  signal?: AbortSignal,
): Promise<CustomScene> {
  return request<CustomScene>("/api/custom-scenario", {
    method: "POST",
    body: JSON.stringify({ description }),
    signal,
  });
}

/** The day's featured scene (cached server-side per day); `fresh` regenerates. */
export function getScenarioSuggestion(fresh = false, signal?: AbortSignal): Promise<CustomScene> {
  return request<CustomScene>(`/api/scenario-suggestion${fresh ? "?fresh=1" : ""}`, { signal, cache: fresh ? "no-store" : "default" });
}

export type CorrectionIssueKind = "grammar" | "expression";

export interface TurnCorrectionIssue {
  kind: CorrectionIssueKind;
  category?: CorrectionCategory | null;
  original: string;
  replacement: string;
  note: string;
}

export interface TurnCorrectionResponse {
  original: string;
  natural: boolean;
  suggestion: string;
  issues: TurnCorrectionIssue[];
  explanation: string;
  task_met?: boolean;
}

export interface TurnCorrectionPayload {
  scenario_id: string;
  text: string;
  previous_partner_message: string;
  replay_original?: string;
  custom?: CustomScene;
  practice_exercise?: PracticeExercise;
}

/** Analyse one learner turn without waiting for the end-of-session report. */
export function postTurnCorrection(
  payload: TurnCorrectionPayload,
  signal?: AbortSignal,
): Promise<TurnCorrectionResponse> {
  return request<TurnCorrectionResponse>("/api/turn-correction", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  }, 18_000);
}

export interface DictionaryEntry {
  query: string;
  phonetic: string;
  part_of_speech: string;
  meaning: string;
  example: string;
  example_zh: string;
}

export function postDictionaryLookup(
  query: string,
  signal?: AbortSignal,
): Promise<DictionaryEntry> {
  return request<DictionaryEntry>("/api/dictionary/lookup", {
    method: "POST",
    body: JSON.stringify({ query }),
    signal,
  }, 15_000);
}

/**
 * One role-play turn. Pass the conversation so far; an empty list asks the
 * backend for the scripted scene opener (no model call). Pass `custom` to
 * role-play a user-defined scene instead of a catalogue scenario.
 */
export function postChat(
  scenarioId: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  custom?: CustomScene,
): Promise<ChatResponse> {
  return request<ChatResponse>("/api/chat", {
    method: "POST",
    body: JSON.stringify({ scenario_id: scenarioId, messages: messages.slice(-40), custom }),
    signal,
  });
}

/**
 * Stream one role-play turn as plain-text deltas. `onText` receives the full
 * accumulated reply each time more arrives. Resolves with the final text.
 * Throws on any failure so the caller can fall back to {@link postChat}.
 */
export async function streamChat(
  scenarioId: string,
  messages: ChatMessage[],
  onText: (full: string) => void,
  signal?: AbortSignal,
  custom?: CustomScene,
): Promise<string> {
  const requestedAt = performance.now();
  const res = await fetch(`${BASE_URL}/api/chat/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "text/event-stream", "X-Client-Id": getClientId(), ...authHeader(), ...traceHeaders(signal) },
    body: JSON.stringify({ scenario_id: scenarioId, messages: messages.slice(-40), custom }),
    signal: withTimeout(signal, 60_000),
  });
  return readChatStream(res, onText, {requestedAt, interactionId: getInteraction(signal)});
}

export interface SkillScore {
  key: string;
  label_en: string;
  label_zh: string;
  score: number;
}

export type CorrectionCategory = "articles" | "tense" | "agreement" | "word_order" | "sentence_structure" | "prepositions" | "word_choice";

export interface Correction {
  original: string;
  suggestion: string;
  note: string;
  category?: CorrectionCategory | null;
  turn_index?: number | null;
  marked?: boolean;
  self_marked?: boolean;
}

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

/** Transcribe 16 kHz mono PCM via the backend (iFlytek ASR). */
export async function postAsr(
  pcm: ArrayBuffer,
  signal?: AbortSignal,
  onTransport?: (transport: "direct" | "buffered") => void,
  liveFailure?: AsrFallbackReason,
): Promise<string> {
  const generation = getAuthGeneration();
  assertAudioWithinLimit(pcm);
  assertAuthGeneration(generation, signal);
  if (isAsrQuotaCooling()) throw new AsrQuotaError();
  const interactionId = getInteraction(signal);
  if (liveFailure) {
    // The live route has already been tried. Recover the retained recording over HTTP.
    return postBufferedAsr(pcm, generation, liveFailure, 2, signal, onTransport);
  }
  let fallbackReason: AsrFallbackReason;
  const directStarted = performance.now();
  try {
    const text = await transcribeDirect(pcm, signal);
    onTransport?.("direct");
    assertAuthGeneration(generation, signal);
    const hasText = Boolean(text.trim());
    reportTiming("asr.attempt", performance.now() - directStarted, {
      engine: "xfyun", transport: "direct", interactionId, stage: "whole_clip", attempt: 1,
      audio_bytes: pcm.byteLength, result_class: hasText ? "nonempty" : "empty",
      ...(hasText ? { outcome: "ok" } : { outcome: "error", asr_reason: "empty" }),
    });
    if (hasText || !hasSustainedAudio(pcm)) return text;
    fallbackReason = "empty";
  } catch (error) {
    if (error instanceof DirectAsrCooldownError) {
      return postBufferedAsr(pcm, generation, "unavailable", 1, signal, onTransport);
    }
    onTransport?.("direct");
    const failure = asrFailure(error, signal, generation !== getAuthGeneration());
    fallbackReason = asrFallbackReason(failure.asr_reason);
    reportTiming("asr.attempt", performance.now() - directStarted, {
      engine: "xfyun", transport: "direct", interactionId, stage: "whole_clip", attempt: 1,
      audio_bytes: pcm.byteLength, fallback_reason: fallbackReason, ...failure,
    });
    if (isAsrQuotaError(error)) throw error;
    assertAuthGeneration(generation, signal);
    signal?.throwIfAborted();
    if ((error instanceof Error || error instanceof DOMException) && error.name === "AbortError") throw error;
  }
  return postBufferedAsr(pcm, generation, fallbackReason, 2, signal, onTransport);
}

async function postBufferedAsr(
  pcm: ArrayBuffer,
  generation: number,
  fallbackReason: AsrFallbackReason,
  attempt: number,
  signal?: AbortSignal,
  onTransport?: (transport: "direct" | "buffered") => void,
): Promise<string> {
  assertAuthGeneration(generation, signal);
  if (isAsrQuotaCooling()) throw new AsrQuotaError();
  const interactionId = getInteraction(signal);
  const bufferedStarted = performance.now();
  const requestSignal = withTimeout(signal, 45_000);
  onTransport?.("buffered");
  try {
    const headers = { "Content-Type": "application/octet-stream", "X-Client-Id": getClientId(), ...authHeader(), ...traceHeaders(signal) };
    assertAuthGeneration(generation, signal);
    const res = await fetch(`${BASE_URL}/api/asr`, {
      method: "POST",
      headers,
      body: pcm,
      signal: requestSignal,
    });
    assertAuthGeneration(generation, requestSignal);
    if (!res.ok) {
      let detail = "";
      try {
        const body = await res.clone().json() as { detail?: unknown };
        detail = typeof body.detail === "string" ? body.detail : "";
      } catch { /* non-JSON provider error */ }
      const provider = detail.match(/iFlytek ASR error (\d+)/);
      if (provider) throw asrProviderError(Number(provider[1]), detail);
      if (res.status === 408 || res.status === 504 || /timed? ?out|超时/i.test(detail)) {
        throw new DOMException("Recognition deadline", "TimeoutError");
      }
      throw new Error(`asr failed: ${res.status}`);
    }
    const data = (await res.json()) as { text: string };
    assertAuthGeneration(generation, requestSignal);
    const hasText = Boolean(data.text.trim());
    reportTiming("asr.attempt", performance.now() - bufferedStarted, {
      engine: "xfyun", transport: "buffered", interactionId, stage: "http_buffered", attempt,
      audio_bytes: pcm.byteLength, result_class: hasText ? "nonempty" : "empty", fallback_reason: fallbackReason,
      ...(hasText ? { outcome: "ok" } : { outcome: "error", asr_reason: "empty" }),
    });
    return data.text;
  } catch (error) {
    reportTiming("asr.attempt", performance.now() - bufferedStarted, {
      engine: "xfyun", transport: "buffered", interactionId, stage: "http_buffered", attempt,
      audio_bytes: pcm.byteLength, fallback_reason: fallbackReason,
      ...asrFailure(error, requestSignal, generation !== getAuthGeneration()),
    });
    assertAuthGeneration(generation, requestSignal);
    throw error;
  }
}

export interface PhonemeScore {
  label: string;
  ok: boolean;
}

export interface WordScore {
  word: string;
  score: number;
  phonemes?: PhonemeScore[];
}

export interface PronunciationResult {
  overall: number;
  accuracy: number;
  fluency: number;
  integrity: number;
  standard: number;
  words: WordScore[];
}

/** Score how well the given 16 kHz PCM reads `text` (iFlytek ISE). */
export async function postPronunciation(
  text: string,
  pcm: ArrayBuffer,
  signal?: AbortSignal,
  entry?: "turn_correction" | "follow_read",
): Promise<PronunciationResult> {
  const generation = getAuthGeneration();
  assertAudioWithinLimit(pcm);
  const query = new URLSearchParams({ text });
  if (entry) query.set("entry", entry);
  const init: RequestInit = {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream", "X-Client-Id": getClientId(), ...authHeader(), ...traceHeaders(signal) },
    body: pcm,
    signal: withTimeout(signal, 45_000),
  };
  assertAuthGeneration(generation, signal);
  const res = await fetch(`${BASE_URL}/api/pronunciation?${query.toString()}`, init);
  assertAuthGeneration(generation, signal);
  if (!res.ok) throw new Error(`pronunciation failed: ${res.status}`);
  const result = (await res.json()) as PronunciationResult;
  assertAuthGeneration(generation, signal);
  return result;
}

export interface ConversationHint {
  sentence: string;
  meaning?: string;
}

/** Suggest a few natural things the learner could say next. */
export async function postHint(
  scenarioId: string,
  messages: ChatMessage[],
  signal?: AbortSignal,
  custom?: CustomScene,
): Promise<ConversationHint[]> {
  const data = await request<{ suggestions: string[]; meanings?: Record<string, string> }>("/api/hint", {
    method: "POST",
    body: JSON.stringify({ scenario_id: scenarioId, messages: messages.slice(-40), custom }),
    signal,
  }, 15_000);
  return data.suggestions.map(sentence => ({ sentence, meaning: data.meanings?.[sentence] }));
}

export interface DailyLine {
  text: string;
  author: string;
  zh: string;
  usage?: string;
}

/** Ask DeepSeek for a fresh batch of short lines to shadow. */
export function getDailyLines(n = 5, signal?: AbortSignal): Promise<DailyLine[]> {
  return request<{ lines: DailyLine[] }>(`/api/daily-lines?n=${n}`, { signal }).then(
    (r) => r.lines,
  );
}

export interface InterviewResult {
  question: string;
  answer: string;
  score: number;
  level: string;
  feedback: string;
  sample_answer: string;
  sample_source?: "video_reference" | "ai_generated";
  sample_source_url?: string | null;
  sample_word_count?: number;
  sample_estimated_seconds?: number;
  reference_notes?: string | null;
  reference_answers?: string[];
}

export interface InterviewScore {
  overall: number;
  results: InterviewResult[];
  score_max?: 5 | 6;
  scoring_version?: string;
  scoring_basis?: "transcript";
}

export type InterviewCollection = "inspire" | "ets";
export type InterviewSource = InterviewCollection | "all";
export interface InterviewSetSummary {
  id: string;
  collection: InterviewCollection;
  episode: number | null;
  topic: string;
  topic_en: string;
  intro: string;
  question_count: number;
  source_title: string;
  source_url: string;
  source_kind: string;
  reviewed_at: string;
}
export interface InterviewDeck extends Omit<InterviewSetSummary, "id" | "question_count"> {
  set_id: string;
  questions: string[];
  hints: string[];
}
const INTERVIEW_SETS_TTL_MS = 5 * 60_000;
let interviewSetsCache: { at: number; sets: InterviewSetSummary[] } | null = null;
export function getInterviewSets(signal?: AbortSignal): Promise<InterviewSetSummary[]> {
  if (interviewSetsCache && Date.now() - interviewSetsCache.at < INTERVIEW_SETS_TTL_MS) {
    return Promise.resolve(interviewSetsCache.sets);
  }
  return request<{ sets: InterviewSetSummary[] }>("/api/interview/sets", { signal }).then(r => {
    interviewSetsCache = { at: Date.now(), sets: r.sets };
    return r.sets;
  });
}
export function getInterviewSet(
  setId?: string,
  signal?: AbortSignal,
  source: InterviewSource = "inspire",
): Promise<InterviewDeck> {
  const params = new URLSearchParams({ n: "4", ai: "false", source });
  if (setId) params.set("set_id", setId);
  return request<InterviewDeck>("/api/interview/questions?" + params.toString(), { signal, cache: setId ? "default" : "no-store" });
}

/** Take an Interview questions for the timed four-question drill. */
export function getInterviewQuestions(n = 4, signal?: AbortSignal): Promise<string[]> {
  return request<{ questions: string[] }>(`/api/interview/questions?n=${n}`, { signal, cache: "no-store" }).then(
    (r) => r.questions,
  );
}

/** Evaluate transcript language and organization; return practice feedback and samples. */
export function scoreInterview(
  items: { question: string; answer: string }[],
  signal?: AbortSignal,
  setId?: string,
): Promise<InterviewScore> {
  return request<InterviewScore>("/api/interview/score", {
    method: "POST",
    body: JSON.stringify({ items, set_id: setId }),
    signal,
  });
}

export interface PracticeRecord {
  id: number;
  kind: string;
  score: number;
  score_max?: number;
  title: string;
  created_at: string;
}

export interface PracticeDetail extends PracticeRecord { detail: string; }
export function getPracticeDetail(id: number, signal?: AbortSignal, createdAt?: string): Promise<PracticeDetail> {
  return request<PracticeDetail>(`/api/practice/${id}${recordCreationQuery(createdAt)}`, { signal });
}

export interface Stats {
  earned_badges?: string[];
  timezone?: string;
  local_date?: string;
  streak_days: number;
  today_count: number;
  today_goal: number;
  level: number;
  xp: number;
  xp_to_next: number;
  total_sessions: number;
  total_practice: number;
  words_count: number;
}

/** Save one practice result (pronunciation score / timed-Q&A result). */
export function savePractice(
  kind: string,
  score: number,
  title = "",
  detail = "",
  signal?: AbortSignal,
  clientRequestId?: string,
): Promise<PracticeRecord> {
  return request<PracticeRecord>("/api/practice", {
    method: "POST",
    body: JSON.stringify({ kind, score, title, detail, client_request_id: clientRequestId }),
    signal,
  });
}

export function getPractice(kind?: string, limit = 100, signal?: AbortSignal, force = false): Promise<PracticeRecord[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (kind) q.set("kind", kind);
  return readMetadata<PracticeRecord[]>(`/api/practice?${q.toString()}`, signal, force);
}

/** Real activity stats: streak, level/XP, today vs goal, totals. */
export function getStats(signal?: AbortSignal, force = false): Promise<Stats> {
  return readMetadata<Stats>("/api/stats", signal, force);
}

export interface SkillInsight {
  key: string;
  label_zh: string;
  label_en: string;
  avg: number; // mean score over recent sessions, 0-100
  delta: number; // later-half avg minus earlier-half avg (>0 improving)
  samples: number;
}

export interface Insights {
  available: boolean;
  sessions: number;
  overall_delta: number;
  weakest: SkillInsight | null;
  strongest: SkillInsight | null;
  skills: SkillInsight[]; // weakest first
}

/** Cross-session ability analysis: weakest dimension to focus on + per-skill trend. */
export function getInsights(signal?: AbortSignal, force = false): Promise<Insights> {
  return readMetadata<Insights>("/api/stats/insights", signal, force);
}

export interface ProgressSessions {
  sessions: SessionSummary[];
  insights: Insights;
  latest: { id: number; scores: SkillScore[] } | null;
  correction_focus?: { category: CorrectionCategory; sessions: number; turns: number; scenario_id: string }[];
}

export function getProgressSessions(signal?: AbortSignal, force = false): Promise<ProgressSessions> {
  return readMetadata<ProgressSessions>("/api/progress/sessions", signal, force);
}

export interface WordSource {
  key: string;
  title?: string;
  previous_partner_message?: string;
}

export interface WordCollectionOrigin {
  scenario_id?: string;
  source?: WordSource | null;
  custom_scene?: CustomScene;
  previous_partner_message?: string;
}

export interface WordCreate extends WordCollectionOrigin {
  text: string;
  topic?: string | null;
  meaning?: string;
  example?: string;
  kind?: string;
  defer_definition?: boolean;
  require_topic?: boolean;
}

export interface Word {
  id: number;
  text: string;
  meaning: string;
  review_translation?: string | null;
  example: string;
  scenario_id: string;
  source?: WordSource | null;
  topic?: string | null;
  familiarity?: "familiar" | "uncertain" | "forgot" | null;
  learning_pending?: boolean;
  kind: string; // "word" | "sentence"
  mastered: boolean;
  created_at: string;
  box?: number; // spaced-repetition Leitner box
  due_at?: string | null;
  last_reviewed?: string | null;
}

export function getWords(signal?: AbortSignal): Promise<Word[]> {
  return request<Word[]>("/api/words", { signal });
}

/** Explicit guest read, independent of the account store and its progress cache. */
export async function readGuestHistory(guestId: string, signal: AbortSignal) {
  async function list<T>(path: string): Promise<T[]> {
    const response = await fetch(BASE_URL + path, {
      headers: { "X-Client-Id": guestId, ...wordLearningHeader(path) },
      credentials: "omit",
      cache: "no-store",
      signal: withTimeout(signal, 12_000),
    });
    if (!response.ok) throw new ApiError("无法读取游客记录", response.status);
    return response.json() as Promise<T[]>;
  }
  const [sessions, practice, words] = await Promise.all([
    list<SessionSummary>("/api/sessions"),
    list<PracticeRecord>("/api/practice?limit=100"),
    list<Word>("/api/words"),
  ]);
  return { sessions, practice, words };
}

export function postWord(payload: WordCreate, signal?: AbortSignal): Promise<Word> {
  return request<Word>("/api/words", {
    method: "POST",
    body: JSON.stringify(payload),
    signal,
  });
}

export function fillWordDefinition(word: Pick<Word, "id" | "created_at">): Promise<Word> {
  return request(`/api/words/${word.id}/definition`, {
    method: "POST", body: JSON.stringify({ created_at: word.created_at }),
  }, 15_000);
}

/** Previously rated expressions whose spaced-repetition review is due. */
export function getDueWords(kind?: string, signal?: AbortSignal): Promise<Word[]> {
  const q = kind ? `?kind=${kind}` : "";
  return request<Word[]>(`/api/words/due${q}`, { signal });
}

export type ReviewChoice = boolean | "uncertain";
export type WordReviewActivity = "learn" | "learn_confirm" | "due" | "early";
export type WordRetestRating = "familiar" | "uncertain" | "forgot" | "unavailable" | "reinforced";
export type WordRetestLearningSnapshot = { learning: boolean; last_reviewed: string | null };

export interface WordRetestRound {
  id: string;
  words: number;
  sentences: number;
  familiar: number;
  uncertain: number;
  forgot: number;
  skipped: number;
  reinforcement_remaining?: number;
  reinforcement_deferred?: number;
  learning_pending_count?: number;
  confirmed_rating?: WordRetestRating | null;
  next_item: { position: number; word: Word; phase?: "assessment" | "reinforcement" } | null;
}

export interface WordRetestState {
  words: number;
  sentences: number;
  unadded_scene: number;
  round: WordRetestRound | null;
}

export function getWordRetest(signal?: AbortSignal): Promise<WordRetestState> {
  return request("/api/words/retest?spaced=true", { signal, cache: "no-store" });
}

export function startWordRetest(includeScene: boolean, replaceId?: string): Promise<WordRetestRound> {
  return request("/api/words/retest", {
    method: "POST", body: JSON.stringify({ include_scene: includeScene, replace_id: replaceId, spaced: true }),
  });
}

export function rateWordRetest(id: string, position: number, rating: WordRetestRating,
  learningSnapshot?: WordRetestLearningSnapshot): Promise<WordRetestRound> {
  const assessmentSnapshot = rating === "unavailable" || rating === "reinforced" ? undefined : learningSnapshot;
  return request(`/api/words/retest/${encodeURIComponent(id)}/items/${position}`, {
    method: "PATCH", body: JSON.stringify({ rating, spaced: true, learning_snapshot: assessmentSnapshot,
      followup: rating === "forgot" ? true : undefined }),
  });
}

export function reviewWord(id: number, choice: ReviewChoice, signal?: AbortSignal, clientRequestId?: string,
  createdAt?: string, activity?: WordReviewActivity): Promise<Word> {
  return request<Word>(`/api/words/${id}/review`, {
    method: "POST",
    body: JSON.stringify({ remembered: choice === true, client_request_id: clientRequestId, created_at: createdAt, activity,
      ...(choice === "uncertain" ? { uncertain: true } : {}) }),
    signal,
  });
}

export function patchWord(id: number, mastered: boolean, signal?: AbortSignal): Promise<Word> {
  return request<Word>(`/api/words/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ mastered }),
    signal,
  });
}

export function patchWordTopic(id: number, topic: string | null): Promise<Word> {
  return request<Word>(`/api/words/${id}`, { method: "PATCH", body: JSON.stringify({ topic }) });
}

export type WordDefinitionEdit = Partial<Pick<Word, "meaning" | "example">>;

export function patchWordDefinition(word: Pick<Word, "id" | "created_at">, changes: WordDefinitionEdit): Promise<Word> {
  return request<Word>(`/api/words/${word.id}`, {
    method: "PATCH", body: JSON.stringify({ ...changes, created_at: word.created_at }),
  });
}

export function patchWordTopicGroup(source: string, target: string | null): Promise<Word[]> {
  return request<Word[]>("/api/words/topics", { method: "PATCH", body: JSON.stringify({ source, target }) });
}

export function getWordTopics(signal?: AbortSignal): Promise<string[]> {
  return request("/api/words/topics", { signal, cache: "no-store" }, 12_000);
}

export function postWordTopic(name: string): Promise<string> {
  return request("/api/words/topics", { method: "POST", body: JSON.stringify({ name }) });
}

export function deleteWordTopic(source: string, target: string | null): Promise<Word[]> {
  return request("/api/words/topics", { method: "DELETE", body: JSON.stringify({ source, target }) });
}

export interface TranslationGrade {
  verdict: "equivalent" | "partial" | "different";
  feedback: string;
}

export function prepareWordTranslation(id: number, createdAt: string, signal: AbortSignal): Promise<{ translation: string | null }> {
  return request(`/api/words/${id}/translation-prompt`, {
    method: "POST", body: JSON.stringify({ created_at: createdAt }), signal,
  }, 15_000);
}

export function checkWordTranslation(id: number, answer: string, signal: AbortSignal, createdAt?: string): Promise<TranslationGrade> {
  return request<TranslationGrade>(`/api/words/${id}/translation`, {
    method: "POST", body: JSON.stringify({ answer, created_at: createdAt }), signal,
  }, 15_000);
}

export async function deleteWord(id: number, signal?: AbortSignal): Promise<void> {
  await request<void>(`/api/words/${id}`, { method: "DELETE", signal });
}

// --- Accounts (optional; the app also works anonymously per-device) ---

export interface AuthUser {
  id: number;
  email: string;
  display_name: string;
  avatar_url: string;
  created_at: string;
  is_admin?: boolean;
  email_verified?: boolean;
}

export const getAccountCapabilities = () => request<{ email_actions: boolean; account_data: boolean }>(
  "/api/auth/account-capabilities", { cache: "no-store" }, 3000,
);

export const exportAccountData = () => request<unknown>("/api/auth/me/export", { cache: "no-store" });
export const deleteAccount = (password: string) => request<void>("/api/auth/me", {
  method: "DELETE", body: JSON.stringify({ password }),
});
export const requestPasswordReset = (email: string) => request<void>("/api/auth/password-reset", {
  method: "POST", body: JSON.stringify({ email }),
});
export const requestEmailVerification = () => request<void>("/api/auth/email-verification", { method: "POST" });
export const confirmAccountEmailAction = (action: "reset" | "verify", token: string, password?: string) => request<void>(
  action === "reset" ? "/api/auth/password-reset/confirm" : "/api/auth/email-verification/confirm",
  { method: "POST", body: JSON.stringify({ token, password }) },
);

export interface AuthResponse {
  token: string;
  user: AuthUser;
  claim?: { protocol: number; claimed: boolean; migrated?: boolean } | null;
}

export interface GuestClaimCapability {
  transitionId: string;
  ticket: string;
}

/** Only a ticket for this registration allows writes to enter the account queue. */
export async function getGuestClaimCapability(transitionId: string): Promise<GuestClaimCapability | null> {
  try {
    const data = await request<{ protocol?: number; ticket?: unknown }>(
      "/api/auth/guest-capabilities",
      { cache: "no-store", headers: { "X-Claim-Transition": transitionId } },
      2000,
    );
    return data.protocol === 1 && typeof data.ticket === "string" && data.ticket
      ? { transitionId, ticket: data.ticket }
      : null;
  } catch {
    return null;
  }
}

/** Create an account; binds the current device's anonymous data to it. */
export function registerUser(
  email: string,
  password: string,
  signal?: AbortSignal,
  claim?: GuestClaimCapability | null,
): Promise<AuthResponse> {
  return request<AuthResponse>("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ email, password }),
    headers: claim ? {
      "X-Claim-Protocol": "1",
      "X-Claim-Transition": claim.transitionId,
      "X-Claim-Ticket": claim.ticket,
    } : undefined,
    signal,
  });
}

/** Log in to an existing account. */
export function loginUser(
  email: string,
  password: string,
  signal?: AbortSignal,
): Promise<AuthResponse> {
  return request<AuthResponse>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
    signal,
  });
}

/** The authenticated account; rejects if the token is missing or expired. */
export function getMe(signal?: AbortSignal): Promise<AuthUser> {
  return request<AuthUser>("/api/auth/me", { signal });
}

/** Edit the logged-in account's display name and/or avatar (a small data URL). */
export function updateProfile(
  patch: { display_name?: string; avatar_url?: string },
  signal?: AbortSignal,
): Promise<AuthUser> {
  return request<AuthUser>("/api/auth/me", {
    method: "PATCH",
    body: JSON.stringify(patch),
    signal,
  });
}
