import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  getInterviewSet: vi.fn(),
  scoreInterview: vi.fn(),
  savePractice: vi.fn(),
  startRecording: vi.fn(),
  transcribeSpeech: vi.fn(),
  createLiveTranscription: vi.fn(),
  isMoonshineTranscriptionReady: vi.fn(),
  speakText: vi.fn(),
  stopSpeaking: vi.fn(),
}));
vi.mock("../lib/api", () => mocks);
vi.mock("../lib/recorder", () => mocks);
vi.mock("../lib/transcribe", () => mocks);
vi.mock("../lib/speech", () => mocks);
import { useInterviewSession } from "./useInterviewSession";
import { readInterviewDraft, saveInterviewDraft } from "../lib/interviewDraft";
const deck = {
  set_id: "exercise",
  collection: "ets",
  episode: null,
  topic: "运动",
  topic_en: "Exercise",
  intro: "Study",
  questions: [
    "Question one?",
    "Question two?",
    "Question three?",
    "Question four?",
  ],
  hints: ["Idea"],
  source_title: "ETS adapted",
  source_url: "https://www.ets.org/example",
  source_kind: "official_adapted",
  reviewed_at: "2026-10-28",
};
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  mocks.getInterviewSet.mockResolvedValue(deck);
  mocks.startRecording.mockResolvedValue({
    stop: vi.fn().mockResolvedValue(new ArrayBuffer(16)),
  });
  mocks.transcribeSpeech.mockResolvedValue("I enjoy running in the park.");
  mocks.createLiveTranscription.mockReturnValue({ send: vi.fn(), finish: vi.fn(), close: vi.fn() });
  mocks.speakText.mockReturnValue({ done: Promise.resolve(), stop: vi.fn() });
  mocks.savePractice.mockResolvedValue({ id: 1 });
});
afterEach(() => vi.useRealTimers());

const completeScore = {
  overall: 4, score_max: 5, scoring_version: "ets-interview-text-v1", scoring_basis: "transcript",
  results: deck.questions.map(question => ({
    question, answer: "I enjoy running in the park.", score: 4, level: "Good",
    feedback: "Clear reason.", sample_answer: "I like running.",
  })),
};

function submittedInterview(owner: string) {
  saveInterviewDraft({
    owner, practiceId: "submitted-once", writer: "another-tab", mode: "practice",
    deck: { ...deck, collection: "ets" }, review: null, result: null,
    answers: completeScore.results.map(item => item.answer),
  });
}

it.each(["accepted", "response lost"])("keeps one receipt when concurrent scoring finishes in another tab (%s)", async outcome => {
  const owner = "account:scoring";
  submittedInterview(owner);
  let settle!: (value: typeof completeScore) => void;
  mocks.scoreInterview.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }))
    .mockResolvedValueOnce(completeScore);
  if (outcome === "response lost") mocks.savePractice.mockRejectedValueOnce(new Error("offline"));
  const first = renderHook(() => useInterviewSession(owner));
  const second = renderHook(() => useInterviewSession(owner));
  let pending!: Promise<void>;
  act(() => { pending = first.result.current.resume(); });
  await act(async () => second.result.current.resume());
  expect(mocks.savePractice.mock.calls[0]?.[5]).toBe("submitted-once");
  await act(async () => { settle({ ...completeScore, overall: 3 }); await pending; });
  if (outcome === "response lost") {
    expect(mocks.savePractice.mock.calls[1]).toEqual(mocks.savePractice.mock.calls[0]);
    expect(first.result.current.result).toEqual(completeScore);
    await act(async () => second.result.current.retrySave());
    expect(mocks.savePractice).toHaveBeenCalledTimes(2);
  } else expect(mocks.savePractice).toHaveBeenCalledOnce();
  expect(readInterviewDraft(owner)).toBeNull();
});

it("checks the original receipt before retrying scoring after another tab has saved", async () => {
  const owner = "account:score-retry";
  submittedInterview(owner);
  mocks.scoreInterview.mockRejectedValueOnce(new Error("interrupted")).mockResolvedValue(completeScore);
  const first = renderHook(() => useInterviewSession(owner));
  await act(async () => first.result.current.resume());
  expect(first.result.current.phase).toBe("error");
  const second = renderHook(() => useInterviewSession(owner));
  await act(async () => second.result.current.resume());
  expect(second.result.current.saved).toBe(true);
  await act(async () => first.result.current.retryScore());
  expect(mocks.scoreInterview).toHaveBeenCalledTimes(2);
  expect(mocks.savePractice).toHaveBeenCalledOnce();
  expect(readInterviewDraft(owner)).toBeNull();
});

async function finishInterview(owner: string) {
  mocks.scoreInterview.mockResolvedValueOnce(completeScore);
  const view = renderHook(() => useInterviewSession(owner));
  await act(async () => view.result.current.begin("practice"));
  for (let i = 0; i < 4; i++) {
    await act(async () => view.result.current.startAnswer());
    await act(async () => view.result.current.finishAnswer());
    if (i < 3) await act(async () => view.result.current.acceptAnswer());
  }
  let pending!: Promise<void>;
  act(() => { pending = view.result.current.acceptAnswer(); });
  await waitFor(() => expect(mocks.savePractice).toHaveBeenCalledOnce());
  return { ...view, pending };
}

it("retains a save that fails after restarting, then recovers both attempts separately", async () => {
  const owner = "account:restarted";
  let fail!: (reason: Error) => void;
  mocks.savePractice.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  const first = await finishInterview(owner);
  act(() => first.result.current.exit());
  await act(async () => first.result.current.begin("practice"));
  await act(async () => first.result.current.startAnswer());
  await act(async () => first.result.current.finishAnswer());
  act(() => first.result.current.setDraft("My next answer."));
  await act(async () => { fail(new Error("unreachable")); await first.pending; });
  first.unmount();
  const retry = renderHook(() => useInterviewSession(owner));
  expect(retry.result.current.interrupted?.result).toEqual(completeScore);
  await act(async () => retry.result.current.resume());
  expect(mocks.savePractice.mock.calls[1]).toEqual(mocks.savePractice.mock.calls[0]);
  expect(mocks.scoreInterview).toHaveBeenCalledOnce();
  retry.unmount();
  const next = renderHook(() => useInterviewSession(owner));
  await act(async () => next.result.current.resume());
  expect(next.result.current.draft).toBe("My next answer.");
});

it("resumes the selected interview when a second tab has checkpointed a different answer", async () => {
  const owner = "account:parallel";
  const first = renderHook(() => useInterviewSession(owner));
  const second = renderHook(() => useInterviewSession(owner));
  for (const [view, answer] of [[first, "First."], [second, "Second."]] as const) {
    await act(async () => view.result.current.begin("practice"));
    await act(async () => view.result.current.startAnswer());
    await act(async () => view.result.current.finishAnswer());
    act(() => view.result.current.setDraft(answer));
    act(() => view.result.current.pause());
  }
  await act(async () => first.result.current.resume());
  expect(first.result.current.draft).toBe("First.");
  act(() => first.result.current.pause());
  act(() => first.result.current.exit());
  expect(first.result.current.interrupted?.review).toBe("Second.");
});

it("retires a deleted interview receipt instead of keeping the answers for an impossible retry", async () => {
  const owner = "account:deleted";
  mocks.savePractice.mockRejectedValueOnce(Object.assign(new Error("removed"), { code: "practice_record_deleted" }));
  const first = await finishInterview(owner);
  await act(async () => first.pending);
  expect(first.result.current).toMatchObject({ phase: "intro", result: null, saveError: false });
  expect(first.result.current.error).toContain("已删除");
  first.unmount();
  expect(renderHook(() => useInterviewSession(owner)).result.current.interrupted).toBeNull();
});

it("offers an owner-only practice draft after remount and restores only on explicit continuation", async () => {
  const first = renderHook(() => useInterviewSession("account:alice"));
  await act(async () => first.result.current.begin("practice"));
  await act(async () => first.result.current.startAnswer());
  await act(async () => first.result.current.finishAnswer());
  await act(async () => first.result.current.acceptAnswer());
  await act(async () => first.result.current.startAnswer());
  await act(async () => first.result.current.finishAnswer());
  act(() => first.result.current.setDraft("I run with a friend."));
  first.unmount();

  const saved = JSON.stringify(localStorage);
  expect(saved).toContain("I run with a friend.");
  expect(saved).not.toMatch(/pcm|audio|ArrayBuffer|signal|liveStream/i);
  const next = renderHook(({ owner }) => useInterviewSession(owner), { initialProps: { owner: "account:bob" } });
  expect(next.result.current.interrupted).toBeNull();
  next.rerender({ owner: "account:alice" });
  expect(next.result.current.phase).toBe("intro");
  expect(next.result.current.draft).toBe("");
  expect(next.result.current.interrupted).toMatchObject({ mode: "practice", answers: ["I enjoy running in the park."] });
  await act(async () => next.result.current.resume());
  expect(next.result.current).toMatchObject({
    phase: "quiz", qPhase: "review", deck, idx: 1, draft: "I run with a friend.", left: 45,
  });
  expect(mocks.getInterviewSet).toHaveBeenCalledOnce();
  expect(mocks.startRecording).toHaveBeenCalledTimes(2);
  act(() => next.result.current.exit());
  expect(next.result.current.interrupted).toBeNull();
  expect(JSON.stringify(localStorage)).not.toContain("I run with a friend.");
});

it("rekeys another tab's editable interview before recording under that receipt", async () => {
  const owner = "account:alice";
  const first = renderHook(() => useInterviewSession(owner));
  await act(async () => first.result.current.begin("practice"));
  first.unmount();
  const key = Object.keys(localStorage).find(key => key.includes(owner))!;
  const draft = JSON.parse(localStorage.getItem(key)!);
  localStorage.setItem(key, JSON.stringify({ ...draft, writer: "other-tab" }));
  const { result } = renderHook(() => useInterviewSession(owner));
  await act(async () => result.current.resume());
  act(() => result.current.pause());
  expect(result.current.interrupted?.practiceId).toBeTruthy();
  expect(result.current.interrupted?.practiceId).not.toBe(draft.practiceId);
  expect(localStorage.getItem(key)).toBeNull();
  expect(renderHook(() => useInterviewSession(owner)).result.current.interrupted?.practiceId)
    .toBe(result.current.interrupted?.practiceId);
});

it("resumes a paused simulation at the unanswered question without starting audio", async () => {
  const { result } = renderHook(() => useInterviewSession("paused-simulation"));
  await act(async () => result.current.begin("simulation"));
  await act(async () => result.current.finishAnswer());
  expect(result.current.idx).toBe(1);
  const signal = mocks.startRecording.mock.calls.at(-1)![1] as AbortSignal;
  act(() => result.current.pause());
  expect(signal.aborted).toBe(true);
  expect(result.current.phase).toBe("intro");
  expect(result.current.interrupted?.answers).toHaveLength(1);
  mocks.startRecording.mockClear();
  mocks.speakText.mockClear();
  await act(async () => result.current.resume());
  expect(result.current).toMatchObject({ mode: "simulation", phase: "quiz", qPhase: "ready", left: 45, idx: 1 });
  expect(mocks.startRecording).not.toHaveBeenCalled();
  expect(mocks.speakText).not.toHaveBeenCalled();
  await act(async () => result.current.startAnswer());
  expect(mocks.startRecording).toHaveBeenCalledOnce();
  act(() => result.current.pause());
  act(() => result.current.exit());
  expect(result.current.interrupted).toBeNull();
});

it("continues interrupted scoring and retries a lost save with identical answers and one receipt", async () => {
  const owner = "account:save";
  const score = completeScore;
  let settle!: (value: typeof score) => void;
  mocks.scoreInterview.mockReturnValueOnce(new Promise(resolve => { settle = resolve; })).mockResolvedValue(score);
  mocks.savePractice.mockRejectedValueOnce(new Error("lost response"));
  const first = renderHook(() => useInterviewSession(owner));
  await act(async () => first.result.current.begin("practice"));
  for (let i = 0; i < 4; i++) {
    await act(async () => first.result.current.startAnswer());
    await act(async () => first.result.current.finishAnswer());
    if (i !== 3) await act(async () => first.result.current.acceptAnswer());
  }
  let pending!: Promise<void>;
  act(() => { pending = first.result.current.acceptAnswer(); });
  expect(first.result.current.phase).toBe("scoring");
  first.unmount();
  const second = renderHook(() => useInterviewSession(owner));
  expect(second.result.current.interrupted?.answers).toHaveLength(4);
  expect(mocks.scoreInterview).toHaveBeenCalledOnce();
  await act(async () => second.result.current.resume());
  expect(second.result.current).toMatchObject({ phase: "results", saveError: true, result: score });
  expect(mocks.scoreInterview.mock.calls[1][0]).toEqual(mocks.scoreInterview.mock.calls[0][0]);
  await act(async () => { settle(score); await pending; });
  expect(mocks.savePractice).toHaveBeenCalledOnce();
  second.unmount();
  const third = renderHook(() => useInterviewSession(owner));
  expect(third.result.current.interrupted?.result).toEqual(score);
  await act(async () => third.result.current.resume());
  expect(third.result.current.saved).toBe(true);
  expect(mocks.savePractice).toHaveBeenCalledTimes(2);
  expect(mocks.savePractice.mock.calls[1]).toEqual(mocks.savePractice.mock.calls[0]);
  expect(mocks.scoreInterview).toHaveBeenCalledTimes(2);
  expect(mocks.startRecording).toHaveBeenCalledTimes(4);
  third.unmount();
  expect(renderHook(() => useInterviewSession(owner)).result.current.interrupted).toBeNull();
});

it("ignores damaged drafts and snapshots copied under another identity", async () => {
  const first = renderHook(() => useInterviewSession("safe-owner"));
  await act(async () => first.result.current.begin("practice"));
  first.unmount();
  const key = Object.keys(localStorage).find(key => key.includes("safe-owner"))!;
  const draft = JSON.parse(localStorage.getItem(key)!);
  for (const raw of [
    "{", JSON.stringify({ ...draft, owner: "other-owner" }),
    JSON.stringify({ ...draft, deck: { ...deck, questions: ["only one"] } }),
    JSON.stringify({ ...draft, answers: [42] }), JSON.stringify({ ...draft, result: { results: [null] } }),
  ]) {
    localStorage.setItem(key, raw);
    const next = renderHook(() => useInterviewSession("safe-owner"));
    expect(next.result.current.interrupted).toBeNull();
    next.unmount();
  }
  expect(mocks.savePractice).not.toHaveBeenCalled();
  expect(mocks.startRecording).not.toHaveBeenCalled();
});

it("allows pause and resume in memory and warns when the browser refuses draft storage", async () => {
  const storage = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    const { result } = renderHook(() => useInterviewSession("storage-quota"));
    await act(async () => result.current.begin("practice"));
    expect(result.current.memoryOnly).toBe(true);
    act(() => result.current.pause());
    await act(async () => result.current.resume());
    expect(result.current).toMatchObject({ phase: "quiz", qPhase: "ready", memoryOnly: true });
    expect(mocks.getInterviewSet).toHaveBeenCalledOnce();
    expect(mocks.startRecording).not.toHaveBeenCalled();
    act(() => result.current.exit());
  } finally { storage.mockRestore(); }
});

it("keeps a fresh attempt when a previous interview save resolves after restart", async () => {
  const owner = "account:late-save";
  let saved!: () => void;
  mocks.savePractice.mockReturnValueOnce(new Promise<void>(resolve => { saved = resolve; }));
  mocks.scoreInterview.mockResolvedValue({ overall: 4, results: [] });
  const first = renderHook(() => useInterviewSession(owner));
  await act(async () => first.result.current.begin("practice"));
  for (let i = 0; i < 4; i++) {
    await act(async () => first.result.current.startAnswer());
    await act(async () => first.result.current.finishAnswer());
    if (i !== 3) await act(async () => first.result.current.acceptAnswer());
  }
  let pending!: Promise<void>;
  act(() => { pending = first.result.current.acceptAnswer(); });
  await waitFor(() => expect(mocks.savePractice).toHaveBeenCalledOnce());
  act(() => first.result.current.exit());
  await act(async () => first.result.current.begin("practice"));
  first.unmount();
  await act(async () => { saved(); await pending; });
  const next = renderHook(() => useInterviewSession(owner));
  expect(next.result.current.interrupted?.answers).toEqual([]);
  expect(next.result.current.interrupted?.practiceId).not.toBe(mocks.savePractice.mock.calls[0][5]);
});
it("scores the returned deck identity and preserves reference metadata in saved results", async () => {
  const scored = {
    overall: 4,
    score_max: 5, scoring_version: "ets-interview-text-v1", scoring_basis: "transcript",
    results: [{
      question: "Question one?", answer: "I enjoy running in the park.", score: 4,
      level: "Good", feedback: "Clear reason.", sample_answer: "I like running.",
      sample_source: "video_reference", sample_source_url: "https://www.youtube.com/watch?v=abcdefghijk",
      sample_word_count: 3, sample_estimated_seconds: 6,
    }],
  };
  mocks.scoreInterview.mockResolvedValue(scored);
  const { result } = renderHook(() => useInterviewSession("device-reference"));
  await act(async () => result.current.begin("practice"));
  for (let i = 0; i < 4; i++) {
    await act(async () => result.current.startAnswer());
    await act(async () => result.current.finishAnswer());
    await act(async () => result.current.acceptAnswer());
    if (i < 3) {
      expect(mocks.scoreInterview).not.toHaveBeenCalled();
      expect(result.current.phase).toBe("quiz");
      expect(result.current.result).toBeNull();
    }
  }
  expect(mocks.scoreInterview).toHaveBeenCalledWith(
    deck.questions.map((question) => ({ question, answer: "I enjoy running in the park." })),
    expect.any(AbortSignal), "exercise",
  );
  expect(result.current.phase).toBe("results");
  expect(JSON.parse(mocks.savePractice.mock.calls[0][3]).results).toEqual(scored.results);
  expect(JSON.parse(mocks.savePractice.mock.calls[0][3])).toMatchObject({ score_max: 5, scoring_version: "ets-interview-text-v1", scoring_basis: "transcript" });
});
it("leaves preparation and transcript confirmation under the learner's control in practice mode", async () => {
  const { result } = renderHook(() => useInterviewSession("device-a"));
  await act(async () => result.current.begin("practice", "exercise"));
  expect(result.current.qPhase).toBe("ready");
  expect(mocks.startRecording).not.toHaveBeenCalled();
  await act(async () => result.current.startAnswer());
  await act(async () => result.current.finishAnswer());
  expect(result.current.qPhase).toBe("review");
  expect(result.current.idx).toBe(0);
  await act(async () => result.current.acceptAnswer());
  expect(result.current.idx).toBe(1);
  expect(result.current.answers[0]).toContain("running");
});
it("automatically starts and advances timed questions in simulation mode", async () => {
  vi.useFakeTimers();
  const { result } = renderHook(() => useInterviewSession("device-a"));
  await act(async () => result.current.begin("simulation", "exercise"));
  expect(result.current.qPhase).toBe("recording");
  await act(async () => vi.advanceTimersByTimeAsync(45_000));
  expect(result.current.idx).toBe(1);
  expect(result.current.qPhase).toBe("recording");
  expect(mocks.speakText).toHaveBeenCalledWith("Question two?");
});
it("only requests the score and reference answers after all four simulation answers", async () => {
  vi.useFakeTimers();
  mocks.scoreInterview.mockResolvedValue({ overall: 4, results: [] });
  const { result } = renderHook(() => useInterviewSession("device-simulation-review"));
  await act(async () => result.current.begin("simulation", "exercise"));
  for (let i = 0; i < 4; i++) {
    await act(async () => vi.advanceTimersByTimeAsync(45_000));
    if (i < 3) {
      expect(mocks.scoreInterview).not.toHaveBeenCalled();
      expect(result.current.phase).toBe("quiz");
      expect(result.current.result).toBeNull();
    }
  }
  expect(mocks.scoreInterview).toHaveBeenCalledTimes(1);
  expect(result.current.answers).toHaveLength(4);
  expect(result.current.phase).toBe("results");
});
it("draws practice and simulation from the requested source and defaults to Inspire", async () => {
  const { result } = renderHook(() => useInterviewSession("device-source"));
  await act(async () => result.current.begin("practice"));
  expect(mocks.getInterviewSet).toHaveBeenLastCalledWith(undefined, expect.any(AbortSignal), "inspire");
  act(() => result.current.exit());
  await act(async () => result.current.begin("practice", "ets-1", "ets"));
  expect(mocks.getInterviewSet).toHaveBeenLastCalledWith("ets-1", expect.any(AbortSignal), "ets");
  act(() => result.current.exit());
  await act(async () => result.current.begin("simulation", undefined, "ets"));
  expect(mocks.getInterviewSet).toHaveBeenLastCalledWith(undefined, expect.any(AbortSignal), "ets");
});
it("stops a late microphone grant after the learner has exited", async () => {
  let resolve!: (value: { stop: ReturnType<typeof vi.fn> }) => void;
  mocks.startRecording.mockReturnValue(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const stop = vi.fn().mockResolvedValue(new ArrayBuffer(16));
  const { result } = renderHook(() => useInterviewSession("device-a"));
  await act(async () => result.current.begin("practice", "exercise"));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.startAnswer();
  });
  act(() => result.current.exit());
  await act(async () => {
    resolve({ stop });
    await pending;
  });
  expect(stop).toHaveBeenCalledTimes(1);
  expect(result.current.phase).toBe("intro");
});
it("keeps recorded audio for retry when recognition fails", async () => {
  mocks.transcribeSpeech
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce("Recovered answer.");
  const { result } = renderHook(() => useInterviewSession("device-a"));
  await act(async () => result.current.begin("practice", "exercise"));
  await act(async () => result.current.startAnswer());
  await act(async () => result.current.finishAnswer());
  expect(result.current.canRetryRecognition).toBe(true);
  await act(async () => result.current.retryRecognition());
  expect(result.current.draft).toBe("Recovered answer.");
  expect(mocks.startRecording).toHaveBeenCalledTimes(1);
});

it("does not advance or score a simulation answer when recognition is incomplete", async () => {
  vi.useFakeTimers();
  mocks.transcribeSpeech.mockRejectedValueOnce(Object.assign(new Error("incomplete"), { name: "IncompleteTranscriptionError", partialText: "I like" }));
  const { result } = renderHook(() => useInterviewSession("incomplete-simulation"));
  await act(async () => result.current.begin("simulation", "exercise"));
  await act(async () => vi.advanceTimersByTimeAsync(45_000));
  expect(result.current.idx).toBe(0);
  expect(result.current.answers).toEqual([]);
  expect(result.current.canRetryRecognition).toBe(true);
  expect(mocks.scoreInterview).not.toHaveBeenCalled();
  await act(async () => result.current.retryRecognition());
  expect(result.current.answers).toEqual(["I enjoy running in the park."]);
  expect(result.current.idx).toBe(1);
});
it("feeds interview recording chunks into the live ASR stream", async () => {
  const live = { send: vi.fn(), finish: vi.fn(), close: vi.fn() };
  mocks.createLiveTranscription.mockReturnValueOnce(live);
  let emit: ((pcm: ArrayBuffer) => void) | undefined;
  mocks.startRecording.mockImplementation(async (onPcm) => {
    emit = onPcm;
    return { stop: vi.fn().mockResolvedValue(new ArrayBuffer(16)) };
  });
  const { result } = renderHook(() => useInterviewSession("device-live"));
  await act(async () => result.current.begin("practice", "exercise"));
  await act(async () => result.current.startAnswer());
  mocks.isMoonshineTranscriptionReady.mockReturnValue(true);
  act(() => emit?.(new ArrayBuffer(16)));
  await act(async () => result.current.finishAnswer());
  expect(live.send).toHaveBeenCalled();
  expect(mocks.transcribeSpeech).toHaveBeenCalledWith(
    expect.any(ArrayBuffer), expect.anything(), "cloud", live,
  );
});

it.each(["practice", "simulation"] as const)("never opens cloud ASR for a locally started %s answer", async mode => {
  mocks.isMoonshineTranscriptionReady.mockReturnValue(true);
  const { result } = renderHook(() => useInterviewSession("local-interview"));
  await act(async () => result.current.begin(mode));
  if (mode === "practice") await act(async () => result.current.startAnswer());
  const [emit, signal] = mocks.startRecording.mock.calls.at(-1)!;
  act(() => emit?.(new ArrayBuffer(16)));
  mocks.isMoonshineTranscriptionReady.mockReturnValue(false);
  if (mode === "simulation") mocks.speakText.mockReturnValueOnce({ done: Promise.resolve(), failed: true, stop: vi.fn() });
  await act(async () => result.current.finishAnswer());
  expect(mocks.createLiveTranscription).not.toHaveBeenCalled();
  expect(mocks.transcribeSpeech).toHaveBeenCalledWith(expect.any(ArrayBuffer), signal, "local", undefined);
  expect(mode === "practice" ? result.current.draft : result.current.answers[0]).toContain("running");
});

it("cancels interview capture immediately on a credential change before React rerenders", async () => {
  const { setToken } = await import("../lib/authToken");
  setToken("interview-mic-a");
  const { result } = renderHook(() => useInterviewSession("device-interview"));
  await act(async () => result.current.begin("practice"));
  await act(async () => result.current.startAnswer());
  const [emit, signal] = mocks.startRecording.mock.calls[0];
  const stream = mocks.createLiveTranscription.mock.results[0].value;
  act(() => setToken("interview-mic-b"));
  expect(signal.aborted).toBe(true);
  act(() => emit(new ArrayBuffer(16)));
  expect(stream.send).not.toHaveBeenCalled();
  expect(stream.close).toHaveBeenCalledOnce();
  expect(mocks.transcribeSpeech).not.toHaveBeenCalled();
});

it("discards old-owner asynchronous results after switching accounts", async () => {
  let resolve!: (value: typeof deck) => void;
  mocks.getInterviewSet.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  const { result, rerender } = renderHook(
    ({ owner }) => useInterviewSession(owner),
    { initialProps: { owner: "account-a" } },
  );
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.begin("practice", "exercise");
  });
  rerender({ owner: "account-b" });
  await act(async () => {
    resolve(deck);
    await pending;
  });
  await waitFor(() => expect(result.current.phase).toBe("intro"));
  expect(result.current.deck).toBeNull();
  expect(mocks.savePractice).not.toHaveBeenCalled();
});

it("does not cancel a save already sent under the correct identity when leaving results", async () => {
  mocks.scoreInterview.mockResolvedValue({ overall: 4, results: [] });
  let saved!: () => void;
  mocks.savePractice.mockReturnValue(
    new Promise<void>((resolve) => {
      saved = resolve;
    }),
  );
  const { result } = renderHook(() => useInterviewSession("account-save"));
  await act(async () => result.current.begin("practice", "exercise"));
  for (let i = 0; i < 4; i++) {
    await act(async () => result.current.startAnswer());
    await act(async () => result.current.finishAnswer());
    if (i < 3) await act(async () => result.current.acceptAnswer());
  }
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.acceptAnswer();
  });
  await waitFor(() => expect(result.current.phase).toBe("results"));
  const signal = mocks.savePractice.mock.calls[0][4] as AbortSignal | undefined;
  act(() => result.current.exit());
  expect(signal?.aborted).not.toBe(true);
  await act(async () => {
    saved();
    await pending;
  });
});

it("does not send grading results after a synchronous credential change before React rerenders", async () => {
  const { setToken } = await import("../lib/authToken");
  setToken("interview-a");
  let scored!: (value: object) => void;
  mocks.scoreInterview.mockReturnValue(new Promise(resolve => { scored = resolve; }));
  const { result } = renderHook(() => useInterviewSession("same-account"));
  await act(async () => result.current.begin("practice"));
  for (let i = 0; i < 4; i++) {
    await act(async () => result.current.startAnswer());
    await act(async () => result.current.finishAnswer());
    if (i < 3) await act(async () => result.current.acceptAnswer());
  }
  let pending!: Promise<void>;
  act(() => { pending = result.current.acceptAnswer(); });
  setToken("interview-replacement");
  await act(async () => { scored({ overall: 4, results: [] }); await pending; });
  expect(mocks.savePractice).not.toHaveBeenCalled();
  expect(result.current.result).toBeNull();
});

it("pauses simulation after failed prompt narration until explicit text-only continuation", async () => {
  mocks.speakText.mockReturnValue({done:Promise.resolve(),failed:true,stop:vi.fn()});
  const {result}=renderHook(()=>useInterviewSession("failed-prompt"));
  await act(async()=>result.current.begin("simulation","exercise"));
  expect(mocks.startRecording).toHaveBeenCalledTimes(1); // Permission preflight only.
  expect(result.current).toMatchObject({phase:"quiz",qPhase:"ready",left:45,answers:[]});
  expect(result.current.error).toContain("朗读未能完成");
  expect(result.current.error).toContain("开始回答");
  await act(async()=>result.current.startAnswer());
  expect(mocks.startRecording).toHaveBeenCalledTimes(2);
  expect(result.current.qPhase).toBe("recording");expect(result.current.error).toBeNull();
});
it("pauses simulation on the prompt deadline without automatically recording", async () => {
  vi.useFakeTimers();const stop=vi.fn();
  mocks.speakText.mockReturnValue({done:new Promise<void>(()=>{}),failed:false,stop});
  const {result}=renderHook(()=>useInterviewSession("timed-out-prompt"));
  let pending!:Promise<void>;
  await act(async()=>{pending=result.current.begin("simulation","exercise");await Promise.resolve();await Promise.resolve();});
  expect(result.current.qPhase).toBe("listening");
  await act(async()=>{await vi.advanceTimersByTimeAsync(20_000);await pending;});
  expect(stop).toHaveBeenCalledOnce();expect(mocks.startRecording).toHaveBeenCalledTimes(1);
  expect(result.current).toMatchObject({qPhase:"ready",left:45,answers:[]});
  expect(result.current.error).toContain("朗读未能完成");
  await act(async()=>vi.advanceTimersByTimeAsync(45_000));
  expect(result.current.idx).toBe(0);expect(mocks.startRecording).toHaveBeenCalledTimes(1);
  await act(async()=>result.current.startAnswer());expect(result.current.qPhase).toBe("recording");
});

it.each(["practice", "simulation"] as const)("retries a lost %s save with one receipt and no regrading", async mode => {
  if(mode === "simulation") vi.useFakeTimers();
  mocks.scoreInterview.mockResolvedValue(completeScore);
  mocks.savePractice.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce({id:1});
  const {result}=renderHook(()=>useInterviewSession("save-retry"));
  await act(async()=>result.current.begin(mode));
  for(let i=0;i<4;i++) {
    if(mode === "simulation") await act(async()=>vi.advanceTimersByTimeAsync(45_000));
    else {
      await act(async()=>result.current.startAnswer());await act(async()=>result.current.finishAnswer());await act(async()=>result.current.acceptAnswer());
    }
  }
  expect(result.current).toMatchObject({phase:"results",saveError:true,result:{overall:4}});
  await act(async()=>result.current.retrySave());
  expect(result.current.saveError).toBe(false);expect(mocks.scoreInterview).toHaveBeenCalledTimes(1);
  const key=mocks.savePractice.mock.calls[0][5];expect(key).toEqual(expect.any(String));
  expect(mocks.savePractice.mock.calls[1][5]).toBe(key);
  act(()=>result.current.exit());await act(async()=>result.current.begin("practice"));
  for(let i=0;i<4;i++) {
    await act(async()=>result.current.startAnswer());await act(async()=>result.current.finishAnswer());await act(async()=>result.current.acceptAnswer());
  }
  expect(mocks.savePractice.mock.calls[2][5]).not.toBe(key);
});

it("allows a fresh run after owner and credential replacement while discarding the old run",async()=>{
  const {setToken}=await import("../lib/authToken");setToken("owner-replacement-a");
  let finishOld!:(value:typeof deck)=>void;
  mocks.getInterviewSet.mockReturnValueOnce(new Promise(resolve=>{finishOld=resolve;})).mockResolvedValueOnce(deck);
  const {result,rerender}=renderHook(({owner})=>useInterviewSession(owner),{initialProps:{owner:"account-a"}});
  let old!:Promise<void>;act(()=>{old=result.current.begin("practice");});
  act(()=>setToken("owner-replacement-b"));rerender({owner:"account-b"});
  await act(async()=>result.current.begin("practice"));
  expect(result.current).toMatchObject({phase:"quiz",owner:"account-b",idx:0});
  await act(async()=>{finishOld({...deck,topic:"old owner"});await old;});
  expect(result.current.deck?.topic).toBe("运动");
});
