import { getToken } from "./authToken";

export const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "";
export const DEFAULT_TIMEOUT = 60_000; // generous: DeepSeek replies can be slow
export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message);
    this.name = "ApiError";
  }
}

/** Bearer header when logged in; empty when browsing anonymously. */
export function authHeader(): Record<string, string> {
  const token = getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function wordLearningHeader(path: string): Record<string, string> {
  return /^\/api\/words(?:[/?]|$)/.test(path) ? { "X-Word-Learning": "1" } : {};
}

export async function requestError(response: Response, path: string, method = "GET"): Promise<ApiError> {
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
