import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearToken, setToken } from "../lib/authToken";
import { invalidateProgress } from "../lib/progressCache";
import { BackendStatus } from "./BackendStatus";
import { DailyStudy } from "./StudyInsights";

const reads: string[] = [];
beforeEach(() => {
  clearToken();
  invalidateProgress();
  reads.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    reads.push(url);
    return Response.json({ learn: 1, due: 6, scene: null, focus: null });
  }));
});
afterEach(() => { cleanup(); clearToken(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("uses a successful study read as the connection probe and shares a fresh plan on quick returns", async () => {
  const view = <MemoryRouter><DailyStudy/><BackendStatus/></MemoryRouter>;
  const first = render(view);
  await screen.findByText(/复习 6 条/);
  await screen.findByText("服务已连接");
  expect(reads).toEqual(["/api/progress/study"]);
  first.unmount();
  render(view);
  await screen.findByText(/复习 6 条/);
  expect(reads).toHaveLength(1);
  act(() => invalidateProgress());
  await screen.findByText(/复习 6 条/);
  expect(reads).toHaveLength(2);
  act(() => setToken("new-account"));
  await screen.findByText(/复习 6 条/);
  expect(reads).toHaveLength(3);
});

it("still probes health on an otherwise silent page, and cancels it on unmount", async () => {
  vi.useFakeTimers();
  const first = render(<BackendStatus/>);
  first.unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(reads).toHaveLength(0);
  render(<BackendStatus/>);
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(reads).toEqual(["/api/health"]);
  expect(screen.getByText("服务已连接")).toBeVisible();
});
