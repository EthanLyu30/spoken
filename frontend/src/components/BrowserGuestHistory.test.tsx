import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrowserGuestHistory } from "./BrowserGuestHistory";
import { getClientId, rotateClientId } from "../lib/clientId";
import { clearToken, setToken } from "../lib/authToken";

afterEach(() => {
  cleanup();
  clearToken();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("reads an earlier visitor's records without using the signed-in account credential", async () => {
  localStorage.setItem("spoken-client-id", "previous-visitor");
  expect(getClientId()).toBe("previous-visitor");
  const next = rotateClientId();
  setToken("signed-in-account");
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const word = headers.get("X-Client-Id") === "previous-visitor"
      ? [{ id: 9, text: "visitor's phrase", meaning: "释义" }]
      : [];
    return Response.json(path.includes("/api/words") ? word : []);
  });
  vi.stubGlobal("fetch", fetcher);

  render(<BrowserGuestHistory />);
  expect(fetcher).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看本浏览器的游客记录" }));
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(screen.queryByText("visitor's phrase")).toBeNull();

  fireEvent.change(screen.getByLabelText("游客记录来源"), { target: { value: "1" } });
  expect(await screen.findByText(/visitor's phrase/)).toBeTruthy();
  expect(getClientId()).toBe(next);
  expect(fetcher).toHaveBeenCalledTimes(6);
  for (const [, init] of fetcher.mock.calls) {
    expect(new Headers(init?.headers).get("Authorization")).toBeNull();
    expect(init?.credentials).toBe("omit");
  }
});

it("pages only the selected guest's words, keeping the first page during retry", async () => {
  localStorage.setItem("spoken-client-id", "old-guest");
  const current = rotateClientId();
  setToken("signed-in-account");
  const after = { stamp: "2026-10-30T10:00:00.000012", id: 28 };
  let failedOnce = false;
  const fetcher = vi.fn(async (path: string, init?: RequestInit) => {
    if (!path.includes("/api/words?")) return Response.json([]);
    const guest = new Headers(init?.headers).get("X-Client-Id");
    const cursor = new URL(path, location.href).searchParams.get("before_id");
    if (guest !== "old-guest") return Response.json({ items: [], total: 0, word_count: 0, after: null });
    if (!cursor) return Response.json({ items: [{ id: 28, text: "first phrase" }], total: 2, word_count: 2, after });
    if (!failedOnce) {
      failedOnce = true;
      return new Response(null, { status: 503 });
    }
    return Response.json({ items: [{ id: 21, text: "earlier phrase" }], total: 2, word_count: 2, after: null });
  });
  vi.stubGlobal("fetch", fetcher);
  render(<BrowserGuestHistory />);
  fireEvent.click(screen.getByRole("button", { name: "查看本浏览器的游客记录" }));
  fireEvent.change(screen.getByLabelText("游客记录来源"), { target: { value: "1" } });
  expect(await screen.findByText("first phrase")).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(6);
  fireEvent.click(screen.getByRole("button", { name: "加载更早的收藏" }));
  const retry = await screen.findByRole("button", { name: "重试加载收藏" });
  expect(screen.getByText("first phrase")).toBeVisible();
  fireEvent.click(retry);
  expect(await screen.findByText("earlier phrase")).toBeVisible();
  expect(screen.getByText("first phrase")).toBeVisible();
  expect(screen.queryByRole("button", { name: "加载更早的收藏" })).toBeNull();
  expect(getClientId()).toBe(current);
  expect(fetcher).toHaveBeenCalledTimes(8);
  for (const [path, init] of fetcher.mock.calls.slice(-2)) {
    const params = new URL(path, location.href).searchParams;
    expect(params.get("before_id")).toBe("28");
    expect(params.get("before_time")).toBe(after.stamp);
    expect(new Headers(init?.headers).get("X-Client-Id")).toBe("old-guest");
    expect(new Headers(init?.headers).get("Authorization")).toBeNull();
    expect(init?.credentials).toBe("omit");
  }
});

it("drops late word pages after changing guest histories", async () => {
  localStorage.setItem("spoken-client-id", "other-guest");
  rotateClientId();
  let finish!: (response: Response) => void;
  let pending: AbortSignal | null | undefined;
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (!path.includes("/api/words?")) return Response.json([]);
    if (new Headers(init?.headers).get("X-Client-Id") === "other-guest")
      return Response.json({ items: [{ id: 4, text: "other guest" }], total: 1, word_count: 1, after: null });
    if (!path.includes("before_id")) return Response.json({
      items: [{ id: 12, text: "current guest" }], total: 2, word_count: 2, after: { id: 12, stamp: "2026-11-01" },
    });
    pending = init?.signal;
    return new Promise<Response>(resolve => { finish = resolve; });
  }));
  render(<BrowserGuestHistory />);
  fireEvent.click(screen.getByRole("button", { name: "查看本浏览器的游客记录" }));
  fireEvent.click(await screen.findByRole("button", { name: "加载更早的收藏" }));
  fireEvent.change(screen.getByLabelText("游客记录来源"), { target: { value: "1" } });
  expect(await screen.findByText("other guest")).toBeVisible();
  expect(pending?.aborted).toBe(true);
  await act(async () => finish(Response.json({ items: [{ id: 9, text: "late" }], total: 2, word_count: 2, after: null })));
  expect(screen.getByText("other guest")).toBeVisible();
  expect(screen.queryByText("current guest")).toBeNull();
  expect(screen.queryByText("late")).toBeNull();
});
