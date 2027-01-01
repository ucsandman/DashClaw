import type { ReactNode } from 'react';
import Link from 'next/link';
import InlineCopyCommand from '../components/InlineCopyCommand';

/**
 * Shown when this server cannot give out a trial: places full, signups paused
 * or slowed, or the server failing. Says why, then offers the way in that does
 * not need this server.
 */
export default function TrialUnavailable({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="rounded-2xl border border-border bg-surface-tertiary p-5">
      <p className="text-sm font-semibold text-text-primary">{children}</p>
      <p className="mt-2 text-sm text-text-secondary">
        You can run DashClaw on your own computer instead. It is one command, it needs Node.js 20.9 or newer, and there is no account.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <InlineCopyCommand command="npx dashclaw up" highlight />
        <Link href="/self-host" className="text-sm text-brand hover:underline">
          Other ways to run it
        </Link>
      </div>
    </div>
  );
}
