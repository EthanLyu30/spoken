import { assertAuthGeneration } from "../authToken";
import { browserGuestHistoryIds } from "../clientId";
import { deviceTimezone } from "../learningDay";
import { withTimeout } from "../requestTimeout";
import { BASE_URL, requestError, wordLearningHeader } from "../httpCommon";
import { traceHeaders } from "../telemetry";

// Explicit retries in guest history must never pick up an account's Bearer
// token, or retry a claimed guest's write without the claim check.
export type GuestRetry = { guestId: string; generation: number; signal: AbortSignal };
export async function submitGuestReceipt<T>(retry: GuestRetry, path: string, body: string): Promise<T> {
  const { guestId, generation, signal } = retry;
  if (!browserGuestHistoryIds().includes(guestId)) throw new Error("游客记录来源已变更");
  assertAuthGeneration(generation, signal);
  const response = await fetch(BASE_URL + path, {
    method: "POST", credentials: "omit", body, signal: withTimeout(signal, 12_000),
    headers: { "Content-Type": "application/json", "X-Client-Id": guestId, "X-Claim-Protocol": "1",
      "X-Timezone": deviceTimezone(), ...wordLearningHeader(path), ...traceHeaders(signal) },
  });
  if (!response.ok) {
    const error = await requestError(response, path, "POST");
    assertAuthGeneration(generation, signal);
    throw error;
  }
  const result = await response.json() as T;
  assertAuthGeneration(generation, signal);
  return result;
}
