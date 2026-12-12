import { useEffect, useRef, useState } from "react";
import { MAX_INTERVIEW_CHARS } from "../lib/apiContract";
import { continueEditable, draftWriter } from "../lib/practiceDraft";
import { isDeletedPractice } from "../lib/practiceRecordStatus";
import {
  getInterviewSet,
  savePractice,
  scoreInterview,
  type InterviewDeck,
  type InterviewSource,
  type InterviewScore,
} from "../lib/api";
import { startRecording } from "../lib/recorder";
import { startSpeechRecording, type SpeechRecording } from "../lib/speechRecording";
import { transcribeSpeech, type LiveTranscription } from "../lib/transcribe";
import { speakText, stopSpeaking } from "../lib/speech";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { createPracticeId } from "../lib/sessionSave";
import {
  clearInterviewDraft,
  readInterviewDraft,
  saveInterviewDraft,
  validInterviewDeck,
  type InterviewDraft,
} from "../lib/interviewDraft";

export type InterviewMode = InterviewDraft["mode"];
type Phase = "intro" | "loading" | "quiz" | "scoring" | "results" | "error";
type QPhase =
  | "ready"
  | "listening"
  | "starting"
  | "recording"
  | "transcribing"
  | "review";
interface State {
  owner: string;
  mode: InterviewMode;
  phase: Phase;
  qPhase: QPhase;
  deck: InterviewDeck | null;
  idx: number;
  answers: string[];
  draft: string;
  left: number;
  result: InterviewScore | null;
  error: string | null;
  canRetryRecognition: boolean;
  saveError: boolean;
  saving: boolean;
  saved: boolean;
  interrupted: InterviewDraft | null;
  memoryOnly: boolean;
}
const initial = (owner: string, interrupted: InterviewDraft | null = null): State => ({
  owner,
  mode: "practice",
  phase: "intro",
  qPhase: "ready",
  deck: null,
  idx: 0,
  answers: [],
  draft: "",
  left: 45,
  result: null,
  error: null,
  canRetryRecognition: false,
  saveError: false,
  saving: false,
  saved: false,
  interrupted,
  memoryOnly: false,
});

/** All asynchronous work belongs to a run and an identity, including mic grants. */
export function useInterviewSession(owner: string) {
  const generation = getAuthGeneration();
  const [state, setState] = useState<State>(() => initial(owner, readInterviewDraft(owner)));
  const stateRef = useRef(state);
  stateRef.current = state;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const version = useRef(0);
  const recorder = useRef<SpeechRecording | null>(null);
  const interval = useRef<ReturnType<typeof setInterval> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const clip = useRef<{ pcm: ArrayBuffer; mode: SpeechRecording["mode"] } | null>(null);
  const draftRef = useRef<InterviewDraft | null>(null);
  const savePending = useRef(false);
  const playbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const active = (run: number) =>
    generation === getAuthGeneration() && version.current === run && ownerRef.current === owner;
  const update = (patch: Partial<State>) =>
    setState((previous) =>
      previous.owner === owner ? { ...previous, ...patch } : previous,
    );
  function clearTimer() {
    if (interval.current) clearInterval(interval.current);
    interval.current = null;
  }
  function cleanup() {
    version.current++;
    clearTimer();
    controller.current?.abort();
    controller.current = null;
    if (playbackTimer.current) clearTimeout(playbackTimer.current);
    playbackTimer.current = null;
    stopSpeaking();
    const rec = recorder.current;
    recorder.current = null;
    rec?.live?.close();
    void rec?.stop().catch(() => undefined);
    locked.current = false;
    clip.current = null;
    savePending.current = false;
    draftRef.current = null;
  }
  useEffect(() => {
    setState(initial(owner, readInterviewDraft(owner)));
    const unsubscribe = subscribeAuthGeneration(() => {
      cleanup();
      setState(initial(owner));
    });
    return () => {
      unsubscribe();
      cleanup();
    };
    // Every resource is stored in a stable ref; a new identity gets a new run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner]);

  // Only checkpoint semantic changes. Audio, timers, permission state and
  // live captions never enter storage, even while a request is in flight.
  function checkpoint(deck: InterviewDeck, mode: InterviewMode, answers: string[],
                      review: string | null = null, result: InterviewScore | null = null) {
    const practiceId = draftRef.current?.practiceId ?? createPracticeId();
    const draft = { owner, practiceId, deck, mode, answers, review, result, writer: draftWriter };
    draftRef.current = draft;
    const memoryOnly = !saveInterviewDraft(draft);
    if (memoryOnly !== stateRef.current.memoryOnly) update({ memoryOnly });
    return draft;
  }

  function setDraft(text: string) {
    const current = stateRef.current;
    if (!active(version.current) || !current.deck || current.phase !== "quiz" || current.qPhase !== "review") return;
    checkpoint(current.deck, current.mode, current.answers, text);
    update({ draft: text });
  }

  async function enterQuestion(
    deck: InterviewDeck,
    idx: number,
    answers: string[],
    mode: InterviewMode,
    run: number,
  ) {
    if (!active(run)) return;
    locked.current = false;
    clip.current = null;
    checkpoint(deck, mode, answers);
    update({
      idx,
      answers,
      draft: "",
      left: 45,
      error: null,
      canRetryRecognition: false,
      qPhase: mode === "simulation" ? "listening" : "ready",
    });
    if (mode === "simulation") {
      const speech = speakText(deck.questions[idx]);
      const narrated = await Promise.race([
        speech.done.then(() => !speech.failed, () => false),
        new Promise<boolean>((resolve) => {
          playbackTimer.current = setTimeout(() => resolve(false), 20_000);
        }),
      ]);
      if (!active(run)) return;
      if (playbackTimer.current) clearTimeout(playbackTimer.current);
      playbackTimer.current = null;
      speech.stop();
      if (!narrated) {
        update({qPhase:"ready",error:"题目朗读未能完成，模拟已暂停。请阅读屏幕题目，准备好后点击“开始回答”继续；本题尚未计时。"});
        return;
      }
      await record(deck, idx, answers, mode, run);
    }
  }
  async function begin(
    mode: InterviewMode,
    setId?: string,
    source: InterviewSource = "inspire",
  ) {
    if (!active(version.current) || locked.current || stateRef.current.phase !== "intro" ||
        stateRef.current.interrupted) return;
    cleanup();
    const run = version.current;
    locked.current = true;
    controller.current = new AbortController();
    update({ mode, phase: "loading", error: null, answers: [], result: null });
    try {
      if (mode === "simulation") {
        const warmup = await startRecording(undefined, controller.current.signal);
        await warmup.stop();
        if (!active(run)) return;
      }
      const deck = await getInterviewSet(setId, controller.current.signal, source);
      if (!active(run)) return;
      if (!validInterviewDeck(deck)) throw new Error("Incomplete set");
      update({ deck, phase: "quiz" });
      await enterQuestion(deck, 0, [], mode, run);
    } catch {
      if (active(run)) {
        locked.current = false;
        update({
          phase: "intro",
          error: "暂时无法开始。请检查网络；模拟模式还需要允许麦克风权限。",
        });
      }
    }
  }
  async function record(
    deck: InterviewDeck,
    idx: number,
    answers: string[],
    mode: InterviewMode,
    run: number,
  ) {
    if (!active(run) || locked.current || !controller.current) return;
    locked.current = true;
    stopSpeaking();
    update({ qPhase: "starting", error: null, canRetryRecognition: false });
    clip.current = null;
    try {
      const rec = await startSpeechRecording(controller.current.signal);
      if (!active(run)) {
        rec.live?.close();
        await rec.stop();
        return;
      }
      recorder.current = rec;
      locked.current = false;
      update({ qPhase: "recording", left: 45 });
      const deadline = Date.now() + 45_000;
      clearTimer();
      interval.current = setInterval(() => {
        if (!active(run) || recorder.current !== rec) return;
        const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        update({ left });
        if (left === 0) void finish(deck, idx, answers, mode, run);
      }, 200);
    } catch {
      if (active(run)) {
        locked.current = false;
        update({
          qPhase: "ready",
          error: "无法使用麦克风。请允许权限后重新开始本题；本题尚未计分。",
        });
      }
    }
  }
  async function startAnswer() {
    const s = stateRef.current;
    if (
      !s.deck ||
      s.phase !== "quiz" ||
      !["ready", "review"].includes(s.qPhase)
    )
      return;
    await record(s.deck, s.idx, s.answers, s.mode, version.current);
  }
  async function finish(
    deck: InterviewDeck,
    idx: number,
    answers: string[],
    mode: InterviewMode,
    run: number,
  ) {
    if (!active(run) || locked.current || !recorder.current) return;
    locked.current = true;
    clearTimer();
    const rec = recorder.current;
    recorder.current = null;
    update({ qPhase: "transcribing" });
    try {
      const audio = await rec.stop();
      if (!active(run)) return;
      clip.current = { pcm: audio, mode: rec.mode };
      await recognize(deck, idx, answers, mode, run, rec.live);
    } catch {
      if (active(run)) {
        locked.current = false;
        update({ qPhase: "ready", error: "录音未能完成，请重新录制本题。" });
      }
    } finally {
      rec.live?.close();
    }
  }
  async function recognize(
    deck: InterviewDeck,
    idx: number,
    answers: string[],
    mode: InterviewMode,
    run: number,
    liveStream?: LiveTranscription,
  ) {
    if (!clip.current || !active(run)) return;
    locked.current = true;
    update({ qPhase: "transcribing", error: null });
    try {
      const text = (
        await transcribeSpeech(clip.current.pcm, controller.current?.signal, clip.current.mode, liveStream)
      ).trim();
      if (!active(run)) return;
      if (!text) throw new Error("empty");
      locked.current = false;
      if (mode === "practice") {
        checkpoint(deck, mode, answers, text);
        update({ draft: text, qPhase: "review", canRetryRecognition: false });
      } else await accept(deck, idx, answers, text, mode, run);
    } catch {
      if (active(run)) {
        locked.current = false;
        update({
          qPhase: "ready",
          canRetryRecognition: true,
          error:
            "这次识别未完成，录音仍保留着。可以重新识别或重录，本题尚未计分。",
        });
      }
    }
  }
  async function accept(
    deck: InterviewDeck,
    idx: number,
    answers: string[],
    text: string,
    mode: InterviewMode,
    run: number,
  ) {
    if (!active(run) || locked.current) return;
    if (!text.trim()) {
      update({ error: "请先确认本题回答。" });
      return;
    }
    const next = [...answers, Array.from(text.trim()).slice(0, MAX_INTERVIEW_CHARS).join("")];
    update({ answers: next });
    if (idx + 1 < deck.questions.length)
      await enterQuestion(deck, idx + 1, next, mode, run);
    else await score(deck, next, mode, run);
  }
  // A complete set of answers has one receipt, even before grading finishes.
  // A missing checkpoint means another tab already saved or discarded it.
  function currentSubmission() {
    const draft = draftRef.current;
    if (!owner || !draft) return draft;
    const latest = readInterviewDraft(owner, draft.practiceId);
    if (latest?.answers.length === 4) return latest;
    cleanup();
    setState(initial(owner, readInterviewDraft(owner)));
    return null;
  }
  async function persist(candidate: InterviewScore, run: number) {
    if (!active(run) || savePending.current) return;
    const submitted = currentSubmission();
    if (!submitted) return;
    // A competing tab may have obtained a different grade while we waited.
    // Retry the first submitted payload verbatim under its original ID.
    const result = submitted.result ?? candidate;
    const { practiceId, deck, answers, mode } = submitted;
    if (submitted.result) draftRef.current = submitted;
    else checkpoint(deck, mode, answers, null, result);
    savePending.current = true;
    update({ result, phase: "results", saved: false, saving: true });
    try {
      // request() snapshots the current identity synchronously. Once sent, this
      // write must survive route changes; only the answer/ASR work is aborted.
      await savePractice(
        "interview",
        result.overall,
        deck.topic + " · " + (mode === "practice" ? "练习" : "模拟"),
        JSON.stringify({
          ...result,
          mode,
          topic: deck.topic,
          source_title: deck.source_title,
          source_url: deck.source_url,
        }),
        undefined,
        practiceId,
      );
      clearInterviewDraft(owner, practiceId);
      if (active(run)) update({ saveError: false, saved: true });
    } catch (error) {
      if (isDeletedPractice(error)) {
        clearInterviewDraft(owner, practiceId);
        if (active(run)) {
          cleanup();
          setState({ ...initial(owner, readInterviewDraft(owner)), error: "这条练习记录已删除。" });
        }
      } else if (active(run)) update({ saveError: true });
    } finally {
      if (active(run)) {
        savePending.current = false;
        update({ saving: false });
      }
    }
  }
  async function score(
    deck: InterviewDeck,
    answers: string[],
    mode: InterviewMode,
    run: number,
  ) {
    if (!active(run) || locked.current) return;
    const submitted = draftRef.current?.answers.length === 4 ? currentSubmission() : checkpoint(deck, mode, answers);
    if (!submitted) return;
    if (submitted.result) return persist(submitted.result, run);
    locked.current = true;
    update({ phase: "scoring", error: null });
    try {
      const result = await scoreInterview(
        deck.questions.map((question, i) => ({
          question,
          answer: answers[i] ?? "",
        })),
        controller.current?.signal,
        deck.set_id,
      );
      if (!active(run)) return;
      locked.current = false;
      await persist(result, run);
    } catch {
      if (active(run)) {
        locked.current = false;
        update({
          phase: "error",
          error: "反馈暂时未能生成。四题回答仍在，可以直接重试评分。",
        });
      }
    }
  }
  async function resume() {
    const { interrupted, memoryOnly } = stateRef.current;
    if (!active(version.current) || !interrupted || draftRef.current || locked.current) return;
    // Another tab or a late save may already have completed this attempt.
    const draft = memoryOnly ? interrupted : readInterviewDraft(owner, interrupted.practiceId);
    if (!draft) {
      setState(initial(owner, readInterviewDraft(owner)));
      return;
    }
    const { deck, mode, answers, review, result } = draft;
    const run = version.current;
    const resumed = answers.length === 4 ? draft : continueEditable(draft);
    draftRef.current = resumed;
    const stored = resumed === draft ? !memoryOnly : saveInterviewDraft(resumed);
    if (resumed !== draft && stored && readInterviewDraft(owner, draft.practiceId)?.answers.length !== 4) {
      clearInterviewDraft(owner, draft.practiceId);
    }
    controller.current = new AbortController();
    setState({
      ...initial(owner), deck, mode, answers, memoryOnly: !stored, idx: Math.min(answers.length, 3),
      phase: result ? "results" : answers.length === 4 ? "scoring" : "quiz",
      qPhase: review !== null ? "review" : "ready",
      draft: review ?? "", result,
    });
    // A resumed simulation waits for explicit microphone activation too.
    if (result) await persist(result, run);
    else if (answers.length === 4) await score(deck, answers, mode, run);
  }
  function pause() {
    if (!active(version.current)) return;
    const interrupted = draftRef.current;
    cleanup();
    setState({ ...initial(owner, interrupted), memoryOnly: stateRef.current.memoryOnly });
  }
  function exit() {
    if (!active(version.current)) return;
    // Restarting from the results screen leaves an unacknowledged submission
    // available to retry. Only the explicit discard action retires it locally.
    const { interrupted, phase } = stateRef.current;
    const draft = draftRef.current ?? interrupted;
    if (draft && phase !== "results") clearInterviewDraft(owner, draft.practiceId);
    cleanup();
    setState(initial(owner, interrupted ? readInterviewDraft(owner) : null));
  }
  return {
    ...(state.owner === owner ? state : initial(owner)),
    begin,
    startAnswer,
    resume,
    pause,
    exit,
    setDraft,
    finishAnswer: async () => {
      const s = stateRef.current;
      if (s.deck)
        await finish(s.deck, s.idx, s.answers, s.mode, version.current);
    },
    acceptAnswer: async () => {
      const s = stateRef.current;
      if (s.deck && s.qPhase === "review")
        await accept(
          s.deck,
          s.idx,
          s.answers,
          s.draft,
          s.mode,
          version.current,
        );
    },
    retryRecognition: async () => {
      const s = stateRef.current;
      if (s.deck && s.canRetryRecognition && !locked.current)
        await recognize(s.deck, s.idx, s.answers, s.mode, version.current);
    },
    retryScore: async () => {
      const s = stateRef.current;
      if (s.deck && s.phase === "error")
        await score(s.deck, s.answers, s.mode, version.current);
    },
    retrySave: async () => {
      const s = stateRef.current;
      if (s.result && s.deck && !s.saving)
        await persist(s.result, version.current);
    },
  };
}
