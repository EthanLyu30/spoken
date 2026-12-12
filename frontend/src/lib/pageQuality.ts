import { reportTiming } from "./telemetry";

// Use one sampling decision per document for both route successes and failures.
// Never submit URLs, resource names, error strings or DOM text.
export const sampleNavigation = import.meta.env.PROD && location.pathname !== "/admin" && Math.random() < 0.1;

export function observePageQuality() {
  if (!sampleNavigation || typeof PerformanceObserver === "undefined") return;
  void import("web-vitals").then(({ onLCP, onINP, onCLS }) => {
    onLCP(({ value }) => reportTiming("page.lcp", value));
    onINP(({ value }) => reportTiming("page.inp", value));
    onCLS(({ value }) => reportTiming("page.cls", 0, { layoutShift: value }));
  }).catch(() => { /* Metrics are optional when the network is unavailable. */ });
}
