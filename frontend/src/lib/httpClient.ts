/**
 * Backend API client.
 *
 * In dev, requests to `/api/*` are proxied to the FastAPI server by Vite
 * (see vite.config.ts). In other environments, set VITE_API_BASE_URL.
 */
import { accountTokenExpired, getToken, getAuthGeneration, assertAuthGeneration, invalidateAccountToken, subscribeAuthGeneration } from "./authToken";
import { deviceTimezone, learningDay } from "./learningDay";
import { getClientId } from "./clientId";
import { withTimeout } from "./requestTimeout";
import { invalidateProgress, progressGeneration, subscribeProgress } from "./progressCache";
import { ReadResource } from "./readResource";
import { traceHeaders } from "./telemetry";
import { isDeletedPractice } from "./practiceRecordStatus";
import { ApiError, authHeader, BASE_URL, DEFAULT_TIMEOUT, requestError, wordLearningHeader } from "./httpCommon";
import {
  currentTransition, latestTransitionOutcome, queuedWrite, scheduleLateClaimRetry, retainLateClaimedWrite,
  isOwnerWrite, isWordPreparation, bindsHistoryIdentity, historyReceipt, pendingWrites,
} from "./ownerWrites";

// These endpoints return public content independent of the learner. Ordinary
// cross-origin GETs can reach them without a CORS preflight.
const PUBLIC_READS = new Set(["/api/health", "/api/scenario-suggestion", "/api/interview/sets", "/api/interview/questions"]);
const metadata = new ReadResource();
subscribeAuthGeneration(() => metadata.clear());
subscribeProgress(() => metadata.clear());

// Share the fact that a live request succeeded, never the response or identity.
// Cached reads do not emit this signal.
const responses = new EventTarget();
export function onBackendResponse(listener: () => void, signal: AbortSignal) {
  responses.addEventListener("online", listener, { once: true, signal });
}

export async function readMetadata<T>(path: string, signal?: AbortSignal, force = false, timeoutMs = DEFAULT_TIMEOUT): Promise<T> {
  const auth = getAuthGeneration();
  const device = getClientId();
  // getClientId may itself reconcile a changed guest identity.
  assertAuthGeneration(auth, signal);
  const progress = progressGeneration();
  const day = learningDay();
  const valid = () => auth === getAuthGeneration() && progress === progressGeneration()
    && day === learningDay() && device === getClientId() && auth === getAuthGeneration();
  const key = JSON.stringify([auth, device, progress, day, BASE_URL, path]);
  return metadata.read(key, sharedSignal => request<T>(path, { signal: sharedSignal }, timeoutMs), valid, signal, force);
}

/**
 * Combine the caller's abort signal with a timeout so a hung request fails
 * cleanly (surfaced as an error the UI can show) instead of spinning forever.
 */
export async function request<T>(path: string, init?: RequestInit, timeoutMs = DEFAULT_TIMEOUT): Promise<T> {
  const generation = getAuthGeneration();
  // Reading the durable guest ID may synchronously invalidate this tab before
  // its storage event arrives. Never queue or send the previous owner's data.
  const requestGuestId = getClientId();
  assertAuthGeneration(generation, init?.signal ?? undefined);
  const ownerWrite = isOwnerWrite(path, init);
  const updatesProgress = init?.method && init.method !== "GET" &&
    /^\/api\/(sessions|practice|words)(\/|$)/.test(path) && !isWordPreparation(path);
  // Only a guest write can be waiting for a guest→account transition. If a
  // token is already present (e.g. account B), keep that write under B and do
  // not adopt someone else's in-flight registration.
  const receipt = ownerWrite ? historyReceipt(path, init) : undefined;
  const transition = ownerWrite && !getToken() ? currentTransition(receipt) : null;
  // A write from a different guest must never adopt this transition. Account
  // writes also bypass it; they keep their own token identity.
  const matchingTransition = transition && transition.guestId === requestGuestId ? transition : null;
  if (matchingTransition) return queuedWrite<T>(matchingTransition, path, init);
  const guestWrite = ownerWrite && !getToken();
  const priorOutcome = guestWrite ? latestTransitionOutcome() : null;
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
    const entry: { error: unknown | null; receipt?: string } = { error: null, receipt };
    pendingWrites.set(settled, entry);
    settlePending = (error) => {
      entry.error = generation === getAuthGeneration() ? error ?? null : null;
      if (!error && entry.receipt && generation === getAuthGeneration()) {
        for (const [key, previous] of pendingWrites) {
          if (previous.error && previous.receipt === entry.receipt) pendingWrites.delete(key);
        }
      }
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
    if (route !== "/api/health" && !init?.signal?.aborted) responses.dispatchEvent(new Event("online"));
    if (updatesProgress) invalidateProgress();
    settlePending?.();
    return data;
  } catch (error) {
    const retiredRating = receipt && /^\/api\/words\/\d+\/review$/.test(path) &&
      error instanceof ApiError && (error.status === 404 || error.code === "word_changed");
    settlePending?.(isDeletedPractice(error) || retiredRating ? undefined : error);
    throw error;
  }
}
