import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import { DictionaryProvider } from "../components/dictionary/DictionaryProvider";
import { useWords } from "../store/words";
import Daily from "./Daily";

const api = vi.hoisted(() => ({
  getDailyLines: vi.fn(), getWords: vi.fn(), lookupWords: vi.fn(), postWord: vi.fn(), deleteWord: vi.fn(),
}));
vi.mock("../lib/api", async load => ({ ...await load<object>(), ...api }));

const mount = () => render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
  <DictionaryProvider><Daily /></DictionaryProvider>
</MemoryRouter>);

beforeEach(() => {
  useWords.getState().reset();
  vi.resetAllMocks();
  api.getWords.mockResolvedValue([]);
});

it("allows immediate collection when a complete library is already available", () => {
  useWords.setState({ fetchedOnce: true, words: [] });
  mount();
  expect(screen.getAllByTitle("收藏到生词本")[0]).toBeEnabled();
  expect(api.lookupWords).not.toHaveBeenCalled();
});

it("looks up the visible set once and removes only the daily copy of a phrase with multiple origins", async () => {
  const cafe = { id: 5, text: "One coffee, please.", kind: "sentence", scenario_id: "cafe",
    meaning: "一杯咖啡。", example: "", created_at: "2026-12-10", mastered: false };
  const daily = { ...cafe, id: 7, scenario_id: "", source: { key: "daily" } };
  const lines = [{ text: cafe.text, author: "A", zh: cafe.meaning }, { text: "Tea, please.", author: "A", zh: "一杯茶。" }];
  api.getDailyLines.mockResolvedValue(lines);
  api.lookupWords.mockReturnValueOnce(new Promise(() => {})).mockResolvedValueOnce([cafe, daily]);
  api.deleteWord.mockReturnValueOnce(new Promise(() => {}));
  mount();
  expect(screen.getAllByTitle("收藏到生词本").every(button => button.hasAttribute("disabled"))).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "AI 生成新句" }));
  const saved = await screen.findByRole("button", { name: "已收藏" });
  expect(api.getWords).not.toHaveBeenCalled();
  expect(api.lookupWords).toHaveBeenCalledTimes(2);
  expect(api.lookupWords.mock.calls[0][0].texts).toHaveLength(5);
  expect(api.lookupWords.mock.calls[0][1].aborted).toBe(true);
  expect(api.lookupWords.mock.calls[1][0].texts).toEqual(["One coffee, please.", "Tea, please."]);
  fireEvent.click(saved);
  expect(screen.getByRole("link", { name: "在生词本管理" })).toBeVisible();
  expect(useWords.getState().words).toEqual([cafe]);
  await waitFor(() => expect(api.deleteWord).toHaveBeenCalledExactlyOnceWith(daily));
  expect(api.postWord).not.toHaveBeenCalled();
});

it("keeps an optimistic addition cancellable before its server response arrives", async () => {
  api.lookupWords.mockResolvedValue([]);
  let finish!: () => void;
  api.postWord.mockImplementationOnce(payload => new Promise(resolve => {
    finish = () => resolve({ ...payload, id: 71, created_at: "2026-12-11", mastered: false, scenario_id: "", example: "" });
  }));
  mount();
  await waitFor(() => expect(screen.getAllByTitle("收藏到生词本")[0]).toBeEnabled());
  fireEvent.click(screen.getAllByTitle("收藏到生词本")[0]);
  fireEvent.click(screen.getByRole("button", { name: "已收藏" }));
  expect(useWords.getState().words).toEqual([]);
  await act(async () => finish());
  expect(api.deleteWord).toHaveBeenCalledWith(expect.objectContaining({ id: 71, source: { key: "daily" } }));
  expect(api.lookupWords).toHaveBeenCalledOnce();
});
