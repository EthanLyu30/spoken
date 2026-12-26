import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { postFeedback, type Correction, type CustomScene, type TurnCorrectionIssue } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import {
  readConversationDraft, saveConversationDraft, trackConversationSave, trackConversationWrites,
  type ConversationDraft, type ConversationScope,
} from "../lib/conversationDraft";
import { correctionKey, includeMarkedCorrections } from "../lib/practiceCorrections";
import { playCafeChime, useRewardEquipped } from "../lib/rewards";
import { checkpointGuestSession, createPracticeId, persistSessionOnce, unscoredSession } from "../lib/sessionSave";
import { useSession } from "../store/session";
import type { ConversationTurns } from "./useConversationTurns";

interface SaveOptions {
  id: string;
  scope: ConversationScope;
  restored: ConversationDraft | null;
  customScene: CustomScene | null;
  practiceExpression?: string;
  generation: number;
  isCurrent: () => boolean;
}

/** Own the practice receipt across editable drafts, explicit exits and
 * background saves. Late favorite confirmations still belong to this receipt. */
export function useConversationSave(
  { id, scope, restored, customScene, practiceExpression, generation, isCurrent }: SaveOptions,
  { confirmed, read, booting }: Pick<ConversationTurns, "confirmed" | "read" | "booting">,
) {
  const navigate = useNavigate();
  const setSession = useSession(s => s.setSession);
  const chime = useRewardEquipped("cafe-chime");
  const [practiceId] = useState(() => restored?.practiceId ?? createPracticeId());
  const [memoryOnly, setMemoryOnly] = useState(false);
  const lastDraft = useRef<ConversationDraft | null>(null);
  const [markedCorrections, setMarkedCorrections] = useState<Correction[]>(restored?.marked ?? []);
  const marks = useRef(markedCorrections);
  const favoriteWrites = useRef(new Set<Promise<void>>());
  const [savingFavorites, setSavingFavorites] = useState(false);
  const exit = useRef<"pause" | "waiting" | "report" | null>(null);
  const canInteract = () => isCurrent() && exit.current === null;

  function updateMarks(next: Correction[]) {
    marks.current = next;
    if (isCurrent()) setMarkedCorrections(next);
  }

  function toggleMark(turnIndex: number, issue: TurnCorrectionIssue) {
    if (!canInteract() || !issue.category) return;
    const entry: Correction = {
      turn_index: turnIndex, category: issue.category, marked: true,
      original: issue.original, suggestion: issue.replacement, note: issue.note,
    };
    const key = correctionKey(entry);
    const current = marks.current;
    updateMarks(current.some(mark => correctionKey(mark) === key)
      ? current.filter(mark => correctionKey(mark) !== key)
      : [...current, entry]);
  }

  function removeMarks(turnIndex: number) {
    updateMarks(marks.current.filter(mark => mark.turn_index !== turnIndex));
  }

  function saveFavorite(turnIndex: number, original: string, confirmation: Promise<string | undefined>) {
    if (!canInteract()) return;
    const selectedTurn = read().messages[turnIndex];
    const pending = favoriteWrites.current;
    const write = confirmation.then(suggestion => {
      const turn = read().messages[turnIndex];
      if (!suggestion || generation !== getAuthGeneration() || turn !== selectedTurn ||
          turn?.role !== "user" || turn.content !== original) return;
      const entry: Correction = { turn_index: turnIndex, original, suggestion, note: "", marked: true, self_marked: true };
      const key = correctionKey(entry);
      if (marks.current.some(mark => correctionKey(mark) === key)) return;
      updateMarks([...marks.current, entry]);
      const paused = exit.current === "pause";
      if (isCurrent() && !paused) return;

      // Persist each confirmation even if the learner leaves between writes.
      // Merge into the latest draft without recreating a discarded attempt.
      const draft = readConversationDraft(scope, practiceId);
      if (!draft || draft.submitted !== (paused ? undefined : "background") ||
          draft.messages[turnIndex]?.content !== original ||
          draft.marked.some(mark => correctionKey(mark) === key)) return;
      const marked = [...draft.marked, entry];
      saveConversationDraft(scope, { ...draft, marked });
      if (!paused) {
        checkpointGuestSession(id, draft.messages, marked, practiceId, generation, customScene);
      }
    }, () => undefined).finally(() => { pending.delete(write); });
    pending.add(write);
  }

  function snapshot(): ConversationDraft {
    return { practiceId, ...read(), marked: marks.current, practiceExpression };
  }

  function checkpoint() {
    const draft = snapshot();
    const previous = lastDraft.current;
    if (previous && previous.messages === draft.messages && previous.marked === draft.marked &&
        previous.input === draft.input && previous.inputMode === draft.inputMode) return;
    lastDraft.current = draft;
    const messages = draft.messages.some(message => message.role === "user") ? draft.messages : [];
    const saved = saveConversationDraft(scope, { ...draft, messages });
    setMemoryOnly(!saved && Boolean(draft.input || messages.length));
  }

  useEffect(() => {
    if (!booting && !exit.current && isCurrent()) checkpoint();
    // The confirmed draft and marks change independently of audio and streaming deltas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booting, confirmed, markedCorrections]);

  async function finish(pause: boolean, stop: () => void, muted: boolean) {
    if (!id || !canInteract()) return;
    // Honor a pause even if the route changes before a favorite is confirmed.
    exit.current = pause ? "pause" : "waiting";
    stop();
    if (pause) checkpoint();
    const pending = favoriteWrites.current;
    if (pending.size) {
      setSavingFavorites(true);
      // Setting exit above closes the set to new favorites.
      const writes = Promise.all(pending).then(() => undefined);
      await (pause ? trackConversationWrites(practiceId, writes) : writes);
      if (!isCurrent()) return;
      setSavingFavorites(false);
    }
    if (pause) {
      navigate("/scenes");
      return;
    }
    exit.current = "report";
    const draft = snapshot();
    const { messages, marked } = draft;
    saveConversationDraft(scope, { ...draft, input: "", submitted: "report" });
    if (!checkpointGuestSession(id, messages, marked, practiceId, generation, customScene)) return;
    if (chime && !muted && messages.some(message => message.role === "user")) void playCafeChime();
    setSession(id, messages, practiceId, marked, customScene, practiceExpression);
    navigate(`/report/${practiceId}`);
  }

  function onExit() {
    // Strict Mode can clean up the opener before a resumed draft has rendered.
    if (!lastDraft.current) return;
    if (exit.current === "pause" || exit.current === "report" || !id || generation !== getAuthGeneration()) return;
    const draft = snapshot();
    const { messages, marked } = draft;
    if (!messages.some(message => message.role === "user")) return;
    const custom = customScene ?? undefined;
    // Register guest ownership synchronously, before waiting for scoring or favorites.
    if (!checkpointGuestSession(id, messages, marked, practiceId, generation, custom)) return;
    const grade = postFeedback(id, messages, undefined, custom).catch(() => undefined);
    const request = Promise.all([grade, ...favoriteWrites.current]).then(([feedback]) => {
      if (generation !== getAuthGeneration()) return;
      if (scope && readConversationDraft(scope, practiceId)?.submitted !== "background") return;
      const result = feedback ? includeMarkedCorrections(feedback, marks.current) : unscoredSession(marks.current);
      return persistSessionOnce(id, messages, result, practiceId, generation, custom);
    });
    void trackConversationSave(scope, draft, generation, request);
  }

  return { memoryOnly, markedCorrections, toggleMark, removeMarks, saveFavorite, savingFavorites, canInteract, finish, onExit };
}
