import { request } from "../httpClient";

export interface HealthResponse {
  status: string;
  app: string;
}

/** Liveness check used to surface backend connectivity in the UI. */
export function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return request<HealthResponse>("/api/health", { signal, cache: "no-store" });
}
