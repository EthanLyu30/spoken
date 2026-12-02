import { expect, it } from "vitest";
import type { Word } from "./api";
import { matchesReviewAnswer, reviewPrompt } from "./wordReview";

it.each([
  { text: "invoice", meaning: "发票 (ＩＮＶＯＩＣＥ)", review_translation: null },
  { text: "single room", meaning: "单人间", review_translation: "单人间single   room" },
])("does not offer a translation prompt containing $text verbatim", fields => {
  const word: Word = { id: 1, kind: "phrase", example: "", scenario_id: "", created_at: "", mastered: false, ...fields };
  expect(reviewPrompt(word, "translate")).toBeNull();
});

it("sends question versus non-question punctuation to grading in either direction", () => {
  expect(matchesReviewAnswer("You are coming？", "You are coming.")).toBe(false);
  expect(matchesReviewAnswer("You are coming?!", "You are coming.")).toBe(false);
  expect(matchesReviewAnswer("You are coming.", "You are coming?")).toBe(false);
  expect(matchesReviewAnswer("You are coming", "You are coming?")).toBe(false);
  expect(matchesReviewAnswer("Could you open the door", "Could you open the door?")).toBe(false);
  expect(matchesReviewAnswer("Could you open the door？", "Could you open the door?")).toBe(true);
});
