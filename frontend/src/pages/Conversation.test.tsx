import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TurnCorrectionCardProps } from "../components/TurnCorrectionCard";
const mocks = vi.hoisted(() => ({ postChat: vi.fn(), postAsr: vi.fn(), streamChat: vi.fn(), speakText: vi.fn(), prepareSpeech: vi.fn(), createSpeechQueue: vi.fn(), postFeedback: vi.fn(), postSession: vi.fn(), startVoiceCall: vi.fn(), startRecording: vi.fn(), openAsrStream: vi.fn(), postTurnCorrection: vi.fn(), postHint: vi.fn(), request: vi.fn(), getWords: vi.fn(), lookupWords: vi.fn(), postWord: vi.fn(), showCorrectionCards: false }));
vi.mock("../lib/api", () => ({ ...mocks }));
vi.mock("../lib/call", () => ({ startVoiceCall: mocks.startVoiceCall }));
vi.mock("../lib/recorder", () => ({ startRecording: mocks.startRecording }));
vi.mock("../lib/asrStream", () => ({ openAsrStream: mocks.openAsrStream }));
const moonshine = vi.hoisted(() => vi.fn());
vi.mock("../lib/localSpeech/runtime", () => ({ isLocalSpeechModelReady: () => true, localSpeechCoordinator: { markError: vi.fn() } }));
vi.mock("../lib/localSpeech/moonshine", () => ({ transcribeWithMoonshine: moonshine }));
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
import { MAX_AUDIO_BYTES, MAX_RECORDING_MS } from "../lib/audioLimits";
import { ASR_QUOTA_MESSAGE, AsrQuotaError } from "../lib/asrQuota";
import { DictionaryProvider } from "../components/dictionary/DictionaryProvider";
import { useSession } from "../store/session";
import { useWords } from "../store/words";
import { useVoice } from "../store/voice";
import { useCustomScene } from "../store/custom";
import { clearToken, getAuthGeneration, setToken } from "../lib/authToken";
import { selectExpression } from "../lib/sceneExpression";
import { clearConversationDraft, conversationScope, readConversationDraft, saveConversationDraft } from "../lib/conversationDraft";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
beforeEach(() => {
  vi.clearAllMocks();
  clearToken();
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith("spoken-conversation-v1:")) localStorage.removeItem(key);
  }
  moonshine.mockReset();
  useVoice.setState({ engine: "browser" });
  useWords.getState().reset();
  mocks.getWords.mockResolvedValue([]);
  mocks.lookupWords.mockResolvedValue([]);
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

async function openCafe() {
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}>
    <Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes>
  </MemoryRouter>);
  await screen.findByText("Hello");
  return view;
}

const button = (name: string) => screen.getByRole("button", { name });

function practicePage(path = "/practice/cafe", practiceKey?: string) {
  const entry = practiceKey ? { pathname: path, state: { practiceKey } } : path;
  return render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={[entry]}>
    <DictionaryProvider><Routes>
      <Route path="/practice/:scenarioId" element={<Conversation />} />
      <Route path="/scenes" element={<h1>Scenes</h1>} />
      <Route path="/report/:id" element={<h1>Report</h1>} />
    </Routes></DictionaryProvider>
  </MemoryRouter>);
}

it("pauses without grading and resumes a confirmed conversation and draft under one practice ID", async () => {
  mocks.streamChat.mockResolvedValue("Your coffee.");
  useSession.getState().clear();
  const expression = "Could I have a coffee?";
  selectExpression("prep-key", "cafe", null, expression, getAuthGeneration());
  const first = practicePage("/practice/cafe", "prep-key");
  await screen.findByText("Hello");
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Coffee." } });
  fireEvent.click(button("发送"));
  await screen.findByText("Your coffee.");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Thank" } });
  fireEvent.click(button("暂停练习"));
  await screen.findByText("Scenes");
  first.unmount();
  selectExpression("prep-key", "cafe", null, null, getAuthGeneration());
  expect(mocks.postFeedback).not.toHaveBeenCalled();
  expect(mocks.postSession).not.toHaveBeenCalled();
  const key = Object.keys(localStorage).find(key => key.startsWith("spoken-conversation-v1:"))!;
  const snapshot = JSON.parse(localStorage.getItem(key)!);
  expect(snapshot.practiceId).toBeTruthy();
  expect(snapshot.practiceExpression).toBe(expression);
  expect(JSON.stringify(snapshot)).not.toMatch(/pcm|signal|interactionId|ArrayBuffer/);
  const before = mocks.speakText.mock.calls.length;
  practicePage();
  expect(screen.queryByText("Your coffee.")).not.toBeInTheDocument();
  fireEvent.click(button("继续练习"));
  await screen.findByText("Your coffee.");
  expect(screen.getByRole("textbox")).toHaveValue("Thank");
  expect(mocks.postChat).toHaveBeenCalledOnce();
  expect(mocks.speakText).toHaveBeenCalledTimes(before);
  expect(mocks.startRecording).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Thank you!" } });
  mocks.streamChat.mockResolvedValueOnce("Welcome!");
  fireEvent.click(button("发送"));
  await screen.findByText("Welcome!");
  expect(mocks.streamChat.mock.calls.at(-1)![1].map((m: { content: string }) => m.content))
    .toEqual(["Hello", "Coffee.", "Your coffee.", "Thank you!"]);
  expect(mocks.streamChat.mock.calls.at(-1)![5]).toBe(expression);
  fireEvent.click(button("看小结"));
  await screen.findByText("Report");
  expect(useSession.getState().practiceId).toBe(snapshot.practiceId);
  expect(useSession.getState().practiceExpression).toBe(expression);
  expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
    practiceId: snapshot.practiceId, submitted: "report", messages: useSession.getState().messages,
  });
  practicePage();
  expect(button("继续查看小结")).toBeEnabled();
  expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
});

it("forks an editable draft from another tab before submitting a divergent transcript", async () => {
  mocks.streamChat.mockResolvedValue("Your coffee.");
  const first = practicePage();
  await screen.findByText("Hello");
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Coffee." } });
  fireEvent.click(button("发送"));
  await screen.findByText("Your coffee.");
  fireEvent.click(button("暂停练习"));
  await screen.findByText("Scenes");
  first.unmount();
  const key = Object.keys(localStorage).find(name => name.startsWith("spoken-conversation-v1:"))!;
  const draft = JSON.parse(localStorage.getItem(key)!);
  localStorage.setItem(key, JSON.stringify({ ...draft, writer: "other-tab" }));
  practicePage();
  fireEvent.click(await screen.findByRole("button", { name: "继续练习" }));
  await screen.findByText("Your coffee.");
  fireEvent.click(button("看小结"));
  await screen.findByText("Report");
  expect(useSession.getState().practiceId).not.toBe(draft.practiceId);
});

it("keeps unsent text after automatic saving without replaying an already-counted conversation", async () => {
  let finishSave!: () => void;
  mocks.postSession.mockReturnValueOnce(new Promise<void>(resolve => { finishSave = resolve; }));
  mocks.streamChat.mockResolvedValueOnce("Done.");
  const first = await openCafe();
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Already sent." } });
  fireEvent.click(button("发送"));
  await screen.findByText("Done.");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "My next line." } });
  first.unmount();
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledOnce());
  const next = practicePage();
  expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
  await act(async () => finishSave());
  fireEvent.click(await screen.findByRole("button", { name: "继续练习" }));
  expect(await screen.findByRole("textbox")).toHaveValue("My next line.");
  expect(screen.queryByText("Already sent.")).not.toBeInTheDocument();
  next.unmount();
  const writes = mocks.postSession.mock.calls.map(([body]) => body);
  expect(writes.map(body => body.overall)).toEqual([null, 80]);
  expect(writes[1].client_session_id).toBe(writes[0].client_session_id);
  expect(writes[1].messages).toEqual(writes[0].messages);
  expect(JSON.stringify(writes)).not.toContain("My next line.");
});

it("retries a lost background save with the same transcript and ID before starting fresh", async () => {
  // Both the guest checkpoint and subsequent score lose their response.
  mocks.postSession.mockRejectedValueOnce(new Error("response lost")).mockRejectedValueOnce(new Error("offline"));
  mocks.streamChat.mockResolvedValueOnce("Coffee is ready.");
  const first = await openCafe();
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "One coffee." } });
  fireEvent.click(button("发送"));
  await screen.findByText("Coffee is ready.");
  first.unmount();
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledTimes(2));
  const second = practicePage();
  expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
  const retry = await screen.findByRole("button", { name: "重试保存" });
  act(() => { retry.click(); retry.click(); });
  expect(await screen.findByText("Hello")).toBeVisible();
  expect(screen.queryByText("One coffee.")).not.toBeInTheDocument();
  expect(mocks.postSession.mock.calls.map(([body]) => body.overall)).toEqual([null, 80, null, 80]);
  expect(mocks.postSession.mock.calls[2]).toEqual(mocks.postSession.mock.calls[0]);
  expect(mocks.postSession.mock.calls[3]).toEqual(mocks.postSession.mock.calls[1]);
  expect(new Set(mocks.postSession.mock.calls.map(([body]) => body.client_session_id)).size).toBe(1);
  expect(mocks.postFeedback).toHaveBeenCalledTimes(2);
  second.unmount();
  expect(Object.keys(localStorage).some(key => key.startsWith("spoken-conversation-v1:"))).toBe(false);
});

it("recovers a failed background submission alongside a parallel editable draft", async () => {
  setToken("header." + btoa(JSON.stringify({ sub: "42", ver: "parallel" })) + ".signature");
  mocks.postSession.mockRejectedValueOnce(new Error("offline"));
  mocks.streamChat.mockResolvedValueOnce("On its way.");
  const first = await openCafe();
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A cappuccino." } });
  fireEvent.click(button("发送"));
  await screen.findByText("On its way.");
  first.unmount();
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledOnce());
  saveConversationDraft(conversationScope("cafe", null), {
    practiceId: "parallel", input: "New draft", inputMode: "text", messages: [], marked: [],
  });
  practicePage();
  fireEvent.click(button("重试保存"));
  await screen.findByRole("button", { name: "继续练习" });
  expect(mocks.postSession.mock.calls[1]).toEqual(mocks.postSession.mock.calls[0]);
  fireEvent.click(button("继续练习"));
  expect(screen.getByRole("textbox")).toHaveValue("New draft");
});

it("keeps a confirmed hands-free reply after resuming an unanswered turn and getting a later mic error", async () => {
  saveConversationDraft(conversationScope("cafe", null), {
    practiceId: "interrupted", input: "", inputMode: "voice", marked: [],
    messages: [{ role: "user", content: "A tea." }],
  });
  mocks.createSpeechQueue.mockReturnValueOnce({ started: Promise.resolve(), feed: vi.fn(), end: async () => {}, stop: vi.fn() });
  mocks.streamChat.mockResolvedValueOnce("With pleasure.");
  practicePage();
  fireEvent.click(button("继续练习"));
  expect(button("重试回复")).toBeEnabled();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  const call = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  await act(async () => { await call.reply("With milk.", new ArrayBuffer(2), vi.fn(), new AbortController().signal); });
  act(() => call.onError("No speech detected"));
  fireEvent.click(button("结束通话"));
  expect(screen.getByText("With pleasure.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "重试回复" })).not.toBeInTheDocument();
});

it("restores input controls if startup fails while the microphone is reconnecting", async () => {
  mocks.startVoiceCall.mockImplementationOnce(async (call: CallCallbacks) => {
    call.onPhase("reconnecting");
    throw new Error("first microphone lost during startup");
  });
  await openCafe();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  expect(screen.queryByText(/正在重连/)).not.toBeInTheDocument();
  expect(button("开始语音对话")).toBeEnabled();
  expect(button("文字练习")).toBeEnabled();
});

it("clears a transient microphone reconnect notice when listening resumes but preserves a failed turn", async () => {
  await openCafe();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  const call = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  act(() => call.onPhase("reconnecting"));
  expect(screen.getByText(/正在重连/)).toBeInTheDocument();
  act(() => call.onPhase("listening"));
  expect(screen.queryByText(/正在重连/)).not.toBeInTheDocument();
  act(() => { call.onError("这句没有识别出文字，请再说一次。"); call.onPhase("listening"); });
  expect(screen.getByText(/这句没有识别出文字/)).toBeInTheDocument();
  act(() => call.onError("麦克风重连失败，请切回打字，或重新开始通话。", "ended"));
  expect(button("开始语音对话")).toBeEnabled();
  expect(button("文字练习")).toBeEnabled();
  expect(screen.getByText(/麦克风重连失败/)).toBeVisible();
});

it("offers only complete turns after pausing during an interrupted reply", async () => {
  mocks.streamChat.mockImplementationOnce(async (_id, _messages, onText) => {
    onText("unfinished fragment");
    return new Promise(() => {});
  });
  const first = practicePage();
  await screen.findByText("Hello");
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A tea." } });
  fireEvent.click(button("发送"));
  await screen.findByText("unfinished fragment");
  fireEvent.click(button("暂停练习"));
  await screen.findByText("Scenes");
  first.unmount();
  practicePage();
  fireEvent.click(button("继续练习"));
  expect(await screen.findByText("A tea.")).toBeVisible();
  expect(screen.queryByText("unfinished fragment")).not.toBeInTheDocument();
  expect(button("重试回复")).toBeEnabled();
  expect(mocks.streamChat).toHaveBeenCalledOnce();
});

it("keeps a resumed conversation editable through Strict Mode's effect replay until an actual exit", async () => {
  const scope = conversationScope("cafe", null);
  saveConversationDraft(scope, {
    practiceId: "strict-resume", input: "", inputMode: "text", marked: [],
    messages: [{ role: "user", content: "One espresso." }, { role: "assistant", content: "For here?" }],
  });
  const view = render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }} initialEntries={["/practice/cafe"]}>
    <Routes><Route path="/practice/:scenarioId" element={<Conversation />} /></Routes>
  </MemoryRouter>, { reactStrictMode: true });
  fireEvent.click(button("继续练习"));
  expect(await screen.findByText("For here?")).toBeVisible();
  expect(mocks.postFeedback).not.toHaveBeenCalled();
  expect(mocks.postSession).not.toHaveBeenCalled();
  expect(readConversationDraft(scope, "strict-resume")?.submitted).toBeUndefined();
  view.unmount();
  expect(mocks.postFeedback).toHaveBeenCalledOnce();
  expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({ client_session_id: "strict-resume" }));
});

it("isolates unsent drafts by account version and full custom scene, and forgets discarded text", async () => {
  const scene = { title: "Cafe", title_zh: "咖啡馆", partner_role: "Barista", opening_line: "Hello", goal: "Coffee", persona: "Barista" };
  const token = (ver: string) => "header." + btoa(JSON.stringify({ sub: "123", ver })) + ".signature";
  setToken(token("one"));
  useCustomScene.getState().setScene(scene);
  const first = practicePage("/practice/custom");
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "My private note" } });
  first.unmount();
  setToken(token("two"));
  useCustomScene.getState().setScene(scene);
  const other = practicePage("/practice/custom");
  expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
  other.unmount();
  setToken(token("one"));
  useCustomScene.getState().setScene({ ...scene, persona: "Chef" });
  const changed = practicePage("/practice/custom");
  expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
  changed.unmount();
  useCustomScene.getState().setScene(scene);
  const original = practicePage("/practice/custom");
  fireEvent.click(button("放弃本次"));
  expect(await screen.findByText("Hello")).toBeVisible();
  original.unmount();
  expect(JSON.stringify(localStorage)).not.toContain("My private note");
  expect(mocks.postSession).not.toHaveBeenCalled();
});

it("keeps a ready local recording entirely off cloud ASR even if preferences change mid-utterance", async () => {
  useVoice.setState({ engine: "local" });
  moonshine.mockResolvedValueOnce("Local coffee.");
  const clip = new ArrayBuffer(1280);
  mocks.startRecording.mockResolvedValueOnce({ stop: async () => clip });
  mocks.streamChat.mockResolvedValue("Coming up.");
  await openCafe();
  await act(async () => { fireEvent.click(button("开始录音")); });
  act(() => {
    mocks.startRecording.mock.calls[0][0](clip);
    useVoice.setState({ engine: "browser" });
  });
  fireEvent.click(button("结束录音"));
  expect(await screen.findByText("Local coffee.")).toBeVisible();
  expect(moonshine).toHaveBeenCalledExactlyOnceWith(clip);
  expect(mocks.openAsrStream).not.toHaveBeenCalled();
  expect(mocks.postAsr).not.toHaveBeenCalled();
  const key = Object.keys(localStorage).find(key => key.startsWith("spoken-conversation-v1:"))!;
  expect(localStorage.getItem(key)).toContain("Local coffee.");
  expect(localStorage.getItem(key)).not.toMatch(/pcm|spokenText|interactionId|ArrayBuffer/);
});

it("uses the complete local clip once on worker failure without opening a provider stream", async () => {
  useVoice.setState({ engine: "local" });
  moonshine.mockRejectedValueOnce(new Error("worker crashed"));
  const clip = new ArrayBuffer(2560);
  mocks.startRecording.mockResolvedValueOnce({ stop: async () => clip });
  mocks.postAsr.mockResolvedValueOnce("Recovered coffee.");
  mocks.streamChat.mockResolvedValue("Coming up.");
  await openCafe();
  await act(async () => { fireEvent.click(button("开始录音")); });
  expect(mocks.postAsr).not.toHaveBeenCalled();
  fireEvent.click(button("结束录音"));
  expect(await screen.findByText("Recovered coffee.")).toBeVisible();
  expect(mocks.openAsrStream).not.toHaveBeenCalled();
  expect(mocks.postAsr).toHaveBeenCalledOnce();
  expect(mocks.postAsr.mock.calls[0][0]).toBe(clip);
});

it("forwards the real recorder's 80 ms tail before finalizing the original cloud route", async () => {
  const { startRecording } = await vi.importActual<typeof import("../lib/recorder")>("../lib/recorder");
  mocks.startRecording.mockImplementationOnce(startRecording);
  const stop = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
  const node = { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null as ((event: unknown) => void) | null };
  vi.stubGlobal("AudioContext", class {
    sampleRate = 16000;
    async resume() {}
    async close() {}
    createGain() { return { ...node, gain: { value: 1 } }; }
    createMediaStreamSource() { return node; }
    createScriptProcessor() { return node; }
  });
  const emit = (samples: number) => node.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(samples) } });
  const stream = { send: vi.fn(), finishUtterance: vi.fn().mockResolvedValue("Full clip."), close: vi.fn() };
  mocks.openAsrStream.mockResolvedValueOnce(stream);
  mocks.streamChat.mockResolvedValue("Coming up.");
  await openCafe();
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(button("开始录音")); });
  emit(16000);
  act(() => useVoice.setState({ engine: "local" }));
  fireEvent.click(button("结束录音"));
  emit(1280);
  expect(stream.finishUtterance).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(80));
  expect(stream.send.mock.calls.map(([pcm]) => pcm.byteLength)).toEqual([32000, 2560]);
  expect(stream.finishUtterance).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();
  expect(moonshine).not.toHaveBeenCalled();
  expect(mocks.postAsr).not.toHaveBeenCalled();
});

it.each(["voice", "text"])("locks %s controls during microphone permission and releases a late grant", async mode => {
  let grant!: (value: { stop: () => Promise<ArrayBuffer> }) => void;
  const pending = new Promise<{ stop: () => Promise<ArrayBuffer> }>(resolve => { grant = resolve; });
  mocks.startRecording.mockReturnValue(pending);
  const view = await openCafe();
  if (mode === "text") {
    fireEvent.click(button("文字练习"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Wait for me" } });
  }
  const mic = button("开始录音");
  act(() => { mic.click(); mic.click(); });
  expect(mocks.startRecording).toHaveBeenCalledOnce();
  expect(mic).toBeDisabled();
  expect(button(mode === "voice" ? "开始语音对话" : "发送")).toBeDisabled();
  if (mode === "text") fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter" });
  const signal = mocks.startRecording.mock.calls[0][1] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  const stop = vi.fn().mockResolvedValue(new ArrayBuffer(1280));
  await act(async () => grant({ stop }));
  expect(stop).toHaveBeenCalledOnce();
  expect(mocks.streamChat).not.toHaveBeenCalled();
  expect(mocks.postAsr).not.toHaveBeenCalled();
});

it("lets the learner cancel a permission prompt and prevents a late grant from stopping the next capture", async () => {
  let grant!: (recording: { stop: () => Promise<ArrayBuffer> }) => void;
  const lateStop = vi.fn().mockResolvedValue(new ArrayBuffer(16));
  const currentStop = vi.fn().mockResolvedValue(new ArrayBuffer(16));
  mocks.startRecording.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }))
    .mockResolvedValueOnce({ stop: currentStop });
  await openCafe();
  fireEvent.click(button("开始录音"));
  expect(mocks.openAsrStream).not.toHaveBeenCalled();
  fireEvent.click(button("取消连接"));
  expect(mocks.startRecording.mock.calls[0][1].aborted).toBe(true);
  await act(async () => { fireEvent.click(button("开始录音")); });
  await act(async () => grant({ stop: lateStop }));
  expect(lateStop).toHaveBeenCalledOnce();
  expect(currentStop).not.toHaveBeenCalled();
  expect(button("结束录音")).toBeEnabled();
  expect(mocks.openAsrStream).toHaveBeenCalledOnce();
  expect(mocks.startRecording.mock.calls[1][1].aborted).toBe(false);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("ignores a queued 180 second deadline after the next recording has started", async () => {
  mocks.startRecording.mockResolvedValue({ stop: async () => new ArrayBuffer(1280) });
  mocks.postAsr.mockResolvedValueOnce("");
  await openCafe();
  const timer = vi.spyOn(globalThis, "setTimeout");
  await act(async () => { fireEvent.click(button("开始录音")); });
  const oldDeadline = timer.mock.calls.find(([, delay]) => delay === MAX_RECORDING_MS)?.[0] as () => void;
  timer.mockRestore();
  await act(async () => { fireEvent.click(button("结束录音")); });
  await act(async () => { fireEvent.click(button("开始录音")); });
  act(() => oldDeadline());
  expect(button("结束录音")).toBeEnabled();
  expect(screen.queryByText(/180秒/)).not.toBeInTheDocument();
});

it("leaves composing Enter alone, keeps an oversized draft out of history and accepts 2000 Unicode code points", async () => {
  mocks.streamChat.mockResolvedValue("Just right.");
  const view = await openCafe();
  fireEvent.click(button("文字练习"));
  const input = screen.getByRole("textbox");
  const valid = "😀".repeat(2000);
  fireEvent.change(input, { target: { value: "still composing" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  expect(mocks.streamChat).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: valid + "x" } });
  fireEvent.click(button("发送"));
  expect(screen.getByRole("alert")).toHaveTextContent("2000");
  expect(input).toHaveValue(valid + "x");
  expect(mocks.streamChat).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "看小结" })).not.toBeInTheDocument();
  fireEvent.change(input, { target: { value: valid } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Just right.");
  view.unmount();
  const messages = [{ role: "assistant", content: "Hello" }, { role: "user", content: valid }, { role: "assistant", content: "Just right." }];
  expect(mocks.postFeedback.mock.calls[0][1]).toEqual(messages);
  await waitFor(() => expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({ messages })));
});

it("keeps the complete mixed draft when its separator pushes it over the message limit", async () => {
  mocks.startRecording.mockResolvedValueOnce({ stop: async () => new ArrayBuffer(1280) });
  mocks.postAsr.mockResolvedValueOnce("latte");
  await openCafe();
  fireEvent.click(button("文字练习"));
  const prefix = "x".repeat(1995);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: prefix } });
  await act(async () => { fireEvent.click(button("开始录音")); });
  await act(async () => { fireEvent.click(button("结束录音")); });
  expect(screen.getByRole("textbox")).toHaveValue(prefix + " latte");
  expect(screen.getByRole("alert")).toHaveTextContent("2000");
  expect(mocks.streamChat).not.toHaveBeenCalled();
});

it("hands an oversized hands-free transcript back to the learner to edit", async () => {
  await openCafe();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  const callbacks = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  const draft = "x".repeat(2001);
  await act(async () => { await callbacks.reply(draft, new ArrayBuffer(2), vi.fn(), new AbortController().signal); });
  expect(screen.getByRole("textbox")).toHaveValue(draft);
  expect(screen.getByRole("alert")).toHaveTextContent("2000");
  expect(mocks.streamChat).not.toHaveBeenCalled();
  expect(mocks.createSpeechQueue).not.toHaveBeenCalled();
});

it.each([422, 429])("shows actionable feedback for HTTP %i without replaying the turn", async status => {
  mocks.streamChat.mockRejectedValueOnce(Object.assign(new Error("private server detail"), { status }));
  await openCafe();
  fireEvent.click(button("文字练习"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "One latte." } });
  await act(async () => { fireEvent.click(button("发送")); });
  expect(mocks.postChat).toHaveBeenCalledOnce(); // Scripted opener only
  expect(screen.getByRole("alert")).toHaveTextContent(status === 429 ? /稍后/ : /修改/);
  expect(screen.getByRole("textbox")).toHaveValue("One latte.");
  expect(screen.queryByRole("button", { name: "重试回复" })).not.toBeInTheDocument();
});

it("restores a rejected request alongside any new text typed while it was pending", async () => {
  let reject!: () => void;
  mocks.streamChat.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = () => fail({ status: 422 }); }));
  const view = await openCafe();
  fireEvent.click(button("文字练习"));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "One latte." } });
  fireEvent.click(button("发送"));
  fireEvent.change(input, { target: { value: "And cake." } });
  await act(async () => reject());
  expect(input).toHaveValue("One latte. And cake.");
  view.unmount();
  expect(mocks.postFeedback).not.toHaveBeenCalled();
});

it("drops corrections for a rejected turn before the next message reuses that index", async () => {
  mocks.showCorrectionCards = true;
  let reject!: () => void;
  mocks.streamChat.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = () => fail({ status: 422 }); }))
    .mockResolvedValueOnce("Tea coming up.");
  mocks.postTurnCorrection.mockResolvedValueOnce({
    original: "I want latte.", natural: false, suggestion: "I want a latte.",
    issues: [{ kind: "grammar", category: "articles", original: "latte", replacement: "a latte", note: "加冠词。" }],
    explanation: "单数可数名词前加 a。",
  });
  practicePage();
  await screen.findByText("Hello");
  fireEvent.click(button("文字练习"));
  const input = screen.getByRole("textbox", { name: "英文回复" });
  fireEvent.change(input, { target: { value: "I want latte." } });
  fireEvent.click(button("发送"));
  fireEvent.click(button("即时纠错"));
  const mark = await screen.findByRole("button", { name: "标记复练" });
  fireEvent.click(mark);
  expect(mark).toHaveAttribute("aria-pressed", "true");
  await act(async () => reject());
  const key = Object.keys(localStorage).find(key => key.startsWith("spoken-conversation-v1:"))!;
  expect(JSON.parse(localStorage.getItem(key)!).marked).toEqual([]);
  fireEvent.change(input, { target: { value: "Tea please." } });
  fireEvent.click(button("发送"));
  await screen.findByText("Tea coming up.");
  fireEvent.click(button("看小结"));
  await screen.findByText("Report");
  expect(useSession.getState().markedCorrections).toEqual([]);
});

it("also avoids a duplicate request when a hands-free reply is rate limited", async () => {
  mocks.createSpeechQueue.mockReturnValue({ started: new Promise(() => {}), stop: vi.fn(), end: vi.fn() });
  mocks.streamChat.mockRejectedValueOnce(Object.assign(new Error("private server detail"), { status: 429 }));
  await openCafe();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  const callbacks = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  await act(async () => { await callbacks.reply("One latte.", new ArrayBuffer(2), vi.fn(), new AbortController().signal); });
  expect(mocks.postChat).toHaveBeenCalledOnce();
  expect(screen.getByRole("alert")).toHaveTextContent(/稍后/);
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

it.each(["interrupt", "abort"])("ignores late voice deltas and completion when %s arrives first", async first => {
  const queue = { started: new Promise<void>(() => {}), feed: vi.fn(), end: vi.fn(), stop: vi.fn() };
  mocks.createSpeechQueue.mockReturnValueOnce(queue);
  let delta!: (text: string) => void;
  let complete!: (text: string) => void;
  mocks.streamChat.mockImplementationOnce((_id, _history, onText) => {
    delta = onText;
    return new Promise<string>(resolve => { complete = resolve; });
  });
  const view = await openCafe();
  await act(async () => { fireEvent.click(button("开始语音对话")); });
  const call = mocks.startVoiceCall.mock.calls[0][0] as CallCallbacks;
  const controller = new AbortController();
  let pending!: ReturnType<CallCallbacks["reply"]>;
  act(() => {
    pending = call.reply("One tea.", new ArrayBuffer(2), vi.fn(), controller.signal);
    delta("Partial");
  });
  expect(screen.getByText("Partial")).toBeVisible();
  act(() => {
    if (first === "abort") controller.abort();
    else call.interrupt?.();
    call.onPhase("reconnecting");
    delta("Stale partial");
  });
  expect(screen.getByRole("main")).not.toHaveTextContent(/partial/i);
  await act(async () => {
    complete("Stale final.");
    await expect(pending).resolves.toBe("cancelled");
  });
  act(() => {
    if (first === "abort") call.interrupt?.();
    else controller.abort();
  });
  expect(queue.end).not.toHaveBeenCalled();
  expect(queue.stop).toHaveBeenCalledOnce();
  view.unmount();
  expect(mocks.postFeedback.mock.calls[0][1]).toEqual([
    { role: "assistant", content: "Hello" }, { role: "user", content: "One tea." },
  ]);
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

it.each(["summary", "pausing then leaving", "leaving", "changing owner", "retrying a failed background save", "discarding in another tab"] as const)(
  "only keeps a confirmed natural-sentence favorite when %s", async (exit) => {
  const sentence = "I really liked the talk on sales theory in the media.";
  useSession.getState().clear();
  const { setToken } = await import("../lib/authToken");
  setToken(`header.${btoa(JSON.stringify({ sub: "88", ver: exit }))}.signature`);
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
  if (exit === "pausing then leaving") {
    const scope = conversationScope("cafe", null);
    const practiceId = readConversationDraft(scope)!.practiceId;
    await user.click(button("暂停练习"));
    view.unmount();
    practicePage();
    expect(screen.queryByRole("button", { name: "继续练习" })).not.toBeInTheDocument();
    await act(async () => collect());
    await user.click(await screen.findByRole("button", { name: "继续练习" }));
    fireEvent.change(await screen.findByRole("textbox"), { target: { value: "My next line." } });
    await user.click(button("暂停练习"));
    await screen.findByText("Scenes");
    expect(mocks.postFeedback).not.toHaveBeenCalled();
    expect(mocks.postSession).not.toHaveBeenCalled();
    const draft = readConversationDraft(scope, practiceId);
    expect(draft?.submitted).toBeUndefined();
    expect(draft?.input).toBe("My next line.");
    expect(draft?.marked).toEqual([favorite]);
    return;
  }
  if (exit !== "summary") {
    mocks.postFeedback.mockRejectedValueOnce(new Error("unable to grade now"));
    view.unmount();
    expect(mocks.postSession).not.toHaveBeenCalled();
    const scope = conversationScope("cafe", null);
    const receipt = readConversationDraft(scope)!;
    expect(receipt).toMatchObject({ submitted: "background", marked: [] });
    if (exit === "retrying a failed background save") mocks.postSession.mockRejectedValueOnce(new Error("offline"));
    if (exit === "discarding in another tab") clearConversationDraft(scope, receipt.practiceId);
    if (exit === "changing owner") setToken("favorite-test-other-owner");
    await act(async () => collect());
    if (exit === "retrying a failed background save") {
      expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({
        client_session_id: receipt.practiceId, corrections: [favorite],
      }));
      expect(readConversationDraft(scope, receipt.practiceId)?.marked).toEqual([favorite]);
      mocks.postFeedback.mockRejectedValueOnce(new Error("still unable to grade"));
      practicePage();
      await user.click(await screen.findByRole("button", { name: "重试保存" }));
      await screen.findByText("Hello");
      expect(mocks.postSession.mock.calls[1]).toEqual(mocks.postSession.mock.calls[0]);
      expect(readConversationDraft(scope, receipt.practiceId)).toBeNull();
    } else if (exit === "leaving") {
      await waitFor(() => expect(mocks.postSession).toHaveBeenCalledOnce());
      expect(mocks.postSession).toHaveBeenCalledWith(expect.objectContaining({ overall: null, corrections: [favorite] }));
    } else {
      expect(mocks.postSession).not.toHaveBeenCalled();
      if (exit === "discarding in another tab") expect(readConversationDraft(scope, receipt.practiceId)).toBeNull();
      else expect(readConversationDraft(scope, receipt.practiceId)?.marked).toEqual([]);
    }
    return;
  }
  mocks.startRecording.mockResolvedValueOnce({ stop: vi.fn().mockResolvedValue(new ArrayBuffer(16)) });
  await user.click(button("开始录音"));
  const recordingSignal = mocks.startRecording.mock.calls[0][1] as AbortSignal;
  expect(recordingSignal.aborted).toBe(false);
  await user.click(screen.getByRole("button", { name: "看小结" }));
  expect(recordingSignal.aborted).toBe(true);
  expect(button("开始录音")).toBeDisabled();
  expect(button("语音练习")).toBeDisabled();
  expect(screen.getByRole("textbox", { name: "英文回复" })).toBeDisabled();
  expect(screen.queryByRole("heading", { name: "练习小结" })).not.toBeInTheDocument();
  await act(async () => collect());
  expect(await screen.findByRole("heading", { name: "练习小结" })).toBeVisible();
  expect(useSession.getState().markedCorrections).toEqual([favorite]);
});

it("retains both favorites when leaving a paused draft between confirmations without grading it", async () => {
  const scope = conversationScope("cafe", null);
  saveConversationDraft(scope, {
    practiceId: "pause-two", input: "", inputMode: "text", marked: [],
    messages: [
      { role: "assistant", content: "Hi!" }, { role: "user", content: "One coffee." },
      { role: "assistant", content: "Anything else?" }, { role: "user", content: "A cookie, please." },
      { role: "assistant", content: "Sure." },
    ],
  });
  mocks.showCorrectionCards = true;
  const view = practicePage();
  fireEvent.click(button("继续练习"));
  const confirm: (() => void)[] = [];
  for (const text of ["One coffee.", "A cookie, please."]) {
    mocks.postTurnCorrection.mockResolvedValueOnce({ original: text, suggestion: text, natural: true, issues: [] });
    mocks.postWord.mockReturnValueOnce(new Promise(resolve => {
      const id = 20 + confirm.length;
      confirm.push(() => resolve({ id, text, example: text, meaning: "", kind: "sentence", scenario_id: "cafe",
        mastered: false, created_at: "2026-11-25T08:00:00" }));
    }));
    fireEvent.click(screen.getAllByRole("button", { name: "即时纠错" })[0]);
    fireEvent.click(await screen.findByRole("button", { name: "收藏推荐表达" }));
  }
  fireEvent.click(button("暂停练习"));
  await act(async () => confirm[0]());
  view.unmount();
  await act(async () => confirm[1]());
  const draft = readConversationDraft(scope, "pause-two");
  expect(draft?.marked).toMatchObject([
    { turn_index: 1, suggestion: "One coffee.", self_marked: true },
    { turn_index: 3, suggestion: "A cookie, please.", self_marked: true },
  ]);
  expect(draft?.submitted).toBeUndefined();
  expect(mocks.postFeedback).not.toHaveBeenCalled();
  expect(mocks.postSession).not.toHaveBeenCalled();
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
it("respects an unmute before the pending reply completes", async () => {
  const { user, complete } = await pendingTypedReply();
  await user.click(button("关闭朗读"));
  await user.click(button("开启朗读"));
  expect(mocks.speakText).not.toHaveBeenCalled();
  complete("Now audible.");
  await screen.findByText("Now audible.");
  expect(mocks.speakText.mock.calls.map(([text]) => text)).toEqual(["Now audible."]);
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

