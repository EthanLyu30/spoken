import { learningDay, statsMatchDay } from "../lib/learningDay";
import { useLearningDay } from "./useLearningDay";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { subscribeProgress, progressGeneration } from "../lib/progressCache";
import { profileIdentity, readProfileCache, writeProfileCache } from "../lib/profileCache";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import {
  getPractice,
  getSessions,
  getStats,
  type PracticeRecord,
  type SessionSummary,
  type Stats,
} from "../lib/api";

interface ProfileData {
  owner: number | null;
  identity: string;
  status: "loading" | "ready" | "error";
  sessions: SessionSummary[];
  practice: PracticeRecord[];
  stats: Stats | null;
  errors: string[];
  pending: string[];
}
const empty = (owner: number | null, identity: string): ProfileData => ({
  owner,
  identity,
  status: "loading",
  sessions: [],
  practice: [],
  stats: null,
  errors: [],
  pending: ["sessions", "stats", "practice"],
});

/** Identity-keyed results prevent a previous account flashing while effects rerun. */
export function useProfileData(owner: number | null, details = true) {
  const generation = useSyncExternalStore(subscribeAuthGeneration, getAuthGeneration, getAuthGeneration);
  const identity = profileIdentity(owner);
  const day = useLearningDay();
  const [statsDay, setStatsDay] = useState(day);
  const revision = useSyncExternalStore(subscribeProgress, progressGeneration, progressGeneration);
  const [data, setData] = useState<ProfileData>(() => {
    const cached = readProfileCache(owner, identity);
    return cached
      ? { ...cached, status: "ready", errors: [], pending: [] }
      : empty(owner, identity);
  });
  const [attempt, setAttempt] = useState(0);
  const attempted = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const force = attempt !== attempted.current;
    attempted.current = attempt;
    const requestDay = learningDay();
    const sections = details ? ["sessions", "stats", "practice"] : ["stats"];
    setData(previous => {
      if (previous.identity === identity && previous.status === "ready")
        return { ...previous, pending: sections, errors: [] };
      const cached = readProfileCache(owner, identity);
      return cached
        ? { ...cached, status: "ready", errors: [], pending: sections }
        : empty(owner, identity);
    });
    const complete = (part:string, patch:Partial<ProfileData>, failed=false) => {
      if (controller.signal.aborted) return;
      setData(previous => {
        if (previous.identity !== identity) return previous;
        const pending=previous.pending.filter(section=>section !== part);
        const errors=[...previous.errors.filter(section=>section !== part),...(failed ? [part] : [])];
        const readable=previous.status === "ready" || sections.some(section=>!pending.includes(section) && !errors.includes(section));
        return {...previous,...patch,pending,errors,status:readable ? "ready" : pending.length ? "loading" : "error"};
      });
    };
    void getStats(controller.signal, force).then(stats=>{ if (controller.signal.aborted || learningDay() !== requestDay) return; if (!statsMatchDay(stats, requestDay)) { complete("stats",{},true); return; } setStatsDay(requestDay); complete("stats",{stats}); }).catch(()=>complete("stats",{},true));
    if (details) {
      void getSessions(controller.signal, force).then(sessions=>complete("sessions",{sessions})).catch(()=>complete("sessions",{},true));
      void getPractice(undefined,100,controller.signal, force).then(practice=>complete("practice",{practice})).catch(()=>complete("practice",{},true));
    }
    return () => controller.abort();
  }, [owner, identity, generation, attempt, revision, details, day]);
  useEffect(() => {
    if (data.identity !== identity || data.status !== "ready" || data.pending.length) return;
    if (data.stats === null && data.errors.includes("stats")) return;
    writeProfileCache(owner, identity, {
      sessions: data.sessions,
      practice: data.practice,
      stats: data.stats,
    }, statsDay);
  }, [owner, identity, data, statsDay]);
  return {
    ...(data.identity === identity ? (statsDay === day ? data : {...data, stats: null}) : empty(owner, identity)),
    reload: () => setAttempt((n) => n + 1),
  };
}
