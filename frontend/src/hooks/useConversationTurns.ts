import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { postChat, type ChatMessage, type CustomScene } from "../lib/api";
import { MAX_MESSAGE_CHARS, type ConversationDraft } from "../lib/conversationDraft";
import { appendUserTurn, type UserTurnMeta, type UserTurnMetaMap } from "../lib/conversationTurns";

const localOpeners: Record<string, string> = {
  interview: "Hi, thanks for coming in! Could you tell me a little about yourself?",
  cafe: "Hi there, welcome in! What can I get started for you today?",
  standup: "Morning! What did you work on yesterday?",
  airport: "Good morning! May I see your passport, please?",
  doctor: "Hello, come on in and take a seat. So, what brings you in today?",
  party: "Hey! I don't think we've met yet — how do you know everyone here?",
};

type Confirmed = Pick<ConversationDraft, "messages" | "input" | "inputMode">;

/** Only confirmed turns enter the next request or draft. Streaming text and
 * correction audio live separately for display on this page. */
export function useConversationTurns(
  id: string, custom: CustomScene | null, restored: ConversationDraft | null, isCurrent: () => boolean,
) {
  const navigate = useNavigate();
  const [confirmed, setConfirmed] = useState<Confirmed>(() => ({
    messages: [], input: restored?.input ?? "",
    inputMode: restored?.input ? "text" : restored?.inputMode ?? "voice",
  }));
  const latest = useRef(confirmed);
  const meta = useRef<UserTurnMetaMap>({});
  const [partial, setPartial] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const messages = useMemo<ChatMessage[]>(() => partial === null
    ? confirmed.messages
    : [...confirmed.messages, { role: "assistant", content: partial }],
  [confirmed.messages, partial]);

  // A call can start its next turn, or the learner can leave, before a render.
  function update(patch: Partial<Confirmed>) {
    latest.current = { ...latest.current, ...patch };
    setConfirmed(latest.current);
  }

  useEffect(() => {
    if (restored?.messages.length) {
      update({ messages: restored.messages });
      setBooting(false);
      if (restored.messages.at(-1)?.role === "user") {
        setCanRetry(true);
        setError("上次回复未完成，可以重试或继续对话。");
      }
      return;
    }
    if (id === "custom" && !custom) {
      navigate("/custom", { replace: true });
      return;
    }
    const content = custom?.opening_line || localOpeners[id] || "Hi! Whenever you're ready, just say hello.";
    update({ messages: [{ role: "assistant", content }] });
    setBooting(false);
    if (!id || custom) return;

    // Start immediately with the local line. A slow opener may never replace a learner turn.
    const ctrl = new AbortController();
    void postChat(id, [], ctrl.signal).then(({ reply }) => {
      const transcript = latest.current.messages;
      if (isCurrent() && !ctrl.signal.aborted && transcript.length === 1 && transcript[0].role === "assistant") {
        update({ messages: [{ role: "assistant", content: reply }] });
      }
    }).catch(() => { /* The local opener remains usable. */ });
    return () => ctrl.abort();
    // The route mounts one session per scene. Re-renders must not restart the opener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  function editDraft(text: string, reason: string, keepNextInput = false) {
    const { input } = latest.current;
    update({ input: keepNextInput && input.trim() ? `${text} ${input}` : text, inputMode: "text" });
    setCanRetry(false);
    setError(reason);
  }

  function validTurn(text: string) {
    // Match the API's Unicode code-point limit, including mixed input's separator.
    if (Array.from(text).length <= MAX_MESSAGE_CHARS) return true;
    editDraft(text, `每条消息最多 ${MAX_MESSAGE_CHARS} 个字符，请缩短或分段发送。`);
    return false;
  }

  function append(text: string, turn: UserTurnMeta, clearInput: boolean) {
    const next = appendUserTurn(latest.current.messages, meta.current, text, turn);
    meta.current = next.meta;
    update({ messages: next.messages, ...(clearInput ? { input: "" } : {}) });
    setPartial(null);
    setCanRetry(false);
    return next.messages;
  }

  function accept(submitted: ChatMessage[], content: string) {
    setPartial(null);
    update({ messages: [...submitted, { role: "assistant", content }] });
  }

  function reject(submitted: ChatMessage[], reason: string) {
    const index = submitted.length - 1;
    const remaining = { ...meta.current };
    delete remaining[index];
    meta.current = remaining;
    update({ messages: submitted.slice(0, index) });
    editDraft(submitted[index].content, reason, true);
  }

  return {
    confirmed, read: () => latest.current, messages, turnMeta: meta.current,
    releaseAudio: () => { meta.current = {}; },
    setInput: (input: string) => update({ input }),
    setInputMode: (inputMode: Confirmed["inputMode"]) => update({ inputMode }),
    booting, error, setError, canRetry, setCanRetry, editDraft, validTurn,
    append, accept, reject, setPartial, hasPartial: partial !== null,
  };
}

export type ConversationTurns = ReturnType<typeof useConversationTurns>;
