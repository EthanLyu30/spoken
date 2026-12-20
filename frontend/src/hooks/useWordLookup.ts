import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getAuthGeneration, subscribeAuthGeneration } from "../lib/authToken";
import { useWords } from "../store/words";

/** Pass a single expression or a memoized batch. Keep reading the live store
 * for matches so an optimistic removal cannot be undone by a stale snapshot. */
export function useWordLookup(input: string | string[], insensitive = false) {
  const lookup = useWords(s => s.lookup);
  // The legacy array response is complete. A paged library always has metadata.
  const complete = useWords(s => s.fetchedOnce && !s.library && !s.error);
  const generation = useSyncExternalStore(subscribeAuthGeneration, getAuthGeneration, getAuthGeneration);
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({
    texts: complete ? [] : [...new Set(typeof input === "string" ? [input] : input)].filter(Boolean),
    insensitive, generation, attempt,
  }), [input, insensitive, generation, attempt, complete]);
  const [result, setResult] = useState<{ request: typeof request; failed: boolean }>();

  useEffect(() => {
    if (!request.texts.length || request.generation !== getAuthGeneration()) return;
    const controller = new AbortController();
    const finish = (failed: boolean) => {
      if (!controller.signal.aborted && request.generation === getAuthGeneration()) setResult({ request, failed });
    };
    void lookup(request.texts, request.insensitive, controller.signal).then(() => finish(false), () => finish(true));
    return () => controller.abort();
  }, [lookup, request]);

  return {
    ready: !request.texts.length || (result?.request === request && !result.failed),
    failed: result?.request === request && result.failed,
    retry: () => setAttempt(n => n + 1),
  };
}
