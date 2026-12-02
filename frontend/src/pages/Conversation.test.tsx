import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TurnCorrectionCardProps } from "../components/TurnCorrectionCard";
const mocks = vi.hoisted(() => ({ postChat: vi.fn(), postAsr: vi.fn(), streamChat: vi.fn(), speakText: vi.fn(), prepareSpeech: vi.fn(), createSpeechQueue: vi.fn(), postFeedback: vi.fn(), postSession: vi.fn(), startVoiceCall: vi.fn(), startRecording: vi.fn(), openAsrStream: vi.fn(), postTurnCorrection: vi.fn(), postHint: vi.fn(), request: vi.fn(), getWords: vi.fn(), postWord: vi.fn(), showCorrectionCards: false }));
vi.mock("../lib/api", () => ({ ...mocks }));
vi.mock("../lib/call", () => ({ startVoiceCall: mocks.startVoiceCall }));
vi.mock("../lib/recorder", () => ({ startRecording: mocks.startRecording }));
vi.mock("../lib/asrStream", () => ({ openAsrStream: mocks.openAsrStream }));
vi.mock("../lib/speech", () => ({ speakText: mocks.speakText, prepareSpeech: mocks.prepareSpeech, createSpeechQueue: mocks.createSpeechQueue }));
vi.mock("../components/ChatBubble", async () => {
  const { TurnCorrectionCard } = await import("../components/TurnCorrectionCard");
  return { ChatBubble: ({ text, onSpeak, correction }: {
    text: string; onSpeak?: () => void; correction?: TurnCorrectionCardProps;
  }) => <div>{text}{onSpeak && <button onClick={onSpeak}>Replay {text}</button>}{mocks.showCorrectionCards && correction && <TurnCorrectionCard {...correction} />}</div> };
});
vi.mock("../components/Buddy", () => ({ Buddy: () => null }));
import Conversation from "./Conversation";
import { bindInteraction, getInteraction } from "../lib/telemetry";
import type { CallCallbacks } from "../lib/call";
import { MAX_AUDIO_BYTES } from "../lib/audioLimits";
import { ASR_QUOTA_MESSAGE, AsrQuotaError } from "../lib/asrQuota";
import { DictionaryProvider } from "../components/dictionary/DictionaryProvider";
import { useSession } from "../store/session";
import { useWords } from "../store/words";
afterEach(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  useWords.getState().reset();
  mocks.getWords.mockResolvedValue([]);
  mocks.showCorrectionCards = false;
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  mocks.prepareSpeech.mockImplementation(() => ({ dispose: vi.fn(), consume: vi.fn() }));
  mocks.postChat.mockResolvedValue({ reply: "Hello" });
  mocks.speakText.mockReturnValue({ done: Promise.resolve(), stop: vi.fn() });
  mocks.postFeedback.mockResolvedValue({ overall: 80, scores: [] });
  mocks.postSession.mockResolvedValue({});
  mocks.request.mockResolvedValue({revision: 0, cues: null});
  mocks.startVoiceCall.mockResolvedValue({ end: vi.fn() });
  mocks.openAsrStream.mockRejectedValue(new Error("live ASR unavailable in test"));
});

it("offers AI help for the current turn separately from prep and lets the learner save and use a suggestion", async () => {
  const line = "Could I have some more time?";
  const meaning = "能再给我一点时间吗？";
  mocks.postHint.mockResolvedValueOnce([{ sentence: line, meaning }]);
  mocks.request.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") return {revision: 0, cues: null};
    const edit = JSON.parse(String(init.body));
    expect(edit).toMatchObject({action: "add_hint", sentence: line, meaning});
    return {revision: 1, cues: [...edit.defaults, {id: "hint-1", kind: "pattern", keyword: line, meaning, sentence: line}]};
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={["/practice/doctor"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name: "查看预习句型"}));
  expect(screen.getByText("It gets worse at night.")).toBeVisible();
  expect(mocks.postHint).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", {name: "AI 提示"}));
  expect(await screen.findByText(line)).toBeVisible();
  expect(screen.getByText(meaning)).toBeVisible();
  expect(mocks.postHint).toHaveBeenCalledWith("doctor", [{role: "assistant", content: "Hello"}], expect.any(AbortSignal), undefined);
  await user.click(screen.getByRole("button", {name: `收藏到预习 ${line}`}));
  expect(await screen.findByRole("button", {name: `已在预习中 ${line}`})).toBeDisabled();
  await user.click(screen.getByRole("button", {name: `使用这句 ${line}`}));
  expect(screen.getByRole("textbox", {name: "英文回复"})).toHaveValue(line);
  expect(mocks.streamChat).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", {name: "查看预习句型"}));
  expect(screen.getByRole("button", {name: `使用这句 ${line}`})).toBeVisible();
  expect(screen.queryAllByText(meaning).some(text => text.closest("[hidden]") === null)).toBe(true);
  await user.click(screen.getByRole("button", {name: "AI 提示"}));
  expect(mocks.postHint).toHaveBeenCalledTimes(1);
});

it("drops an old AI hint request once the learner moves on to a new turn", async () => {
  let finish!: (hints: {sentence: string; meaning?: string}[]) => void;
  mocks.postHint.mockReturnValueOnce(new Promise<{sentence: string; meaning?: string}[]>(resolve => { finish = resolve; }));
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => { onText("What size?"); return "What size?"; });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name: "AI 提示"}));
  await user.click(screen.getByRole("button", {name: "文字练习"}));
  await user.type(screen.getByRole("textbox", {name: "英文回复"}), "A coffee, please.");
  await user.click(screen.getByRole("button", {name: "发送"}));
  await screen.findByText("What size?");
  await act(async () => finish([{sentence: "I would like a coffee."}]));
  expect(screen.queryByText("I would like a coffee.")).not.toBeInTheDocument();
  expect(screen.getByRole("button", {name: "AI 提示"})).toHaveAttribute("aria-expanded", "false");
});

it("lets the learner add a new meaning to a previously saved English hint", async () => {
  const line = "Could I have some more time?";
  const meaning = "能再给我一点时间吗？";
  const legacy = {id: "hint-1", kind: "pattern", keyword: line, meaning: "", sentence: line};
  mocks.postHint.mockResolvedValueOnce([{sentence: line, meaning}]);
  mocks.request.mockImplementation(async (_path: string, init?: RequestInit) => {
    if (init?.method !== "PATCH") return {revision: 1, cues: [legacy]};
    expect(JSON.parse(String(init.body))).toMatchObject({action: "add_hint", sentence: line, meaning});
    return {revision: 2, cues: [{...legacy, meaning}]};
  });
  const user = userEvent.setup();
  render(<MemoryRouter initialEntries={["/practice/doctor"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name: "AI 提示"}));
  await user.click(await screen.findByRole("button", {name: `补充释义 ${line}`}));
  expect(await screen.findByRole("button", {name: `已在预习中 ${line}`})).toBeDisabled();
  await user.click(screen.getByRole("button", {name: "查看预习句型"}));
  const saved = screen.getByRole("button", {name: `使用这句 ${line}`});
  expect(saved).toHaveTextContent(meaning);
});

it("reports buffered cloud recognition when the conversation falls back from streaming ASR", async () => {
  const samples: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
    samples.push(JSON.parse(String(options.body)));
    return new Response(null, { status: 202 });
  });
  mocks.postAsr.mockImplementation(async (_pcm, _signal, onTransport) => {
    onTransport?.("buffered"); return "A coffee, please.";
  });
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始语音对话" }));
  await waitFor(() => expect(mocks.startVoiceCall).toHaveBeenCalledOnce());
  const callbacks = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  const controller = new AbortController();
  bindInteraction(controller.signal, "c".repeat(32));
  await expect(callbacks.transcribe(new Int16Array([1, -1]).buffer, "cloud", controller.signal)).resolves.toBe("A coffee, please.");
  expect(samples).toContainEqual(expect.objectContaining({ operation: "asr.transcribe", engine: "xfyun", transport: "buffered", outcome: "ok", interaction_id: "c".repeat(32) }));
});

it("does not treat failed whole-reply audio as a successful voice turn", async () => {
  mocks.createSpeechQueue.mockReturnValue({ started: Promise.resolve(), feed: vi.fn(), end: async () => {}, stop: vi.fn(), failed: true });
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => { onText("A complete reply."); return "A complete reply."; });
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始语音对话" }));
  await waitFor(() => expect(mocks.startVoiceCall).toHaveBeenCalledOnce());
  const callbacks = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  await expect(callbacks.reply("A coffee.", new ArrayBuffer(2), () => {}, new AbortController().signal)).rejects.toThrow("语音播放失败");
});

it("saves both learner turns when the first spoken reply breaks and the next reply is pending", async () => {
  mocks.createSpeechQueue.mockReturnValue({ started: Promise.resolve(), feed: vi.fn(), end: async () => {}, stop: vi.fn() });
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => {
    onText("Half a reply");
    throw new Error("Stream interrupted");
  });
  let completeReply!: (text: string) => void;
  mocks.streamChat.mockImplementationOnce(() => new Promise<string>(resolve => { completeReply = resolve; }));
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始语音对话" }));
  await waitFor(() => expect(mocks.startVoiceCall).toHaveBeenCalledOnce());
  const callbacks = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  const reply = (text: string) => callbacks.reply(text, new ArrayBuffer(2), () => {}, new AbortController().signal);
  await act(async () => { await expect(reply("I'd like a latte.")).rejects.toThrow("Stream interrupted"); });
  let pending!: ReturnType<typeof reply>;
  act(() => { pending = reply("With oat milk, please."); });
  expect(screen.getByText("With oat milk, please.")).toBeVisible();

  view.unmount();
  const transcript = [
    { role: "assistant", content: "Hello" },
    { role: "user", content: "I'd like a latte." },
    { role: "user", content: "With oat milk, please." },
  ];
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({ messages: transcript })));
  expect(mocks.streamChat.mock.calls[1][1]).toEqual(transcript);
  completeReply("Here you go.");
  await expect(pending).resolves.toBe("cancelled");
});

it("recovers an interrupted stream through the plain endpoint and speaks only the completed reply", async () => {
  const user = userEvent.setup();
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => {
    onText("Half a reply");
    throw new Error("回复中断");
  });
  mocks.postChat.mockImplementation(async (_id, messages) => ({
    reply: messages.length ? "Complete reply" : "Hello",
  }));
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "A latte please.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("Complete reply");
  expect(mocks.postChat).toHaveBeenCalledTimes(2);
  expect(mocks.speakText.mock.calls.map(([text]) => text)).toEqual(["Complete reply"]);
  expect(screen.queryByRole("button", { name: "重试回复" })).not.toBeInTheDocument();
});

it("saves a recommended sentence to the word bag and only marks the chosen article fix for practice", async () => {
  const user = userEvent.setup();
  mocks.showCorrectionCards = true;
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => {
    onText("Would you like milk?");
    return "Would you like milk?";
  });
  mocks.postTurnCorrection.mockResolvedValueOnce({
    original: "I'd like latte.", natural: false, suggestion: "I'd like a latte.",
    issues: [{ kind: "grammar", category: "articles", original: "like latte", replacement: "like a latte", note: "单数可数名词前加 a。" }],
    explanation: "这里是在点一杯拿铁。",
  });
  mocks.postWord.mockResolvedValueOnce({ id: 9, text: "I'd like a latte.", example: "I'd like a latte.",
    meaning: "我想要一杯拿铁。", scenario_id: "cafe", kind: "sentence", mastered: false, created_at: "2026-11-25T08:00:00" });
  render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe?focus=articles"]}>
      <DictionaryProvider>
        <Routes>
          <Route path="/practice/:scenarioId" element={<Conversation />} />
          <Route path="/report/:scenarioId" element={<h1>练习小结</h1>} />
        </Routes>
      </DictionaryProvider>
    </MemoryRouter>,
  );
  await screen.findByText("Hello");
  expect(screen.getByRole("heading", { name: "本轮复练 · 冠词" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "I'd like latte.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("Would you like milk?");
  expect(mocks.postTurnCorrection).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "即时纠错" }));
  await user.click(await screen.findByRole("button", { name: "收藏推荐表达" }));
  await screen.findByRole("button", { name: "已收藏" });
  expect(mocks.postWord).toHaveBeenCalledExactlyOnceWith({ text: "I'd like a latte.", example: "I'd like a latte.",
    scenario_id: "cafe", kind: "sentence", previous_partner_message: "Hello" });
  const mark = await screen.findByRole("button", { name: "标记复练" });
  await user.click(mark);
  expect(mark).toHaveAttribute("aria-pressed", "true");
  await user.click(screen.getByRole("button", { name: "看小结" }));
  expect(await screen.findByRole("heading", { name: "练习小结" })).toBeInTheDocument();
  expect(useSession.getState().markedCorrections).toEqual([{
    turn_index: 1, marked: true, self_marked: true,
    original: "I'd like latte.", suggestion: "I'd like a latte.", note: "",
  }, {
    turn_index: 1, category: "articles", marked: true,
    original: "like latte", suggestion: "like a latte", note: "单数可数名词前加 a。",
  }]);
});

it.each(["summary", "leaving", "changing owner"] as const)("only keeps a confirmed natural-sentence favorite when %s", async (exit) => {
  const sentence = "I really liked the talk on sales theory in the media.";
  useSession.getState().clear();
  const { setToken } = await import("../lib/authToken");
  setToken(`favorite-test-${exit}`);
  mocks.showCorrectionCards = true;
  mocks.streamChat.mockResolvedValueOnce("What did you learn?");
  mocks.postTurnCorrection.mockResolvedValueOnce({ original: sentence, suggestion: sentence, natural: true, issues: [] });
  let confirm!: (value: object) => void;
  mocks.postWord.mockRejectedValueOnce(new Error("offline"))
    .mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}>
    <DictionaryProvider><Routes>
      <Route path="/practice/:scenarioId" element={<Conversation />} />
      <Route path="/report/:scenarioId" element={<h1>练习小结</h1>} />
    </Routes></DictionaryProvider>
  </MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  const field = screen.getByRole("textbox", { name: "英文回复" });
  await user.click(field);
  await user.paste(sentence);
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("What did you learn?");
  await user.click(screen.getByRole("button", { name: "即时纠错" }));
  await user.click(await screen.findByRole("button", { name: "收藏推荐表达" }));
  expect(await screen.findByText("收藏失败，请重试。")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "收藏推荐表达" }));
  const favorite = { turn_index: 1, marked: true, self_marked: true, original: sentence, suggestion: sentence, note: "" };
  const collect = () => confirm({ id: 14, text: sentence, kind: "sentence", scenario_id: "cafe" });
  if (exit !== "summary") {
    mocks.postFeedback.mockRejectedValueOnce(new Error("unable to grade now"));
    view.unmount();
    expect(mocks.postSession).not.toHaveBeenCalled();
    if (exit === "changing owner") setToken("favorite-test-other-owner");
    await act(async () => collect());
    if (exit === "leaving") {
      await waitFor(() => expect(mocks.postSession).toHaveBeenCalledOnce());
      expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({ overall: null, corrections: [favorite] }));
    } else {
      expect(mocks.postSession).not.toHaveBeenCalled();
    }
    return;
  }
  await user.click(screen.getByRole("button", { name: "看小结" }));
  expect(screen.queryByRole("heading", { name: "练习小结" })).not.toBeInTheDocument();
  await act(async () => collect());
  expect(await screen.findByRole("heading", { name: "练习小结" })).toBeVisible();
  expect(useSession.getState().markedCorrections).toEqual([favorite]);
});

it("saves the transcript and manually marked fix when scoring times out after leaving", async () => {
  mocks.showCorrectionCards = true;
  mocks.postFeedback.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
  mocks.postTurnCorrection.mockResolvedValueOnce({
    original: "I'd like latte.", natural: false, suggestion: "I'd like a latte.",
    issues: [{ kind: "grammar", category: "articles", original: "like latte", replacement: "like a latte", note: "单数可数名词前加 a。" }],
    explanation: "这里是在点一杯拿铁。",
  });
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => {
    onText("Would you like milk?");
    return "Would you like milk?";
  });
  const user = userEvent.setup();
  const { unmount } = render(
    <MemoryRouter initialEntries={["/practice/cafe"]}>
      <DictionaryProvider>
        <Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes>
      </DictionaryProvider>
    </MemoryRouter>,
  );
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "I'd like latte.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("Would you like milk?");
  await user.click(screen.getByRole("button", { name: "即时纠错" }));
  await user.click(await screen.findByRole("button", { name: "标记复练" }));
  unmount();
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({
    overall: null,
    messages: [
      expect.objectContaining({role: "assistant", content: "Hello"}),
      expect.objectContaining({role: "user", content: "I'd like latte."}),
      expect.objectContaining({role: "assistant", content: "Would you like milk?"}),
    ],
    corrections: [expect.objectContaining({turn_index: 1, original: "like latte", marked: true, category: "articles"})],
  })));
});

it("does not send a previous identity's unmount feedback result as a new account's session", async () => {
  const { setToken } = await import("../lib/authToken");
  setToken("conversation-a");
  let feedback!: (value: object) => void;
  mocks.postFeedback.mockReturnValueOnce(new Promise(resolve => { feedback = resolve; }));
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => { onText("Enjoy your coffee."); return "Enjoy your coffee."; });
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "A latte please.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("Enjoy your coffee.");
  view.unmount();
  expect(mocks.postFeedback).toHaveBeenCalledTimes(1);
  setToken("conversation-b");
  feedback({ overall: 80, scores: [] });
  await Promise.resolve(); await Promise.resolve();
  expect(mocks.postSession).not.toHaveBeenCalled();
});

it("does not even request unmount feedback after a synchronous identity change", async () => {
  const { setToken } = await import("../lib/authToken");
  setToken("conversation-before");
  mocks.streamChat.mockImplementationOnce(async (_id, _history, onText) => { onText("Enjoy your coffee."); return "Enjoy your coffee."; });
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "A latte please.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("Enjoy your coffee.");
  setToken("conversation-after"); view.unmount();
  expect(mocks.postFeedback).not.toHaveBeenCalled();
});

it("does not fall back to a new-credential chat request when an old stream fails", async () => {
  const { setToken } = await import("../lib/authToken");
  setToken("stream-owner-a");
  let reject!: (error: Error) => void;
  mocks.streamChat.mockReturnValueOnce(new Promise((_resolve, r) => { reject = r; }));
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.type(screen.getByRole("textbox", { name: "英文回复" }), "A latte please.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  setToken("stream-owner-b"); reject(new Error("identity changed"));
  await Promise.resolve(); await Promise.resolve();
  expect(mocks.postChat).toHaveBeenCalledTimes(1);
  view.unmount();
});

it("streams push-to-talk audio into ASR instead of replaying the clip after stop", async () => {
  const liveStream = {
    send: vi.fn(),
    finishUtterance: vi.fn().mockResolvedValue("A coffee, please."),
    close: vi.fn(),
  };
  mocks.openAsrStream.mockResolvedValue(liveStream);
  mocks.streamChat.mockResolvedValue("Coffee it is.");
  let emit: ((pcm: ArrayBuffer) => void) | undefined;
  mocks.startRecording.mockImplementation(async (onPcm) => {
    emit = onPcm;
    return { stop: vi.fn().mockResolvedValue(new ArrayBuffer(1280)) };
  });
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始录音" }));
  expect(screen.getByRole("status")).toHaveTextContent("正在录音");
  act(() => emit?.(new ArrayBuffer(1280)));
  await user.click(await screen.findByRole("button", { name: "结束录音" }));
  await waitFor(() => expect(mocks.streamChat).toHaveBeenCalled());
  expect(mocks.openAsrStream).toHaveBeenCalledOnce();
  expect(liveStream.send).toHaveBeenCalled();
  expect(liveStream.finishUtterance).toHaveBeenCalledOnce();
  expect(mocks.postAsr).not.toHaveBeenCalled();
});

it("shows the daily quota message when recovery cannot recognize", async () => {
  mocks.openAsrStream.mockRejectedValue(new AsrQuotaError());
  mocks.postAsr.mockRejectedValue(new AsrQuotaError());
  mocks.startRecording.mockResolvedValue({ stop: vi.fn().mockResolvedValue(new ArrayBuffer(1280)) });
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始录音" }));
  await user.click(await screen.findByRole("button", { name: "结束录音" }));
  expect(await screen.findByText(ASR_QUOTA_MESSAGE)).toBeVisible();
  expect(mocks.streamChat).not.toHaveBeenCalled();
});

it("keeps incomplete speech editable and never sends it until the learner confirms", async () => {
  mocks.openAsrStream.mockImplementation(async callbacks => {
    callbacks.onPartial("I would like");
    return { send: vi.fn(), close: vi.fn(), finishUtterance: vi.fn().mockRejectedValue(new Error("ASR closed")) };
  });
  mocks.postAsr.mockRejectedValue(new Error("recovery unavailable"));
  mocks.startRecording.mockResolvedValue({ stop: vi.fn().mockResolvedValue(new ArrayBuffer(1280)) });
  mocks.streamChat.mockResolvedValue("A latte, coming up.");
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始录音" }));
  await user.click(await screen.findByRole("button", { name: "结束录音" }));
  const input = await screen.findByRole("textbox", { name: "英文回复" });
  await waitFor(() => expect(input).toHaveValue("I would like"));
  expect(mocks.streamChat).not.toHaveBeenCalled();
  expect(mocks.postChat).toHaveBeenCalledTimes(1);
  await user.type(input, " a latte.");
  await user.click(screen.getByRole("button", { name: /^发送$/ }));
  await screen.findByText("A latte, coming up.");
  expect(mocks.streamChat.mock.calls[0][1]).toContainEqual(expect.objectContaining({ role: "user", content: "I would like a latte." }));
});

it("stops ordinary recording when the audio byte limit is exceeded without starting ASR", async () => {
  let emit: ((pcm: ArrayBuffer) => void) | undefined;
  let captureSignal: AbortSignal | undefined;
  mocks.startRecording.mockImplementation(async (onPcm, signal) => {
    emit = onPcm; captureSignal = signal;
    return { stop: vi.fn().mockResolvedValue(new ArrayBuffer(1280)) };
  });
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "开始录音" }));
  act(() => emit?.(new ArrayBuffer(MAX_AUDIO_BYTES + 1)));
  expect(captureSignal?.aborted).toBe(true);
  expect(screen.getByText("录音最长180秒，请缩短后再试。")).toBeInTheDocument();
  expect(mocks.postAsr).not.toHaveBeenCalled();
});


it.each(["identity", "unmount"])("cancels the push-to-talk transcription signal on %s", async reason => {
  const { setToken } = await import("../lib/authToken");
  setToken("microphone-a");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 202 })));
  mocks.startRecording.mockResolvedValue({ stop: vi.fn().mockResolvedValue(new ArrayBuffer(1280)) });
  let finish!: (value: string) => void;
  mocks.postAsr.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", { name: "文字练习" }));
  await user.click(screen.getByRole("button", { name: "开始录音" }));
  await user.click(await screen.findByRole("button", { name: "结束录音" }));
  await waitFor(() => expect(mocks.postAsr).toHaveBeenCalledOnce());
  const signal = mocks.postAsr.mock.calls[0][1] as AbortSignal | undefined;
  if (reason === "identity") setToken("microphone-b"); else view.unmount();
  expect(signal?.aborted).toBe(true);
  finish("");
});


it("prepares typed replies before generation and passes the same request identity to final autoplay", async () => {
  let complete!: (reply: string) => void;
  mocks.streamChat.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name: "文字练习"}));
  await user.type(screen.getByRole("textbox", {name: "英文回复"}), "A coffee.");
  await user.click(screen.getByRole("button", {name: /^发送$/}));
  expect(mocks.prepareSpeech).toHaveBeenCalledOnce();
  expect(mocks.prepareSpeech.mock.invocationCallOrder[0]).toBeLessThan(mocks.streamChat.mock.invocationCallOrder[0]);
  expect(mocks.createSpeechQueue).not.toHaveBeenCalled();
  expect(mocks.speakText.mock.calls.map(([text]) => text)).toEqual([]);
  const signal = mocks.streamChat.mock.calls[0][3] as AbortSignal;
  expect(getInteraction(signal)).toMatch(/^[a-f0-9]{32}$/);
  complete("Fresh reply.");
  await screen.findByText("Fresh reply.");
  await waitFor(() => expect(mocks.speakText).toHaveBeenLastCalledWith("Fresh reply.", "cafe", expect.objectContaining({preparation: mocks.prepareSpeech.mock.results[0].value, interactionId: getInteraction(signal), submittedAt: expect.any(Number)})));
  expect(screen.getByRole("textbox", {name: "英文回复"})).toBeEnabled();
});


async function pendingTypedReply() {
  let complete!: (reply: string) => void;
  mocks.streamChat.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const user = userEvent.setup();
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name: "文字练习"}));
  await user.type(screen.getByRole("textbox", {name: "英文回复"}), "Coffee.");
  await user.click(screen.getByRole("button", {name: /^发送$/}));
  return {user, view, complete};
}
it("does not prepare cloud speech for a reply sent while already muted", async () => {
  const user=userEvent.setup();
  mocks.streamChat.mockImplementationOnce(async(_id,_history,onText)=>{onText("Muted reply.");return "Muted reply.";});
  render(<MemoryRouter future={{v7_startTransition:true,v7_relativeSplatPath:true}} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation/>}/></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button",{name:"关闭朗读"}));
  await user.click(screen.getByRole("button",{name:"文字练习"}));
  await user.type(screen.getByRole("textbox",{name:"英文回复"}),"A coffee.");
  await user.click(screen.getByRole("button",{name:/^发送$/}));
  await screen.findByText("Muted reply.");
  expect(mocks.prepareSpeech).not.toHaveBeenCalled();
  expect(mocks.speakText.mock.calls.map(([text])=>text)).toEqual([]);
});
it("keeps manual replay independent while a fresh reply is generating", async () => {
  const {user, complete} = await pendingTypedReply();
  const stop = vi.fn();
  mocks.speakText.mockReturnValueOnce({stop, done: new Promise(() => {})});
  await user.click(screen.getByRole("button", {name:"Replay Hello"}));
  expect(stop).not.toHaveBeenCalled();
  expect(mocks.speakText).toHaveBeenLastCalledWith("Hello", "cafe", undefined);
  expect(mocks.prepareSpeech.mock.results[0].value.dispose).not.toHaveBeenCalled();
  complete("Fresh."); await screen.findByText("Fresh.");
  expect(stop).toHaveBeenCalledOnce();
  expect(mocks.speakText).toHaveBeenLastCalledWith("Fresh.", "cafe", expect.objectContaining({preparation:mocks.prepareSpeech.mock.results[0].value}));
});
it.each(["mute", "identity", "unmount"])("disposes pending discovery on %s and suppresses stale autoplay", async reason => {
  const {user, view, complete} = await pendingTypedReply();
  const preparation = mocks.prepareSpeech.mock.results[0].value;
  const signal = mocks.streamChat.mock.calls[0][3] as AbortSignal;
  if (reason === "mute") await user.click(screen.getByRole("button", {name:"关闭朗读"}));
  else if (reason === "identity") { const {setToken} = await import("../lib/authToken"); setToken("new-identity-" + Date.now()); }
  else view.unmount();
  expect(preparation.dispose).toHaveBeenCalled();
  if (reason !== "mute") expect(signal.aborted).toBe(true);
  complete("Should not autoplay.");
  if (reason === "mute") {
    await screen.findByText("Should not autoplay.");
    await user.click(screen.getByRole("button", {name:"开启朗读"}));
  } else await Promise.resolve();
  expect(mocks.speakText.mock.calls.map(([text]) => text)).toEqual([]);
});
it("reuses typed discovery through plain fallback and releases sending before audio ends", async () => {
  mocks.streamChat.mockRejectedValueOnce(new Error("Unavailable"));
  mocks.postChat.mockResolvedValueOnce({reply:"Hello"}).mockResolvedValueOnce({reply:"Plain reply."});
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  mocks.speakText.mockReturnValue({stop:vi.fn(), done:new Promise(() => {})});
  await user.click(screen.getByRole("button", {name:"文字练习"}));
  await user.type(screen.getByRole("textbox", {name:"英文回复"}), "Coffee.");
  await user.click(screen.getByRole("button", {name:/^发送$/}));
  await screen.findByText("Plain reply.");
  expect(mocks.prepareSpeech).toHaveBeenCalledOnce();
  expect(mocks.speakText).toHaveBeenLastCalledWith("Plain reply.", "cafe", expect.objectContaining({preparation:mocks.prepareSpeech.mock.results[0].value}));
  expect(screen.getByRole("textbox", {name:"英文回复"})).toBeEnabled();
});
it("prepares voice discovery after push-to-talk ASR and before its model request", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null,{status:202})));
  mocks.startRecording.mockResolvedValue({stop:vi.fn().mockResolvedValue(new ArrayBuffer(1280))});
  mocks.postAsr.mockResolvedValueOnce("Coffee please.");
  mocks.streamChat.mockResolvedValueOnce("Here you go.");
  const user = userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button", {name:"文字练习"}));
  await user.click(screen.getByRole("button", {name:"开始录音"}));
  await user.click(await screen.findByRole("button", {name:"结束录音"}));
  await screen.findByText("Here you go.");
  expect(mocks.prepareSpeech.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.postAsr.mock.invocationCallOrder[0]);
  expect(mocks.prepareSpeech.mock.invocationCallOrder[0]).toBeLessThan(mocks.streamChat.mock.invocationCallOrder[0]);
  const asrSignal = mocks.postAsr.mock.calls[0][1] as AbortSignal;
  const chatSignal = mocks.streamChat.mock.calls[0][3] as AbortSignal;
  const interactionId = getInteraction(asrSignal);
  expect(interactionId).toMatch(/^[a-f0-9]{32}$/);
  expect(getInteraction(chatSignal)).toBe(interactionId);
  expect(mocks.speakText.mock.calls.at(-1)?.[2]).toMatchObject({ interactionId });
});
it("prepares call plain fallback discovery before requesting the fallback reply", async () => {
  const queue = {started:new Promise(() => {}),feed:vi.fn(),end:vi.fn().mockResolvedValue(undefined),stop:vi.fn()};
  mocks.createSpeechQueue.mockReturnValue(queue);
  mocks.streamChat.mockRejectedValueOnce(new Error("Unavailable"));
  const user=userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button",{name:"开始语音对话"}));
  const callbacks=mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  await callbacks.reply("Coffee.",new ArrayBuffer(2),()=>{},new AbortController().signal);
  expect(mocks.prepareSpeech).toHaveBeenCalledOnce();
  expect(mocks.prepareSpeech.mock.invocationCallOrder[0]).toBeLessThan(mocks.postChat.mock.invocationCallOrder[1]);
});


it("ends the active call on identity change so independent fallback discovery is aborted", async () => {
  const controller=new AbortController(); const end=vi.fn(()=>controller.abort());
  mocks.startVoiceCall.mockResolvedValueOnce({end});
  const user=userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button",{name:"开始语音对话"}));
  await waitFor(()=>expect(mocks.startVoiceCall).toHaveBeenCalledOnce());
  const {setToken}=await import("../lib/authToken");setToken("call-owner-changed");
  expect(end).toHaveBeenCalledOnce();expect(controller.signal.aborted).toBe(true);
});


it("releases call fallback discovery immediately when muted during the pending plain request", async () => {
  const {prepareSpeech} = await vi.importActual<typeof import("../lib/speech")>("../lib/speech");
  mocks.prepareSpeech.mockImplementation(prepareSpeech);
  const addEventListener=vi.fn(), removeEventListener=vi.fn(), speak=vi.fn();
  vi.stubGlobal("SpeechSynthesisUtterance",class {});
  vi.stubGlobal("speechSynthesis",{getVoices:()=>[],addEventListener,removeEventListener,speak});
  const queue={started:new Promise(() => {}),feed:vi.fn(),end:vi.fn().mockResolvedValue(undefined),stop:vi.fn()};
  mocks.createSpeechQueue.mockReturnValue(queue);
  mocks.streamChat.mockRejectedValueOnce(new Error("Unavailable"));
  const user=userEvent.setup();
  render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}><Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes></MemoryRouter>);
  await screen.findByText("Hello");
  await user.click(screen.getByRole("button",{name:"开始语音对话"}));
  let complete!: (value:{reply:string})=>void;
  mocks.postChat.mockReturnValueOnce(new Promise(resolve=>{complete=resolve;}));
  const callbacks=mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  const timer=vi.spyOn(window,"setTimeout");
  const clear=vi.spyOn(window,"clearTimeout");
  const controller=new AbortController();
  const pending=callbacks.reply("Coffee.",new ArrayBuffer(2),()=>{},controller.signal);
  try {
    await waitFor(()=>expect(mocks.postChat).toHaveBeenCalledTimes(2));
    const discoveryTimer=timer.mock.results[timer.mock.calls.findIndex(([,delay])=>delay===2_000)].value;
    expect(addEventListener).toHaveBeenCalledWith("voiceschanged",expect.any(Function));
    expect(removeEventListener).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button",{name:"关闭朗读"}));
    expect(removeEventListener).toHaveBeenCalledWith("voiceschanged",addEventListener.mock.calls[0][1]);
    expect(clear).toHaveBeenCalledWith(discoveryTimer);
    expect(mocks.prepareSpeech.mock.results[0].value.consume()).toBeUndefined();
    expect(speak).not.toHaveBeenCalled();
    complete({reply:"Muted final reply."});await pending;
    expect(queue.end).toHaveBeenCalledWith("");
    expect(mocks.speakText.mock.calls.map(([text])=>text)).toEqual([]);
  } finally {
    controller.abort();complete?.({reply:"Cleanup"});await pending.catch(()=>undefined);
    timer.mockRestore();clear.mockRestore();
  }
});

