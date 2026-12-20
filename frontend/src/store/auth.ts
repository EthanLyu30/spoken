import { create } from "zustand";
import {
  getGuestClaimCapability, getMe, loginUser, registerUser, updateProfile as updateProfileApi,
  beginOwnerTransition, completeOwnerTransition, enableOwnerWriteQueue, flushPendingWrites, retryPendingOwnerWrites,
  type AuthUser, ApiError,
} from "../lib/api";
import { clearToken, setToken, getToken, getAuthGeneration, invalidateAccountToken, subscribeAuthGeneration, tokenCacheIdentity } from "../lib/authToken";
import { rotateClientId } from "../lib/clientId";
import { useWords } from "./words";
import { useSession } from "./session";
import { invalidateProgress } from "../lib/progressCache";
import { flushGuestConversations } from "../lib/reportDraft";
import { pendingScores, sendScore } from "../lib/pronunciationSaves";

interface AuthState {
  user: AuthUser | null;
  generation: number;
  resolving: boolean;
  resolutionError: boolean;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string) => Promise<void>;
  logout: () => void;
  refresh: () => Promise<void>;
  updateProfile: (patch: { display_name?: string; avatar_url?: string }) => Promise<void>;
}
const USER_KEY = "spoken-user";

function readCachedUser(token: string | null): AuthUser | null {
  const subject = tokenCacheIdentity(token)?.subject;
  if (!subject) return null;
  try {
    const parsed = JSON.parse(localStorage.getItem(USER_KEY) ?? "null") as
      | { subject?: string; user?: AuthUser }
      | null;
    if (parsed?.subject === subject && typeof parsed.user?.id === "number") return parsed.user;
  } catch {
    /* fall through to the minimal account identity */
  }
  const id = Number(subject);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  // Decode only the stable subject for owner-scoped reads. Display metadata is
  // refreshed from the server; the bearer token remains the authorization.
  return { id, email: "", display_name: "", avatar_url: "", created_at: "" };
}
function writeCachedUser(token: string | null, user: AuthUser | null): void {
  try {
    const subject = tokenCacheIdentity(token)?.subject;
    if (!subject || !user) localStorage.removeItem(USER_KEY);
    else localStorage.setItem(USER_KEY, JSON.stringify({ subject, user }));
  } catch {
    /* UI-only cache; the token remains authoritative. */
  }
}
let operation = 0;
let refreshRevision = 0;
function resetOwner() {
  invalidateProgress();
  useWords.getState().reset();
  useSession.getState().clear();
}
// A UI-only snapshot is keyed by the bearer token's subject. Display metadata
// is still refreshed from `/auth/me`; every data request remains token-scoped.
const initialToken = getToken();
export const useAuth = create<AuthState>((set, get) => ({
  // The snapshot only avoids a blank account area on reload. Backend calls keep
  // using the bearer token, and a 401 still clears it below.
  user: readCachedUser(initialToken),
  generation: getAuthGeneration(),
  resolving: false,
  resolutionError: false,
  login: async (email, password) => {
    const revision = ++operation;
    const generation = getAuthGeneration();
    const { token, user } = await loginUser(email, password);
    if (revision !== operation || generation !== getAuthGeneration()) return;
    setToken(token);
    writeCachedUser(token, user);
    set({ user, resolving: false, resolutionError: false });
    void useWords.getState().refresh();
    void retryPendingOwnerWrites();
  },
  register: async (email, password) => {
    // A duplicate click must not advance the operation counter before the
    // transition gate rejects it; otherwise the first successful response is
    // treated as stale and its token is discarded.
    const transition = beginOwnerTransition(false);
    const revision = ++operation;
    const generation = getAuthGeneration();
    const isCurrent = () => revision === operation && generation === getAuthGeneration();
    try {
      // Until the backend can prove a claim after a lost response, new writes
      // must stay guest-visible rather than waiting for an unverifiable owner.
      const claim = await getGuestClaimCapability(transition.id);
      if (!isCurrent()) {
        completeOwnerTransition("unknown", undefined, "registration was superseded", transition.id);
        return;
      }
      // Drain durable submissions before enabling the transition queue. A write
      // inside that queue must wait for registration and would deadlock here.
      const checkpoints = await flushGuestConversations(transition.guestId, generation);
      for (const row of pendingScores()) {
        if (!isCurrent() || row.owner !== "guest:" + transition.guestId) break;
        await sendScore(row);
      }
      if (isCurrent()) await useWords.getState().flushGuestReviews(transition.guestId, generation);
      if (!isCurrent()) {
        completeOwnerTransition("unknown", undefined, "registration was superseded", transition.id);
        return;
      }
      if (claim) enableOwnerWriteQueue(transition.id);
      else if (checkpoints.size) enableOwnerWriteQueue(transition.id, [...checkpoints.keys()]);
      // Save completed practice and words before moving the guest history.
      await flushPendingWrites();
      if (!isCurrent()) {
        completeOwnerTransition("unknown", undefined, "registration was superseded", transition.id);
        return;
      }
      const response = await registerUser(
        email,
        password,
        undefined,
        claim,
      );
      const { token, user } = response;
      if (!isCurrent()) {
        completeOwnerTransition("unknown", undefined, "registration was superseded", transition.id);
        return;
      }
      const migrated = response.claim?.claimed === true || response.claim?.migrated === true;
      if (migrated) for (const settle of checkpoints.values()) settle();
      setToken(token);
      writeCachedUser(token, user);
      set({ user, resolving: false, resolutionError: false });
      // A ticketless upgrade cannot follow an unconfirmed migration.
      const claimConfirmed = migrated || (response.claim == null && !checkpoints.size);
      completeOwnerTransition(
        claimConfirmed ? "success" : "failed",
        claimConfirmed ? user.id : undefined,
        claimConfirmed
          ? undefined
          : "server did not confirm the guest claim",
        transition.id,
        response.claim?.claimed === true,
      );
      void useWords.getState().refresh();
      void retryPendingOwnerWrites();
    } catch (error) {
      completeOwnerTransition("failed", undefined, error instanceof Error ? error.message : "registration failed", transition.id);
      throw error;
    }
  },
  logout: () => {
    operation++;
    clearToken();
    writeCachedUser(null, null);
    set({ user: null, resolving: false, resolutionError: false });
    resetOwner();
    rotateClientId();
    void useWords.getState().refresh();
  },
  refresh: async () => {
    const token = getToken();
    if (!token) {
      if (get().user) { set({ user: null }); resetOwner(); }
      writeCachedUser(null, null);
      set({ resolving: false, resolutionError: false });
      return;
    }
    const generation = getAuthGeneration();
    const revision = ++refreshRevision;
    // A cached snapshot is UI-only. Validate it in the background so the page
    // can paint immediately; only a missing snapshot needs a visible spinner.
    if (!get().user) set({ resolving: true, resolutionError: false });
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const user = await Promise.race([
        getMe(controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("Account resolution timed out"));
          }, 12_000);
        }),
      ]);
      if (generation !== getAuthGeneration() || revision !== refreshRevision) return;
      writeCachedUser(token, user);
      set({ user, resolving: false, resolutionError: false });
      void retryPendingOwnerWrites();
    } catch (error) {
      if (generation !== getAuthGeneration() || revision !== refreshRevision) return;
      if (error instanceof ApiError && error.status === 401) {
        if (invalidateAccountToken(token, generation)) void useWords.getState().refresh();
      } else {
        // Keep a cached account usable during a transient outage; the token is
        // retained and the next refresh can recover it.
        set({ resolving: false, resolutionError: !get().user });
      }
    } finally {
      clearTimeout(timer);
    }
  },
  updateProfile: async (patch) => {
    const generation = getAuthGeneration();
    const user = await updateProfileApi(patch);
    if (generation === getAuthGeneration()) {
      writeCachedUser(getToken(), user);
      set({ user });
    }
  },
}));

subscribeAuthGeneration(() => {
  operation++;
  refreshRevision++;
  resetOwner();
  const token = getToken();
  if (!token) writeCachedUser(null, null);
  const cached = readCachedUser(token);
  useAuth.setState({
    user: cached,
    generation: getAuthGeneration(),
    resolving: !!token && !cached,
    resolutionError: false,
  });
});
