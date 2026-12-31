import { useCallback, useEffect, useRef } from 'react';
import { useRefreshOnReturn } from './useRefreshOnReturn';

/** How far apart background refreshes of one surface are, at the closest. */
export const LIVE_REFRESH_GAP_MS = 6000;

/**
 * Wraps a background refresh so that realtime events cannot multiply it. One
 * governed tool call sends about three events, and a refresh per event took the
 * dashboard past its own per-address rate limit (100 requests a path a minute).
 *
 * The first request after a quiet spell runs at once. The rest of a burst
 * becomes one run when the gap is over, so the last change is never lost. A tab
 * nobody can see asks for nothing and refreshes when it is looked at, unless
 * `whileHidden` is set.
 */
export function useCoalescedRefresh(
  refresh: () => void,
  { gapMs = LIVE_REFRESH_GAP_MS, whileHidden = false }: { gapMs?: number; whileHidden?: boolean } = {},
): () => void {
  const latest = useRef(refresh);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRun = useRef(-Infinity);
  const missed = useRef(false);

  useEffect(() => { latest.current = refresh; }, [refresh]);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  const run = useCallback(() => {
    timer.current = null;
    if (!whileHidden && document.visibilityState === 'hidden') {
      missed.current = true;
      return;
    }
    missed.current = false;
    lastRun.current = Date.now();
    latest.current();
  }, [whileHidden]);

  const request = useCallback(() => {
    if (timer.current) return;
    const wait = lastRun.current + gapMs - Date.now();
    if (wait <= 0) run();
    else timer.current = setTimeout(run, wait);
  }, [gapMs, run]);

  useRefreshOnReturn(useCallback(() => { if (missed.current) request(); }, [request]));

  return request;
}
