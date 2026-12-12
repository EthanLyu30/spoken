import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, checkWordTranslation, getWordRetest, getWords, rateWordRetest, reviewWord, startWordRetest, type Word, type WordRetestRound,
  type WordRetestState } from "../lib/api";
import { clearToken, setToken } from "../lib/authToken";
import { acknowledgeRetestCorrection, useWords } from "../store/words";
import { WordRetest } from "./WordRetest";

vi.mock("../lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/api")>(),
  checkWordTranslation: vi.fn(),
  getWordRetest: vi.fn(),
  getWords: vi.fn(),
  rateWordRetest: vi.fn(),
  reviewWord: vi.fn(),
  startWordRetest: vi.fn(),
}));

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  useWords.getState().reset();
});

const newWordSnapshot = { learning: true, last_reviewed: null, recall: "missed" };

async function confirmForgottenAssessment(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(await screen.findByRole("button", { name: "稍后再练" }));
  await user.click(await screen.findByRole("button", { name: "标记为遗忘" }));
}

it.each(["getItem", "setItem", "key"] as const)("keeps retest attempts and corrections through navigation if storage %s fails", async method => {
  const word: Word = { id: 80, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000080" };
  let round: WordRetestRound = { id: "limited-" + method, words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () =>
    round = { ...round, forgot: 1, confirmed_rating: "forgot", next_item: null });
  const view = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const user = userEvent.setup();
  const denied = vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error("storage denied"); });
  try {
    const initial = render(view);
    await user.click(await screen.findByRole("button", { name: "继续重测" }));
    await user.click(screen.getByRole("button", { name: "想不起来" }));
    expect(await screen.findByText(/本地存储受限/)).toBeVisible();
    initial.unmount();
    const reopened = render(view);
    await user.click(await screen.findByRole("button", { name: "继续重测" }));
    expect(screen.getByText(/立即再试/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "带提示练习" }));
    await user.click(screen.getByRole("button", { name: "稍后再练" }));
    await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
    await screen.findByRole("button", { name: "下一条" });
    reopened.unmount();
    const corrected = render(view);
    expect(await screen.findByText(word.text)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "下一条" }));
    await screen.findByRole("heading", { name: "重测完成" });
    corrected.unmount();
    render(view);
    expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
    expect(rateWordRetest).toHaveBeenCalledOnce();
  } finally { denied.mockRestore(); }
});

it.each([["模糊", "uncertain"], ["熟悉", "familiar"]] as const)("restores the second attempt and honors a %s rating after reopening", async (label, rating) => {
  const word: Word = { id: 21, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000021" };
  let round: WordRetestRound = { id: "resume-retry", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async (_id, _position, selected) =>
    round = { ...round, [selected]: 1, next_item: null });

  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  expect(rateWordRetest).not.toHaveBeenCalled();
  view.unmount();

  render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.type(screen.getByLabelText("输入英文"), "delivery{Enter}");
  expect(rateWordRetest).not.toHaveBeenCalled();
  expect(screen.getByText("建议：模糊")).toBeVisible();
  await user.click(await screen.findByRole("button", { name: `标记为${label}` }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("resume-retry", 0, rating, { ...newWordSnapshot, recall: "second" });
});

it("replays a failed retest save on reopening without accepting a replacement answer", async () => {
  const word: Word = { id: 22, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000022" };
  let round: WordRetestRound = { id: "resume-save", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async () => round = { ...round, forgot: 1, confirmed_rating: "forgot", next_item: null });

  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  expect(await screen.findByRole("button", { name: "重试保存" })).toBeVisible();
  view.unmount();

  round = { ...round, next_item: { position: 0, word: { ...word, familiarity: "familiar", last_reviewed: "2026-11-26" } } };
  render(component);
  expect(await screen.findByText(word.text)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "输入英文" })).not.toBeInTheDocument();
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["resume-save", 0, "forgot", newWordSnapshot], ["resume-save", 0, "forgot", newWordSnapshot],
  ]);
});

it("restores an old retest rating without deriving a new snapshot from the reopened item", async () => {
  const word: Word = { id: 23, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000023", last_reviewed: "2026-11-26" };
  const round: WordRetestRound = { id: "legacy-save", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  let current = round;
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round: current, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () => current = { ...round, uncertain: 1, next_item: null });
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  const marker = Object.keys(localStorage).find(key => key.startsWith("spoken-word-retest:"));
  expect(marker).toBeDefined();
  localStorage.setItem(marker!, "uncertain");
  view.unmount();

  render(component);
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith(round.id, 0, "uncertain");
});

it("clears the rejected rating and presents the same item afresh if learning changed", async () => {
  const word: Word = { id: 24, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000024" };
  const initial: WordRetestRound = { id: "changed-learning", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  const updated = { ...initial, next_item: { position: 0, word: { ...word, meaning: "交付货物",
    familiarity: "familiar" as const, last_reviewed: "2026-11-26T10:00:00" } } };
  const state = { round: initial, words: 1, sentences: 0, unadded_scene: 0 };
  const completed = { ...updated, familiar: 1, confirmed_rating: "familiar" as const, next_item: null };
  vi.mocked(getWordRetest).mockResolvedValueOnce(state).mockResolvedValueOnce({ ...state, round: updated })
    .mockResolvedValue({ ...state, round: completed });
  vi.mocked(rateWordRetest).mockRejectedValueOnce(new ApiError("这条收藏已更新", 409, "retest_word_changed"))
    .mockResolvedValueOnce(completed);
  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);

  expect(await screen.findByText("交付货物")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("请重新作答");
  expect(screen.getByLabelText("输入英文")).toHaveValue("");
  expect(screen.queryByText(/立即再试/)).not.toBeInTheDocument();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("输入英文"), "delivery{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    [initial.id, 0, "forgot", newWordSnapshot],
    [initial.id, 0, "familiar", { learning: false, last_reviewed: "2026-11-26T10:00:00", recall: "first" }],
  ]);
});

it("keeps the current retry when an older tab records a miss on a stale item", async () => {
  const olderWord: Word = { id: 25, text: "itinerary", meaning: "行程", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000025" };
  const word = { ...olderWord, id: 26, text: "delivery", meaning: "交付" };
  let round: WordRetestRound = { id: "stale-tab", words: 2, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word: olderWord } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 2, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () => round = { ...round, uncertain: 1, next_item: null });
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const older = render(component);
  const olderTab = within(older.container);
  await user.click(await olderTab.findByRole("button", { name: "继续重测" }));

  round = { ...round, familiar: 1, next_item: { position: 1, word } };
  const current = render(component);
  const currentTab = within(current.container);
  await user.click(await currentTab.findByRole("button", { name: "继续重测" }));
  await user.click(currentTab.getByRole("button", { name: "想不起来" }));
  await user.click(olderTab.getByRole("button", { name: "想不起来" }));
  older.unmount();
  current.unmount();

  render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.type(screen.getByLabelText("输入英文"), "delivery{Enter}");
  await user.click(await screen.findByRole("button", { name: "标记为模糊" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("stale-tab", 1, "uncertain", { ...newWordSnapshot, recall: "second" });
});

it("reuses the confirmed grade when the opening read returns an older snapshot", async () => {
  const word: Word = { id: 27, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000027" };
  const initial: WordRetestRound = { id: "read-race", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  const completed = { ...initial, forgot: 1, confirmed_rating: "forgot" as const, next_item: null };
  const state = { round: initial, words: 1, sentences: 0, unadded_scene: 0 };
  let finishRead!: (value: WordRetestState) => void;
  let finishSave!: (value: WordRetestRound) => void;
  const openingRead = new Promise<WordRetestState>(resolve => { finishRead = resolve; });
  const originalSave = new Promise<WordRetestRound>(resolve => { finishSave = resolve; });
  vi.mocked(getWordRetest).mockResolvedValueOnce(state).mockReturnValueOnce(openingRead)
    .mockResolvedValue({ ...state, round: completed });
  vi.mocked(rateWordRetest).mockReturnValueOnce(originalSave).mockResolvedValue(completed);
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  expect(rateWordRetest).toHaveBeenCalledTimes(1);
  view.unmount();

  render(component);
  await waitFor(() => expect(getWordRetest).toHaveBeenCalledTimes(2));
  await act(async () => finishSave(completed));
  await act(async () => finishRead(state));
  expect(await screen.findByText(word.text)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "输入英文" })).not.toBeInTheDocument();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("read-race", 0, "forgot", newWordSnapshot);
});

it.each([true, false])("only reveals a lost-response correction with exact confirmation (%s)", async confirmed => {
  const word: Word = { id: 29, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000029" };
  let round: WordRetestRound = { id: "lost-correction", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementationOnce(async () => {
    round = { ...round, forgot: Number(confirmed), familiar: Number(!confirmed), next_item: null };
    throw new Error("response lost");
  }).mockImplementationOnce(async () => {
    if (!confirmed) throw new ApiError("another rating was saved", 409);
    return { ...round, confirmed_rating: "forgot" };
  });
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  expect(await screen.findByRole("button", { name: "重试保存" })).toBeVisible();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  view.unmount();

  render(component);
  if (confirmed) {
    expect(await screen.findByText(word.text)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "下一条" }));
  }
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["lost-correction", 0, "forgot", newWordSnapshot], ["lost-correction", 0, "forgot", newWordSnapshot],
  ]);
});

it("restores a confirmed correction closed before continuing and clears it after Next", async () => {
  const word: Word = { id: 30, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000030" };
  let round: WordRetestRound = { id: "closed-correction", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () => {
    round = { ...round, forgot: 1, next_item: null };
    return { ...round, confirmed_rating: "forgot" };
  });
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const live = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  expect(await screen.findByText(word.text)).toBeVisible();
  live.unmount();

  const restored = render(component);
  expect(await screen.findByText(word.text)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  restored.unmount();

  render(component);
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("closed-correction", 0, "forgot", newWordSnapshot);
});

it("advances without revealing a deleted expression when an older server reports another item's miss", async () => {
  const word: Word = { id: 31, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000031" };
  const next = { ...word, id: 33, text: "invoice", meaning: "发票" };
  let round: WordRetestRound = { id: "legacy-response", words: 3, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 3, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () => round = {
    ...round, skipped: 1, forgot: 1, next_item: { position: 2, word: next },
  });

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);

  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(await screen.findByText(next.meaning)).toBeVisible();
  expect(screen.queryByRole("button", { name: "重试保存" })).not.toBeInTheDocument();
});

it("settles an offline review before the newer retest instead of replaying it over the retest later", async () => {
  const word: Word = { id: 87, text: "itinerary", meaning: "行程", example: "", scenario_id: "", kind: "word", mastered: true, created_at: "2026-11-25T11:45:10.123456" };
  let savedWord = word;
  let offline = true;
  let round: WordRetestRound = { id: "offline-review-round", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  const applied: string[] = [];
  useWords.setState({ words: [word] });
  vi.mocked(getWords).mockImplementation(async () => [savedWord]);
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(reviewWord).mockImplementation(async (_id, _choice, _signal, key, incarnation) => {
    expect(incarnation).toBe(word.created_at);
    if (offline) throw new TypeError("offline before first delivery");
    expect(key).toBe("offline-first-delivery");
    applied.push("ordinary");
    return savedWord = { ...savedWord, familiarity: "familiar", box: 1 };
  });
  vi.mocked(rateWordRetest).mockImplementation(async () => {
    applied.push("retest");
    savedWord = { ...savedWord, familiarity: "forgot", mastered: false, box: 0 };
    return round = { ...round, forgot: 1, confirmed_rating: "forgot", next_item: null };
  });
  await expect(useWords.getState().review(word, true, "offline-first-delivery")).rejects.toThrow("offline before first delivery");

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  const retry = await screen.findByRole("button", { name: "重试保存" });
  expect(applied).toEqual([]);

  offline = false;
  await user.click(retry);
  await user.click(await screen.findByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  await useWords.getState().refresh();
  expect(applied).toEqual(["ordinary", "retest"]);
  expect(useWords.getState().words[0]).toMatchObject({ familiarity: "forgot", mastered: false, box: 0 });
});

it("previews the scope, retries one rating, and resumes with the next saved item", async () => {
  const first = { id: 3, text: "quotation", meaning: "报价", example: "", scenario_id: "", kind: "word", mastered: true, created_at: "" };
  const second = { ...first, id: 4, text: "We can start today.", meaning: "我们可以今天开始。",
    review_translation: "我们可以今天开始。", kind: "sentence" };
  let round: WordRetestRound | null = null;
  const started = { id: "round-1", words: 1, sentences: 1, familiar: 0, uncertain: 0, forgot: 0, skipped: 0,
    next_item: { position: 0, word: first } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 1, unadded_scene: 1 }));
  vi.mocked(startWordRetest).mockImplementation(async () => round = started);
  vi.mocked(rateWordRetest).mockRejectedValueOnce(new Error("offline")).mockImplementation(async () => round = {
    ...started, uncertain: 1, next_item: { position: 1, word: second },
  });
  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  expect(await screen.findByText("1 条单词与短语 · 1 句收藏")).toBeVisible();
  expect(screen.getByRole("checkbox")).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "开始重测" }));
  expect(await screen.findByText("已测 0 / 2 条")).toBeVisible();
  expect(screen.queryByText("quotation")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.type(screen.getByLabelText("输入英文"), "quotation{Enter}");
  await user.click(await screen.findByRole("button", { name: "标记为模糊" }));
  await user.click(await screen.findByRole("button", { name: "重试保存" }));
  expect(await screen.findByText(second.meaning)).toBeVisible();
  const masteredSnapshot = { learning: false, last_reviewed: null, recall: "second" };
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["round-1", 0, "uncertain", masteredSnapshot], ["round-1", 0, "uncertain", masteredSnapshot],
  ]);
  view.unmount();
  render(component);
  expect(await screen.findByText("已测 1 / 2 条")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "继续重测" }));
  expect(screen.getByText(second.meaning)).toBeVisible();
  expect(startWordRetest).toHaveBeenCalledExactlyOnceWith(false, undefined);
});

it("skips a collection without a usable prompt without adding a grade", async () => {
  const word: Word = { id: 8, text: "delivery", meaning: "", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000008" };
  let round: WordRetestRound = { id: "unavailable-round", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word, phase: "assessment" } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 1, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementation(async () => round = { ...round, skipped: 1, next_item: null });

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.click(await screen.findByRole("button", { name: "跳过这条" }));

  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.getByText("已测 0 / 1 条 · 已跳过 1 条收藏")).toBeVisible();
  expect(screen.queryByRole("button", { name: "查看遗忘的表达" })).not.toBeInTheDocument();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("unavailable-round", 0, "unavailable");
});

it("resumes server-ordered reinforcement and preserves the assessed totals", async () => {
  const word: Word = { id: 5, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000005", familiarity: "familiar", last_reviewed: "2026-11-26T10:00:00" };
  const earlier = { ...word, id: 6, text: "quotation", meaning: "报价" };
  let round: WordRetestRound = { id: "tail-round", words: 4, sentences: 0, familiar: 1, uncertain: 1,
    forgot: 1, skipped: 0, next_item: { position: 3, word, phase: "assessment" } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 4, sentences: 0, unadded_scene: 0 }));
  vi.mocked(rateWordRetest).mockImplementationOnce(async () => round = { ...round, forgot: 2, reinforcement_remaining: 2,
    confirmed_rating: "forgot", next_item: { position: 3, word, phase: "reinforcement" } }).mockImplementation(async (_id, position) => round = {
    ...round, confirmed_rating: "reinforced", reinforcement_remaining: position === 3 ? 1 : 0,
    next_item: position === 3 ? { position: 1, word: earlier, phase: "reinforcement" } : null,
  });
  const user = userEvent.setup();
  const onFocus = vi.fn();
  const component = <WordRetest onClose={vi.fn()} onFocus={onFocus} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await confirmForgottenAssessment(user);
  await user.click(await screen.findByRole("button", { name: "下一条" }));

  expect(await screen.findByText("已测 4 / 4 条")).toBeVisible();
  expect(screen.getByText("剩余 2 条补练")).toBeVisible();
  expect(screen.getByText("交付")).toBeVisible();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("输入英文"), "delivery{Enter}");
  expect(await screen.findByText("报价")).toBeVisible();
  view.unmount();

  render(component);
  expect(await screen.findByText("剩余 1 条补练")).toBeVisible();
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  expect(screen.getByText("报价")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  expect(await screen.findByText("这次没有想起来")).toBeVisible();
  expect(screen.getByText(earlier.text)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  const completion = await screen.findByRole("heading", { name: "重测完成" });
  const results = within(completion.parentElement!);
  expect(results.getAllByRole("definition").map(count => count.textContent)).toEqual(["1", "1", "2"]);
  await user.click(results.getByRole("button", { name: "查看遗忘的表达" }));
  await user.click(results.getByRole("button", { name: "查看模糊的表达" }));
  expect(onFocus.mock.calls).toEqual([["forgot"], ["uncertain"]]);
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["tail-round", 3, "forgot", { learning: false, last_reviewed: "2026-11-26T10:00:00", recall: "missed" }],
    ["tail-round", 3, "reinforced"], ["tail-round", 1, "reinforced"],
  ]);
});

it("shows the explanation and reference for a wrong reinforcement answer after a save retry", async () => {
  const word: Word = { id: 34, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000034", familiarity: "forgot",
    box: 0, due_at: "2026-11-25T10:30:00.000034" };
  let round: WordRetestRound = { id: "reinforcement-retry", words: 3, sentences: 0, familiar: 2, uncertain: 0,
    forgot: 1, skipped: 0, reinforcement_remaining: 1, next_item: { position: 0, word, phase: "reinforcement" } };
  useWords.setState({ words: [word] });
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 3, sentences: 0, unadded_scene: 0 }));
  vi.mocked(checkWordTranslation).mockResolvedValue({ verdict: "different", feedback: "这里指把货物送到收货方。" });
  vi.mocked(rateWordRetest).mockRejectedValueOnce(new Error("response lost")).mockImplementationOnce(async () => round = {
    ...round, confirmed_rating: "reinforced", reinforcement_remaining: 0, next_item: null,
  });

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), "shipment{Enter}");
  const retry = await screen.findByRole("button", { name: "重试保存" });
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  await user.click(retry);

  expect(await screen.findByText("这里指把货物送到收货方。")).toBeVisible();
  expect(screen.getByText(word.text)).toHaveFocus();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(useWords.getState().words).toEqual([word]);
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["reinforcement-retry", 0, "reinforced"], ["reinforcement-retry", 0, "reinforced"],
  ]);
});

it.each(["confirmed", "response lost", "offline"] as const)("restores wrong reinforcement feedback after reopening (%s)", async delivery => {
  const word: Word = { id: 35, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000035", familiarity: "forgot",
    box: 0, due_at: "2026-11-25T10:30:00.000035" };
  let round: WordRetestRound = { id: "restore-reinforcement", words: 3, sentences: 0, familiar: 2, uncertain: 0,
    forgot: 1, skipped: 0, reinforcement_remaining: 1, next_item: { position: 0, word, phase: "reinforcement" } };
  const completed: WordRetestRound = { ...round, reinforcement_remaining: 0, next_item: null };
  const confirm = () => {
    round = completed;
    return { ...completed, confirmed_rating: "reinforced" as const };
  };
  const explanation = "这里指把货物送到收货方。";
  useWords.setState({ words: [word] });
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 3, sentences: 0, unadded_scene: 0 }));
  vi.mocked(checkWordTranslation).mockResolvedValue({ verdict: "different", feedback: explanation });
  vi.mocked(rateWordRetest).mockImplementationOnce(async () => {
    if (delivery === "offline") throw new Error("Not connected");
    const receipt = confirm();
    if (delivery === "response lost") throw new Error("Response lost");
    return receipt;
  }).mockImplementation(async () => confirm());

  const user = userEvent.setup();
  const component = <WordRetest onClose={vi.fn()} onFocus={vi.fn()} />;
  const view = render(component);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), "shipment{Enter}");
  if (delivery === "confirmed") expect(await screen.findByText(explanation)).toBeVisible();
  else expect(await screen.findByRole("button", { name: "重试保存" })).toBeVisible();
  view.unmount();
  useWords.getState().reset();
  useWords.setState({ words: [word] });

  const reopened = render(component);
  expect(await screen.findByText(explanation)).toBeVisible();
  expect(screen.getByText(word.text)).toHaveFocus();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  expect(checkWordTranslation).toHaveBeenCalledOnce();
  const expectedAttempts = delivery === "confirmed" ? 1 : 2;
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual(
    Array.from({ length: expectedAttempts }, () => [round.id, 0, "reinforced"]),
  );

  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(useWords.getState().words).toEqual([word]);
  reopened.unmount();
  render(component);
  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByText(explanation)).not.toBeInTheDocument();
  expect(rateWordRetest).toHaveBeenCalledTimes(expectedAttempts);
});

it("does not reveal a delayed reinforcement result already acknowledged in another tab", async () => {
  const word: Word = { id: 36, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000036" };
  let round: WordRetestRound = { id: "retest-other-tab", words: 3, sentences: 0, familiar: 2, uncertain: 0,
    forgot: 1, skipped: 0, reinforcement_remaining: 1, next_item: { position: 0, word, phase: "reinforcement" } };
  vi.mocked(getWordRetest).mockImplementation(async () => ({ round, words: 3, sentences: 0, unadded_scene: 0 }));
  const explanation = "这里指把货物送到收货方。";
  vi.mocked(checkWordTranslation).mockResolvedValue({ verdict: "different", feedback: explanation });
  let finish!: (value: WordRetestRound) => void;
  vi.mocked(rateWordRetest).mockImplementation(() => new Promise(resolve => { finish = resolve; }));

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), "shipment{Enter}");
  await waitFor(() => expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith(round.id, 0, "reinforced"));
  acknowledgeRetestCorrection({ roundId: round.id, position: 0, word, rating: "reinforced" });
  round = { ...round, reinforcement_remaining: 0, next_item: null };
  await act(async () => finish({ ...round, confirmed_rating: "reinforced" }));

  expect(await screen.findByRole("heading", { name: "重测完成" })).toBeVisible();
  expect(screen.queryByText(explanation)).not.toBeInTheDocument();
});

it("waits for a saved correction to be read before showing deferred retest results", async () => {
  const word: Word = { id: 7, text: "delivery", meaning: "交付", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000007", familiarity: "familiar", last_reviewed: "2026-11-26T10:00:00" };
  const initial: WordRetestRound = { id: "deferred-round", words: 1, sentences: 0, familiar: 0, uncertain: 0,
    forgot: 0, skipped: 0, next_item: { position: 0, word } };
  const completed = { ...initial, forgot: 1, confirmed_rating: "forgot" as const, reinforcement_deferred: 1, next_item: null };
  vi.mocked(getWordRetest).mockResolvedValueOnce({ round: initial, words: 1, sentences: 0, unadded_scene: 0 })
    .mockResolvedValue({ round: completed, words: 1, sentences: 0, unadded_scene: 0 });
  let finishSave!: (value: WordRetestRound) => void;
  vi.mocked(rateWordRetest).mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));

  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  const defer = await screen.findByRole("button", { name: "稍后再练" });
  expect(rateWordRetest).not.toHaveBeenCalled();
  await user.click(defer);
  const confirm = await screen.findByRole("button", { name: "标记为遗忘" });
  expect(rateWordRetest).not.toHaveBeenCalled();
  await user.click(confirm);
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "下一条" })).not.toBeInTheDocument();
  expect(rateWordRetest).toHaveBeenCalledExactlyOnceWith("deferred-round", 0, "forgot",
    { learning: false, last_reviewed: "2026-11-26T10:00:00", recall: "missed" });

  await act(async () => finishSave(completed));
  expect(await screen.findByText(word.text)).toBeVisible();
  expect(screen.queryByRole("heading", { name: "重测完成" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toHaveFocus();
  expect(screen.getByText("有 1 条遗忘表达安排在定级 30 分钟后复习。")).toBeVisible();
});

it("reports learning-pending retest items without promising a time for their review", async () => {
  vi.mocked(getWordRetest).mockResolvedValue({ words: 2, sentences: 0, unadded_scene: 0, round: {
    id: "pending-round", words: 2, sentences: 0, familiar: 0, uncertain: 1, forgot: 1, skipped: 0,
    learning_pending_count: 2, reinforcement_deferred: 0, next_item: null,
  } });
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  expect(await screen.findByText("有 2 条表达仍在待学习，确认熟悉后会安排复习。")).toBeVisible();
  expect(screen.queryByText(/30 分钟/)).not.toBeInTheDocument();
});

it("keeps completed counts separate from the next scope and updates totals with scene bookmarks", async () => {
  vi.mocked(getWordRetest).mockResolvedValue({ words: 2, sentences: 3, unadded_scene: 1, round: {
    id: "prior-round", words: 1, sentences: 0, familiar: 1, uncertain: 0, forgot: 0, skipped: 0, next_item: null,
  } });
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  expect(await screen.findByText("本轮 · 1 条单词与短语 · 0 句收藏")).toBeVisible();
  expect(screen.getByRole("heading", { name: "下一轮范围" })).toBeVisible();
  expect(screen.getByText("共 5 条")).toBeVisible();
  await userEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText("2 条单词与短语 · 4 句收藏")).toBeVisible();
  expect(screen.getByText("共 6 条")).toBeVisible();
});

it.each([false, true])("refreshes imported scene rows after navigation only for the original owner (switched: %s)", async switched => {
  const scene: Word = { id: 94, text: "Where is my gate?", meaning: "登机口在哪里？", example: "", scenario_id: "airport",
    kind: "sentence", mastered: false, created_at: "2026-11-25T10:00:00.123456" };
  const started: WordRetestRound = { id: "scene-round", words: 0, sentences: 1, familiar: 0, uncertain: 0, forgot: 0,
    skipped: 0, next_item: { position: 0, word: scene } };
  let finish!: (round: WordRetestRound) => void;
  vi.mocked(getWordRetest).mockResolvedValue({ words: 0, sentences: 0, unadded_scene: 1, round: null });
  vi.mocked(startWordRetest).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  vi.mocked(getWords).mockResolvedValue([scene]);
  useWords.setState({ fetchedOnce: true, words: [] });
  const user = userEvent.setup();
  const view = render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);
  await user.click(await screen.findByRole("checkbox"));
  await user.click(screen.getByRole("button", { name: "开始重测" }));
  expect(startWordRetest).toHaveBeenCalledExactlyOnceWith(true, undefined);
  view.unmount();
  if (switched) {
    setToken("another-account");
    clearToken();
  }
  await act(async () => finish(started));
  useWords.getState().ensureLoaded();
  expect(useWords.getState().words).toEqual(switched ? [] : [scene]);
  expect(getWords).toHaveBeenCalledTimes(switched ? 0 : 1);
});

it("keeps motion paused across questions and focuses the completed result", async () => {
  const first = { id: 71, text: "quotation", meaning: "报价", example: "", scenario_id: "", kind: "word",
    mastered: false, created_at: "2026-11-25T10:00:00.000171" };
  const second = { ...first, id: 72, text: "delivery", meaning: "交付", created_at: "2026-11-25T10:00:00.000172" };
  const firstQuestion = { id: "motion-round", words: 2, sentences: 0, familiar: 0, uncertain: 0, forgot: 0, skipped: 0,
    next_item: { position: 0, word: first } };
  const finalQuestion = { ...firstQuestion, familiar: 1, next_item: { position: 1, word: second } };
  const completed = { ...finalQuestion, familiar: 2, next_item: null };
  vi.mocked(getWordRetest).mockResolvedValueOnce({ words: 2, sentences: 0, unadded_scene: 0, round: firstQuestion })
    .mockResolvedValue({ words: 2, sentences: 0, unadded_scene: 0, round: completed });
  vi.mocked(rateWordRetest).mockResolvedValueOnce(finalQuestion).mockResolvedValueOnce(completed);
  const user = userEvent.setup();
  render(<WordRetest onClose={vi.fn()} onFocus={vi.fn()} />);

  await user.click(await screen.findByRole("button", { name: "继续重测" }));
  await user.click(screen.getByRole("button", { name: "暂停场景动效" }));
  expect(screen.getByRole("button", { name: "播放场景动效" })).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "quotation{Enter}");
  const confirm = await screen.findByRole("button", { name: "标记为熟悉" });
  expect(rateWordRetest).not.toHaveBeenCalled();
  await user.click(confirm);
  expect(await screen.findByText(second.meaning)).toBeVisible();
  expect(screen.getByRole("button", { name: "播放场景动效" })).toBeVisible();
  await user.type(screen.getByLabelText("输入英文"), "delivery{Enter}");
  await user.click(await screen.findByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("heading", { name: "重测完成" })).toHaveFocus();
  expect(vi.mocked(rateWordRetest).mock.calls).toEqual([
    ["motion-round", 0, "familiar", { ...newWordSnapshot, recall: "first" }], ["motion-round", 1, "familiar", { ...newWordSnapshot, recall: "first" }],
  ]);
});
