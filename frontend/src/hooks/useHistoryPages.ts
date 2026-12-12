import { useEffect, useRef, useState } from "react";
import { request, type PracticeRecord, type SessionSummary } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import { progressGeneration, subscribeProgress } from "../lib/progressCache";

type Row = { id: number; created_at: string };
type Page<T> = { rows: T[]; more: boolean };
type History = { key: string; sessions: Page<SessionSummary>; practice: Page<PracticeRecord> };

async function older<T extends Row>(path: string, page: Page<T>, limit: number, signal: AbortSignal) {
  const cursor = page.rows.at(-1);
  if (!page.more || !cursor) return page;
  const params = new URLSearchParams({ before_at: cursor.created_at, before_id: String(cursor.id), limit: String(limit) });
  const next = await request<T[]>(`/api/${path}?${params}`, { signal, cache: "no-store" });
  const ids = new Set(page.rows.map(row => row.id));
  const added = next.filter(row => !ids.has(row.id));
  return { rows: page.rows.concat(added), more: next.length === limit && added.length > 0 };
}

/** History can grow without changing the recent samples used by the charts. */
export function useHistoryPages(owner: string, sessions: SessionSummary[], practice: PracticeRecord[], filter: string, refresh: number) {
  const generation = getAuthGeneration();
  const revision = progressGeneration();
  const key = JSON.stringify([owner, generation, revision, refresh, sessions.at(-1), practice.at(-1)]);
  const [expanded, setExpanded] = useState<History>();
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");
  const pending = useRef<AbortController>();
  const history = expanded?.key === key ? expanded : {
    key, sessions: { rows: sessions, more: sessions.length === 50 },
    practice: { rows: practice, more: practice.length === 100 },
  };
  const showSessions = filter === "all" || filter === "session";
  const showPractice = filter !== "session";
  const more = (showSessions && history.sessions.more) || (showPractice && history.practice.more);

  useEffect(() => {
    setStatus("idle");
    const cancel = () => { pending.current?.abort(); pending.current = undefined; };
    const unsubscribe = subscribeProgress(cancel);
    return () => { cancel(); unsubscribe(); };
  }, [key]);

  async function load() {
    if (pending.current || !more || generation !== getAuthGeneration()) return;
    const controller = new AbortController();
    pending.current = controller;
    const current = () => pending.current === controller && generation === getAuthGeneration() && revision === progressGeneration();
    setStatus("loading");
    try {
      const [nextSessions, nextPractice] = await Promise.all([
        showSessions ? older("sessions", history.sessions, 50, controller.signal) : history.sessions,
        showPractice ? older("practice", history.practice, 100, controller.signal) : history.practice,
      ]);
      if (!current()) return;
      setExpanded({ key, sessions: nextSessions, practice: nextPractice });
      setStatus("idle");
    } catch {
      if (current()) setStatus("error");
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  }

  return { sessions: history.sessions.rows, practice: history.practice.rows, more, status, load };
}
