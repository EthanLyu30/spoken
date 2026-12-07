/** Canonical current-page credentials. Only explicit reconciliation reads storage. */
import { rotateClientId } from "./clientId";

export const TOKEN_KEY = "spoken-token";
let initialized = false;
let currentToken: string | null = null;
let memoryOverride = false;
let generation = 0;
type Listener = (external: boolean) => void;
const listeners = new Set<Listener>();

/** These unverified claims only guide local session handling. The server authorizes requests. */
function readClaims(token: string | null): { sub?: unknown; ver?: unknown; exp?: unknown } | null {
  if (!token) return null;
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "=")));
  } catch {
    return null;
  }
}

export function tokenCacheIdentity(token: string | null): { subject: string; version: string } | null {
  const payload = readClaims(token);
  return typeof payload?.sub === "string" && payload.sub
    ? { subject: payload.sub, version: typeof payload.ver === "string" ? payload.ver : "" }
    : null;
}

export function accountTokenExpired(token: string): boolean {
  const exp = readClaims(token)?.exp;
  // Give small client clock differences a chance to be resolved by the server.
  return typeof exp === "number" && Number.isFinite(exp) && Date.now() - 60_000 >= exp * 1000;
}

export function getToken(): string | null {
  if (!initialized) {
    initialized = true;
    try { currentToken = localStorage.getItem(TOKEN_KEY); } catch { /* RAM guest */ }
  }
  return currentToken;
}
export function getAuthGeneration(): number { getToken(); return generation; }
/** Retain workflow identity across awaits, including transport fallback chains. */
export function assertAuthGeneration(expected: number, signal?: AbortSignal): void {
  signal?.throwIfAborted();
  if (expected !== getAuthGeneration()) throw new DOMException("Identity changed", "AbortError");
}
export function subscribeAuthGeneration(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
/** Device identity changes matter only while using the guest credential. */
export function invalidateGuestIdentity(): void {
  if (getToken()) return;
  generation++;
  for (const listener of listeners) listener(true);
}
function adopt(token: string | null, external: boolean): boolean {
  if (token === getToken()) return false;
  generation++;
  currentToken = token;
  for (const listener of listeners) listener(external);
  return true;
}
export function reconcileAuthToken(): boolean {
  if (memoryOverride) return false;
  try { return adopt(localStorage.getItem(TOKEN_KEY), true); }
  catch { return false; }
}
export function setToken(token: string): void {
  getToken();
  try {
    localStorage.setItem(TOKEN_KEY, token);
    memoryOverride = false;
  } catch {
    memoryOverride = true;
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* RAM override wins */ }
  }
  adopt(token, false);
}
export function clearToken(): void {
  getToken();
  try { localStorage.removeItem(TOKEN_KEY); memoryOverride = false; }
  catch { memoryOverride = true; }
  adopt(null, false);
}

export function invalidateAccountToken(token: string, expectedGeneration: number): boolean {
  // Another tab may have written a new credential before its storage event arrives.
  reconcileAuthToken();
  if (expectedGeneration !== getAuthGeneration() || token !== getToken()) return false;
  rotateClientId();
  clearToken();
  return true;
}
