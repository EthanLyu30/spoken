import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import Home from "./Home";

const loaded = vi.hoisted(() => ({ scenes: vi.fn(), prep: vi.fn(), conversation: vi.fn() }));
const claim = vi.hoisted(() => vi.fn());
const activity = vi.hoisted(() => ({ streakDays: 12 as number | undefined }));
const attendance = vi.hoisted(() => ({ streak: 4 as number | undefined, checkedIn: false, goalCount: 3 }));
vi.mock("./Scenes", () => { loaded.scenes(); return { default: () => null }; });
vi.mock("./PracticePrep", () => { loaded.prep(); return { default: () => null }; });
vi.mock("./Conversation", () => { loaded.conversation(); return { default: () => null }; });
vi.mock("../components/DailyScenePick", () => ({ DailyScenePick: () => null }));
vi.mock("../hooks/useProfileData", () => ({
  useProfileData: () => ({ stats: { today_goal: 3, today_count: 3, streak_days: activity.streakDays }, errors: [], reload: vi.fn() }),
}));
vi.mock("../hooks/useRewardWallet", () => ({
  useRewardWallet: () => ({
    wallet: attendance.streak === undefined ? null : { date: "2026-11-29", streak: attendance.streak, coins: 25, checkin_coins: 5, checked_in: attendance.checkedIn,
      goal_count: attendance.goalCount, goal_target: 3, goal_coins: 15, goal_claimed: false, weekly: { goals: [] } },
    pending: false, notice: "", error: "", refresh: vi.fn(), change: claim,
  }),
}));
vi.mock("../components/BackendStatus", () => ({ BackendStatus: () => null }));
vi.mock("../components/FeedbackEntry", () => ({ PipFeedbackBubble: () => null }));

afterEach(() => { activity.streakDays = 12; attendance.streak = 4; attendance.checkedIn = false; attendance.goalCount = 3; });

it("keeps today's progress and the reward on the same Beijing day", () => {
  attendance.goalCount = 0;
  render(<MemoryRouter><Home /></MemoryRouter>);
  expect(screen.getByRole("progressbar", { name: /今日已完成 0 次/ })).toHaveAttribute("aria-valuenow", "0");
  expect(screen.getByRole("button", { name: /练习 0\/3/ })).toBeDisabled();
  expect(screen.queryByText(/今天的目标已完成/)).not.toBeInTheDocument();
});

it("routes speaking and vocabulary review to different destinations and preloads the scenes", async () => {
  render(<MemoryRouter><Home /></MemoryRouter>);
  const link = screen.getByRole("link", { name: "选个场景" });
  expect(link).toHaveAttribute("href", "/scenes");
  expect(screen.getByRole("link", { name: "重温表达" })).toHaveAttribute("href", "/words#wordbag-review");
  try {
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    fireEvent.focus(link);
    await vi.dynamicImportSettled();
    expect(loaded.scenes).not.toHaveBeenCalled();
    expect(loaded.prep).not.toHaveBeenCalled();
    expect(loaded.conversation).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
  fireEvent.focus(link);
  await vi.dynamicImportSettled();
  expect(loaded.scenes).toHaveBeenCalledOnce();
  expect(loaded.prep).not.toHaveBeenCalled();
  expect(loaded.conversation).not.toHaveBeenCalled();
});

it("shows check-in in the hero without a separate practice streak and keeps daily rewards below", () => {
  render(<MemoryRouter><Home /></MemoryRouter>);
  const hero = within(screen.getByRole("region", { name: "今天，开口就好。" }));
  const checkIn = within(hero.getByRole("region", { name: "每日签到" }));
  expect(checkIn.queryByText(/连续练习/)).not.toBeInTheDocument();
  expect(checkIn.getByRole("status")).toHaveTextContent("连续签到 4 天");
  fireEvent.click(checkIn.getByRole("button", { name: "签到 +5 金币" }));
  expect(claim).toHaveBeenCalledWith("/checkin?expected_day=2026-11-29", { method: "POST" }, expect.any(String));
  expect(hero.queryByRole("link", { name: /逛商店/ })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: /逛商店/ })).toHaveAttribute("href", "/me?tab=shop");
  expect(screen.getByRole("link", { name: /本周挑战/ })).toHaveAttribute("href", "/me?tab=shop#weekly-challenges");
  expect(screen.getByRole("button", { name: "领目标奖 +15 金币" })).toBeEnabled();
});

it("flips zero to one on the first confirmed sign-in even when the practice streak is already one", () => {
  activity.streakDays = 1;
  attendance.streak = 0;
  const { rerender } = render(<MemoryRouter><Home /></MemoryRouter>);
  const checkIn = screen.getByRole("region", { name: "每日签到" });
  const signIn = within(checkIn);
  expect(signIn.getByRole("status")).toHaveTextContent("连续签到 0 天");
  fireEvent.click(signIn.getByRole("button", { name: "签到 +5 金币" }));
  expect(checkIn.querySelector(".home-calendar-fold")).toBeNull();

  attendance.streak = 1;
  attendance.checkedIn = true;
  rerender(<MemoryRouter><Home /></MemoryRouter>);
  expect(signIn.getByRole("status")).toHaveTextContent("连续签到 1 天");
  expect(checkIn.querySelector(".home-calendar-old-top")).toHaveTextContent("0");
  expect(checkIn.querySelector(".home-calendar-new-bottom")).toHaveTextContent("1");
  expect(signIn.getByRole("button", { name: "今日已签到" })).toBeDisabled();
  expect(signIn.queryByText(/连续练习/)).not.toBeInTheDocument();
});

it("flips only changed check-in digits and ignores practice updates and identical refresh results", () => {
  attendance.streak = undefined;
  const { rerender } = render(<MemoryRouter><Home /></MemoryRouter>);
  const checkIn = screen.getByRole("region", { name: "每日签到" });
  const redraw = () => rerender(<MemoryRouter><Home /></MemoryRouter>);
  attendance.streak = 12;
  redraw();
  expect(checkIn.querySelectorAll(".home-calendar-digit")).toHaveLength(2);
  expect(checkIn.querySelector(".home-calendar-fold")).toBeNull();

  activity.streakDays = 13;
  redraw();
  expect(checkIn.querySelector(".home-calendar-fold")).toBeNull();

  attendance.streak = undefined;
  redraw();
  attendance.streak = 13;
  redraw();
  expect(within(checkIn).getByRole("status")).toHaveTextContent("连续签到 13 天");
  expect(checkIn.querySelectorAll(".home-calendar-digit:has(.home-calendar-fold)")).toHaveLength(1);

  const previousLeaf = checkIn.querySelector(".home-calendar-fold");
  redraw();
  expect(checkIn.querySelector(".home-calendar-fold")).toBe(previousLeaf);

  attendance.streak = undefined;
  redraw();
  attendance.streak = 13;
  redraw();
  expect(checkIn.querySelector(".home-calendar-fold")).toBeNull();
});
