import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StudyQuery, WordFilters, WordPageQuery } from "../lib/api";
import { getAuthGeneration } from "../lib/authToken";
import { reviewDueAt, type ReviewMode } from "../lib/wordReview";
import { batch, type StudyDeck } from "../lib/wordStudy";
import { useWords } from "../store/words";

type Position = Pick<WordPageQuery, "before" | "after" | "locate">;

/** A cursor belongs to the exact filters that produced it. Keep the active
 * study deck independent of later page refreshes and filter changes. */
export function useWordPage(filters: WordFilters, viewing: boolean, generation: number, now: number) {
  const library = useWords(s => s.library);
  const dirty = useWords(s => s.libraryDirty);
  const refreshing = useWords(s => s.refreshing);
  const error = useWords(s => s.error);
  const requested = useWords(s => s.pageQuery);
  const displayed = useWords(s => s.loadedQuery);
  const [position, move] = useState<Position>({});
  const query = useMemo(() => ({ ...filters, ...position }), [filters, position]);
  const mismatch = JSON.stringify(query) !== JSON.stringify(requested ?? {});
  const stale = !!library && JSON.stringify(query) !== JSON.stringify(displayed ?? {});
  const due = reviewDueAt(library?.next_due_at)?.getTime();
  const expired = due !== undefined && due <= now;
  const checked = useRef<number>();
  const load = useRef<AbortController>();
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    move({});
    checked.current = undefined;
  }, [generation]);

  useEffect(() => {
    if (!viewing || !library) return;
    if (!mismatch && (refreshing || error || (!dirty && (!expired || checked.current === now)))) return;
    const refresh = () => {
      if (getAuthGeneration() !== generation) return;
      if (expired) checked.current = now;
      void useWords.getState().refresh(undefined, query);
    };
    if (mismatch && filters.query !== requested?.query && filters.query) {
      const timer = window.setTimeout(refresh, 180);
      return () => window.clearTimeout(timer);
    }
    refresh();
  }, [viewing, library, mismatch, dirty, refreshing, error, expired, now, query, generation, filters.query, requested?.query]);

  useEffect(() => {
    setMessage("");
    setLoading(false);
    return () => {
      load.current?.abort();
      load.current = undefined;
    };
  }, [generation, filters, viewing]);

  const fetchDeck = useCallback(async (request: StudyQuery, mode: ReviewMode, open: (deck: StudyDeck) => void) => {
    if (load.current || generation !== getAuthGeneration()) return;
    const controller = new AbortController();
    load.current = controller;
    setLoading(true);
    setMessage("");
    try {
      const result = await useWords.getState().study(request, controller.signal);
      if (controller.signal.aborted || generation !== getAuthGeneration()) return;
      if (!result.items.length) {
        setMessage("这一组的安排已更新，请返回列表查看。");
        void useWords.getState().refresh();
        return;
      }
      const deck = batch(result.items, request.size, mode, request.activity);
      if (result.after && result.next_count) {
        deck.next = { count: result.next_count, query: { ...request, as_of: result.as_of, after: result.after } };
      }
      open(deck);
    } catch {
      if (!controller.signal.aborted && generation === getAuthGeneration()) setMessage("暂时没有加载成功，请再试一次。");
    } finally {
      if (controller === load.current) {
        load.current = undefined;
        setLoading(false);
      }
    }
  }, [generation]);

  return { library, move, fetchDeck, message, loading, stale,
    blocked: loading || !!library && (stale || mismatch || refreshing || dirty || error) };
}
