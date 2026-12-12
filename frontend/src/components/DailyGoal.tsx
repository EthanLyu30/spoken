import type { ReactNode } from "react";
import { ArrowRight, Target } from "lucide-react";
import { Link } from "react-router-dom";
import type { RewardWallet } from "../hooks/useRewardWallet";

export function DailyGoal({ wallet, error, reload, children }: {
  wallet: RewardWallet | null;
  error: boolean;
  reload: () => void;
  children: ReactNode;
}) {
  const goal = wallet?.goal_target ?? 3;
  const count = wallet?.goal_count;
  return (
    <aside className="daily-goal">
      <div className="goal-heading">
        <h2>
          <Target />
          今日目标 <small className="text-xs font-normal text-muted">北京时间</small>
        </h2>
        <strong>
          <span>{count ?? "—"}</span> / {goal} 次
        </strong>
      </div>
      <div
        className="goal-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={goal}
        aria-valuenow={count === undefined ? undefined : Math.min(count, goal)}
        aria-label={
          count !== undefined
            ? `今日已完成 ${count} 次，目标 ${goal} 次`
            : "正在读取今日目标"
        }
      >
        {Array.from({ length: Math.min(goal, 10) }, (_, i) => (
          <span
            key={i}
            className={count !== undefined && i < count ? "done" : ""}
          />
        ))}
      </div>
      <p>
        {error && !wallet ? (
          <>
            目标暂时无法读取。
            <button type="button" onClick={reload}>
              重新读取
            </button>
          </>
        ) : count !== undefined && count >= goal ? (
          "今天的目标已完成，继续保持开口的习惯。"
        ) : (
          `完成 ${goal} 次练习，让表达更自然。`
        )}
      </p>
      <Link to="/progress" className="ui-link">
        查看学习进度
        <ArrowRight />
      </Link>
      {children}
    </aside>
  );
}
