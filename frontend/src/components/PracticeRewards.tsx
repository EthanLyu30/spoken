import { CalendarCheck, Check, ChevronRight, Coins, Store } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import type { useRewardWallet } from "../hooks/useRewardWallet";
import { shopHref } from "../lib/rewards";
import "./PracticeRewards.css";

export type HomeRewardAction = "checkin" | "goal";
type RewardState = ReturnType<typeof useRewardWallet>;
type HomeRewardsProps = {
  rewards: RewardState;
  action: HomeRewardAction | null;
  onClaim: (action: HomeRewardAction) => void;
};

function RewardFeedback({ rewards: { error, notice, refresh } }: { rewards: RewardState }) {
  if (error) return <p className="home-reward-message" role="alert">{error} <button type="button" className="ui-link" onClick={() => void refresh()}>重新读取</button></p>;
  return notice ? <p className="home-reward-message" role="status">{notice}</p> : null;
}

function PracticeDayCalendar({ days }: { days?: number }) {
  const [count, setCount] = useState({ reported: days, lastKnown: days, previous: undefined as number | undefined });
  // A refresh can temporarily clear the count. Compare the next result to the last known value.
  if (days !== count.reported) {
    setCount({
      reported: days,
      lastKnown: days ?? count.lastKnown,
      previous: days !== undefined && days !== count.lastKnown ? count.lastKnown : undefined,
    });
  }

  const label = String(days ?? "—");
  const previous = count.previous?.toString();
  return <p className="home-practice-days">
    <span className="sr-only" role="status" aria-atomic="true">
      连续练习 <span>{label}</span> 天
    </span>
    <span key={label} className="home-calendar-leaves" style={{ "--day-digits": label.length } as CSSProperties} aria-hidden="true">
      {Array.from(label, (digit, index) => {
        const place = index - label.length;
        const oldDigit = previous?.at(place) ?? "\u00a0";
        const flips = days !== undefined && previous !== undefined && oldDigit !== digit;
        return <span key={place} className="home-calendar-digit">
          <span className="home-calendar-face">{digit}</span>
          {flips && <>
            <span className="home-calendar-face home-calendar-fold home-calendar-old-bottom">{oldDigit}</span>
            <span className="home-calendar-face home-calendar-fold home-calendar-old-top">{oldDigit}</span>
            <span className="home-calendar-face home-calendar-fold home-calendar-new-bottom">{digit}</span>
          </>}
        </span>;
      })}
    </span>
    <span className="home-calendar-unit" aria-hidden="true">天</span>
  </p>;
}

export function PracticeCheckIn({ streakDays, rewards, action, onClaim }: HomeRewardsProps & { streakDays?: number }) {
  const { wallet, pending } = rewards;
  return <section className="home-checkin" aria-labelledby="home-checkin-title">
    <h2 id="home-checkin-title"><CalendarCheck aria-hidden="true" />每日签到</h2>
    <div className="home-practice-streak">
      <p aria-hidden="true">连续练习</p>
      <PracticeDayCalendar days={streakDays} />
    </div>
    <button type="button" className="home-checkin-action" disabled={!wallet || wallet.checked_in || pending}
      data-checked={wallet?.checked_in || undefined} onClick={() => onClaim("checkin")}>
      {wallet?.checked_in ? <><Check aria-hidden="true" /> 今日已签到</>
        : wallet ? `签到 +${wallet.checkin_coins} 金币` : "签到"}
    </button>
    {wallet && <p className="home-checkin-streak">连续签到 <strong>{wallet.streak}</strong> 天 <small>北京时间</small></p>}
    {!wallet && !rewards.error && <p className="home-reward-message" role="status">正在读取签到…</p>}
    {(action !== "goal" || !wallet) && <RewardFeedback rewards={rewards} />}
  </section>;
}

export function PracticeRewards({ rewards, action, onClaim }: HomeRewardsProps) {
  const { wallet, pending } = rewards;
  const weeklyReady = wallet?.weekly?.goals.some(goal => !goal.claimed && goal.count >= goal.target);
  return <section className="practice-rewards" aria-labelledby="practice-rewards-title">
    <div className="practice-rewards-heading">
      <h3 id="practice-rewards-title"><Coins aria-hidden="true" />练习奖励</h3>
      <Link to={shopHref} className="home-shop-link">
        {wallet ? <span><Coins aria-hidden="true" />{wallet.coins} 金币</span> : <Store aria-hidden="true" />}
        逛商店<ChevronRight aria-hidden="true" />
      </Link>
    </div>
    {wallet ? <>
      <div className="practice-rewards-actions">
        <button type="button" className="ui-secondary" disabled={wallet.goal_claimed || wallet.goal_count < wallet.goal_target || pending} onClick={() => onClaim("goal")}>
          {wallet.goal_claimed ? "今日目标已领奖" : wallet.goal_count < wallet.goal_target
            ? `练习 ${wallet.goal_count}/${wallet.goal_target} · 奖 ${wallet.goal_coins} 金币` : `领目标奖 +${wallet.goal_coins} 金币`}
        </button>
      </div>
      {wallet.weekly && <Link className="home-weekly-link" to={`${shopHref}#weekly-challenges`}>
        本周挑战{weeklyReady && " · 可领奖"}<ChevronRight aria-hidden="true" />
      </Link>}
    </> : null}
    {action === "goal" && wallet && <RewardFeedback rewards={rewards} />}
  </section>;
}
