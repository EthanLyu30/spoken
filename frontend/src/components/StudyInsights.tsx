import { useEffect, useState, useSyncExternalStore } from "react";
import { ArrowUpRight, BookOpen, ChartNoAxesColumnIncreasing, Clock, MessagesSquare } from "lucide-react";
import { Link } from "react-router-dom";
import { request } from "../lib/api";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { progressGeneration, subscribeProgress } from "../lib/progressCache";
import { correctionDrills, isCorrectionCategory } from "../lib/practiceCorrections";
import { getScenario } from "../data/scenarios";
import { useLearningDay } from "../hooks/useLearningDay";
import "./StudyInsights.css";

type Plan = { learn: number; due: number; scene: string | null; focus: string | null };
type Recall = { first: number; attempts: number };
type Outcomes = Recall & {
  second: number; guided: number; retention_7: Recall; retention_30: Recall;
  sessions: number; categories: number; recurring: number; used: number; expressions: number;
};

function useStudyRead<T>(path: string, active: boolean, refresh = 0) {
  const generation = useSyncExternalStore(subscribeAuthGeneration, getAuthGeneration, getAuthGeneration);
  const revision = useSyncExternalStore(subscribeProgress, progressGeneration, progressGeneration);
  const day = useLearningDay();
  const [retry, setRetry] = useState(0);
  const key = [generation, revision, day, retry, refresh].join("/");
  const [result, setResult] = useState<{ key: string; data?: T; error?: boolean }>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && generation === getAuthGeneration() && revision === progressGeneration();
    async function read() {
      try {
        const data = await request<T>(path, { signal: controller.signal, cache: "no-store" }, 8000);
        if (current()) setResult({ key, data });
      } catch {
        if (current()) setResult({ key, error: true });
      }
    }
    void read();
    return () => controller.abort();
  }, [active, path, generation, revision, key]);
  return { ...(result?.key === key ? result : undefined), retry: () => setRetry(value => value + 1) };
}

export function DailyStudy() {
  const { data } = useStudyRead<Plan>("/api/progress/study", true);
  const scene = data?.scene && getScenario(data.scene);
  if (!data || (!data.learn && !data.due && !scene)) return null;
  const focus = isCorrectionCategory(data.focus) ? data.focus : null;
  return <nav className="study-today" aria-label="今天这样练">
    <h2>今天这样练</h2>
    {data.due > 0 && <Link to="/words?study=review&size=8#wordbag-review">
      <Clock />复习 {Math.min(data.due, 8)} 条到期表达<ArrowUpRight />
    </Link>}
    {data.learn > 0 && <Link to="/words?study=learn&size=5#wordbag-review">
      <BookOpen />学 {Math.min(data.learn, 5)} 条新收藏<ArrowUpRight />
    </Link>}
    {scene && <Link to={`/prepare/${scene.id}${focus ? "?focus=" + focus : ""}`}>
      <MessagesSquare />{scene.titleZh} · {focus ? "练" + correctionDrills[focus].label : "用上收藏"}<ArrowUpRight />
    </Link>}
  </nav>;
}

function Rate({ name, count, total }: { name: string; count: number; total: number }) {
  return <div><dt>{name}</dt><dd>
    <strong>{total > 0 ? `${Math.round(100 * count / total)}%` : "待积累"}</strong>
    {total > 0 && <small>{count} / {total}</small>}
  </dd></div>;
}

export function StudyOutcomes({ refresh = 0 }: { refresh?: number }) {
  const [open, setOpen] = useState(false);
  const { data, error, retry } = useStudyRead<Outcomes>("/api/progress/outcomes", open, refresh);
  return <details className="study-outcomes" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><ChartNoAxesColumnIncreasing aria-hidden="true" /><span>学习效果</span><small>近 30 天</small></summary>
    {error ? <p role="alert">暂时无法读取学习效果。 <button className="ui-link" onClick={retry}>重试</button></p>
      : !data ? <p role="status">正在整理作答记录…</p>
      : <><dl>
        <Rate name="首次独立答对" count={data.first} total={data.attempts} />
        <Rate name="间隔 ≥ 7 天答对" count={data.retention_7.first} total={data.retention_7.attempts} />
        <Rate name="间隔 ≥ 30 天答对" count={data.retention_30.first} total={data.retention_30.attempts} />
        <Rate name="对话用上收藏" count={data.used} total={data.expressions} />
        <Rate name="再次出现的错因" count={data.recurring} total={data.categories} />
      </dl>
      {data.attempts > 0 && <p>共 {data.attempts} 次有效作答，{data.second} 次在第二遍独立答对，{data.guided} 次在提示后完成。</p>}
      <p>间隔从上一次定级算起，只统计有作答记录的首次独立答对情况。旧版仅有熟悉度的记录不参与计算。</p>
      <p>最近 {data.sessions} 次场景对话中，收藏按同场景近 50 条表达的原文匹配，错因按跨两次对话出现的类别统计。</p></>}
  </details>;
}
