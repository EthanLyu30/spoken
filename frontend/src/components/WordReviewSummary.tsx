import { useEffect, useRef, type ReactNode } from "react";
import type { ReviewChoice, Word, WordRecall } from "../lib/api";
import { isLearningWord, reviewDueAt, sameWord } from "../lib/wordReview";
import { useWords } from "../store/words";
import { Buddy } from "./Buddy";
import { Button } from "./ui/Button";

export type SavedRating = { choice: ReviewChoice; recall: WordRecall };
const dateLabel = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

export function ReviewDue({ word }: { word: Word }) {
  if (!word.mastered && isLearningWord(word)) return <p className="wordbag-due">待学习 · 确认熟悉后安排复习</p>;
  return <NextReview dueAt={word.due_at} mastered={word.mastered} />;
}

export function NextReview({ dueAt, mastered }: { dueAt?: string | null; mastered?: boolean }) {
  const due = reviewDueAt(dueAt);
  const label = mastered ? "已掌握" : !due || due.getTime() <= Date.now() ? "现在可练" : dateLabel.format(due);
  return <p className="wordbag-due">下次复习 · {label}</p>;
}

export function WordReviewSummary({ deck, learning, ratings, deferred, skipped, saving, saveStatus, nextCount,
  onContinue, onDone, onRepeat }: {
  deck: Word[]; learning: boolean; ratings: ReadonlyMap<number, SavedRating>; deferred: number; skipped: number;
  saving: boolean; saveStatus: ReactNode; nextCount?: number;
  onContinue?: () => void; onDone: () => void; onRepeat: (indices: number[]) => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { title.current?.focus(); }, []);
  const words = useWords(s => s.words);
  const latest = new Map(words.map(word => [word.id, word]));
  const saved = [...ratings.values()];
  const first = saved.filter(item => item.recall === "first").length;
  const second = saved.filter(item => item.recall === "second").length;
  const guided = saved.filter(item => item.recall === "guided").length;
  const missed = saved.filter(item => item.recall === "missed").length;
  const familiar = saved.filter(item => item.choice === true).length;
  const uncertain = saved.filter(item => item.choice === "uncertain").length;
  const repeat: number[] = [];
  const dates = deck.map((entry, index) => {
    const row = latest.get(entry.id);
    const rating = ratings.get(entry.id);
    if (!row || !sameWord(entry, row) || !rating) return null;
    if (rating.choice !== true || rating.recall !== "first") repeat.push(index);
    return <li key={entry.id}><strong lang="en">{entry.text}</strong><ReviewDue word={row} /></li>;
  });
  return <section className="card grid place-items-center gap-3 p-8 text-center">
    <Buddy mood="cheer" size={105} />
    <h3 className="font-display text-xl font-semibold text-ink" ref={title} tabIndex={-1}>{learning ? "学习完成！" : "复习完成！"}</h3>
    <div className="wordbag-summary">
      <span>独立答对 {first + second}{second > 0 && <small>其中第 2 次答对 {second}</small>}</span>
      <span>提示后答对 {guided}</span>
      <span>未答对 {missed}</span>
      {skipped > 0 && <span>跳过 {skipped}</span>}
    </div>
    <p className="text-sm text-muted">熟悉 {familiar} · 模糊 {uncertain} · 遗忘 {ratings.size - familiar - uncertain}</p>
    {deferred > 0 && <p className="text-sm text-muted">{deferred} 条表达间隔不足，定级半小时后再复习。</p>}
    {saveStatus}
    <div className="wordbag-output-actions">
      {!!nextCount && onContinue && <Button disabled={saving} onClick={onContinue}>继续下一组 · {nextCount} 条</Button>}
      {repeat.length > 0 && <Button variant="soft" disabled={saving} onClick={() => onRepeat(repeat)}>再练待加强 · {repeat.length} 条</Button>}
      <Button variant={nextCount || repeat.length ? "ghost" : "primary"} onClick={onDone}>回到列表</Button>
    </div>
    <ul className="wordbag-review-dates">{dates}</ul>
  </section>;
}
