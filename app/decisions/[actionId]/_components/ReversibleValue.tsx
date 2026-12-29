'use client';

import { describeDecision } from './helpers';

interface ReversibleValueProps {
  action: any;
  guardDecision: any;
}

/**
 * The Reversible tile. `action.reversible` is the agent's own claim and is yes
 * unless it says otherwise, so the guard's reading wins when it is a no: the
 * same reading that prints "This cannot be undone." further down the page.
 */
export default function ReversibleValue({ action, guardDecision }: ReversibleValueProps) {
  const yes = Boolean(action.reversible) && !(guardDecision && describeDecision(action, guardDecision).reversible === false);
  return (
    <div className={`text-2xl font-semibold tabular-nums ${yes ? 'text-success' : 'text-error'}`}>
      {yes ? 'Yes' : 'No'}
    </div>
  );
}
