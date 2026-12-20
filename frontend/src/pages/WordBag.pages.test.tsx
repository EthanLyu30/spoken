import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { StudyPage, Word, WordPage } from "../lib/api";
import { clearToken } from "../lib/authToken";
import { rotateClientId } from "../lib/clientId";
import { batch, saveStudyPosition } from "../lib/wordStudy";
import { useWords } from "../store/words";
import WordBag from "./WordBag";

const stamp = "2026-12-12T08:00:00.000012";
const word = (id: number): Word => ({
  id, text: id === 1 ? "compass" : `entry ${id}`, meaning: id === 1 ? "指南针" : `表达 ${id}`,
  example: "", scenario_id: "", kind: "word", created_at: stamp, mastered: id > 7,
});
const first: WordPage = {
  items: Array.from({ length: 30 }, (_, i) => word(100 - i)),
  total: 100, word_count: 100, filtered: 100, offset: 0,
  after: { stamp, id: 71 }, before: null,
  topics: [{ name: "未分类", count: 100, inferred: true }], scene_id: null,
  learn: 7, due: 0, early: 0, next_due_at: null, mode: "translate", recall_count: 0,
};
const second: WordPage = {
  ...first, items: Array.from({ length: 30 }, (_, i) => word(70 - i)),
  offset: 30, after: { stamp, id: 41 }, before: { stamp, id: 70 },
};
const last: WordPage = {
  ...first, items: Array.from({ length: 10 }, (_, i) => word(10 - i)),
  offset: 90, after: null, before: { stamp, id: 10 },
};
const search: WordPage = { ...first, items: [word(1)], filtered: 1, after: null, learn: 1 };
const study: StudyPage = { items: [7, 6, 5, 4, 3].map(word), after: { stamp, id: 3 }, as_of: stamp, next_count: 2 };
const requests: { path: string; method: string; params: URLSearchParams; body: Record<string, unknown> }[] = [];
const sent = (path: string) => requests.filter(request => request.path === path);

beforeEach(() => {
  clearToken();
  localStorage.clear();
  rotateClientId();
  useWords.getState().reset();
  requests.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    const { pathname: path, searchParams: params } = new URL(url, location.href);
    const body = JSON.parse(String(init.body ?? "{}"));
    const method = init.method ?? "GET";
    requests.push({ path, method, params, body });
    if (path === "/api/words/topics") return Response.json([]);
    if (path === "/api/words" && method === "GET") return Response.json(first);
    if (path === "/api/words/query") {
      if (body.locate === 1) return Response.json(last);
      if (body.query === "compass") return Response.json(search);
      if (body.after?.id === 71) return Response.json(second);
      if (body.before?.id === 70) return Response.json(first);
    }
    if (path === "/api/words/study" && body.activity === "learn" && body.size === 5) return Response.json(study);
    if (path === "/api/words/lookup") {
      if (body.ids?.includes(1)) return Response.json([{ ...word(2), created_at: "2026-12-13" }, word(1)]);
      return Response.json(body.texts?.includes("compass") ? [word(1)] : []);
    }
    return new Response(null, { status: 400 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

function mount(route = "/words") {
  return render(<MemoryRouter initialEntries={[route]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
    <WordBag />
  </MemoryRouter>);
}

it("keeps the previous-page control when the last page shrinks after another tab deletes a card", async () => {
  const shifted = { ...last, items: [word(1)], offset: 29, total: 30, filtered: 30, before: { stamp, id: 1 } };
  useWords.setState({ words: shifted.items, library: shifted, fetchedOnce: true });
  mount();
  expect(screen.getByRole("button", { name: "上一页" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
});

it("does not show a lookup subset as a complete bag when the first load fails", async () => {
  useWords.setState({ words: [word(1)] });
  vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 503 }));
  mount();
  expect(await screen.findByRole("button", { name: "重试读取" })).toBeEnabled();
  expect(screen.queryByText("compass")).toBeNull();
  expect(screen.queryByRole("button", { name: /学习新收藏/ })).toBeNull();
});

it("never submits the last page's cursor under a different filter, even during debounce", async () => {
  mount();
  await screen.findByText("entry 100");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "compass" } });
  const next = screen.queryByRole("button", { name: "下一页" });
  if (next) expect(next).toBeDisabled();
  expect(screen.queryByText("entry 100")).toBeNull();
  expect(await screen.findByText("compass")).toBeVisible();
});

it("keeps a failed add draft and a failed search independently retryable", async () => {
  mount();
  await screen.findByText("entry 100");
  fireEvent.change(screen.getByLabelText("添加表达"), { target: { value: "not yet saved" } });
  fireEvent.click(screen.getByRole("button", { name: "添加" }));
  await screen.findByText(/已保留输入/);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unavailable" } });
  expect(await screen.findByRole("button", { name: "重试读取" })).toBeEnabled();
  expect(screen.getByLabelText("添加表达")).toHaveValue("not yet saved");
  expect(screen.queryByText("entry 100")).toBeNull();
});

it("renders one page at a time with the full queue count, then searches outside the loaded pages", async () => {
  mount();
  expect(await screen.findByText("entry 100")).toBeVisible();
  const library = within(screen.getByRole("region", { name: /全部收藏/ }));
  expect(library.getAllByRole("listitem")).toHaveLength(30);
  expect(screen.getByRole("button", { name: "学习新收藏 7" })).toBeEnabled();
  expect(sent("/api/words")).toHaveLength(1);
  expect(sent("/api/words")[0].params.get("limit")).toBe("30");
  expect(sent("/api/words/query")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(await screen.findByText("entry 70")).toBeVisible();
  expect(screen.queryByText("entry 100")).toBeNull();
  expect(library.getAllByRole("listitem")).toHaveLength(30);
  expect(sent("/api/words/query")[0]).toMatchObject({ method: "POST", body: { after: { stamp, id: 71 }, limit: 30 } });
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索收藏" }), { target: { value: "compass" } });
  expect(await screen.findByText("compass")).toBeVisible();
  expect(screen.getByRole("button", { name: "学习新收藏 1" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "下一页" })).toBeNull();
  expect(sent("/api/words/query").at(-1)?.body).toMatchObject({ query: "compass", limit: 30 });
  expect(sent("/api/words/query").at(-1)?.body.after).toBeUndefined();
});

it("locates an existing off-page entry without creating another copy", async () => {
  mount();
  await screen.findByText("entry 100");
  fireEvent.change(screen.getByLabelText("添加表达"), { target: { value: "compass" } });
  fireEvent.click(screen.getByRole("button", { name: "添加" }));
  expect(await screen.findByText(/已收藏过/)).toBeVisible();
  expect(sent("/api/words").some(request => request.method === "POST")).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "查看收藏" }));
  const located = await screen.findByRole("button", { name: /^compass/ });
  await waitFor(() => expect(located).toHaveFocus());
  expect(sent("/api/words/query").at(-1)?.body).toMatchObject({ locate: 1 });
});

it("opens the requested five-card Home group even when the list page has no learning cards", async () => {
  mount("/words?study=learn&size=5#wordbag-review");
  expect(await screen.findByRole("heading", { name: "entry 7" })).toBeVisible();
  expect(screen.getByText("第 1 / 5 条")).toBeVisible();
  expect(sent("/api/words/study")).toHaveLength(1);
  expect(sent("/api/words/study")[0]).toMatchObject({ method: "POST", body: { activity: "learn", size: 5 } });
  fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
  expect(await screen.findByText("entry 100")).toBeVisible();
  expect(sent("/api/words/study")).toHaveLength(1);
});

it("recovers an off-page second attempt by ID and skips a card with a reused ID", async () => {
  saveStudyPosition(batch([word(1), word(2)], 5, "translate", "learn"), 0, true, true);
  mount();
  const resume = await screen.findByRole("button", { name: /继续上次学习.*剩 1 条/ });
  expect(sent("/api/words/lookup")[0].body.ids).toEqual([1, 2]);
  expect(screen.queryByText("compass")).toBeNull();
  fireEvent.click(resume);
  expect(await screen.findByText(/第 2 次作答/)).toBeVisible();
  expect(screen.getByText("指南针")).toBeVisible();
  expect(screen.queryByText("compass")).toBeNull();
  expect(sent("/api/words/study")).toHaveLength(0);
});
