import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Word, WordPage } from "../lib/api";
import { clearToken } from "../lib/authToken";
import { rotateClientId } from "../lib/clientId";
import { batch, resumeBatch, saveStudyPosition } from "../lib/wordStudy";
import { useWords } from "./words";

const api = vi.hoisted(() => ({ getWords: vi.fn(), postWord: vi.fn(), lookupWords: vi.fn(), reviewWord: vi.fn(), getStudyWords: vi.fn() }));
vi.mock("../lib/api", async importOriginal => ({ ...await importOriginal<typeof import("../lib/api")>(), ...api }));
const bag = useWords.getState;
const word = (id: number): Word => ({ id, text: "test " + id, meaning: "测试", example: "", scenario_id: "",
  kind: "word", mastered: false, created_at: "2026-12-20T00:00:00" });
const page = (items: Word[]): WordPage => ({
  items, total: 3000, filtered: 3000, word_count: 2900, offset: 0, after: null, before: null, topics: [],
  scene_id: null, learn: 2990, due: 10, early: 10, next_due_at: null, mode: "translate", recall_count: 0,
});
const pending = () => Object.keys(localStorage).filter(k => k.startsWith("spoken-word-rating:"));
beforeEach(() => {
  clearToken(); localStorage.clear(); rotateClientId(); bag().reset(); vi.resetAllMocks();
  api.getWords.mockResolvedValue(page([word(1)]));
});
afterEach(() => { vi.restoreAllMocks(); });

it("never rewrites a full snapshot on load, receipt, or a UI-only update", async () => {
  localStorage.setItem("spoken-words", "old");
  const storage = vi.spyOn(Storage.prototype, "setItem");
  await bag().refresh();
  api.reviewWord.mockResolvedValue(word(1));
  await bag().review(word(1), true, "saved");
  useWords.setState({ error: true });
  expect(storage.mock.calls.some(([name]) => name === "spoken-words")).toBe(false);
  expect(storage.mock.calls.some(([name]) => name.startsWith("spoken-word-rating:"))).toBe(true);
  expect(localStorage.getItem("spoken-words")).toBe("old");
  expect(pending()).toEqual([]);
});

it("replays a pending rating hidden behind another page, retaining its receipt on lookup failure", async () => {
  useWords.setState({ words: [word(900)] });
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(word(900));
  await expect(bag().review(word(900), true, "pending")).rejects.toThrow("offline");
  bag().reset();
  api.lookupWords.mockRejectedValueOnce(new Error("offline")).mockResolvedValue([word(900)]);
  await bag().refresh();
  expect(pending()).toHaveLength(1);
  await bag().refresh();
  expect(api.lookupWords).toHaveBeenLastCalledWith({ ids: [900] }, undefined);
  await vi.waitFor(() => expect(pending()).toEqual([]));
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  expect(api.reviewWord.mock.calls[0]).toEqual(api.reviewWord.mock.calls[1]);
  expect(bag().library?.items.map(w => w.id)).toEqual([1]);
});

it("does not replay against a recycled id or drop a live pending intent merely missing from a filter", async () => {
  useWords.setState({ words: [word(15)] });
  api.reviewWord.mockRejectedValueOnce(new Error("offline"));
  await expect(bag().review(word(15), true, "stale")).rejects.toThrow("offline");
  api.lookupWords.mockResolvedValue([{ ...word(15), created_at: "2026-12-20T00:00:01" }]);
  await bag().refresh(undefined, { query: "other" });
  expect(api.lookupWords).toHaveBeenCalledTimes(1);
  expect(api.reviewWord).toHaveBeenCalledTimes(1);
  expect(pending()).toHaveLength(0);
});

it("does not accumulate old pages, accept older results, or leak late lookups across owners", async () => {
  let resolve!: (page: WordPage) => void;
  api.getWords.mockReturnValueOnce(new Promise<WordPage>(r => { resolve = r; }));
  const old = bag().refresh(undefined, { query: "a" });
  await bag().refresh(undefined, { query: "b" });
  resolve(page([word(90)]));
  await old;
  expect(bag().words).toEqual([word(1)]);
  api.getWords.mockResolvedValueOnce(page([word(2)]));
  await bag().refresh();
  expect(bag().words).toEqual([word(2)]);
  api.lookupWords.mockResolvedValue([word(100)]);
  const request = bag().lookup(["test 100"]);
  bag().reset();
  await request.catch(() => undefined);
  expect(bag().words).toEqual([]);
  expect(bag().library).toBeNull();
});

it("marks the initial snapshot stale if a save completes while it is loading", async () => {
  let resolve!: (page: WordPage) => void;
  api.getWords.mockReturnValueOnce(new Promise<WordPage>(r => { resolve = r; }));
  const load = bag().refresh();
  api.postWord.mockResolvedValue(word(1));
  await bag().collect({ text: word(1).text });
  resolve(page([]));
  await load;
  expect(bag().words).toEqual([word(1)]);
  expect(bag().libraryDirty).toBe(true);
});

it("chunks large exact lookups and loads a study batch without replacing the displayed page", async () => {
  await bag().refresh();
  api.lookupWords.mockResolvedValueOnce([word(20)]).mockResolvedValueOnce([]);
  await bag().lookup(Array.from({ length: 65 }, (_, n) => "test " + n));
  expect(api.lookupWords.mock.calls.map(([body]) => body.texts.length)).toEqual([64, 1]);
  api.getStudyWords.mockResolvedValue({ items: [word(70)], as_of: "2026-12-20T01:00:00", next_count: 0 });
  await bag().study({ activity: "due", size: 5 });
  expect(bag().library?.items).toEqual([word(1)]);
  api.reviewWord.mockResolvedValue(word(70));
  await bag().review(word(70), true, "live");
  expect(api.reviewWord).toHaveBeenCalledTimes(1);
});

it("keeps unfinished off-page groups when switching activities before any grades are saved", async () => {
  await bag().refresh();
  const group = batch([word(70), word(71)], 5, "translate", "learn");
  api.getStudyWords.mockResolvedValueOnce({ items: group.words }).mockResolvedValueOnce({ items: [word(99)] });
  await bag().study({ activity: "learn", size: 5 });
  saveStudyPosition(group, 0, true, true);
  await bag().study({ activity: "due", size: 5 });
  expect(resumeBatch(bag().words, "learn")).toMatchObject({ secondTry: true, words: group.words });
});

it("retains only active lookup matches outside the page, preserving shared subscriptions", async () => {
  await bag().refresh();
  const a = new AbortController(), b = new AbortController();
  api.lookupWords.mockResolvedValue([word(70)]);
  await bag().lookup(["test 70"], false, a.signal);
  await bag().lookup(["test 70"], false, b.signal);
  a.abort();
  expect(bag().words).toContainEqual(word(70));
  b.abort();
  expect(bag().words).toEqual([word(1)]);
});

it("recognizes the legacy API only on an unsupported lookup, never on server or network errors", async () => {
  api.lookupWords.mockRejectedValueOnce({ status: 500 }).mockRejectedValueOnce({ status: 405 });
  api.getWords.mockResolvedValue([word(70), word(3)]);
  await expect(bag().lookup(["test 70"])).rejects.toMatchObject({ status: 500 });
  expect(api.getWords).not.toHaveBeenCalled();
  await expect(bag().lookup(["test 70"])).resolves.toEqual([word(70)]);
  expect(bag().fetchedOnce).toBe(true);
  expect(bag().words).toHaveLength(2);
});
