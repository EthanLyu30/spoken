import { Component, Suspense, useEffect, type PropsWithChildren, type ReactNode } from "react";
import { sampleNavigation } from "../lib/pageQuality";
import { reportTiming } from "../lib/telemetry";

export function RouteLoaded({ onReady }: { onReady: () => void }) {
  useEffect(onReady, [onReady]);
  return null;
}

export class RouteErrorBoundary extends Component<PropsWithChildren<{ fallback?: ReactNode }>, { failed: boolean }> {
  override state = { failed: false };
  private readonly started = performance.now();
  private reported = false;

  private finish = (outcome: "ok" | "error") => {
    if (this.reported) return;
    this.reported = true;
    if (sampleNavigation) reportTiming("page.load", performance.now() - this.started, { outcome });
  };

  private ready = () => this.finish("ok");

  override componentDidCatch() {
    this.finish("error");
    reportTiming("page.error", 0, { outcome: "error" });
  }

  static getDerivedStateFromError() { return { failed: true }; }

  override render() {
    if (!this.state.failed) return <Suspense fallback={this.props.fallback}>
      {this.props.children}
      <RouteLoaded onReady={this.ready} />
    </Suspense>;
    return (
      <main role="alert" className="mx-auto max-w-xl px-6 py-16 text-center">
        <h1 className="font-display text-2xl font-semibold text-ink">页面暂时没有加载出来</h1>
        <p className="mt-3 text-muted">可能刚刚发布了新版本，重新加载后继续。</p>
        <a className="ui-button mx-auto mt-6" href={`${window.location.pathname}${window.location.search}${window.location.hash}`}>
          重新加载页面
        </a>
        <a className="ui-link mx-auto mt-4" href="/">返回首页</a>
      </main>
    );
  }
}
