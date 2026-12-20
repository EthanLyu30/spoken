import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useWords } from "../store/words";
import { SceneBookmarks } from "./SceneBookmarks";

const api = vi.hoisted(() => ({ request: vi.fn(), lookupWords: vi.fn(), postWord: vi.fn() }));
vi.mock("../lib/api", () => api);

it("checks saved sentences as a batch on opening and preserves the custom origin for a new one", async () => {
  useWords.getState().reset();
  const custom = { key: "custom-test", title: "修车", sentences: [
    { id: "1", sentence: "How much?", meaning: "多少钱？" },
    { id: "2", sentence: "Can you fix it?", meaning: "能修好吗？" },
  ] };
  api.request.mockResolvedValue([custom, { key: "cafe", title: "点单", sentences: [
    custom.sentences[0], { id: "3", sentence: "A tea, please.", meaning: "一杯茶。" },
  ] }]);
  api.lookupWords.mockResolvedValue([{ id: 23, text: "How much?", scenario_id: "cafe", kind: "sentence",
    example: "", meaning: "多少钱？", mastered: false, created_at: "2026-10-10" }]);
  api.postWord.mockImplementation(async payload => ({ ...payload, id: 12, created_at: "2026-12-10", mastered: false }));
  render(<SceneBookmarks />);
  expect(api.lookupWords).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("场景收藏"));
  const summary = await screen.findByText(/修车 · 2 句/);
  expect(api.lookupWords).not.toHaveBeenCalled();
  fireEvent.click(summary);
  const group = within(summary.parentElement!);
  expect(await group.findByRole("button", { name: "已在生词本" })).toBeDisabled();
  expect(api.lookupWords).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ texts: ["How much?", "Can you fix it?"] }), expect.any(AbortSignal),
  );
  fireEvent.click(group.getByRole("button", { name: "加入复习" }));
  expect(api.postWord).toHaveBeenCalledExactlyOnceWith({
    text: "Can you fix it?", meaning: "能修好吗？", example: "Can you fix it?", kind: "sentence",
    scenario_id: "custom", topic: "修车", source: { key: "custom-test", title: "修车" },
  });
  await waitFor(() => expect(group.getAllByRole("button", { name: "已在生词本" })).toHaveLength(2));
});
