import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({
  getSessions: vi.fn(),
  getStats: vi.fn(),
  getPractice: vi.fn(),
}));
vi.mock("../lib/api", () => api);
import { useProfileData } from "./useProfileData";
import { invalidateProgress } from "../lib/progressCache";
import { invalidateGuestIdentity } from "../lib/authToken";
import { rotateClientId } from "../lib/clientId";
beforeEach(() => {
  vi.resetAllMocks();
  api.getSessions.mockResolvedValue([]);
  api.getStats.mockResolvedValue({ level: 3 });
  api.getPractice.mockResolvedValue([]);
});

it("clears displayed profile data immediately when the owner changes, including failed refetches", async () => {
  const { result, rerender } = renderHook(
    ({ owner }) => useProfileData(owner),
    { initialProps: { owner: 1 as number | null } },
  );
  await waitFor(() => expect(result.current.status).toBe("ready"));
  expect(result.current.stats?.level).toBe(3);
  api.getStats.mockRejectedValue(new Error("offline"));
  act(() => rerender({ owner: null }));
  expect(result.current.stats).toBeNull();
  await waitFor(() => expect(result.current.errors).toContain("stats"));
  expect(result.current.sessions).toEqual([]);
  expect(result.current.practice).toEqual([]);
});

it("keeps successful history visible when statistics fail or remain slow",async()=>{
  api.getSessions.mockResolvedValue([{id:77}]);
  api.getStats.mockRejectedValue(new Error("stats offline"));
  const {result}=renderHook(()=>useProfileData(7));
  await waitFor(()=>expect(result.current.sessions).toHaveLength(1));
  expect(result.current.status).toBe("ready");
  expect(result.current.errors).toContain("stats");
});

it("refreshes profile history after a background save invalidates progress",async()=>{
  const {result}=renderHook(()=>useProfileData(8));
  await waitFor(()=>expect(result.current.status).toBe("ready"));
  api.getPractice.mockResolvedValue([{id:8}]);
  act(()=>invalidateProgress());
  await waitFor(()=>expect(result.current.practice).toHaveLength(1));
});

it("paints a stored profile snapshot while its refresh is still pending",async()=>{
  const first=renderHook(()=>useProfileData(77));
  await waitFor(()=>expect(first.result.current.status).toBe("ready"));
  expect(first.result.current.stats?.level).toBe(3);
  first.unmount();
  api.getStats.mockReturnValue(new Promise(()=>{}));
  api.getSessions.mockReturnValue(new Promise(()=>{}));
  api.getPractice.mockReturnValue(new Promise(()=>{}));
  const second=renderHook(()=>useProfileData(77));
  expect(second.result.current.status).toBe("ready");
  expect(second.result.current.stats?.level).toBe(3);
  second.unmount();
});

it("clears the old practice streak from the mounted profile and the guest cache when the guest changes", async () => {
  rotateClientId();
  api.getStats.mockResolvedValue({ streak_days: 12 });
  const first = renderHook(() => useProfileData(null, false));
  await waitFor(() => expect(first.result.current.stats?.streak_days).toBe(12));

  api.getStats.mockReturnValue(new Promise(() => {}));
  act(() => { rotateClientId(); invalidateGuestIdentity(); });
  expect(first.result.current.stats).toBeNull();
  first.unmount();

  const next = renderHook(() => useProfileData(null, false));
  expect(next.result.current.stats).toBeNull();
  api.getStats.mockResolvedValue({ streak_days: 0 });
  act(() => next.result.current.reload());
  await waitFor(() => expect(next.result.current.stats?.streak_days).toBe(0));
});

it("loads only the hero statistics for the voice settings tab",async()=>{
  const {result}=renderHook(()=>useProfileData(9,false));
  await waitFor(()=>expect(result.current.stats?.level).toBe(3));
  expect(api.getSessions).not.toHaveBeenCalled();
  expect(api.getPractice).not.toHaveBeenCalled();
});
