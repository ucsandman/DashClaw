'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import TrialExitQuestion from './TrialExitQuestion';
import {
  clearTrialExitMemory,
  readTrialExitMemory,
  subscribeTrialExitMemory,
} from './trialExitStorage';

type Variant = 'expired' | 'stored-expired' | 'left';

interface TrialExitNoticeProps {
  /**
   * The server knows the trial is over: the middleware redirected a dead
   * trial cookie to /connect?trial=expired and no live workspace resolved.
   */
  expired: boolean;
  /** Hosted instance. The exit question and the browser memory only exist there. */
  hosted: boolean;
  /**
   * The browser holds some other signed-in session (the owner of a claimed
   * workspace, the operator). They have not gone anywhere, so the browser
   * memory of an old trial must not ask them why they left.
   */
  signedIn: boolean;
}

const COPY: Record<Variant, { eyebrow: string; title: string; body: string }> = {
  expired: {
    eyebrow: 'Trial ended',
    title: 'This trial workspace is no longer available.',
    body:
      'Trial workspaces are time-boxed and removed after they expire, along with their data. ' +
      'You can mint a fresh workspace below and be governing an agent again in under a minute.',
  },
  'stored-expired': {
    eyebrow: 'Trial ended',
    title: 'The trial you opened in this browser has ended.',
    body:
      'Trial workspaces are time-boxed. An unclaimed workspace is removed after it expires, ' +
      'along with its data. A claimed workspace is not affected. You can mint a fresh workspace below.',
  },
  left: {
    eyebrow: 'Left workspace',
    title: 'You left the trial workspace in this browser.',
    body:
      'This browser no longer holds its session. A claimed workspace, a saved API key, and an ' +
      'exported record are not affected. You can mint a fresh workspace below.',
  },
};

const noMemory = () => null;
const subscribeNever = () => () => undefined;

/*
 * The honest "your trial is over" notice on /connect, with the one exit
 * question inside it. Rendered only when the page resolved NO active trial
 * workspace. Three ways in:
 *   expired         the server says so (?trial=expired from the middleware)
 *   stored-expired  this browser remembers a trial end time that has passed
 *                   (the trial cookie expires with the trial, so an expired
 *                   visitor is otherwise indistinguishable from a new one)
 *   left            the visitor just confirmed "Leave anyway"
 * Answering or skipping the question clears the browser memory, so the
 * question is never asked twice.
 */
export default function TrialExitNotice({ expired, hosted, signedIn }: TrialExitNoticeProps) {
  const remembered = useSyncExternalStore(subscribeTrialExitMemory, readTrialExitMemory, noMemory);
  // The question needs JavaScript to send anything, so it only renders once
  // the page is interactive. Without it the notice still reads correctly.
  const interactive = useSyncExternalStore(subscribeNever, () => true, () => false);
  // Latched when the visitor answers or skips: the memory is cleared at that
  // moment, and the notice (with its thank you line) must not vanish with it.
  const [closedAs, setClosedAs] = useState<Variant | null>(null);

  const useMemory = hosted && !signedIn;

  useEffect(() => {
    // A signed-in visitor still has a workspace. Whatever this browser
    // remembers about an old trial no longer applies to them.
    if (hosted && signedIn) clearTrialExitMemory();
  }, [hosted, signedIn]);

  const variant: Variant | null = closedAs ?? (expired ? 'expired' : useMemory ? remembered : null);
  if (!variant) return null;

  const copy = COPY[variant];

  return (
    <section
      aria-labelledby="trial-exit-notice-title"
      className="mb-10 rounded-3xl border border-border bg-surface-secondary p-6 sm:p-8"
    >
      <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-text-tertiary">
        {copy.eyebrow}
      </p>
      <h2 id="trial-exit-notice-title" className="mt-3 text-2xl font-semibold tracking-tight text-text-primary">
        {copy.title}
      </h2>
      <p className="mt-2 max-w-2xl text-sm text-text-secondary leading-relaxed">{copy.body}</p>
      {hosted && !signedIn && interactive ? (
        <TrialExitQuestion
          onClosed={() => {
            setClosedAs(variant);
            clearTrialExitMemory();
          }}
        />
      ) : null}
    </section>
  );
}
