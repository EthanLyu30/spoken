import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";
import WordBag from "./WordBag";
import { ApiError, checkWordTranslation, prepareWordTranslation, type Word } from "../lib/api";
import { useWords } from "../store/words";
import { getClientId, rotateClientId } from "../lib/clientId";
import { clearToken, setToken } from "../lib/authToken";
vi.mock("../lib/speech", () => ({ speakText: vi.fn() }));
vi.mock("../lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/api")>(),
  checkWordTranslation: vi.fn(),
  prepareWordTranslation: vi.fn(),
}));
const collect = vi.fn();
const review = vi.fn();
const last_reviewed = "2026-10-01";
const modeLabels = { flip: "翻卡回忆", translate: "看中文写英文", cloze: "关键词填空" };
const rated = () => review.mock.calls.map(([word, choice]) => [word.id, choice]);

async function openFilters(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByRole("group", { name: "复习方式" })) await user.click(screen.getByRole("button", { name: /筛选与题型/ }));
}

async function pickMode(user: ReturnType<typeof userEvent.setup>, mode: keyof typeof modeLabels) {
  await openFilters(user);
  await user.click(within(screen.getByRole("group", { name: "复习方式" })).getByRole("button", { name: modeLabels[mode] }));
}

async function pickTopic(user: ReturnType<typeof userEvent.setup>, name: string) {
  await openFilters(user);
  await user.click(within(screen.getByRole("group", { name: "话题" })).getByRole("button", { name }));
}
async function pickKind(user: ReturnType<typeof userEvent.setup>, name: "全部" | "单词与短语" | "句子") {
  await openFilters(user);
  await user.click(within(screen.getByRole("group", { name: "表达类型" })).getByRole("button", { name }));
}

async function deferAndMarkForgotten(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
}

beforeEach(() => {
  clearToken();
  localStorage.clear();
  rotateClientId();
  collect.mockReset();
  review.mockReset();
  vi.mocked(checkWordTranslation).mockReset();
  vi.mocked(prepareWordTranslation).mockReset();
  useWords.setState({
    words: [],
    topics: [],
    topicsError: false,
    refreshTopics: vi.fn().mockResolvedValue(undefined),
    define: vi.fn().mockResolvedValue(undefined),
    fetchedOnce: true,
    error: false,
    ensureLoaded: vi.fn(),
    collect,
    review,
  });
});

it("allows the first word to be added to an empty bag", async () => {
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <WordBag />
    </MemoryRouter>,
  );
  await user.type(
    screen.getByRole("textbox", { name: "添加表达" }),
    "recommend{Enter}",
  );
  expect(collect).toHaveBeenCalledWith({ text: "recommend", kind: "word", defer_definition: true }, expect.any(Function));
});

const sampleWord: Word = { id: 1, text: "carry-on", meaning: "随身行李", example: "", topic: "出差",
  scenario_id: "airport", kind: "word", mastered: false, created_at: last_reviewed };

it("searches English, meanings, topics and original sources within the selected type and study queue", async () => {
  const user = userEvent.setup();
  useWords.setState({ words: [sampleWord, { ...sampleWord, id: 2, text: "Can I check in?", kind: "sentence",
    meaning: "我能办理值机吗？" }, { ...sampleWord, id: 3, text: "daily", meaning: "每天", topic: "日常",
    scenario_id: "", source: { key: "daily" } }] });
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  const field = screen.getByRole("searchbox", { name: "搜索收藏" });
  await pickKind(user, "单词与短语");
  for (const value of [" ＣARRY-on ", "随身", "机场值机", "出差"]) {
    fireEvent.change(field, { target: { value } });
    expect(screen.getByText("carry-on")).toBeVisible();
    expect(screen.queryByText("daily")).not.toBeInTheDocument();
    expect(screen.queryByText("Can I check in?")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "学习新收藏 1" })).toBeEnabled();
  }
  fireEvent.change(field, { target: { value: "每日金句" } });
  expect(screen.getByText("daily")).toBeVisible();
  expect(screen.queryByText("carry-on")).not.toBeInTheDocument();
  await pickTopic(user, "出差");
  expect(screen.getByRole("button", { name: "学习新收藏 0" })).toBeDisabled();
  expect(screen.getByText(/没有匹配的收藏/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "清空搜索" }));
  expect(field).toHaveFocus();
  expect(screen.getByText("carry-on")).toBeVisible();
  expect(screen.queryByText("daily")).not.toBeInTheDocument();
});

it("bounds large list rendering while preserving the entire queue and locating an off-page duplicate", async () => {
  const user = userEvent.setup();
  const words = Array.from({ length: 1200 }, (_, index) => ({ ...sampleWord, id: index + 1, text: "entry " + (index + 1) }));
  useWords.setState({ words });
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  const library = within(screen.getByRole("region", { name: /全部收藏/ }));
  expect(library.getAllByRole("listitem").length).toBeLessThan(100);
  expect(screen.getByRole("button", { name: "学习新收藏 1200" })).toBeEnabled();
  await user.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.queryByText("entry 1")).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("添加表达"), "entry 1200{Enter}");
  await user.click(screen.getByRole("button", { name: "查看收藏" }));
  expect(screen.getByRole("button", { name: /^entry 1200/ })).toHaveFocus();
  expect(library.getAllByRole("listitem").length).toBeLessThan(100);
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索收藏" }), { target: { value: "entry 400" } });
  expect(screen.getByText("entry 400")).toBeVisible();
  expect(screen.queryByRole("button", { name: "下一页" })).not.toBeInTheDocument();
});

it.each([["learn", 5], ["review", 8]] as const)("opens the requested %s batch once after loading from Home", async (study, size) => {
  const user = userEvent.setup();
  useWords.setState({ words: [], fetchedOnce: false });
  render(<MemoryRouter initialEntries={[{ pathname: "/words", search: `?study=${study}&size=${size}`, hash: "#wordbag-review" }]}>
    <WordBag />
  </MemoryRouter>);
  const words = Array.from({ length: 16 }, (_, index) => ({
    ...sampleWord, id: index + 1, text: "entry " + (index + 1), ...(study === "review" ? { last_reviewed } : {}),
  }));
  act(() => useWords.setState({ words, fetchedOnce: true }));
  expect(await screen.findByText(`第 1 / ${size} 条`)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  expect(screen.getByRole("heading", { name: /把好表达/ })).toHaveFocus();
  expect(screen.queryByText(`第 1 / ${size} 条`)).not.toBeInTheDocument();
});

it("keeps an empty Home review shortcut on the list instead of opening an early review", () => {
  useWords.setState({ words: [{ ...sampleWord, last_reviewed, familiarity: "familiar", due_at: "2099-12-31" }] });
  render(<MemoryRouter initialEntries={["/words?study=review&size=8#wordbag-review"]}><WordBag /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "提前复习 1" })).toBeEnabled();
});

it("waits for a fresh library before consuming a Home shortcut on a warm cache", async () => {
  const ensureLoaded = vi.fn((force?: boolean) => {
    if (force) useWords.setState({ refreshing: true });
  });
  useWords.setState({ words: [{ ...sampleWord, text: "outdated" }], ensureLoaded });
  render(<MemoryRouter initialEntries={["/words?study=learn&size=5"]}><WordBag /></MemoryRouter>);
  expect(ensureLoaded).toHaveBeenCalledWith(true);
  expect(screen.queryByText("试着回忆")).not.toBeInTheDocument();
  act(() => useWords.setState({ words: [{ ...sampleWord, text: "updated" }], refreshing: false }));
  expect(await screen.findByRole("heading", { name: "updated" })).toBeVisible();
});

it("keeps a Home shortcut's second attempt when returning through browser history", async () => {
  const user = userEvent.setup();
  useWords.setState({ words: [sampleWord] });
  function HistoryControls() {
    const navigate = useNavigate();
    const { search, hash } = useLocation();
    return <><button onClick={() => navigate(-1)}>后退</button><output>{search}{hash}</output></>;
  }
  render(<MemoryRouter initialEntries={["/", "/words?study=learn&size=5&from=home#wordbag-review"]}>
    <HistoryControls />
    <Routes><Route path="/" element={<h1>首页</h1>} /><Route path="/words" element={<WordBag />} /></Routes>
  </MemoryRouter>);
  await user.click(await screen.findByRole("button", { name: "试着回忆" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("link", { name: "首页" }));
  await user.click(screen.getByRole("button", { name: "后退" }));

  await user.click(screen.getByRole("button", { name: /继续上次学习/ }));
  expect(screen.getByText(/第 2 次作答/)).toBeVisible();
  expect(screen.getByText("?from=home#wordbag-review")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "后退" }));
  expect(screen.getByRole("heading", { name: "首页" })).toBeVisible();
});

it.each(["learn", "review"])("resumes the unfinished %s card from Home without revealing it or resetting the attempt", async study => {
  const user = userEvent.setup();
  const word = study === "learn" ? sampleWord : { ...sampleWord, last_reviewed };
  useWords.setState({ words: [word] });
  const shortcut = <MemoryRouter initialEntries={["/words?study=" + study]}><WordBag /></MemoryRouter>;
  const first = render(shortcut);
  if (study === "learn") await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  first.unmount();
  render(shortcut);
  expect(screen.getByText(/第 2 次作答/)).toBeVisible();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("输入英文"), "carry-on{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为模糊" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, "uncertain", expect.any(String),
    study === "learn" ? "learn_confirm" : "due", "second");
});

it("keeps the learner's bookmark while reviewing and ignores cards rescheduled before returning from Home", async () => {
  const user = userEvent.setup();
  const due = { ...sampleWord, id: 2, text: "ticket", meaning: "票", last_reviewed };
  useWords.setState({ words: [sampleWord, due] });
  const start = (study: string) => render(<MemoryRouter initialEntries={["/words?study=" + study]}><WordBag /></MemoryRouter>);
  const learn = start("learn");
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  learn.unmount();
  const reviewing = start("review");
  expect(screen.getByText("票")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  expect(screen.getByRole("button", { name: /继续上次学习/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /继续上次复习/ })).toBeVisible();
  reviewing.unmount();
  useWords.setState({ words: [sampleWord, { ...due, due_at: "2099-12-31" }] });
  const changed = start("review");
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /继续上次复习/ })).not.toBeInTheDocument();
  changed.unmount();
  start("learn");
  expect(screen.getByText(/第 2 次作答/)).toBeVisible();
  expect(screen.getByText(sampleWord.meaning)).toBeVisible();
});

it("honors the original single guest bookmark from Home without adopting it in an account", async () => {
  const user = userEvent.setup();
  const shortcut = <MemoryRouter initialEntries={["/words?study=learn&size=5"]}><WordBag /></MemoryRouter>;
  useWords.setState({ words: [sampleWord] });
  localStorage.setItem("spoken-word-study-v1:guest:" + getClientId(), JSON.stringify({
    id: "original", kind: "learn", mode: "translate", cards: [{ id: 1, created_at: last_reviewed }], secondTry: true,
  }));
  setToken(`header.${btoa(JSON.stringify({ sub: "1", ver: "2" }))}.signature`);
  const account = render(shortcut);
  expect(screen.getByRole("heading", { name: sampleWord.text })).toBeVisible();
  account.unmount();
  clearToken();
  render(shortcut);
  expect(screen.getByText(/第 2 次作答/)).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "carry-on{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  expect(screen.queryByRole("button", { name: /继续上次学习/ })).not.toBeInTheDocument();
});

it("continues from the next unseen entry when a batch contains skipped learning cards", async () => {
  const user = userEvent.setup();
  useWords.setState({ words: Array.from({ length: 7 }, (_, i) => ({ ...sampleWord, id: i + 1, text: "term " + (i + 1) })) });
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.selectOptions(screen.getByLabelText("每组条数"), "5");
  await pickMode(user, "flip");
  await user.click(screen.getByRole("button", { name: "学习新收藏 7" }));
  for (let i = 1; i <= 5; i++) {
    expect(screen.getByRole("heading", { name: "term " + i })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "试着回忆" }));
    await user.click(screen.getByRole("button", { name: "跳过这条" }));
  }
  await user.click(screen.getByRole("button", { name: /继续下一组.*2/ }));
  expect(screen.getByText("第 1 / 2 条")).toBeVisible();
  expect(screen.getByRole("heading", { name: "term 6" })).toBeVisible();
  expect(review).not.toHaveBeenCalled();
});

it("resumes the same account's unanswered cards without repeating a pending rating or adopting a recycled id", async () => {
  const user = userEvent.setup();
  const owner = `header.${btoa(JSON.stringify({ sub: "1", ver: "1" }))}.signature`;
  setToken(owner);
  const words = [sampleWord, { ...sampleWord, id: 2, text: "replaced" }, { ...sampleWord, id: 3, text: "last item" }];
  useWords.setState({ words });
  let complete!: () => void;
  review.mockReturnValueOnce(new Promise<void>(resolve => { complete = resolve; }));
  const view = <MemoryRouter><WordBag /></MemoryRouter>;
  const start = render(view);
  await user.click(screen.getByRole("button", { name: "学习新收藏 3" }));
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.type(screen.getByLabelText("输入英文"), "carry-on{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  start.unmount();
  setToken(`header.${btoa(JSON.stringify({ sub: "1", ver: "2" }))}.signature`);
  const other = render(view);
  expect(screen.queryByRole("button", { name: /继续上次/ })).not.toBeInTheDocument();
  other.unmount();
  setToken(owner);
  useWords.setState({ words: [sampleWord, { ...words[1], created_at: "2026-12-01" }, words[2]] });
  render(view);
  await user.click(screen.getByRole("button", { name: /继续上次.*1/ }));
  expect(screen.getByRole("heading", { name: "last item" })).toBeVisible();
  await act(async () => complete());
  expect(review).toHaveBeenCalledOnce();
});

it("keeps the second attempt on resume while browser storage is full and clears it after grading", async () => {
  const user = userEvent.setup();
  useWords.setState({ words: [sampleWord] });
  const view = <MemoryRouter><WordBag /></MemoryRouter>;
  const denied = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    const start = render(view);
    await user.click(screen.getByRole("button", { name: "学习新收藏 1" }));
    expect(screen.getByText(/本地存储受限/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "试着回忆" }));
    await user.click(screen.getByRole("button", { name: "想不起来" }));
    start.unmount();
    render(view);
    await user.click(screen.getByRole("button", { name: /继续上次/ }));
    expect(screen.getByText(/第 2 次作答/)).toBeVisible();
    expect(screen.queryByText(sampleWord.text)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("输入英文"), "carry-on{Enter}");
    await user.click(screen.getByRole("button", { name: "标记为模糊" }));
    await user.click(screen.getByRole("button", { name: "返回列表" }));
    expect(screen.queryByRole("button", { name: /继续上次/ })).not.toBeInTheDocument();
    expect(review).toHaveBeenCalledExactlyOnceWith(sampleWord, "uncertain", expect.any(String), "learn_confirm", "second");
  } finally { denied.mockRestore(); }
});

it("suspends pending learning while an expression is marked mastered", async () => {
  const word: Word = { id: 1, text: "layover", meaning: "转机停留", example: "", scenario_id: "airport",
    kind: "word", mastered: true, created_at: last_reviewed, last_reviewed, learning_pending: true, familiarity: "forgot" };
  useWords.setState({ words: [word] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);

  await user.click(screen.getByRole("button", { name: /layover/ }));
  expect(screen.getByText("下次复习 · 已掌握")).toBeVisible();
  await openFilters(user);
  const labels = within(screen.getByRole("group", { name: "熟悉度" }));
  await user.click(labels.getByRole("button", { name: "待学习" }));
  expect(screen.queryByText("layover")).not.toBeInTheDocument();
  await user.click(labels.getByRole("button", { name: "熟悉" }));
  expect(screen.getByRole("button", { name: "学习新收藏 0" })).toBeDisabled();
  await user.click(labels.getByRole("button", { name: "待学习" }));

  act(() => useWords.setState({ words: [{ ...word, mastered: false }] }));
  expect(screen.getByRole("button", { name: "学习新收藏 1" })).toBeEnabled();
});

it("lists words, phrases and sentences together and filters the review queue with the selected type", async () => {
  const row = { meaning: "释义", example: "An example.", scenario_id: "airport", mastered: false,
    created_at: last_reviewed, last_reviewed };
  useWords.setState({ words: [
    { ...row, id: 1, text: "layover", kind: "word" }, { ...row, id: 2, text: "boarding pass", kind: "phrase" },
    { ...row, id: 3, text: "Where is the gate?", kind: "sentence" },
  ] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  expect(screen.getByText("layover")).toBeVisible();
  expect(screen.getByText("Where is the gate?")).toBeVisible();
  await pickKind(user, "单词与短语");
  expect(screen.getByText("boarding pass")).toBeVisible();
  expect(screen.queryByText("Where is the gate?")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "复习到期表达 2" })).toBeEnabled();
  await pickKind(user, "句子");
  expect(screen.queryByText("boarding pass")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "复习到期表达 1" })).toBeEnabled();
  await pickKind(user, "全部");
  expect(screen.getByRole("button", { name: "复习到期表达 3" })).toBeEnabled();
});

it("retains a failed draft and can locate a successful add hidden by filters", async () => {
  const saved = { id: 5, text: "Could you check me in, please?", kind: "sentence", meaning: "", example: "",
    topic: "旅行备用", scenario_id: "", mastered: false, created_at: last_reviewed };
  useWords.setState({ topics: ["旅行备用"] });
  collect.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
    useWords.setState({ words: [saved] });
    return saved;
  });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickKind(user, "单词与短语");
  await user.selectOptions(screen.getByRole("combobox", { name: "保存到话题" }), "旅行备用");
  const input = screen.getByRole("textbox", { name: "添加表达" });
  await user.type(input, saved.text + "{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("已保留输入");
  expect(input).toHaveValue(saved.text);
  await user.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(input).toHaveValue(""));
  expect(collect).toHaveBeenLastCalledWith(
    { text: saved.text, kind: "sentence", defer_definition: true, topic: "旅行备用", require_topic: true }, expect.any(Function),
  );
  expect(screen.queryByText(saved.text, { exact: true })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "查看收藏" }));
  expect(screen.getByRole("button", { name: name => name.startsWith(saved.text) })).toHaveFocus();
  await user.type(input, saved.text + "{Enter}");
  expect(screen.getByText(/已收藏过/)).toBeVisible();
  expect(collect).toHaveBeenCalledTimes(2);
});

it("allows the creation of a topic before any expression is saved", async () => {
  const createTopic = vi.fn(async (name: string) => {
    useWords.setState({ topics: [name] });
    return name;
  });
  useWords.setState({ createTopic });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "新建话题" }));
  await user.type(screen.getByRole("textbox", { name: "新话题名称" }), "旅行备用{Enter}");
  const nav = screen.getByRole("navigation", { name: "话题目录" });
  expect(await within(nav).findByRole("button", { name: "旅行备用，0 条收藏" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("combobox", { name: "保存到话题" })).toHaveValue("旅行备用");
  expect(collect).not.toHaveBeenCalled();
});

it.each([
  [new ApiError("untrusted response", 429), "请求太频繁"],
  [new DOMException("expired", "TimeoutError"), "保存超时"],
  [new TypeError("Failed to fetch"), "网络连接失败"],
  [new ApiError("untrusted response", 422), "内容不符合保存要求"],
] as const)("shows the reason for a failed collection and retains the draft (%s)", async (failure, message) => {
  collect.mockImplementationOnce(async (_payload, onFailure: ((error: unknown) => void) | undefined) => {
    onFailure?.(failure);
    return undefined;
  });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  const field = screen.getByRole("textbox", { name: "添加表达" });
  await user.type(field, "boarding pass{Enter}");
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(message);
  expect(alert).not.toHaveTextContent("untrusted response");
  expect(field).toHaveValue("boarding pass");
});

it("allows a manual meaning to be saved after a failure without replacing an untouched example", async () => {
  const word = { id: 4, text: "layover", kind: "word", meaning: "", example: "We have a short layover.",
    topic: "旅行备用", scenario_id: "airport", mastered: false, created_at: last_reviewed };
  const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(async () => {
    useWords.setState({ words: [{ ...word, meaning: "转机停留" }] });
  });
  useWords.setState({ words: [word], saveDefinition: save });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: /layover/ }));
  await user.click(screen.getByRole("button", { name: "手动编辑释义和例句" }));
  const meaning = screen.getByRole("textbox", { name: "释义" });
  await user.type(meaning, "转机停留");
  await user.click(screen.getByRole("button", { name: "保存释义和例句" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("已保留输入");
  expect(meaning).toHaveValue("转机停留");
  await user.click(screen.getByRole("button", { name: "保存释义和例句" }));
  expect(await screen.findByText("已保存释义和例句。")).toBeVisible();
  expect(save).toHaveBeenLastCalledWith(word, { meaning: "转机停留" });
  expect(screen.getByText("We have a short layover.")).toBeVisible();
});

it("focuses the vocabulary review area from Home even when no items are due", () => {
  render(<MemoryRouter initialEntries={["/words#wordbag-review"]}><WordBag /></MemoryRouter>);
  const plan = screen.getByRole("region", { name: "学习与复习" });
  expect(plan).toHaveFocus();
  expect(within(plan).getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(within(plan).getByRole("button", { name: "重测已有收藏" })).toBeEnabled();
});

it("teaches a new expression before recall and keeps it pending until its first rating is saved", async () => {
  const word = { id: 1, text: "layover", meaning: "转机停留", example: "I have a short layover.",
    scenario_id: "airport", kind: "word", mastered: false, created_at: "2026-11-25", due_at: "2026-11-25" };
  useWords.setState({ words: [word] });
  review.mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(async () => {
    useWords.setState({ words: [{ ...word, familiarity: "familiar", box: 1, last_reviewed: "2026-11-25", due_at: "2099-12-31" }] });
  });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.queryByRole("group", { name: "熟悉度" })).not.toBeInTheDocument();
  await openFilters(user);
  expect(screen.getByRole("group", { name: "熟悉度" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "学习新收藏 1" }));
  expect(screen.queryByRole("button", { name: /筛选与题型/ })).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: word.text })).toBeVisible();
  expect(screen.getByText(word.example)).toBeVisible();
  expect(within(screen.getByRole("group", { name: "收藏来源" })).getByText("机场值机")).toBeVisible();
  expect(screen.getByRole("button", { name: "朗读" })).toBeVisible();
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), "layover{Enter}");
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("button", { name: "重试保存" })).toBeVisible();
  expect(screen.queryByText("学习完成！")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "重试保存" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByText("学习完成！")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "回到列表" }));
  expect(screen.getByRole("heading", { name: /把好表达/ })).toHaveFocus();
  expect(screen.getByRole("link", { name: "去场景里试试" })).toHaveAttribute("href", "/scenes");
  expect(screen.getByRole("button", { name: "学习新收藏 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "提前复习 1" })).toBeEnabled();
});

it.each([
  ["模糊", "uncertain", "uncertain"],
  ["遗忘", "forgot", false],
] as const)("keeps a new expression marked %s in learning until familiar is confirmed", async (label, familiarity, choice) => {
  const word: Word = { id: 1, text: "layover", meaning: "转机停留", example: "", scenario_id: "airport",
    kind: "word", mastered: false, created_at: "2026-11-25", learning_pending: true };
  const pending: Word = { ...word, familiarity, last_reviewed, box: 0 };
  const scheduled: Word = { ...word, familiarity: "familiar", learning_pending: false, last_reviewed,
    box: 1, due_at: "2099-12-31T12:00:00Z" };
  useWords.setState({ words: [word] });
  review.mockImplementationOnce(async () => { useWords.setState({ words: [pending] }); })
    .mockImplementationOnce(async () => { useWords.setState({ words: [scheduled] }); });

  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "学习新收藏 1" }));
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  if (choice === false) {
    await user.click(screen.getByRole("button", { name: "想不起来" }));
    await user.click(screen.getByRole("button", { name: "想不起来" }));
    await user.click(screen.getByRole("button", { name: "稍后再练" }));
  } else {
    await user.type(screen.getByLabelText("输入英文"), "layover{Enter}");
  }
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: `标记为${label}` }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, choice, expect.any(String), "learn_confirm", choice === false ? "missed" : "first");
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.click(screen.getByRole("button", { name: "回到列表" }));
  expect(screen.getByRole("button", { name: "学习新收藏 1" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: /提前复习/ })).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "学习新收藏 1" }));
  expect(screen.getByRole("heading", { name: word.text })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.type(screen.getByLabelText("输入英文"), "layover{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(review).toHaveBeenNthCalledWith(2, pending, true, expect.any(String), "learn_confirm", "first");
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.click(screen.getByRole("button", { name: "回到列表" }));
  expect(screen.getByRole("button", { name: "学习新收藏 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "提前复习 1" })).toBeEnabled();
});

it("lets a learner view and skip a new expression without a scorable prompt", async () => {
  useWords.setState({ words: [{ id: 2, text: "OK.", meaning: "", example: "OK.", scenario_id: "negotiation",
    kind: "sentence", mastered: false, created_at: "" }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickMode(user, "cloze");
  await user.click(screen.getByRole("button", { name: "学习新收藏 1" }));
  expect(screen.getByRole("heading", { name: "OK." })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  expect(screen.queryByText("OK.")).not.toBeInTheDocument();
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "显示原文" }));
  await user.click(screen.getByRole("button", { name: "跳过这条" }));
  expect(await screen.findByText("学习完成！")).toBeVisible();
  expect(review).not.toHaveBeenCalled();
});

it("rates a due word familiar after a correct first answer", async () => {
  useWords.setState({
    words: [
      {
        id: 1,
        text: "recommend",
        meaning: "推荐",
        example: "I recommend it.",
        scenario_id: "cafe",
        mastered: false,
        kind: "word",
        created_at: "2026-10-01",
        last_reviewed,
        box: 0,
        due_at: null,
      },
    ],
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <WordBag />
    </MemoryRouter>,
  );
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("推荐")).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "recommend{Enter}");
  expect(screen.queryByRole("button", { name: /记得/ })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(rated()).toContainEqual([1, true]);
  expect(screen.getByText("复习完成！")).toBeVisible();
});

it("shows the original negotiation context before a translation and during immediate repetition", async () => {
  const sentence = "We could begin within a week of signing.";
  useWords.setState({ words: [{ id: 1, text: sentence, meaning: "我们可以在签署后一周内开始。",
    review_translation: "我们可以在签署后一周内开始。", example: sentence, scenario_id: "negotiation", topic: "新话题",
    kind: "sentence", mastered: false, created_at: "", last_reviewed }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickTopic(user, "新话题");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("商务谈判")).toBeVisible();
  expect(screen.getByText(/交期与条款/)).toBeVisible();
  expect(screen.queryByText(sentence)).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  expect(screen.getByText(/立即再试/)).toBeVisible();
  expect(screen.getByText("商务谈判")).toBeVisible();
  expect(screen.queryByText(sentence)).not.toBeInTheDocument();
});

it.each(["cloze", "flip"] as const)("shows the custom scene in %s and keeps the saved dialogue closed until reveal", async (mode) => {
  const sentence = "We could begin within a week of signing.";
  const previous = "What happens within a week of signing?";
  useWords.setState({ words: [{ id: 1, text: sentence, meaning: "我们可以在签署后一周内开始。", example: sentence,
    scenario_id: "custom", source: { key: `custom-${"a".repeat(64)}`, title: "项目交接", previous_partner_message: previous },
    topic: "个人分类", kind: "sentence", mastered: false, created_at: "", last_reviewed }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickMode(user, mode);
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  const provenance = screen.getByRole("group", { name: "收藏来源" });
  expect(within(provenance).getByText("项目交接")).toBeVisible();
  expect(within(provenance).queryByText(previous)).not.toBeInTheDocument();
  if (mode === "cloze") {
    expect(screen.getByText("We could begin within a week of ____.")).toBeVisible();
    await user.type(screen.getByLabelText("输入英文"), "signing{Enter}");
    await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  } else {
    await user.click(screen.getByRole("button", { name: "显示原文" }));
  }
  expect(within(provenance).getByText(previous)).not.toBeVisible();
  await user.click(within(provenance).getByText("查看当时 Pip 的上一句"));
  expect(within(provenance).getByText(previous)).toBeVisible();
});

it("uses a topic label for manual entries and leaves unlabeled old entries alone", async () => {
  const base = { meaning: "各退一步", example: "Let's meet in the middle.", scenario_id: "", kind: "word", mastered: false, created_at: "", last_reviewed };
  useWords.setState({ words: [{ ...base, id: 1, text: "meet in the middle", topic: "谈价格" },
    { ...base, id: 2, text: "meet halfway" }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "复习到期表达 2" }));
  const provenance = screen.getByRole("group", { name: "收藏来源" });
  expect(provenance).toHaveTextContent("话题");
  expect(provenance).toHaveTextContent("谈价格");
  expect(within(provenance).queryByText("场景")).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("输入英文"), "meet in the middle{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(screen.queryByRole("group", { name: "收藏来源" })).not.toBeInTheDocument();
});

it.each([
  ["I've been in sales for three years.", "简洁说明工作年限。", "我做销售已经三年了。", "sentence"],
  ["I'll have the draft ready by Friday.", "have sth ready by... 表示截止前完成，很自然。", "我最迟会在周五把草稿准备好。", "sentence"],
  ["I'll have the draft ready by Friday.", "have sth ready by... 表示截止前完成，很自然。", "我最迟会在周五把草稿准备好。", "word"],
] as const)("uses a full Chinese prompt for %s in place of %s", async (sentence, note, translation, kind) => {
  const word = { id: 1, text: sentence, meaning: note, example: sentence, scenario_id: "", kind, mastered: false,
    created_at: "2026-11-25T10:11:12.000456", last_reviewed };
  useWords.setState({ words: [word] });
  vi.mocked(prepareWordTranslation).mockResolvedValue({ translation });
  vi.mocked(checkWordTranslation).mockResolvedValue({ verdict: "different", feedback: "请保留原句中的关键信息。" });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(await screen.findByText(translation)).toBeVisible();
  expect(screen.queryByText(note)).not.toBeInTheDocument();
  expect(screen.queryByText(sentence)).not.toBeInTheDocument();
  expect(prepareWordTranslation).toHaveBeenCalledExactlyOnceWith(word.id, word.created_at, expect.any(AbortSignal));
  if (sentence.includes("sales")) {
    await user.type(screen.getByLabelText("输入英文"), "i've had with software company for three years{Enter}");
    expect(await screen.findByText(/立即再试/)).toBeVisible();
  }
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  await user.click(screen.getByRole("button", { name: name => name.startsWith(sentence) }));
  expect(screen.getAllByText(note).some(element => element.closest("p"))).toBe(true);
  expect(useWords.getState().words[0].meaning).toBe(note);
});

it.each(["unavailable", "offline", "answer-bearing"] as const)("retries a fresh fill-in before showing the correction when Chinese preparation is %s", async failure => {
  const word = { id: 1, text: "I'll have the draft ready by Friday.", meaning: "", example: "", scenario_id: "",
    kind: "sentence", mastered: false, created_at: "2026-11-25T10:11:12.000456", last_reviewed };
  useWords.setState({ words: [word] });
  if (failure === "offline") vi.mocked(prepareWordTranslation).mockRejectedValue(new Error("offline"));
  else if (failure === "answer-bearing") vi.mocked(prepareWordTranslation).mockResolvedValue({ translation: `我会在周五之前准备好草稿。${word.text}` });
  else vi.mocked(prepareWordTranslation).mockResolvedValue({ translation: null });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await openFilters(user);
  expect(within(screen.getByRole("group", { name: "复习方式" })).getByRole("button", { name: modeLabels.translate }))
    .toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(await screen.findByText("I'll have the draft ready by ____.")).toBeVisible();
  expect(screen.getByText(modeLabels.cloze)).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "Thursday{Enter}");
  expect(screen.getByText(/立即再试/)).toBeVisible();
  expect(screen.getByLabelText("输入英文")).toHaveValue("");
  expect(screen.queryByText("Friday")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await deferAndMarkForgotten(user);
  expect(screen.getByText(word.text)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(screen.getByText("复习完成！")).toBeVisible();
  expect(screen.queryByLabelText("输入英文")).not.toBeInTheDocument();
  expect(rated()).toEqual([[1, false]]);
  expect(prepareWordTranslation).toHaveBeenCalledTimes(1);
});

it("offers a neutral skip when translation preparation cannot make a prompt or blank", async () => {
  useWords.setState({ words: [{ id: 1, text: "OK.", meaning: "", example: "", scenario_id: "",
    kind: "sentence", mastered: false, created_at: "2026-11-25", last_reviewed }] });
  vi.mocked(prepareWordTranslation).mockResolvedValue({ translation: null });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(await screen.findByText(modeLabels.flip)).toBeVisible();
  expect(screen.queryByLabelText("输入英文")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "跳过这条" }));
  expect(rated()).toEqual([]);
});

it("starts a fresh review deck from the current due group after returning to the list", async () => {
  const base = {
    meaning: "含义",
    example: "",
    scenario_id: "cafe",
    mastered: false,
    kind: "word",
    created_at: "",
    due_at: null,
    last_reviewed,
  };
  useWords.setState({
    words: [
      { ...base, id: 1, text: "first" },
      { ...base, id: 2, text: "second", meaning: "第二个" },
    ],
  });
  const user = userEvent.setup();
  render(
    <MemoryRouter>
      <WordBag />
    </MemoryRouter>,
  );
  await user.click(screen.getByRole("button", { name: "复习到期表达 2" }));
  await user.type(screen.getByLabelText("输入英文"), "first{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  useWords.setState({
    words: [
      { ...base, id: 1, text: "first", due_at: "2099-01-01" },
      { ...base, id: 2, text: "second", meaning: "第二个" },
    ],
  });
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("第二个")).toBeVisible();
  expect(screen.getByText("第 1 / 1 条")).toBeVisible();
});

it("excludes unsaved words from the review deck", async () => {
  useWords.setState({words:[{id:-1,text:"saving",meaning:"",example:"",scenario_id:"",kind:"word",mastered:false,created_at:""}]});
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  expect(screen.getByRole("button", { name: "学习新收藏 0" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
});

it("advances immediately, keeps a failed review visible, and retries the original choice", async () => {
  let reject!: (error:Error)=>void;
  review.mockReturnValueOnce(new Promise<void>((_resolve,r)=>{reject=r;})).mockResolvedValueOnce(undefined);
  useWords.setState({words:[{id:1,text:"hello",meaning:"你好",example:"",scenario_id:"",kind:"word",mastered:false,created_at:"",last_reviewed}]});
  const user=userEvent.setup();render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button",{name:"复习到期表达 1"}));
  await user.type(screen.getByLabelText("输入英文"), "hello{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button",{name:"下一条"}));
  // The card advances before the network write settles.
  expect(screen.getByText("复习完成！")).toBeVisible();
  await act(async()=>{reject(new Error("lost response"));});
  expect(screen.getByRole("alert")).toHaveTextContent("尚未确认保存");
  await user.click(screen.getByRole("button",{name:"重试保存"}));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(rated().slice(-2)).toEqual([[1,true],[1,true]]);
  expect(review.mock.calls[1][2]).toBe(review.mock.calls[0][2]);
});


it("retries the same forgotten rating without scheduling the group-end practice", async()=>{
  review.mockRejectedValueOnce(new Error("response lost"))
    .mockRejectedValueOnce(new Error("response lost again")).mockResolvedValue(undefined);
  useWords.setState({words:[{id:1,text:"hello",meaning:"你好",example:"",scenario_id:"",kind:"word",mastered:false,created_at:"",last_reviewed}]});
  const user=userEvent.setup();render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button",{name:"复习到期表达 1"}));
  await user.click(screen.getByRole("button",{name:"想不起来"}));
  await user.click(screen.getByRole("button",{name:"想不起来"}));
  await deferAndMarkForgotten(user);
  await user.click(screen.getByRole("button",{name:"重试保存"}));
  expect(rated()).toEqual([[1,false],[1,false]]);
  await user.click(screen.getByRole("button",{name:"重试保存"}));
  expect(rated()).toEqual([[1,false],[1,false],[1,false]]);
  expect(new Set(review.mock.calls.map(call => call[2])).size).toBe(1);
  await user.click(screen.getByRole("button",{name:"下一条"}));
  expect(screen.getByText("复习完成！")).toBeVisible();
  expect(rated()).toEqual([[1,false],[1,false],[1,false]]);
  expect(screen.getByText("未答对 1")).toBeVisible();
  expect(screen.getByRole("button", { name: /再练待加强.*1/ })).toBeEnabled();
});

it("lets the learner select a saved topic, translate its sentence, and save uncertain", async () => {
  review.mockResolvedValue(undefined);
  useWords.setState({ words: [
    { id: 1, text: "I will look into it.", meaning: "我会调查这件事。", review_translation: "我会调查这件事。", example: "",
      scenario_id: "cafe", topic: "工作沟通", kind: "sentence", mastered: false, created_at: "", last_reviewed },
    { id: 2, text: "Could I have it iced?", meaning: "能做成冰的吗？", example: "", scenario_id: "cafe", kind: "sentence", mastered: false, created_at: "" },
  ] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickKind(user, "句子");
  await pickTopic(user, "工作沟通");
  expect(screen.queryByText("Could I have it iced?")).not.toBeInTheDocument();
  expect(within(screen.getByRole("group", { name: "复习方式" })).getByRole("button", { name: modeLabels.translate })).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("我会调查这件事。")).toBeVisible();
  expect(screen.queryByText("I will look into it.")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.type(screen.getByLabelText("输入英文"), "I will look into it");
  await user.click(screen.getByRole("button", { name: "检查答案" }));
  expect(screen.getByText("与参考一致")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "标记为模糊" }));
  expect(rated()).toContainEqual([1, "uncertain"]);
});

it("defaults to a usable cloze when no Chinese prompt is available and keeps flip accessible", async () => {
  useWords.setState({ words: [{ id: 1, text: "receipt", meaning: "", example: "Please keep your receipt.", scenario_id: "cafe", kind: "word", mastered: false, created_at: "", last_reviewed }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await openFilters(user);
  expect(within(screen.getByRole("group", { name: "复习方式" })).getByRole("button", { name: modeLabels.cloze })).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("Please keep your ____." )).toBeVisible();
  await user.click(screen.getByRole("button", { name: "返回列表" }));
  await pickMode(user, "flip");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  await user.click(screen.getByRole("button", { name: "显示原文" }));
  expect(screen.getByText("receipt")).toBeVisible();
  expect(rated()).toEqual([]);
});

it("masks a content word in a collected sentence even if it ends in a pronoun", async () => {
  useWords.setState({ words: [{ id: 1, text: "I will look into it.", meaning: "我会调查这件事。", example: "I will look into it.", scenario_id: "cafe", kind: "sentence", mastered: false, created_at: "", last_reviewed }] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await pickMode(user, "cloze");
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  expect(screen.getByText("I will ____ into it.")).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "look{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(screen.getByText("look")).toBeVisible();
});

it("teaches a single forgotten expression and defers it to its saved review date", async () => {
  const word = { id: 1, text: "I can meet you halfway.", meaning: "各让一步。", example: "I can meet you halfway.", scenario_id: "negotiation", kind: "phrase", mastered: false, created_at: "", last_reviewed };
  review.mockImplementationOnce(async () => {
    useWords.setState({ words: [{ ...word, familiarity: "forgot", due_at: "2099-12-31T12:00:00Z" }] });
  });
  useWords.setState({ words: [word] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "复习到期表达 1" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  expect(screen.getByText(/立即再试/)).toBeVisible();
  expect(screen.getByLabelText("输入英文")).toHaveValue("");
  expect(rated()).toEqual([]);
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await deferAndMarkForgotten(user);
  expect(screen.getByText(word.text)).toBeVisible();
  expect(screen.getByText(/半小时后再复习/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(screen.getByText("复习完成！")).toBeVisible();
  expect(await screen.findByText(/下次复习.*2099/)).toBeVisible();
  expect(rated()).toEqual([[1, false]]);
  expect(review).toHaveBeenCalledExactlyOnceWith(word, false, expect.any(String), "due", "missed");
  await user.click(screen.getByRole("button", { name: "回到列表" }));
  expect(screen.queryByRole("button", { name: /提前复习/ })).not.toBeInTheDocument();
});

it("sends the early review context when a future expression is recalled", async () => {
  const word = { id: 1, text: "layover", meaning: "转机停留", example: "", scenario_id: "airport", kind: "word",
    mastered: false, created_at: "", last_reviewed, due_at: "2099-12-31T12:00:00Z", box: 2 };
  useWords.setState({ words: [word] });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "提前复习 1" }));
  await user.type(screen.getByLabelText("输入英文"), "layover{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, true, expect.any(String), "early", "first");
});

it("makes a previously forgotten expression available when the retry is due", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-11-25T10:00:00Z"));
    useWords.setState({ words: [{ id: 1, text: "layover", meaning: "转机停留", example: "", scenario_id: "airport",
      kind: "word", mastered: false, created_at: "", last_reviewed, familiarity: "forgot", due_at: "2026-11-25T10:30:00Z" }] });
    render(<MemoryRouter><WordBag /></MemoryRouter>);
    expect(screen.getByRole("button", { name: "复习到期表达 0" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /提前复习/ })).not.toBeInTheDocument();
    act(() => vi.advanceTimersByTime(30 * 60_000));
    expect(screen.getByRole("button", { name: "复习到期表达 1" })).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});

it("retries immediately, shuffles only missed expressions at the end, and saves each rating once", async () => {
  const base = { example: "", scenario_id: "", kind: "phrase", mastered: false, created_at: "", last_reviewed };
  review.mockResolvedValue(undefined);
  useWords.setState({ words: ["first", "second", "third", "fourth"].map((text, i) => ({ ...base, id: i + 1, text, meaning: `释义 ${i + 1}` })) });
  const user = userEvent.setup();
  render(<MemoryRouter><WordBag /></MemoryRouter>);
  await user.click(screen.getByRole("button", { name: "复习到期表达 4" }));
  const random = vi.spyOn(Math, "random").mockReturnValue(0);
  try {
    for (const item of [1, 2]) {
      expect(screen.getByText(`释义 ${item}`)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "想不起来" }));
      expect(screen.getByText(`释义 ${item}`)).toBeVisible();
      expect(screen.getByText(/立即再试/)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "想不起来" }));
      await deferAndMarkForgotten(user);
      await user.click(screen.getByRole("button", { name: "下一条" }));
    }
  } finally {
    random.mockRestore();
  }
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.type(screen.getByLabelText("输入英文"), "third{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为模糊" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.type(screen.getByLabelText("输入英文"), "fourth{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  for (const [label, text] of [["释义 2", "second"], ["释义 1", "first"]]) {
    expect(screen.getByText(/组末补练/)).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
    await user.type(screen.getByLabelText("输入英文"), text + "{Enter}");
    await user.click(screen.getByRole("button", { name: "下一条" }));
  }
  expect(screen.getByText("熟悉 1 · 模糊 1 · 遗忘 2")).toBeVisible();
  expect(rated()).toEqual([[1, false], [2, false], [3, "uncertain"], [4, true]]);
});
