import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useRewardWallet } from "./useRewardWallet";
import { request } from "../lib/api";
import { invalidateProgress } from "../lib/progressCache";

vi.mock("../lib/api", () => ({ request: vi.fn(), ApiError: Error }));

it("refreshes the reward when a background save completes during the first read", async () => {
  let finish!: (wallet: { goal_count: number }) => void;
  const slow = new Promise<{ goal_count: number }>(resolve => { finish = resolve; });
  vi.mocked(request).mockReturnValueOnce(slow).mockResolvedValueOnce({ goal_count: 3 });
  const hook = renderHook(() => useRewardWallet());
  await act(async () => {
    invalidateProgress();
    finish({ goal_count: 2 });
  });
  expect(hook.result.current.wallet?.goal_count).toBe(3);
  hook.unmount();
});

it("refreshes an open rewards page at Beijing midnight without relying on a focus event", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-13T15:59:58Z"));
  const read = vi.mocked(request);
  read.mockReset();
  read.mockResolvedValueOnce({ date: "2026-12-13", checked_in: true })
    .mockResolvedValueOnce({ date: "2026-12-14", checked_in: false });
  const hook = renderHook(() => useRewardWallet());
  try {
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(hook.result.current.wallet?.checked_in).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_100));
    expect(hook.result.current.wallet?.checked_in).toBe(false);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    hook.unmount();
    vi.useRealTimers();
  }
});
