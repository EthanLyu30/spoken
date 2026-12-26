import { expect, it } from "vitest";
import * as api from "./api";
import * as account from "./api/account";
import * as chat from "./api/conversation";
import * as sessions from "./api/sessions";
import * as coaching from "./api/coaching";
import * as interview from "./api/interview";
import * as progress from "./api/progress";
import * as speech from "./api/speech";
import * as words from "./api/words";
import * as guest from "./api/guestHistory";
import { request } from "./httpClient";
import { ApiError } from "./httpCommon";

it("keeps one public entry point and the original request and error identities", () => {
  expect(api.request).toBe(request);
  expect(api.ApiError).toBe(ApiError);
  for (const domain of [account, chat, sessions, coaching, interview, progress, speech, words, guest]) {
    for (const [name, value] of Object.entries(domain)) {
      expect(api[name as keyof typeof api], name).toBe(value);
    }
  }
  expect(api).not.toHaveProperty("submitGuestReceipt");
});
