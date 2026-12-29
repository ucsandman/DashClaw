/*
 * Browser storage for the trial exit question. Every function here is safe to
 * call when storage is missing or blocked (private mode, a strict cookie
 * setting, server rendering): it reports "nothing stored" and moves on. The
 * values never leave the browser.
 */
import { TRIAL_ENDS_AT_STORAGE_KEY, TRIAL_LEFT_STORAGE_KEY } from './trialExitReasons';

/**
 * Remember when this browser's trial ends. Called while /connect renders with
 * an active trial workspace, and once when a workspace is minted. A value
 * that is not a date is ignored.
 */
export function rememberTrialEndsAt(trialEndsAt) {
  const ms = typeof trialEndsAt === 'string' || trialEndsAt instanceof Date ? new Date(trialEndsAt).getTime() : NaN;
  if (!Number.isFinite(ms)) return false;
  try {
    window.localStorage.setItem(TRIAL_ENDS_AT_STORAGE_KEY, new Date(ms).toISOString());
    return true;
  } catch {
    return false;
  }
}

/** The visitor confirmed "Leave anyway". Synchronous, so it never delays the navigation. */
export function markTrialLeft() {
  try {
    window.sessionStorage.setItem(TRIAL_LEFT_STORAGE_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/** A live trial workspace is on screen, so any earlier "left" mark is stale. */
export function clearTrialLeft() {
  try {
    window.sessionStorage.removeItem(TRIAL_LEFT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

/** The question was answered or dismissed, or no longer applies. Forget everything. */
export function clearTrialExitMemory() {
  let cleared = true;
  try {
    window.localStorage.removeItem(TRIAL_ENDS_AT_STORAGE_KEY);
  } catch {
    cleared = false;
  }
  return clearTrialLeft() && cleared;
}

/**
 * What this browser remembers about a trial it no longer holds:
 *   'left'           the visitor just confirmed "Leave anyway"
 *   'stored-expired' the remembered trial end time has passed
 *   null             nothing to say
 * Only meaningful when the page rendered with NO active trial workspace.
 */
export function readTrialExitMemory(now = Date.now()) {
  try {
    if (window.sessionStorage.getItem(TRIAL_LEFT_STORAGE_KEY) === '1') return 'left';
  } catch {
    return null;
  }
  try {
    const raw = window.localStorage.getItem(TRIAL_ENDS_AT_STORAGE_KEY);
    if (!raw) return null;
    const endsAt = Date.parse(raw);
    if (!Number.isFinite(endsAt)) return null;
    return now >= endsAt ? 'stored-expired' : null;
  } catch {
    return null;
  }
}

/** useSyncExternalStore subscription: another tab changing storage re-reads the memory. */
export function subscribeTrialExitMemory(onChange) {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
}
