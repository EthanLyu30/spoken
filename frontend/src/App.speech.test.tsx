import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("./components/SiteVisitTracker",()=>({SiteVisitTracker:()=>null}));
vi.mock("./components/AppHeader",()=>({AppHeader:()=>null}));
vi.mock("./components/Onboarding",()=>({Onboarding:()=>null}));
vi.mock("./lib/api",async actual=>({...await actual<object>(),postDictionaryLookup:vi.fn(async(query:string)=>({query,meaning:"解释",example:"An example.",example_zh:"例子"}))}));
const local = vi.hoisted(() => ({
  loadKokoro: vi.fn(async () => {}),
  synthesize: vi.fn(async () => ({ audio: new Float32Array([0]), sampleRate: 24_000 })),
}));
vi.mock("./lib/localSpeech/kokoro", () => ({ synthesizeWithKokoro: local.synthesize }));
vi.mock("./lib/localSpeech/runtime",async()=>{
  const { createLocalSpeechCoordinator } = await import("./lib/localSpeech/coordinator");
  const localSpeechCoordinator = createLocalSpeechCoordinator({
    capability: { eligible: true }, loadKokoro: local.loadKokoro, loadMoonshine: async () => {},
  });
  return { isLocalSpeechModelReady: (model: "kokoro") => localSpeechCoordinator.getState(model) === "ready", localSpeechCoordinator };
});
import App from "./App";
import { clearToken } from "./lib/authToken";
import { stopSpeaking } from "./lib/speech";
import { clearDictionarySessionCache } from "./lib/dictionary";
import { bootstrapLocalSpeechModels } from "./lib/localSpeech/bootstrap";
import { useAuth } from "./store/auth";
import { useWords } from "./store/words";
import { useVoice } from "./store/voice";
import { useSpeechPlayback } from "./store/speechPlayback";
class Utterance {
  onstart:(()=>void)|null=null;onend:(()=>void)|null=null;onerror:((event:{error:string})=>void)|null=null;
  constructor(public text:string){}
}
const utterances:Utterance[]=[];
let voices:SpeechSynthesisVoice[]=[];
let fetcher:ReturnType<typeof vi.fn>;
beforeEach(()=>{
  clearToken();useAuth.setState({user:null,resolving:false,resolutionError:false});
  useWords.setState({words:[],fetchedOnce:true});useVoice.setState({engine:"browser",browserVoiceURI:null});
  useSpeechPlayback.setState({playback:null});clearDictionarySessionCache();utterances.length=0;voices=[];
  vi.stubGlobal("SpeechSynthesisUtterance",Utterance);
  vi.stubGlobal("speechSynthesis",{getVoices:()=>voices,addEventListener:vi.fn(),removeEventListener:vi.fn(),cancel:vi.fn(),speak:(u:Utterance)=>utterances.push(u)});
  fetcher=vi.fn(async()=>new Response(null,{status:202}));vi.stubGlobal("fetch",fetcher);
});
afterEach(()=>{stopSpeaking();vi.unstubAllGlobals();useSpeechPlayback.setState({playback:null});});
async function openDaily(){
  render(<MemoryRouter initialEntries={["/daily"]} future={{v7_startTransition:true,v7_relativeSplatPath:true}}><App/></MemoryRouter>);
  await screen.findByRole("heading",{name:"今天，带走五句好表达。"},{timeout:3000});
}
function expectNoCloudTts(){expect(fetcher.mock.calls.map(([url])=>String(url)).some(url=>url.includes("/api/tts"))).toBe(false);}
it("recovers an unsupported browser with explicit local opt-in and replay on the same page", async () => {
  const audio = {
    onplaying: null as (() => void) | null,
    onended: null as (() => void) | null,
    play: vi.fn(async () => {}), pause: vi.fn(),
  };
  vi.stubGlobal("Audio", function () { return audio; });
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:local-recovery";
    static revokeObjectURL = vi.fn();
  });
  vi.stubGlobal("speechSynthesis", undefined);
  await openDaily();
  bootstrapLocalSpeechModels();
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getAllByRole("button", { name: "朗读" })[0]);
    await act(() => vi.advanceTimersByTimeAsync(0));
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("当前浏览器不支持系统朗读");
    expect(alert).not.toHaveTextContent("添加英语音色");
    expect(useSpeechPlayback.getState().playback).toMatchObject({ phase: "error", fallbackReason: "browser-unsupported" });
    expect(useVoice.getState().engine).toBe("browser");
    expect(local.loadKokoro).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body ?? "null")))).toContainEqual(expect.objectContaining({
      operation: "speech.complete", outcome: "error", playback_started: false, voice_availability: "unsupported",
    }));

    fireEvent.click(within(alert).getByRole("button", { name: "使用本地 AI 语音" }));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(useVoice.getState().engine).toBe("local");
    expect(local.loadKokoro).toHaveBeenCalledOnce();
    expect(within(alert).getByText("本机朗读").parentElement).toHaveTextContent("已就绪");
    expect(screen.getByRole("heading", { name: "今天，带走五句好表达。" })).toBeVisible();
    expect(local.synthesize).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole("button", { name: "朗读" })[0]);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(local.synthesize).toHaveBeenCalledOnce();
    expect(audio.play).toHaveBeenCalledOnce();
    await act(async () => {
      audio.onplaying?.();
      audio.onended?.();
    });
    expect(useSpeechPlayback.getState().playback).toMatchObject({ phase: "completed", effectiveEngine: "local" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expectNoCloudTts();
  } finally { vi.useRealTimers(); }
}, 15000);
it("surfaces missing English voices from Daily, dismisses the error, and shows a fresh attempt again",async()=>{
  await openDaily();
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getAllByRole("button",{name:"朗读"})[0]);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(useSpeechPlayback.getState().playback?.phase).toBe("error");
    expect(screen.getByRole("alert")).toHaveTextContent("浏览器尚未提供英语音色");
    fireEvent.click(screen.getByRole("button",{name:"关闭朗读错误提示"}));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button",{name:"朗读"})[0]);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("alert")).toHaveTextContent("浏览器尚未提供英语音色");
    expectNoCloudTts();
  } finally { vi.useRealTimers(); }
}, 15000);
it("surfaces a real native startup failure from the dictionary overlay without closing it",async()=>{
  voices=[{name:"English",voiceURI:"en",lang:"en-US"} as SpeechSynthesisVoice];
  await openDaily();fireEvent.click(screen.getAllByRole("button",{name:/^查询 /})[0]);
  const dialog=await screen.findByRole("dialog");
  fireEvent.click(await within(dialog).findByRole("button",{name:"朗读"}));
  await waitFor(()=>expect(utterances).toHaveLength(1));
  act(()=>utterances[0].onerror?.({error:"synthesis-unavailable"}));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("朗读启动失败");
  expect(alert).toHaveTextContent("重试");
  expect(alert).toHaveTextContent("更换英语音色");
  expect(alert).not.toHaveTextContent("浏览器尚未提供英语音色");
  expect(dialog).toBeVisible();expectNoCloudTts();
});
it("places the shared error inside an open native modal and removes it on successful playback",async()=>{
  voices=[{name:"English",voiceURI:"en",lang:"en-US"} as SpeechSynthesisVoice];
  await openDaily();const dialog=document.createElement("dialog");dialog.open=true;document.body.append(dialog);
  try {
    fireEvent.click(screen.getAllByRole("button",{name:"朗读"})[0]);await waitFor(()=>expect(utterances).toHaveLength(1));
    act(()=>utterances[0].onerror?.({error:"synthesis-unavailable"}));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("朗读启动失败");
    fireEvent.click(within(dialog).getByRole("button",{name:"关闭朗读错误提示"}));expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button",{name:"朗读"})[0]);await waitFor(()=>expect(utterances).toHaveLength(2));
    await act(async()=>{utterances[1].onstart?.();utterances[1].onend?.();});
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();expectNoCloudTts();
  } finally {dialog.remove();}
});

