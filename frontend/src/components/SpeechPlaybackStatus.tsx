import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useSpeechPlayback, type SpeechPlayback } from "../store/speechPlayback";
import { useVoice } from "../store/voice";
import { LocalSpeechStatus } from "./LocalSpeechStatus";

function PlaybackMessage({ playback }: { playback: SpeechPlayback }) {
  if (playback.phase === "error") {
    if (playback.fallbackReason === "browser-unsupported") {
      return <p>朗读暂时不可用，当前浏览器不支持系统朗读。可换用支持系统朗读的浏览器。</p>;
    }
    if (playback.fallbackReason === "browser-unavailable") {
      return <p>朗读暂时不可用，浏览器尚未提供英语音色。请在设备的语音设置中添加英语音色，或在个人页的「语音设置」中选择「本地 AI 语音」。</p>;
    }
    if (playback.fallbackReason === "browser-start-failed") {
      return <p>朗读启动失败。请检查标签页是否静音，再点击朗读重试。仍无声可在语音设置中更换英语音色。</p>;
    }
    return <p>朗读暂时不可用，可继续文字练习。</p>;
  }
  if (playback.fallbackReason === "browser-voice-unavailable") {
    const label = playback.fallbackOnline ? "备用在线英语音色" : "系统英语音色";
    if (playback.phase === "preparing") return <p>原音色暂时不可用，正在准备{label}…</p>;
    return <p>{playback.phase === "completed" ? `本次已使用${label}朗读。` : `原音色暂时不可用，正在使用${label}朗读…`}</p>;
  }
  if (playback.phase === "preparing") return <p>正在准备朗读…</p>;
  if (playback.phase === "speaking") return <p>正在朗读…</p>;
  return null;
}

function LocalSpeechRecovery() {
  const engine = useVoice(s => s.engine);
  const setEngine = useVoice(s => s.setEngine);
  return <div className="mt-3">
    {engine === "local" ? <>
      <p className="mb-2">本机朗读就绪后，请再次点击朗读。</p>
      <LocalSpeechStatus browserSpeechAvailable={false} />
    </> : <>
      <p className="mb-2 text-xs text-muted">选择本地 AI 语音后，首次使用需要下载朗读和识别模型。</p>
      <button type="button" onClick={() => setEngine("local")} className="rounded-full border border-border px-3 py-1 text-xs font-bold">使用本地 AI 语音</button>
    </>}
  </div>;
}

export function SpeechPlaybackStatus({suppressInlineErrors=false}:{suppressInlineErrors?:boolean}) {
  const playback = useSpeechPlayback(s => s.playback);
  if (!playback || playback.phase === "waiting" || (playback.phase === "completed" && playback.fallbackReason !== "browser-voice-unavailable") || playback.phase === "cancelled" || (suppressInlineErrors && playback.phase === "error")) return null;
  return <div role={playback.phase === "error" ? "alert" : "status"} className="mt-3 break-words text-xs leading-relaxed text-muted">
    <PlaybackMessage playback={playback}/>
  </div>;
}

/** One error alert for every reader; successful playback keeps its existing inline UI. */
export function SpeechPlaybackError() {
  const playback=useSpeechPlayback(s=>s.playback);
  const [dismissedId,setDismissedId]=useState<number|null>(null);
  const [host,setHost]=useState<HTMLElement>(document.body);
  const visible=playback?.phase === "error" && playback.id !== dismissedId;
  useEffect(()=>{
    if (!visible) return;
    // Native modal dialogs sit above ordinary z-index layers and make the rest
    // of the page inert. Keep the alert and dismiss control inside that layer.
    const refreshHost=()=>setHost([...document.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? document.body);
    refreshHost();
    const observer=new MutationObserver(refreshHost);
    observer.observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:["open"]});
    return ()=>observer.disconnect();
  },[visible]);
  if (!visible || !playback) return null;
  return createPortal(<section role="alert" className="fixed inset-x-4 top-4 z-[100] mx-auto max-h-[calc(100dvh-2rem)] max-w-lg overflow-auto rounded-2xl border border-coral bg-surface p-4 text-sm leading-relaxed text-ink shadow-pop">
    <PlaybackMessage playback={playback}/>
    {playback.fallbackReason === "browser-unsupported" && <LocalSpeechRecovery />}
    <button type="button" aria-label="关闭朗读错误提示" onClick={()=>setDismissedId(playback.id)} className="mt-2 rounded-full border border-border px-3 py-1 text-xs font-bold">关闭提示</button>
  </section>,host);
}
