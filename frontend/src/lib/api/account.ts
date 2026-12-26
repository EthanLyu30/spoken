import { request } from "../httpClient";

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
