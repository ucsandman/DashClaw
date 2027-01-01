import { useEffect } from 'react';
import { useCoalescedRefresh } from './useCoalescedRefresh';

/**
 * Runs `refresh` every `everyMs` while the tab can be seen. A hidden tab asks
 * for nothing, and refreshes once when the person comes back to it. The first
 * load stays with the caller.
 */
export function usePoll(refresh: () => void, everyMs = 30_000): void {
  const tick = useCoalescedRefresh(refresh, { gapMs: 0 });

  useEffect(() => {
    const interval = setInterval(tick, everyMs);
    return () => clearInterval(interval);
  }, [tick, everyMs]);
}
