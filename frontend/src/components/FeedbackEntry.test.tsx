import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { PipFeedbackBubble } from "./FeedbackEntry";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("refreshes the home feedback pool when returning to the tab without polling", async () => {
  vi.useFakeTimers();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const fetcher = vi.fn(async () => Response.json({ status: "active", remaining: 150 }));
  vi.stubGlobal("fetch", fetcher);
  const home = render(<MemoryRouter><PipFeedbackBubble /></MemoryRouter>);
  await act(async () => {});
  expect(screen.getByText(/奖池剩余 ¥150/)).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
  expect(fetcher).toHaveBeenCalledTimes(1);

  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue("visible");
  fetcher.mockImplementation(async () => Response.json({ status: "active", remaining: 130 }));
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/奖池剩余 ¥130/)).toBeVisible();

  home.unmount();
  document.dispatchEvent(new Event("visibilitychange"));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("ignores an earlier pool response when the home tab is reopened during its load", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let finishFirst!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finishFirst = resolve; });
  const fetcher = vi.fn(async () => Response.json({ status: "active", remaining: 130 })).mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetcher);
  render(<MemoryRouter><PipFeedbackBubble /></MemoryRouter>);

  visibility.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  expect(await screen.findByText(/奖池剩余 ¥130/)).toBeVisible();

  await act(async () => finishFirst(Response.json({ status: "active", remaining: 150 })));
  expect(screen.getByText(/奖池剩余 ¥130/)).toBeVisible();
});
