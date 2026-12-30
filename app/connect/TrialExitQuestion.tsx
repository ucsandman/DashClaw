'use client';

import { useId, useState } from 'react';
import { Check } from 'lucide-react';
import {
  TRIAL_EXIT_CHOICES,
  TRIAL_EXIT_COMMENT_LABEL,
  TRIAL_EXIT_COMMENT_MAX,
  TRIAL_EXIT_QUESTION,
} from './trialExitReasons';

type Status = 'idle' | 'sending' | 'sent' | 'dismissed' | 'error';

interface TrialExitQuestionProps {
  /** Called once, when the visitor has answered or dismissed the question. */
  onClosed?: (how: 'answered' | 'dismissed') => void;
}

const SEND_TIMEOUT_MS = 8000;

/*
 * The hosted trial's one exit question. Optional and anonymous: it posts a
 * reason code and an optional short comment to POST /api/hosted/exit, which
 * stores nothing that identifies the sender. It never blocks anything. The
 * visitor has already left, or the trial has already ended, by the time this
 * renders, and "Skip" closes it for good.
 */
export default function TrialExitQuestion({ onClosed }: TrialExitQuestionProps) {
  const [reason, setReason] = useState('');
  const [comment, setComment] = useState('');
  const [status, setStatus] = useState<Status>('idle');
  const formId = useId();
  const commentId = `${formId}-comment`;
  const hintId = `${formId}-hint`;

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!reason || status === 'sending') return;
    setStatus('sending');
    // A request that never settles must not leave the form stuck in
    // "Sending" with Skip disabled, so it is abandoned after a few seconds.
    const controller = new AbortController();
    const giveUp = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await fetch('/api/hosted/exit', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason, comment: comment.trim() ? comment : undefined }),
        signal: controller.signal,
      });
      if (!res.ok) {
        setStatus('error');
        return;
      }
      setStatus('sent');
      onClosed?.('answered');
    } catch (err) {
      console.warn('[connect] trial exit answer was not sent:', (err as Error)?.message);
      setStatus('error');
    } finally {
      clearTimeout(giveUp);
    }
  }

  function onDismiss() {
    setStatus('dismissed');
    onClosed?.('dismissed');
  }

  if (status === 'dismissed') return null;

  if (status === 'sent') {
    return (
      <p role="status" className="mt-5 flex items-center gap-2 text-sm text-text-secondary">
        <Check size={16} className="shrink-0 text-success" aria-hidden="true" />
        Thanks. Your answer was sent.
      </p>
    );
  }

  const sending = status === 'sending';

  return (
    <form
      onSubmit={onSubmit}
      aria-describedby={hintId}
      className="mt-5 rounded-2xl border border-border bg-surface-tertiary p-5"
    >
      <fieldset disabled={sending} className="min-w-0">
        <legend className="text-base font-semibold text-text-primary">{TRIAL_EXIT_QUESTION}</legend>
        <p id={hintId} className="mt-1 max-w-2xl text-xs leading-relaxed text-text-tertiary">
          One optional question. It is anonymous: no account, no email, and nothing that
          identifies you is stored.
        </p>
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {TRIAL_EXIT_CHOICES.map((choice) => (
            <label
              key={choice.code}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 text-sm transition-colors ${
                reason === choice.code
                  ? 'border-border-active bg-surface-secondary text-text-primary'
                  : 'border-border text-text-secondary hover:border-border-hover hover:text-text-primary'
              }`}
            >
              <input
                type="radio"
                name="trial-exit-reason"
                value={choice.code}
                checked={reason === choice.code}
                onChange={() => setReason(choice.code)}
                className="mt-1 h-3.5 w-3.5 shrink-0 accent-brand"
              />
              <span>{choice.label}</span>
            </label>
          ))}
        </div>
        <label htmlFor={commentId} className="mt-4 block text-xs font-medium text-text-secondary">
          {TRIAL_EXIT_COMMENT_LABEL}
        </label>
        <textarea
          id={commentId}
          value={comment}
          onChange={(event) => setComment(event.target.value.slice(0, TRIAL_EXIT_COMMENT_MAX))}
          maxLength={TRIAL_EXIT_COMMENT_MAX}
          rows={3}
          className="mt-1.5 block w-full resize-y rounded-lg border border-border bg-surface-primary p-3 text-sm leading-relaxed text-text-primary placeholder:text-text-tertiary focus:border-border-active"
        />
        <p className="mt-1 text-right text-[11px] tabular-nums text-text-tertiary" aria-hidden="true">
          {comment.length} / {TRIAL_EXIT_COMMENT_MAX}
        </p>
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!reason || sending}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-secondary px-4 py-2 text-sm font-semibold text-text-primary transition-colors hover:border-border-hover disabled:cursor-not-allowed disabled:opacity-60"
        >
          {sending ? 'Sending' : 'Send answer'}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          disabled={sending}
          className="rounded-lg px-2 py-2 text-sm text-text-tertiary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-60"
        >
          Skip
        </button>
        {status === 'error' ? (
          <p role="alert" className="text-xs text-error">
            Your answer was not sent. Try again, or skip it.
          </p>
        ) : null}
      </div>
    </form>
  );
}
