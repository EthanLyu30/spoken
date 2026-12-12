import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, checkWordTranslation, getWords, reviewWord, type Word } from "../lib/api";
import { clearToken } from "../lib/authToken";
import { rotateClientId } from "../lib/clientId";
import { useWords } from "../store/words";
import { WordReviewDeck } from "./WordReviewDeck";
import { playCafeChime, useRewardEquipped } from "../lib/rewards";

vi.mock("../lib/api", async importOriginal => ({
  ...await importOriginal<typeof import("../lib/api")>(), getWords: vi.fn(), reviewWord: vi.fn(),
  checkWordTranslation: vi.fn(),
}));
vi.mock("../lib/rewards", () => ({ playCafeChime: vi.fn(), useRewardEquipped: vi.fn(() => false) }));

const word: Word = { id: 1, text: "completely new", meaning: "全新的", example: "", kind: "phrase",
  scenario_id: "", mastered: false, created_at: "2026-11-25T10:00:00.000001" };

beforeEach(() => {
  clearToken(); localStorage.clear(); rotateClientId(); vi.resetAllMocks();
  useWords.getState().reset();
  useWords.setState({ words: [word], fetchedOnce: true });
});

function openDeck(activity: "review" | "learn", mode: "translate" | "flip" = "translate") {
  return render(<WordReviewDeck deck={[word]} activity={activity} mode={mode}
    review={useWords.getState().review} onDone={() => undefined} />);
}

it("offers the rule-based suggestion without saving and applies the learner's choice", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  render(<WordReviewDeck deck={[word]} mode="translate" review={review} onDone={vi.fn()} />);

  await user.type(screen.getByLabelText("输入英文"), word.text + "{Enter}");
  expect(screen.getByText("建议：熟悉")).toBeVisible();
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "标记为模糊" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, "uncertain", expect.any(String), undefined, "first");
});

it("runs guided output before the next schedule and preserves the box when familiarity overrides a miss", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  render(<WordReviewDeck deck={[word]} mode="translate" review={review} onDone={vi.fn()} />);

  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "带提示练习" }));
  expect(screen.getByRole("textbox", { name: "补全空白" })).toBeVisible();
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  expect(screen.getByText("建议：遗忘")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, true, expect.any(String), "early", "missed");
});

it("repeats a missed expression immediately and saves a second unaided success as uncertain once", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  render(<WordReviewDeck deck={[word]} mode="translate" review={review} onDone={vi.fn()} />);
  await user.dblClick(screen.getByRole("button", { name: "想不起来" }));
  expect(screen.getByText(/立即再试/)).toBeVisible();
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(review).not.toHaveBeenCalled();
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为模糊" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, "uncertain", expect.any(String), undefined, "second");
  expect(screen.getByText("模糊")).toBeVisible();
});

it("does not count a promptless skipped card toward the group-end practice gap", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  const first = { ...word, example: "That is a completely new approach." };
  const second = { ...word, id: 2, text: "invoice", example: "Keep your invoice." };
  const unavailable = { ...word, id: 3, text: "yes", example: "yes" };
  render(<WordReviewDeck deck={[first, second, unavailable]} mode="cloze" review={review} onDone={vi.fn()} />);
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.type(screen.getByLabelText("输入英文"), "invoice{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.click(screen.getByRole("button", { name: "跳过这条" }));
  expect(screen.getByRole("heading", { name: "复习完成！" })).toBeVisible();
  expect(screen.getByText("1 条表达间隔不足，定级半小时后再复习。")).toBeVisible();
  expect(review.mock.calls.map(([entry, choice]) => [entry.id, choice])).toEqual([[1, false], [2, true]]);
});

it("moves keyboard focus to the original answer when the reveal button is replaced", async () => {
  const user = userEvent.setup();
  openDeck("learn", "flip");
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  screen.getByRole("button", { name: "显示原文" }).focus();
  await user.keyboard("{Enter}");
  expect(screen.getByText(word.text, { exact: true })).toHaveFocus();
});

it("keeps a wrong answer unaided on the immediate retry", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  vi.mocked(checkWordTranslation).mockResolvedValue({ verdict: "different", feedback: "保留原句的行业。" });
  render(<WordReviewDeck deck={[word]} mode="translate" review={review} onDone={vi.fn()} />);

  const input = screen.getByRole("textbox", { name: "输入英文" });
  expect(screen.queryByRole("button", { name: "查看参考" })).not.toBeInTheDocument();
  await user.type(input, "   {Enter}");
  expect(screen.getByRole("button", { name: "检查答案" })).toBeDisabled();
  expect(review).not.toHaveBeenCalled();
  await user.type(input, "a different expression{Enter}");
  expect(await screen.findByText(/立即再试/)).toBeVisible();
  expect(checkWordTranslation).toHaveBeenCalledExactlyOnceWith(word.id, "a different expression", expect.any(AbortSignal), word.created_at, word.meaning);
  expect(input).toHaveFocus();
  expect(input).toHaveValue("");
  expect(screen.queryByText(word.text)).not.toBeInTheDocument();
  expect(review).not.toHaveBeenCalled();
});

it("stops grading a changed prompt and offers to reopen the current list", async () => {
  vi.mocked(checkWordTranslation).mockRejectedValueOnce(new ApiError("题面已更新", 409, "word_changed"));
  const updated = { ...word, meaning: "崭新的" };
  vi.mocked(getWords).mockResolvedValue([updated]);
  const user = userEvent.setup();
  const close = vi.fn();
  render(<WordReviewDeck deck={[word]} mode="translate" review={useWords.getState().review} onDone={close} />);
  await user.type(screen.getByLabelText("输入英文"), "brand new{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("已更新");
  expect(screen.queryByRole("button", { name: "检查答案" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "回到列表" }));
  expect(close).toHaveBeenCalledOnce();
  expect(useWords.getState().words).toEqual([updated]);
  expect(reviewWord).not.toHaveBeenCalled();
});

it("keeps the answer and the first attempt when checking is temporarily unavailable", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  vi.mocked(checkWordTranslation).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ verdict: "equivalent", feedback: "意思一致" });
  render(<WordReviewDeck deck={[word]} mode="translate" review={review} onDone={vi.fn()} />);
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), "brand new{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("已保留你的作答");
  expect(screen.getByRole("textbox", { name: "输入英文" })).toHaveValue("brand new");
  expect(review).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "检查答案" }));
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(review).toHaveBeenCalledExactlyOnceWith(word, true, expect.any(String), undefined, "first");
});

it("distinguishes independent, guided and deferred recall and repeats only weak cards without rating twice", async () => {
  vi.mocked(useRewardEquipped).mockReturnValue(true);
  const user = userEvent.setup();
  const review = vi.fn().mockResolvedValue(undefined);
  const guided = { ...word, id: 2, text: "cake", meaning: "蛋糕" };
  const deferred = { ...word, id: 3, text: "juice", meaning: "果汁" };
  const deck = [word, guided, deferred];
  useWords.setState({ words: deck });
  render(<WordReviewDeck deck={deck} mode="translate" review={review} onDone={vi.fn()} />);
  await user.type(screen.getByLabelText("输入英文"), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "带提示练习" }));
  await user.type(screen.getByLabelText("补全空白"), "ake{Enter}");
  await user.type(screen.getByLabelText("输入完整英文"), "cake{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "带提示练习" }));
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(screen.getByText(/独立答对 1/)).toBeVisible();
  expect(screen.getByText(/提示后答对 1/)).toBeVisible();
  expect(screen.getByText(/未答对 1/)).toBeVisible();
  expect(review.mock.calls.map(call => call[4])).toEqual(["first", "guided", "missed"]);
  await user.click(screen.getByRole("button", { name: /再练待加强.*2/ }));
  vi.mocked(playCafeChime).mockClear();
  for (const item of [guided, deferred]) {
    expect(playCafeChime).not.toHaveBeenCalled();
    expect(screen.getByText(item.meaning)).toBeVisible();
    await user.type(screen.getByLabelText("输入英文"), item.text + "{Enter}");
    await user.click(screen.getByRole("button", { name: "下一条" }));
  }
  expect(screen.getByText("复习完成！")).toBeVisible();
  expect(playCafeChime).toHaveBeenCalledOnce();
  expect(review).toHaveBeenCalledTimes(3);
});

it("does not reveal the reference when a retest rating cannot be saved", async () => {
  const user = userEvent.setup();
  const review = vi.fn().mockRejectedValue(new Error("offline"));
  render(<WordReviewDeck deck={[word]} activity="retest" mode="translate" review={review} onDone={vi.fn()} />);
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("尚未确认保存");
  expect(screen.queryByText(word.text, { exact: false })).not.toBeInTheDocument();
});

it.each([true, false])("shows the applicable retest follow-up for learning_pending=%s", async learningPending => {
  const user = userEvent.setup();
  const entry = { ...word, learning_pending: learningPending, familiarity: "forgot" as const };
  render(<WordReviewDeck deck={[entry]} activity="retest" mode="translate" review={vi.fn().mockResolvedValue(true)}
    onDone={vi.fn()} onRetestFeedbackContinue={vi.fn()} />);

  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
  await screen.findByRole("button", { name: "下一条" });
  const pending = screen.queryByText("这条仍在待学习，可以先学下一条。");
  const scheduled = screen.queryByText(/间隔不足就半小时后再复习/);
  expect(Boolean(pending)).toBe(learningPending);
  expect(Boolean(scheduled)).toBe(!learningPending);
});

it("clears the save error and finishes learning when background replay confirms the exact receipt", async () => {
  const saved = { ...word, box: 1, familiarity: "familiar" as const, last_reviewed: "2026-11-25T10:01:00" };
  vi.mocked(reviewWord).mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce(saved);
  vi.mocked(getWords).mockResolvedValue([word]);
  const user = userEvent.setup();
  openDeck("learn");
  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("熟悉定级尚未确认保存");

  await act(() => useWords.getState().refresh());

  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "下一条" }));
  expect(await screen.findByRole("heading", { name: "学习完成！" })).toBeVisible();
  const calls = vi.mocked(reviewWord).mock.calls;
  expect(calls).toHaveLength(2);
  expect(calls[1][3]).toBe(calls[0][3]);
});

it.each(["learn", "review"] as const)("does not schedule a replacement through an open %s card", async activity => {
  const user = userEvent.setup();
  openDeck(activity);
  if (activity === "learn") await user.click(screen.getByRole("button", { name: "试着回忆" }));
  const replacement = { ...word, created_at: "2026-11-25T10:00:00.000002" };
  vi.mocked(getWords).mockResolvedValue([replacement]);
  await act(() => useWords.getState().refresh());
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("原卡片的定级不能保存");
  expect(reviewWord).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual([replacement]);
});

it("refreshes learning membership when another tab already scheduled the open card", async () => {
  const scheduled = { ...word, learning_pending: false, box: 1, familiarity: "familiar" as const,
    last_reviewed: "2026-11-25T10:30:00", due_at: "2026-11-26T10:30:00" };
  vi.mocked(getWords).mockResolvedValue([scheduled]);
  vi.mocked(reviewWord).mockRejectedValue(new ApiError("已进入复习", 409, "word_changed"));
  const user = userEvent.setup();
  render(<WordReviewDeck deck={[word]} mode="translate" activity="learn"
    review={(entry, rating, id) => useWords.getState().review(entry, rating, id, "learn_confirm")} onDone={vi.fn()} />);

  await user.click(screen.getByRole("button", { name: "试着回忆" }));
  await user.type(screen.getByLabelText("输入英文"), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("原卡片的定级不能保存");
  await waitFor(() => expect(useWords.getState().words).toEqual([scheduled]));
  expect(reviewWord).toHaveBeenCalledOnce();
});

it("saves the restarted deck's newer selection even when the deck leaves during receipt recovery", async () => {
  let releaseOld!: (row: Word) => void;
  const oldSaved = { ...word, box: 1, familiarity: "familiar" as const };
  const newSaved = { ...word, box: 0, familiarity: "forgot" as const };
  vi.mocked(reviewWord).mockRejectedValueOnce(new Error("lost response"))
    .mockReturnValueOnce(new Promise(resolve => { releaseOld = resolve; }))
    .mockResolvedValueOnce(newSaved);
  const user = userEvent.setup();
  const original = openDeck("review");
  await user.type(screen.getByRole("textbox", { name: "输入英文" }), word.text + "{Enter}");
  await user.click(screen.getByRole("button", { name: "标记为熟悉" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("熟悉定级尚未确认保存");
  original.unmount();
  const restarted = openDeck("review");
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "想不起来" }));
  await user.click(screen.getByRole("button", { name: "稍后再练" }));
  await user.click(screen.getByRole("button", { name: "标记为遗忘" }));
  expect(reviewWord).toHaveBeenCalledTimes(2);
  restarted.unmount();
  releaseOld(oldSaved);
  await waitFor(() => expect(useWords.getState().words[0].familiarity).toBe("forgot"));

  const calls = vi.mocked(reviewWord).mock.calls;
  expect(calls.map(call => [call[1], call[4]])).toEqual([
    [true, word.created_at], [true, word.created_at], [false, word.created_at],
  ]);
  expect(calls[0][3]).toBe(calls[1][3]);
  expect(calls[2][3]).not.toBe(calls[0][3]);
});
