/** Stable public API. Domain modules share the same transport and owner queues. */
export { ApiError } from "./httpCommon";
export { request } from "./httpClient";
export { withTimeout } from "./requestTimeout";
export type { ChatRole, CorrectionCategory, WordRecall, WordRetestRating, WordReviewActivity } from "./apiContract";
export {
  OwnerTransitionError, beginOwnerTransition, enableOwnerWriteQueue, completeOwnerTransition,
  endOwnerTransition, retryPendingOwnerWrites, flushPendingWrites,
} from "./ownerWrites";
export type { GuestRetry } from "./api/guestReceipt";
export * from "./api/account";
export * from "./api/coaching";
export * from "./api/conversation";
export * from "./api/guestHistory";
export * from "./api/health";
export * from "./api/interview";
export * from "./api/progress";
export * from "./api/sessions";
export * from "./api/speech";
export * from "./api/words";
