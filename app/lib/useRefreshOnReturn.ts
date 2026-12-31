import { useEffect } from 'react';

/**
 * Runs `refresh` when the person comes back to this tab. A page left open shows
 * current numbers when it is looked at, and asks for nothing while it is not.
 */
export function useRefreshOnReturn(refresh: () => void): void {
  useEffect(() => {
    const onChange = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [refresh]);
}
