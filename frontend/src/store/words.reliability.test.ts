import { beforeEach, expect, it, vi } from "vitest";
import type { Word, WordRetestRound } from "../lib/api";
import { clearToken, setToken } from "../lib/authToken";
import { CLIENT_ID_KEY, getClientId, rotateClientId } from "../lib/clientId";
const api = vi.hoisted(() => ({ getWords: vi.fn(), postWord: vi.fn(), deleteWord: vi.fn(), patchWord: vi.fn(),
  patchWordDefinition: vi.fn(), patchWordTopic: vi.fn(), fillWordDefinition: vi.fn(), reviewWord: vi.fn(), rateWordRetest: vi.fn() }));
vi.mock("../lib/api", () => api);
import { acknowledgeRetestCorrection, captureRetestCorrection, captureRetestProgress, saveRetestFirstMiss, useWords } from "./words";
const word: Word = { id: 1, text: "hello", meaning: "你好", example: "", scenario_id: "", kind: "word", mastered: false, created_at: "" };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
const flush = async () => {
  for (let i = 0;i < 12;i++)
    await Promise.resolve();
};
beforeEach(() => { clearToken(); localStorage.clear(); rotateClientId(); vi.resetAllMocks(); useWords.getState().reset(); api.deleteWord.mockResolvedValue(undefined); });

it("invalidates an old translation after a changed meaning, but keeps it on an example-only edit", async () => {
  const shown = { ...word, review_translation: "您好" };
  const edited = { ...shown, example: "Hello there." };
  useWords.setState({ words: [shown] });
  api.patchWordDefinition.mockResolvedValueOnce(edited).mockResolvedValueOnce({ ...edited, meaning: "喂" });
  await useWords.getState().saveDefinition(shown, { example: edited.example });
  expect(useWords.getState().words[0].review_translation).toBe("您好");
  await useWords.getState().saveDefinition(shown, { meaning: "喂" });
  expect(useWords.getState().words[0].review_translation).toBeFalsy();
});

it.each([404, 409])("does not restore a stale deletion while reconciling a %i", async status => {
  const shown = { ...word, created_at: "2026-11-25T11:45:10.123456" };
  const replacement = { ...shown, created_at: "2026-11-25T11:45:10.123457" };
  const read = deferred<Word[]>();
  api.deleteWord.mockRejectedValueOnce({ status, code: status === 409 ? "word_changed" : undefined });
  api.getWords.mockReturnValue(read.promise);
  useWords.setState({ words: [shown], fetchedOnce: true });
  useWords.getState().remove(shown);
  await flush();
  expect(useWords.getState().words).toEqual([]);
  expect(api.deleteWord).toHaveBeenCalledWith(shown);
  read.resolve([replacement]);
  await flush();
  expect(useWords.getState().words).toEqual([replacement]);
});

it.each(["topic", "mastery", "meaning"] as const)("reconciles a %s edit against a recycled id", async field => {
  const shown = { ...word, created_at: "2026-11-25T11:45:10.123456" };
  const replacement = { ...shown, created_at: "2026-11-25T11:45:10.123457" };
  const conflict = { status: 409, code: "word_changed" };
  api.getWords.mockResolvedValue([replacement]);
  useWords.setState({ words: [shown], fetchedOnce: true });
  if (field === "topic") {
    api.patchWordTopic.mockRejectedValueOnce(conflict);
    await expect(useWords.getState().setTopic(shown, "问候")).rejects.toBe(conflict);
    expect(api.patchWordTopic).toHaveBeenCalledWith(shown, "问候");
  } else if (field === "mastery") {
    api.patchWord.mockRejectedValueOnce(conflict);
    useWords.getState().toggleMaster(shown);
    await flush();
    expect(api.patchWord).toHaveBeenCalledWith(shown, true);
  } else {
    api.patchWordDefinition.mockRejectedValueOnce(conflict);
    await expect(useWords.getState().saveDefinition(shown, { meaning: "喂" })).rejects.toBe(conflict);
  }
  await flush();
  expect(useWords.getState().words).toEqual([replacement]);
});

it("keeps a delayed click on an old row from changing a newer copy with the same id", async () => {
  const replacement = { ...word, created_at: "2026-11-25T11:45:10.123457" };
  useWords.setState({ words: [replacement] });
  useWords.getState().toggleMaster(word);
  useWords.getState().remove(word);
  await expect(useWords.getState().setTopic(word, "问候")).rejects.toMatchObject({ code: "word_changed" });
  expect(useWords.getState().words).toEqual([replacement]);
  expect(api.patchWord).not.toHaveBeenCalled();
  expect(api.patchWordTopic).not.toHaveBeenCalled();
  expect(api.deleteWord).not.toHaveBeenCalled();
});

it("does not confirm an editor response from an older server which ignores the edited field", async () => {
  useWords.setState({ words: [word] });
  api.patchWordDefinition.mockResolvedValue(word);
  await expect(useWords.getState().saveDefinition(word, { meaning: "新释义" })).rejects.toThrow("could not be confirmed");
  expect(useWords.getState().words).toEqual([word]);
});

it("does not reapply the automatic definition after a confirmed manual clear", async () => {
  const missing = { ...word, meaning: "" };
  useWords.setState({ words: [missing] });
  const response = deferred<Word>();
  api.fillWordDefinition.mockReturnValue(response.promise);
  const automatic = useWords.getState().define(missing);
  api.patchWordDefinition.mockResolvedValue({ ...missing, example: "A new example." });
  await useWords.getState().saveDefinition(missing, { meaning: "", example: "A new example." });
  response.resolve({ ...missing, meaning: "早先生成的释义", example: "An old example." });
  await automatic;
  expect(useWords.getState().words).toEqual([{ ...missing, example: "A new example." }]);
});

it("cannot rate the replacement of a mounted card with a recycled id", async () => {
  const shown = { ...word, created_at: "2026-11-25T11:45:10.123456" };
  const current = { ...shown, created_at: "2026-11-25T11:45:10.123457" };
  useWords.setState({ words: [current] });
  await expect(useWords.getState().review(shown, true, "stale-card")).rejects.toMatchObject({ code: "word_changed" });
  expect(api.reviewWord).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual([current]);
});

it("revalidates a rejected rating even when the deck has already closed", async () => {
  const scheduled: Word = { ...word, box: 1, familiarity: "familiar", last_reviewed: "2026-12-03T10:00:00.000001" };
  const pending = deferred<Word>();
  api.reviewWord.mockReturnValue(pending.promise);
  api.getWords.mockResolvedValue([scheduled]);
  useWords.setState({ words: [word], fetchedOnce: true });
  const saving = useWords.getState().review(word, true, "stale-after-navigation", "learn_confirm", "first");
  pending.reject(Object.assign(new Error("already scheduled"), { status: 409, code: "word_changed" }));
  await expect(saving).rejects.toMatchObject({ code: "word_changed" });
  useWords.getState().ensureLoaded();
  await flush();
  expect(useWords.getState().words).toEqual([scheduled]);
  expect(api.reviewWord).toHaveBeenCalledOnce();
});

it("retains each review activity through reload while recovering an older receipt", async () => {
  const shown = { ...word, created_at: "2026-11-25T11:45:10.123456" };
  const recovering = deferred<Word>();
  const original = { ...shown, familiarity: "familiar" as const, box: 1 };
  const latest = { ...shown, familiarity: "forgot" as const, box: 0 };
  api.getWords.mockResolvedValue([original]);
  api.reviewWord.mockRejectedValueOnce(new Error("first response lost"))
    .mockReturnValueOnce(recovering.promise).mockResolvedValueOnce(original).mockResolvedValueOnce(latest);
  useWords.setState({ words: [shown] });
  await expect(useWords.getState().review(shown, true, "original-rating", "due")).rejects.toThrow("first response lost");
  const departed = useWords.getState().review(shown, false, "new-rating", "early").catch(() => undefined);
  await flush();
  expect(api.reviewWord.mock.calls.map(call => call[3])).toEqual(["original-rating", "original-rating"]);
  useWords.getState().reset();
  vi.resetModules();
  const { useWords: reloadedWords } = await import("./words");
  await reloadedWords.getState().refresh();
  await vi.waitFor(() => expect(reloadedWords.getState().words[0].familiarity).toBe("forgot"));
  expect(api.reviewWord.mock.calls.map(call => [call[1], call[3], call[4], call[5]])).toEqual([
    [true, "original-rating", shown.created_at, "due"], [true, "original-rating", shown.created_at, "due"],
    [true, "original-rating", shown.created_at, "due"], [false, "new-rating", shown.created_at, "early"],
  ]);
  recovering.resolve(original);
  await departed;
  expect(reloadedWords.getState().words[0].familiarity).toBe("forgot");
});

it("pauses both receipts on an account change without replaying them under the new owner", async () => {
  const previousToken = `test.${btoa(JSON.stringify({ sub: "1", ver: "first" }))}.signature`;
  const nextToken = `test.${btoa(JSON.stringify({ sub: "2", ver: "second" }))}.signature`;
  const shown = { ...word, created_at: "2026-11-25T11:45:10.123456" };
  const recovering = deferred<Word>();
  const original = { ...shown, familiarity: "familiar" as const, box: 1 };
  const latest = { ...shown, familiarity: "forgot" as const, box: 0 };
  api.reviewWord.mockRejectedValueOnce(new Error("response lost")).mockReturnValueOnce(recovering.promise)
    .mockResolvedValueOnce(original).mockResolvedValueOnce(latest);
  setToken(previousToken);
  useWords.setState({ words: [shown] });
  await expect(useWords.getState().review(shown, true, "account-one-original")).rejects.toThrow("response lost");
  const departed = useWords.getState().review(shown, false, "account-one-new").catch(() => undefined);
  await flush();
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  setToken(nextToken);
  useWords.getState().reset();
  api.getWords.mockResolvedValue([shown]);
  await useWords.getState().refresh();
  recovering.resolve(original);
  await departed;
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  expect(useWords.getState().words).toEqual([shown]);

  setToken(previousToken);
  useWords.getState().reset();
  await useWords.getState().refresh();
  await vi.waitFor(() => expect(useWords.getState().words[0].familiarity).toBe("forgot"));
  expect(api.reviewWord.mock.calls.map(call => call[3])).toEqual([
    "account-one-original", "account-one-original", "account-one-original", "account-one-new",
  ]);
});
it("keeps a committed collection when refresh arrives before its POST response", async () => {
  const pending = deferred<Word>();
  api.postWord.mockReturnValue(pending.promise);
  api.getWords.mockResolvedValue([word]);
  useWords.getState().collect({ text: "hello" });
  await useWords.getState().refresh();
  pending.resolve(word);
  await flush();
  expect(useWords.getState().words).toEqual([word]);
  expect(api.deleteWord).not.toHaveBeenCalled();
});
it("keeps the last collect intent after remove and re-add during creation", async () => {
  const pending = deferred<Word>();
  api.postWord.mockReturnValue(pending.promise);
  useWords.getState().collect({ text: "hello" });
  useWords.getState().remove(useWords.getState().words[0]);
  useWords.getState().collect({ text: "hello" });
  pending.resolve(word);
  await flush();
  expect(useWords.getState().words).toEqual([word]);
  expect(api.deleteWord).not.toHaveBeenCalled();
  expect(api.postWord).toHaveBeenCalledTimes(1);
});

it("deletes only the selected copy when two scenes contain the same text", async () => {
  const airport = { ...word, scenario_id: "airport", created_at: "2026-12-03T12:00:00.000001" };
  const hotel = { ...airport, id: 2, scenario_id: "hotel", created_at: "2026-12-03T12:00:00.000002" };
  const first = deferred<void>();
  api.deleteWord.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error("offline"));
  useWords.setState({ words: [airport, hotel] });
  useWords.getState().remove(airport);
  expect(useWords.getState().words).toEqual([hotel]);
  useWords.getState().remove(hotel);
  expect(useWords.getState().words).toEqual([]);
  first.resolve();
  await flush();
  expect(api.deleteWord.mock.calls.map(([row]) => row.id)).toEqual([1, 2]);
  expect(useWords.getState().words).toEqual([hotel]);
});

it("restores the failed deletion beside another scene's identical expression", async () => {
  const other = { ...word, id: 2, scenario_id: "hotel" };
  api.deleteWord.mockRejectedValueOnce(new Error("offline"));
  useWords.setState({ words: [word, other] });
  useWords.getState().remove(word);
  await flush();
  expect(useWords.getState().words).toEqual([word, other]);
});

it("does not resurrect an explicitly removed collection from a stale refresh", async () => {
  const pending = deferred<Word[]>();
  api.getWords.mockReturnValue(pending.promise);
  useWords.setState({ words: [word] });
  const refresh = useWords.getState().refresh();
  useWords.getState().remove(word);
  await flush();
  pending.resolve([word]);
  await refresh;
  expect(useWords.getState().words).toEqual([]);
});
it("serializes mastery writes so the server and UI keep the latest toggle", async () => {
  const first = deferred<Word>();
  let server = false;
  api.patchWord.mockImplementation(async (_id: number, value: boolean) => {
    if (value) {
      await first.promise;
    }
    server = value;
    return { ...word, mastered: value };
  });
  useWords.setState({ words: [word] });
  useWords.getState().toggleMaster(word);
  useWords.getState().toggleMaster(word);
  await flush();
  expect(api.patchWord).toHaveBeenCalledTimes(1);
  first.resolve({ ...word, mastered: true });
  await flush();
  expect(server).toBe(false);
  expect(useWords.getState().words[0].mastered).toBe(false);
});
it("keeps optimistic mastery through a refresh and an earlier write failure", async () => {
  const first = deferred<Word>(), second = deferred<Word>();
  api.patchWord.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  api.getWords.mockResolvedValue([word]);
  useWords.setState({ words: [word] });
  useWords.getState().toggleMaster(word);
  await useWords.getState().refresh();
  expect(useWords.getState().words[0].mastered).toBe(true);
  useWords.getState().toggleMaster(word);
  first.reject(new Error("offline"));
  await flush();
  expect(useWords.getState().words[0].mastered).toBe(false);
  second.resolve(word);
  await flush();
  expect(useWords.getState().words[0].mastered).toBe(false);
});
it("returns failed reviews and reuses the same receipt when the response was lost", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({ ...word, box: 1 });
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "first-choice")).rejects.toThrow("response lost");
  await useWords.getState().review(word, true, "first-choice");
  const key = api.reviewWord.mock.calls[0][3];
  expect(key).toEqual(expect.any(String));
  expect(key.length).toBeLessThanOrEqual(80);
  expect(api.reviewWord.mock.calls[1][3]).toBe(key);
  expect(useWords.getState().words[0].box).toBe(1);
});

it("replays the same recall outcome after a lost response", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...word, box: 1 });
  useWords.setState({ words: [word], fetchedOnce: true });
  await expect(useWords.getState().review(word, true, "guided-replay", "early", "guided")).rejects.toThrow("offline");
  useWords.getState().ensureLoaded();
  await flush();
  expect(api.reviewWord.mock.calls.map(call => [call[3], call[6]])).toEqual([
    ["guided-replay", "guided"], ["guided-replay", "guided"],
  ]);
});

it("updates cached mastery when a spaced review demotes a mastered word", async () => {
  const mastered = { ...word, mastered: true };
  api.reviewWord.mockResolvedValue({ ...mastered, mastered: false, familiarity: "forgot" });
  useWords.setState({ words: [mastered] });

  await useWords.getState().review(mastered, false, "demote-mastered", "early");

  expect(useWords.getState().words[0]).toMatchObject({ mastered: false, familiarity: "forgot" });
});

const dueWord: Word = { ...word, created_at: "2026-12-01T11:00:00.123456", familiarity: "familiar", box: 1,
  last_reviewed: "2026-12-02T11:00:00", due_at: "2026-12-03T11:00:00" };
const missed: Word = { ...dueWord, familiarity: "forgot", box: 0,
  last_reviewed: "2026-12-03T11:05:00", due_at: "2026-12-03T11:35:00" };

it.each(["offline", "response lost"])("keeps manual mastery after refresh when a due miss failed (%s)", async failure => {
  let server = dueWord;
  api.reviewWord.mockImplementationOnce(async () => {
    if (failure === "response lost") server = missed;
    throw new Error(failure);
  }).mockImplementation(async () => {
    // An already committed receipt returns the current row without applying the miss again.
    if (failure === "offline") server = missed;
    return server;
  });
  api.patchWord.mockImplementation(async (_target: Word, mastered: boolean) => {
    server = { ...server, mastered };
    return server;
  });
  api.getWords.mockImplementation(async () => [server]);
  useWords.setState({ words: [dueWord], fetchedOnce: true });
  await expect(useWords.getState().review(dueWord, false, "miss-offline", "due", "missed")).rejects.toThrow(failure);
  useWords.getState().toggleMaster(dueWord);
  await flush();
  await useWords.getState().refresh();
  await flush();

  expect(server).toEqual({ ...missed, mastered: true });
  expect(useWords.getState().words).toEqual([server]);
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  expect(api.reviewWord).toHaveBeenNthCalledWith(2, dueWord.id, false, undefined, "miss-offline", dueWord.created_at, "due", "missed");
  expect(api.reviewWord.mock.invocationCallOrder[1]).toBeLessThan(api.patchWord.mock.invocationCallOrder[0]);
});

it("rolls back mastery while an older review is unconfirmed and retries it on the next toggle", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("still offline"))
    .mockResolvedValueOnce(missed);
  api.patchWord.mockResolvedValue({ ...missed, mastered: true });
  useWords.setState({ words: [dueWord] });
  await expect(useWords.getState().review(dueWord, false, "retry-miss", "due", "missed")).rejects.toThrow("offline");
  useWords.getState().toggleMaster(dueWord);
  await flush();
  expect(api.patchWord).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual([dueWord]);

  useWords.getState().toggleMaster(dueWord);
  await flush();
  expect(api.reviewWord.mock.calls.map(call => call[3])).toEqual(["retry-miss", "retry-miss", "retry-miss"]);
  expect(api.patchWord).toHaveBeenCalledOnce();
  expect(useWords.getState().words).toEqual([{ ...missed, mastered: true }]);
});

it("keeps rapid toggles between an in-flight miss that fails and a later review", async () => {
  const saving = deferred<Word>(), recovering = deferred<Word>();
  const later: Word = { ...missed, familiarity: "uncertain" };
  api.reviewWord.mockReturnValueOnce(saving.promise).mockReturnValueOnce(recovering.promise).mockResolvedValueOnce(later);
  api.patchWord.mockImplementation(async (_target: Word, mastered: boolean) => ({ ...missed, mastered }));
  useWords.setState({ words: [dueWord] });
  const failed = expect(useWords.getState().review(dueWord, false, "in-flight", "due", "missed")).rejects.toThrow("offline");
  useWords.getState().toggleMaster(dueWord);
  useWords.getState().toggleMaster(dueWord);
  const newer = useWords.getState().review(dueWord, "uncertain", "later", "early");
  saving.reject(new Error("offline"));
  await failed;
  await flush();
  expect(api.patchWord).not.toHaveBeenCalled();
  expect(useWords.getState().words[0].mastered).toBe(false);
  recovering.resolve(missed);
  await newer;
  expect(api.reviewWord.mock.calls.map(call => call[3])).toEqual(["in-flight", "in-flight", "later"]);
  expect(api.patchWord.mock.calls.map(call => call[1])).toEqual([true, false]);
  expect(api.patchWord.mock.invocationCallOrder[1]).toBeLessThan(api.reviewWord.mock.invocationCallOrder[2]);
  expect(useWords.getState().words).toEqual([later]);
});

it.each(["owner switch", "deletion"])("cancels mastery on %s during review recovery", async change => {
  const recovering = deferred<Word>();
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(recovering.promise);
  useWords.setState({ words: [dueWord] });
  await expect(useWords.getState().review(dueWord, false, "abandoned-miss", "due", "missed")).rejects.toThrow("offline");
  useWords.getState().toggleMaster(dueWord);
  if (change === "owner switch") {
    setToken(`test.${btoa(JSON.stringify({ sub: "8", ver: "other" }))}.signature`);
    useWords.getState().reset();
    useWords.setState({ words: [dueWord] });
  } else {
    useWords.getState().remove(dueWord);
  }
  recovering.resolve(missed);
  await flush();
  expect(api.patchWord).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual(change === "owner switch" ? [dueWord] : []);
});

it.each([true, false])("restores the last confirmed schedule when deletion during mastery fails (review saved: %s)", async saved => {
  const recovering = deferred<Word>();
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(recovering.promise);
  api.deleteWord.mockRejectedValueOnce(new Error("could not delete"));
  api.patchWordTopic.mockResolvedValueOnce({ ...dueWord, topic: "寒暄" });
  useWords.setState({ words: [dueWord] });
  await expect(useWords.getState().review(dueWord, false, "removed-miss", "due", "missed")).rejects.toThrow("offline");
  useWords.getState().toggleMaster(dueWord);
  await useWords.getState().setTopic(dueWord, "寒暄");
  useWords.getState().remove(dueWord);
  if (saved) recovering.resolve(missed);
  else recovering.reject(new Error("offline"));
  await flush();
  expect(api.patchWord).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual([{ ...(saved ? missed : dueWord), topic: "寒暄" }]);
});

it("keeps newer optimistic mastery visible and rolls back to the review result on failure", async () => {
  const reviewed = deferred<Word>();
  const firstToggle = deferred<Word>();
  const latestToggle = deferred<Word>();
  const mastered = { ...word, mastered: true };
  api.reviewWord.mockReturnValue(reviewed.promise);
  api.patchWord.mockReturnValueOnce(firstToggle.promise).mockReturnValueOnce(latestToggle.promise);
  useWords.setState({ words: [mastered] });

  const review = useWords.getState().review(mastered, false, "demote-before-toggle", "early");
  useWords.getState().toggleMaster(word);
  useWords.getState().toggleMaster(word);
  expect(useWords.getState().words[0].mastered).toBe(true);

  reviewed.resolve({ ...mastered, mastered: false, familiarity: "forgot" });
  await review;
  expect(useWords.getState().words[0]).toMatchObject({ mastered: true, familiarity: "forgot" });
  firstToggle.reject(new Error("offline"));
  await flush();
  latestToggle.reject(new Error("offline"));
  await flush();
  expect(useWords.getState().words[0]).toMatchObject({ mastered: false, familiarity: "forgot" });
});
it("does not dispatch queued mastery under a new owner", async () => {
  const first = deferred<Word>();
  api.patchWord.mockReturnValue(first.promise);
  useWords.setState({ words: [word] });
  useWords.getState().toggleMaster(word);
  useWords.getState().toggleMaster(word);
  await flush();
  useWords.getState().reset();
  useWords.setState({ words: [{ ...word, text: "new owner" }] });
  first.resolve({ ...word, mastered: true });
  await flush();
  expect(api.patchWord).toHaveBeenCalledTimes(1);
  expect(useWords.getState().words[0].text).toBe("new owner");
});

it("after confirming the older receipt, retries only the newer choice that lost its response", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("old response lost")).mockResolvedValueOnce({ ...word, box: 1 })
    .mockRejectedValueOnce(new Error("new response lost")).mockResolvedValueOnce({ ...word, box: 0 });
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "old-choice")).rejects.toThrow("old response lost");
  await expect(useWords.getState().review(word, false, "new-choice")).rejects.toThrow("new response lost");
  await useWords.getState().review(word, false, "new-choice");
  expect(api.reviewWord.mock.calls.map(call => [call[1], call[3]])).toEqual([
    [true, "old-choice"], [true, "old-choice"], [false, "new-choice"], [false, "new-choice"],
  ]);
  expect(useWords.getState().words[0].box).toBe(0);
});

it("keeps a newly selected identical rating distinct from a retry of the older receipt", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("lost response")).mockResolvedValueOnce({ ...word, box: 1 })
    .mockResolvedValueOnce({ ...word, box: 2 });
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "first-card")).rejects.toThrow("lost response");
  await useWords.getState().review(word, true, "second-card");
  expect(api.reviewWord.mock.calls.map(call => call[3])).toEqual(["first-card", "first-card", "second-card"]);
  expect(useWords.getState().words[0].box).toBe(2);
});

const scheduled: Word = { ...word, learning_pending: false, familiarity: "familiar", box: 1,
  last_reviewed: "2026-12-11T12:30:00", due_at: "2026-12-12T12:30:00" };
const completed: WordRetestRound = { id: "after-retest", words: 1, sentences: 0, familiar: 1,
  uncertain: 0, forgot: 0, skipped: 0, next_item: null, confirmed_rating: "familiar" };

it("updates learning after a retest even when the list refresh began before the save", async () => {
  const read = deferred<Word[]>();
  api.getWords.mockReturnValueOnce(read.promise);
  api.rateWordRetest.mockResolvedValue({ ...completed, updated_word: scheduled });
  useWords.setState({ words: [word], fetchedOnce: true });
  const pending = useWords.getState().refresh();
  await useWords.getState().rateRetest(word, completed.id, 0, "familiar");
  read.resolve([word]);
  await pending;
  expect(useWords.getState().words).toEqual([scheduled]);
  expect(api.getWords).toHaveBeenCalledOnce();
});

it("refreshes after an older retest response omits the saved schedule", async () => {
  api.rateWordRetest.mockResolvedValue(completed);
  api.getWords.mockResolvedValue([scheduled]);
  useWords.setState({ words: [word], fetchedOnce: true });
  await useWords.getState().rateRetest(word, completed.id, 0, "familiar");
  await flush();
  expect(useWords.getState().words).toEqual([scheduled]);
});

it("preserves pending mastery, a concurrent topic edit and the saved retest schedule on rollback", async () => {
  const result = deferred<WordRetestRound>();
  const toggle = deferred<Word>();
  api.rateWordRetest.mockReturnValue(result.promise);
  api.patchWord.mockReturnValue(toggle.promise);
  api.patchWordTopic.mockResolvedValue({ ...word, topic: "寒暄" });
  useWords.setState({ words: [word], fetchedOnce: true });
  const save = useWords.getState().rateRetest(word, completed.id, 0, "familiar");
  useWords.getState().toggleMaster(word);
  await useWords.getState().setTopic(word, "寒暄");
  result.resolve({ ...completed, updated_word: scheduled });
  await save;
  expect(useWords.getState().words).toEqual([{ ...scheduled, topic: "寒暄", mastered: true }]);
  toggle.reject(new Error("offline"));
  await flush();
  expect(useWords.getState().words).toEqual([{ ...scheduled, topic: "寒暄" }]);
});

it("cannot apply a saved retest to a subsequent owner", async () => {
  const result = deferred<WordRetestRound>();
  api.rateWordRetest.mockReturnValue(result.promise);
  useWords.setState({ words: [word], fetchedOnce: true });
  const save = useWords.getState().rateRetest(word, completed.id, 0, "familiar");
  await flush();
  expect(api.rateWordRetest).toHaveBeenCalledOnce();
  useWords.getState().reset();
  useWords.setState({ words: [word], fetchedOnce: true });
  result.resolve({ ...completed, updated_word: scheduled });
  await expect(save).rejects.toMatchObject({ name: "AbortError" });
  expect(useWords.getState().words).toEqual([word]);
  expect(api.getWords).not.toHaveBeenCalled();
});

it("scopes memory-only retries, pending ratings and corrections to their account", async () => {
  const first = `test.${btoa(JSON.stringify({ sub: "16", ver: "first" }))}.signature`;
  const second = `test.${btoa(JSON.stringify({ sub: "17", ver: "second" }))}.signature`;
  const round = { ...completed, next_item: { word, position: 0 } };
  const snapshot = { learning: true, last_reviewed: null };
  api.rateWordRetest.mockRejectedValueOnce(new Error("offline"));
  setToken(first);
  const denied = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    saveRetestFirstMiss(word, round.id, 0);
    expect(captureRetestProgress()(round)).toEqual({ rating: "second_attempt" });
    await expect(useWords.getState().rateRetest(word, round.id, 0, "forgot", undefined, snapshot)).rejects.toThrow("offline");
    setToken(second);
    useWords.getState().reset();
    expect(captureRetestProgress()(round)).toBeUndefined();
    expect(captureRetestCorrection()(round.id)).toBeUndefined();
    setToken(first);
    useWords.getState().reset();
    expect(captureRetestProgress()(round)).toEqual({ rating: "forgot", learningSnapshot: snapshot });
    expect(captureRetestCorrection()(round.id)).toMatchObject({ confirmed: false, learningSnapshot: snapshot });
    captureRetestProgress()(null);
    captureRetestCorrection()();
    expect(captureRetestProgress()(round)).toBeUndefined();
    expect(captureRetestCorrection()(round.id)).toBeUndefined();
  } finally { denied.mockRestore(); }
});

it.each([false, true])("does not restore a previous guest's retest when rotation fails (removal denied: %s)", blocked => {
  const oldGuest = getClientId();
  const round = { ...completed, next_item: { word, position: 0 } };
  saveRetestFirstMiss(word, round.id, 0);
  expect(captureRetestProgress()(round)?.rating).toBe("second_attempt");
  const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  const removal = blocked ? vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("denied"); }) : null;
  let rotated: string;
  try {
    rotated = rotateClientId();
    useWords.getState().reset();
    expect(rotated).not.toBe(oldGuest);
    expect(captureRetestProgress()(round)).toBeUndefined();
    expect(getClientId()).toBe(rotated);
    if (!blocked) expect(localStorage.getItem(CLIENT_ID_KEY)).not.toBe(oldGuest);
  } finally {
    quota.mockRestore();
    removal?.mockRestore();
  }
  expect(getClientId()).toBe(rotated);
  expect(localStorage.getItem(CLIENT_ID_KEY)).toBe(rotated);
});

it("accepts a newer guest from another tab after rotation fails", () => {
  const quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try { rotateClientId(); }
  finally { quota.mockRestore(); }
  localStorage.setItem(CLIENT_ID_KEY, "another-guest");
  expect(getClientId()).toBe("another-guest");
});

it("retires a failed review after confirmed removal even if the server recycles the entire row identity", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({...word,box:0});
  api.postWord.mockResolvedValue(word);
  useWords.setState({words:[word]});
  await expect(useWords.getState().review(word,true,"deleted-choice")).rejects.toThrow("response lost");
  const oldKey=api.reviewWord.mock.calls[0][3];
  useWords.getState().remove(word);await flush();
  useWords.getState().collect({text:"hello"});await flush();
  await expect(useWords.getState().review(word,false,"recollected-choice")).resolves.toBeUndefined();
  expect(api.reviewWord.mock.calls[1][3]).not.toBe(oldKey);
  expect(useWords.getState().words[0].box).toBe(0);
});

it.each([
  {created_at:"2026-11-02T00:00:00Z"},
  {text:"new word"},
])("starts a fresh review receipt when authoritative refresh replaces recycled id: %j", async replacement => {
  const next={...word,...replacement};
  api.reviewWord.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({...next,box:0});
  api.getWords.mockResolvedValue([next]);
  useWords.setState({words:[word]});
  await expect(useWords.getState().review(word,true,"recycled-choice")).rejects.toThrow("response lost");
  const oldKey=api.reviewWord.mock.calls[0][3];
  await useWords.getState().refresh();
  await expect(useWords.getState().review(word,false,"stale-choice")).rejects.toMatchObject({ code: "word_changed" });
  await expect(useWords.getState().review(next,false,"replacement-choice")).resolves.toBeUndefined();
  expect(api.reviewWord.mock.calls[1][3]).not.toBe(oldKey);
  expect(useWords.getState().words[0]).toMatchObject({...next,box:0});
});

it("keeps a failed review receipt through authoritative refresh of the same incarnation", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({...word,box:1});
  api.getWords.mockResolvedValue([word]);
  useWords.setState({words:[word]});
  await expect(useWords.getState().review(word,true,"recover-choice")).rejects.toThrow("response lost");
  const key=api.reviewWord.mock.calls[0][3];
  await useWords.getState().refresh();
  await vi.waitFor(() => expect(useWords.getState().words[0].box).toBe(1));
  expect(api.reviewWord.mock.calls[1][3]).toBe(key);
  expect(useWords.getState().words[0].box).toBe(1);
});

it("reports a background-confirmed receipt and does not send it again on manual retry", async () => {
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...word, box: 1 });
  api.getWords.mockResolvedValue([word]);
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "background-confirmed")).rejects.toThrow("offline");
  await useWords.getState().refresh();
  await vi.waitFor(() => expect(useWords.getState().words[0].box).toBe(1));
  await useWords.getState().review(word, true, "background-confirmed");
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  expect(useWords.getState().confirmedReviewReceipts.has("background-confirmed")).toBe(true);
  useWords.getState().reset();
  expect(useWords.getState().confirmedReviewReceipts.has("background-confirmed")).toBe(false);
});

it("keeps a newer ordinary rating behind the retest while the old review is recovered", async () => {
  const recovered = deferred<Word>();
  const applied: string[] = [];
  api.reviewWord.mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async () => { const row = await recovered.promise; applied.push("older review"); return row; })
    .mockImplementationOnce(async () => { applied.push("newer review"); return { ...word, familiarity: "uncertain" }; });
  api.rateWordRetest.mockImplementation(async (): Promise<WordRetestRound> => {
    applied.push("retest");
    return { id: "round", words: 1, sentences: 0, familiar: 0, uncertain: 0, forgot: 1, skipped: 0, next_item: null };
  });
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "old-before-retest")).rejects.toThrow("offline");
  const retest = useWords.getState().rateRetest(word, "round", 0, "forgot");
  const newer = useWords.getState().review(word, "uncertain", "new-after-retest");
  await flush();
  expect(applied).toEqual([]);
  recovered.resolve({ ...word, familiarity: "familiar" });
  await Promise.all([retest, newer]);
  expect(applied).toEqual(["older review", "retest", "newer review"]);
  expect(useWords.getState().words[0].familiarity).toBe("uncertain");
});

it("does not send a retest after the owner switches while an old rating is in flight", async () => {
  const recovered = deferred<Word>();
  api.reviewWord.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(recovered.promise);
  useWords.setState({ words: [word] });
  await expect(useWords.getState().review(word, true, "pre-switch-review")).rejects.toThrow("offline");
  const retest = useWords.getState().rateRetest(word, "old-owner-round", 0, "forgot");
  const rejected = expect(retest).rejects.toMatchObject({ name: "AbortError" });
  expect(api.reviewWord).toHaveBeenCalledTimes(2);
  setToken(`test.${btoa(JSON.stringify({ sub: "8", ver: "second" }))}.signature`);
  useWords.getState().reset();
  useWords.setState({ words: [word] });
  recovered.resolve({ ...word, familiarity: "familiar" });
  await rejected;
  expect(api.rateWordRetest).not.toHaveBeenCalled();
  expect(useWords.getState().words).toEqual([word]);
});

it("keeps a saved reinforcement correction scoped to the account that submitted it", async () => {
  const round: WordRetestRound = { id: "owner-reinforcement", words: 3, sentences: 0, familiar: 2, uncertain: 0,
    forgot: 1, skipped: 0, next_item: null, confirmed_rating: "reinforced" };
  const feedback = { title: "和题意有出入", detail: "这里需要问候语。", reference: word.text };
  setToken(`test.${btoa(JSON.stringify({ sub: "7", ver: "first" }))}.signature`);
  api.rateWordRetest.mockResolvedValue(round);
  await useWords.getState().rateRetest(word, round.id, 0, "reinforced", feedback);
  const readFirstOwner = captureRetestCorrection();
  expect(readFirstOwner(round.id)).toMatchObject({ confirmed: true, feedback });

  setToken(`test.${btoa(JSON.stringify({ sub: "8", ver: "second" }))}.signature`);
  useWords.getState().reset();
  expect(captureRetestCorrection()(round.id)).toBeUndefined();
  expect(() => readFirstOwner(round.id)).toThrow("Owner changed");
});

it("does not restore a correction after another tab has already acknowledged it", async () => {
  const round: WordRetestRound = { id: "acknowledged-reinforcement", words: 3, sentences: 0, familiar: 2, uncertain: 0,
    forgot: 1, skipped: 0, next_item: null, confirmed_rating: "reinforced" };
  const feedback = { title: "和题意有出入", detail: "这里需要问候语。", reference: word.text };
  const save = () => useWords.getState().rateRetest(word, round.id, 0, "reinforced", feedback);
  api.rateWordRetest.mockResolvedValue(round);
  await save();
  const correction = captureRetestCorrection()(round.id);
  expect(correction).toMatchObject({ rating: "reinforced", confirmed: true });
  acknowledgeRetestCorrection(correction!);

  // The other tab had loaded the same card before it was confirmed and dismissed.
  await save();
  expect(api.rateWordRetest).toHaveBeenCalledTimes(2);
  expect(captureRetestCorrection()(round.id)).toBeUndefined();
});

it("rebases mastery rollback on the latest idle authoritative refresh", async () => {
  api.patchWord.mockResolvedValueOnce({...word,mastered:true}).mockRejectedValueOnce(new Error("offline"));
  api.getWords.mockResolvedValue([word]);
  useWords.setState({words:[word]});
  useWords.getState().toggleMaster(word);await flush();
  expect(useWords.getState().words[0].mastered).toBe(true);
  await useWords.getState().refresh();
  useWords.getState().toggleMaster(word);await flush();
  expect(useWords.getState().words[0].mastered).toBe(false);
});

it("does not reuse old mastery confirmation after confirmed removal and recycled-id re-add", async () => {
  api.patchWord.mockResolvedValueOnce({...word,mastered:true}).mockRejectedValueOnce(new Error("offline"));
  api.postWord.mockResolvedValue(word);
  useWords.setState({words:[word]});
  useWords.getState().toggleMaster(word);await flush();
  useWords.getState().remove(word);await flush();
  useWords.getState().collect({text:"hello"});await flush();
  useWords.getState().toggleMaster(word);await flush();
  expect(useWords.getState().words[0].mastered).toBe(false);
});
