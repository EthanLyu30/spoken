import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  getPractice: vi.fn().mockResolvedValue([]),
  getSessions: vi.fn().mockResolvedValue([]),
  getStats: vi.fn().mockResolvedValue(null),
  getWords: vi.fn().mockResolvedValue([]),
  speakText: vi.fn(),
}));
vi.mock("../lib/api", async (load) => ({
  ...(await load<object>()),
  ...mocks,
}));
vi.mock("../components/EChart", () => ({ EChart: ({ option }: { option: unknown }) => <pre data-testid="practice-chart">{JSON.stringify(option)}</pre> }));
vi.mock("../lib/speech", () => ({
  listBrowserVoices: () => [],
  primeBrowserVoices: vi.fn(),
  speakText: mocks.speakText,
}));
import Profile from "./Profile";
import { BuddyHero } from "../components/BuddyHero";
import { useWords } from "../store/words";

it("does not claim practice history is empty while its request is still pending",async()=>{
  mocks.getPractice.mockReturnValueOnce(new Promise(()=>{}));
  render(<MemoryRouter><Profile/></MemoryRouter>);
  expect(await screen.findByRole("heading",{name:"练习记录"})).toBeVisible();
  expect(screen.queryByText(/还没有跟读/)).not.toBeInTheDocument();
  expect(screen.getByText("正在读取练习记录…")).toBeVisible();
});

it("keeps successful history without claiming a zero streak when statistics fail",async()=>{
  mocks.getStats.mockRejectedValueOnce(new Error("offline"));
  render(<MemoryRouter><Profile/></MemoryRouter>);
  expect(await screen.findByRole("heading",{name:"成就徽章"})).toBeVisible();
  expect(screen.queryByText(/点燃你的第一团火苗/)).not.toBeInTheDocument();
  expect(screen.getByText("统计暂时无法读取，已加载的记录仍可查看。")).toBeVisible();
  expect(within(screen.getByText("三日连击").parentElement!).getByText("状态待更新")).toBeVisible();
});

it("shows the authoritative conversation total rather than the recent-history length",async()=>{
  mocks.getStats.mockResolvedValueOnce({total_sessions:78});
  render(<MemoryRouter><Profile/></MemoryRouter>);
  expect(await screen.findByText("78")).toBeVisible();
});

it("lets the user cancel a preview while audio is being prepared", async () => {
  let finish:()=>void=()=>{};
  const stop=vi.fn(()=>finish());
  mocks.speakText.mockReturnValueOnce({done:new Promise<void>(resolve=>{finish=resolve;}),stop});
  const user=userEvent.setup();
  render(<MemoryRouter initialEntries={["/me?tab=voice"]}><Profile /></MemoryRouter>);
  await user.click(screen.getByRole("button",{name:"试听"}));
  await user.click(screen.getByRole("button",{name:"停止试听"}));
  expect(stop).toHaveBeenCalledOnce();
  expect(await screen.findByRole("button",{name:"试听"})).toBeEnabled();
});

it("keeps the settings link and only browser and optional local voice engines on the separate settings tab", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/me?tab=voice"]}>
      <Profile />
    </MemoryRouter>,
  );
  expect(
    screen.getByRole("heading", { name: "让声音，适合你的节奏。" }),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: "装扮商店" })).toHaveAttribute("href", "/me?tab=shop");
  expect(screen.queryByRole("button", { name: /云端语音/ })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /浏览器语音/ })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: /本地 AI 语音/ })).toBeVisible();
  expect(screen.getByRole("slider", { name: "朗读语速" })).toBeVisible();
  expect(screen.getByRole("slider", { name: "朗读音调" })).toBeVisible();
  await user.click(screen.getByRole("link", { name: "资料与成就" }));
  expect(
    await screen.findByRole("heading", { name: "成就徽章" }),
  ).toBeVisible();
  await user.click(screen.getByRole("button", { name: "查看全部徽章" }));
  expect(await screen.findByText("升级达人")).toBeVisible();
});

it("scrolls to badges after switching from the voice settings tab", async () => {
  const scroll = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: scroll,
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter initialEntries={["/me?tab=voice"]}>
      <Profile />
    </MemoryRouter>,
  );
  await user.click(screen.getByRole("link", { name: "成就徽章" }));
  await screen.findByRole("heading", { name: "成就徽章" });
  expect(scroll).toHaveBeenCalled();
});

it("keeps five-point and legacy six-point interview history on separate native axes", async () => {
  mocks.getPractice.mockResolvedValueOnce([
    { id: 1, kind: "interview", score: 5, score_max: 5, title: "new", created_at: "2026-10-30" },
    { id: 2, kind: "interview", score: 3, score_max: 5, title: "new", created_at: "2026-10-29" },
    { id: 3, kind: "interview", score: 6, title: "old", created_at: "2026-10-28" },
    { id: 4, kind: "interview", score: 4, title: "old", created_at: "2026-10-27" },
  ]);
  render(<MemoryRouter><Profile /></MemoryRouter>);
  expect(await screen.findByText(/访谈内容参考分 · \/5/)).toBeVisible();
  expect(screen.getByText(/旧版访谈参考分 · \/6/)).toBeVisible();
  const charts = screen.getAllByTestId("practice-chart").map((node) => JSON.parse(node.textContent ?? "{}"));
  expect(charts.find((chart) => chart.yAxis.max === 5).series[0].data).toEqual([3, 5]);
  expect(charts.find((chart) => chart.yAxis.max === 6).series[0].data).toEqual([4, 6]);
});

it("uses lifetime badge keys even when recent lists are empty", async () => {
  mocks.getStats.mockResolvedValueOnce({earned_badges:["pronunciation_90"], total_sessions:0});
  render(<MemoryRouter><Profile/></MemoryRouter>);
  expect(await screen.findByText("1/12")).toBeVisible();
});

it("uses the profile's word total without fetching the library", async () => {
  useWords.getState().reset();
  mocks.getWords.mockClear();
  mocks.getStats.mockResolvedValueOnce({ words_count: 341 });
  render(<MemoryRouter><Profile /></MemoryRouter>);
  expect(await screen.findByText("341")).toBeVisible();
  expect(mocks.getWords).not.toHaveBeenCalled();
});

it("uses separate totals for all profile entries and the hero's words and phrases", async () => {
  useWords.getState().reset();
  mocks.getStats.mockResolvedValueOnce({ words_count: 415 }).mockResolvedValueOnce({ total_sessions: 84 });
  mocks.getWords.mockResolvedValueOnce({
    items: [{ id: 12, text: "latte", kind: "word", meaning: "拿铁", scenario_id: "cafe",
      created_at: "2026-12-10", mastered: false, example: "" }],
    total: 415, word_count: 312, after: { stamp: "2026-12-10", id: 12 },
  });
  await useWords.getState().refresh();
  const hero = render(<MemoryRouter><BuddyHero greeting="Good morning" /></MemoryRouter>);
  expect(await screen.findByText("312")).toBeVisible();
  hero.unmount();
  render(<MemoryRouter><Profile /></MemoryRouter>);
  expect(await screen.findByText("84")).toBeVisible();
  expect(screen.getByText("415")).toBeVisible();
});
