import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, BookOpen, Quote, Route, Volume2 } from "lucide-react";
import { DailyScenePick } from "../components/DailyScenePick";
import { DailyGoal } from "../components/DailyGoal";
import { PracticeCheckIn, PracticeRewards, type HomeRewardAction } from "../components/PracticeRewards";
import { BottomNav } from "../components/BottomNav";
import { BackendStatus } from "../components/BackendStatus";
import { PipFeedbackBubble } from "../components/FeedbackEntry";
import { quotes } from "../data/quotes";
import { speakText } from "../lib/speech";
import { useProfileData } from "../hooks/useProfileData";
import { useRewardWallet } from "../hooks/useRewardWallet";
import { useAuth } from "../store/auth";

function preloadScenes() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  if (connection?.saveData) return;
  // Navigation has its own loading and retry UI if this optional preload fails.
  void import("./Scenes").catch(() => undefined);
}

export default function Home() {
  const quote = quotes[Math.floor(Date.now() / 86400000) % quotes.length];
  const owner = useAuth(state => state.user?.id ?? null);
  const generation = useAuth(state => state.generation);
  const { stats, errors, reload } = useProfileData(owner, false);
  const rewards = useRewardWallet(stats?.today_count);
  const [rewardAction, setRewardAction] = useState<HomeRewardAction | null>(null);

  function claimReward(action: HomeRewardAction) {
    if (!rewards.wallet || rewards.pending) return;
    setRewardAction(action);
    void rewards.change(`/${action}?expected_day=${rewards.wallet.date}`, { method: "POST" }, "已领取金币。");
  }

  useEffect(() => {
    // Warm the route the primary action opens after the first paint.
    const idleHost = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (idleHost.requestIdleCallback) {
      const handle = idleHost.requestIdleCallback(preloadScenes, { timeout: 5_000 });
      return () => idleHost.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(preloadScenes, 2_500);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="min-h-screen pb-24 home-page">
      <main id="spoken-main" tabIndex={-1} className="home-main">
        <section className="home-hero" aria-labelledby="home-title">
          <div className="hero-illustration" aria-hidden="true" />
          <PipFeedbackBubble />
          <div className="hero-inner">
            <div className="hero-copy">
              <p className="hero-kicker">PIP 和你一起，每天练习真实的英语对话</p>
              <h1 id="home-title">今天，开口就好。</h1>
              <p className="hero-subtitle">每天一点真实对话，让英语自然一点。</p>
              <div className="hero-actions">
                <div>
                  <Link
                    to="/scenes"
                    className="ui-button"
                    aria-describedby="home-scenes-description"
                    onPointerEnter={preloadScenes}
                    onFocus={preloadScenes}
                    onPointerDown={preloadScenes}
                  >
                    <Route aria-hidden="true" />
                    选个场景
                  </Link>
                  <small id="home-scenes-description">闯关地图 · 自定义场景</small>
                </div>
                <div>
                  <Link to="/words#wordbag-review" className="ui-secondary" aria-describedby="home-words-description">
                    <BookOpen aria-hidden="true" />
                    重温表达
                  </Link>
                  <small id="home-words-description">单词、短语与收藏句</small>
                </div>
              </div>
            </div>
            <PracticeCheckIn key={`${owner ?? "guest"}:${generation}`} streakDays={stats?.streak_days} rewards={rewards} action={rewardAction} onClaim={claimReward} />
          </div>
        </section>
        <div className="mx-auto home-content">
          <div className="home-recommend">
            <DailyScenePick />
            <DailyGoal stats={stats} error={errors.includes("stats")} reload={reload}>
              <PracticeRewards rewards={rewards} action={rewardAction} onClaim={claimReward} />
            </DailyGoal>
          </div>
          <section className="home-quote">
            <h2>
              <Quote aria-hidden="true" />
              每日金句
            </h2>
            <div>
              <p lang="en">{quote.text}</p>
              <small>
                {quote.zh} · {quote.author}
                {quote.source && `《${quote.source}》`}
              </small>
            </div>
            <button
              type="button"
              className="ui-secondary"
              onClick={() => speakText(quote.text)}
            >
              <Volume2 aria-hidden="true" />
              听一听
            </button>
            <Link to="/daily" className="ui-link">
              更多金句
              <ArrowRight aria-hidden="true" />
            </Link>
          </section>
        </div>
      </main>
      <footer className="home-footer">
        <span>Spoken · 和 Pip 一起练英语口语</span>
        <BackendStatus />
      </footer>
      <BottomNav />
    </div>
  );
}
