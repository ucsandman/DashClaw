'use client';

import { useEffect } from 'react';
import { clearTrialLeft, rememberTrialEndsAt } from './trialExitStorage';

interface TrialEndsAtMarkerProps {
  trialEndsAt: string | null;
}

/*
 * Renders nothing. While /connect shows an active trial workspace, this
 * remembers the trial end time in the browser (localStorage) so the same
 * browser can be shown the honest "trial ended" notice, and its one exit
 * question, after the trial cookie has expired along with the trial. The
 * value is never sent anywhere.
 */
export default function TrialEndsAtMarker({ trialEndsAt }: TrialEndsAtMarkerProps) {
  useEffect(() => {
    clearTrialLeft();
    if (trialEndsAt) rememberTrialEndsAt(trialEndsAt);
  }, [trialEndsAt]);
  return null;
}
