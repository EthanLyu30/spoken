import { expect, it } from "vitest";
import type { Word } from "./api";
import { savedExpressions } from "./wordOrigin";

const sentence: Word = { id: 1, text: "Can you help?", kind: "sentence", scenario_id: "cafe",
  created_at: "2026-12-12T10:00:00", example: "", meaning: "", mastered: false };

it("resolves an existing collection by source regardless of historical duplicate order", () => {
  const daily = { ...sentence, id: 2, scenario_id: "", source: { key: "daily" } };
  const hotel = { ...sentence, id: 3, scenario_id: "hotel" };
  for (const rows of [[daily, hotel, sentence], [hotel, sentence, daily]]) {
    expect(savedExpressions(rows, "daily").get(sentence.text)).toBe(daily);
    expect(savedExpressions(rows, "cafe").get(sentence.text)).toBe(sentence);
    expect(savedExpressions(rows, "airport").get(sentence.text)).toBeNull();
    expect(savedExpressions(rows, "cafe").has("a different phrase")).toBe(false);
  }
});

it("requires a choice for indistinguishable duplicates and supports a single legacy collection", () => {
  expect(savedExpressions([sentence, { ...sentence, id: 4 }], "cafe").get(sentence.text)).toBeNull();
  const legacy = { ...sentence, scenario_id: "" };
  expect(savedExpressions([legacy], "daily").get(sentence.text)).toBe(legacy);
  expect(savedExpressions([sentence], "daily").get(sentence.text)).toBeNull();
});
