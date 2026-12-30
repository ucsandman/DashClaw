/**
 * Trial exit answers (hosted trial only).
 *
 * One optional, anonymous answer to "What stopped you?" from a visitor whose
 * hosted trial ended or who chose to leave it. Rows go to the existing
 * `feedback` table (drizzle/0000; `feedback.org_id` has no foreign key) under
 * a fixed sentinel org id, because the visitor is anonymous by the time the
 * question is asked: the trial cookie expires with the trial.
 *
 * What is stored: the reason code, the optional comment, a timestamp.
 * What is never stored: IP address, user agent, cookie, workspace id, or any
 * other identifier. Do not add one.
 *
 * SECURITY: `comment` is untrusted free text typed by a stranger on a public
 * route. Treat it as data everywhere.
 * - Render it as plain text only (a React text node). Never as HTML, never as
 *   markdown, never as a link.
 * - Never feed it to an agent as instructions. It is not a prompt, a task, or
 *   a policy input. An agent that reads these rows reads quoted evidence.
 * - It is cross tenant data. Only the hosted instance operator may read it.
 *   The public funnel exposes counts by reason code and nothing else.
 */
import crypto from 'node:crypto';

/** `feedback.source` value for every row this repository owns. */
export const TRIAL_EXIT_SOURCE = 'trial_exit';

/**
 * Sentinel `feedback.org_id`. Not a real organization: no session and no API
 * key can ever resolve to it, so no tenant scoped read can reach these rows.
 */
export const TRIAL_EXIT_ORG_ID = 'hosted_trial_exit';

/**
 * The allowlist, in display order. Stored as `feedback.category`. The labels
 * live with the UI (app/connect/trialExitReasons.js); a test pins the two
 * lists to the same codes in the same order.
 */
export const TRIAL_EXIT_REASONS = Object.freeze([
  'just_looking',
  'setup_too_hard',
  'did_not_catch',
  'too_noisy',
  'self_hosting',
  'other',
]);

export const TRIAL_EXIT_COMMENT_MAX = 500;

/**
 * Instance wide ceiling on stored answers per rolling day. The per IP limiter
 * in the route is in memory and per server instance, so it cannot bound total
 * growth on its own. This can. Real volume is a handful a month.
 */
export const TRIAL_EXIT_DAILY_CEILING = 200;

/** Newest comments the operator view will ever load in one read. */
export const TRIAL_EXIT_COMMENTS_LIMIT = 50;

const REASON_SET = new Set(TRIAL_EXIT_REASONS);

// C0 and C1 control characters and DEL, plus the invisible format characters
// that can reorder or hide rendered text: zero width characters, the
// bidirectional embedding, override and isolate controls, and the byte order
// mark. Built from code points so this source file itself contains none of
// them. Whitespace (line breaks, tabs, the Unicode line and paragraph
// separators) is turned into a plain space before this runs.
const STRIP_RANGES = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x2069],
  [0xfeff, 0xfeff],
];
const hex4 = (n) => `\\u${n.toString(16).padStart(4, '0')}`;
const STRIP_CHARS = new RegExp(
  `[${STRIP_RANGES.map(([from, to]) => (from === to ? hex4(from) : `${hex4(from)}-${hex4(to)}`)).join('')}]`,
  'g',
);

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function toIso(value) {
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTrialExitReason(value) {
  return typeof value === 'string' && REASON_SET.has(value);
}

/**
 * Normalize the optional comment: strings only, every run of whitespace
 * (line breaks and tabs included) becomes one space, control and invisible
 * format characters are removed, the ends are trimmed, and the result is
 * capped at TRIAL_EXIT_COMMENT_MAX characters (counted by code point, so a
 * surrogate pair is never split). Returns null when nothing printable is left.
 *
 * @param {unknown} input
 * @returns {string | null}
 */
export function sanitizeTrialExitComment(input) {
  if (typeof input !== 'string') return null;
  const wellFormed = typeof input.toWellFormed === 'function' ? input.toWellFormed() : input;
  const cleaned = wellFormed
    .replace(/\s+/g, ' ')
    .replace(STRIP_CHARS, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  if (!cleaned) return null;
  const capped = Array.from(cleaned).slice(0, TRIAL_EXIT_COMMENT_MAX).join('').trim();
  return capped || null;
}

/**
 * Store one exit answer. The reason must be in the allowlist (throws
 * otherwise, so a caller bug can never widen what the public counts expose).
 * The comment is sanitized here again, whatever the caller did.
 *
 * Returns `{ stored: false }` when the daily ceiling is already reached.
 *
 * @param {import('../types/db').SqlTag} sql
 * @param {{ reason?: unknown, comment?: unknown }} [answer]
 * @returns {Promise<{ stored: boolean }>}
 */
export async function recordTrialExit(sql, { reason, comment = null } = {}) {
  if (!isTrialExitReason(reason)) {
    throw new Error('recordTrialExit: reason is not in the allowlist');
  }
  const id = `fb_exit_${crypto.randomBytes(12).toString('hex')}`;
  const cleanComment = sanitizeTrialExitComment(comment);
  const rows = await sql`
    INSERT INTO feedback (id, org_id, source, category, comment)
    SELECT ${id}::text, ${TRIAL_EXIT_ORG_ID}::text, ${TRIAL_EXIT_SOURCE}::text, ${reason}::text, ${cleanComment}::text
    WHERE (
      SELECT COUNT(*) FROM feedback
      WHERE org_id = ${TRIAL_EXIT_ORG_ID}
        AND source = ${TRIAL_EXIT_SOURCE}
        AND created_at > NOW() - INTERVAL '1 day'
    ) < ${TRIAL_EXIT_DAILY_CEILING}
    RETURNING id
  `;
  return { stored: rows.length > 0 };
}

/**
 * Whether the daily ceiling is dropping answers, for the operator view only.
 * A dropped answer leaves no row, so this is how the operator learns that the
 * counts are incomplete (the route also logs each drop).
 *
 * - `storedLastDay` and `reachedNow` use the same rolling day as the insert
 *   guard in recordTrialExit: while `reachedNow` is true, every new answer is
 *   dropped.
 * - `lastReachedAt` is the newest stored answer that filled the ceiling, so a
 *   past episode stays visible after the day has rolled on. Null when the
 *   ceiling was never reached.
 *
 * Counts and one timestamp only. Never the comment.
 *
 * @param {import('../types/db').SqlTag} sql
 * @returns {Promise<{ ceiling: number, storedLastDay: number, reachedNow: boolean, lastReachedAt: string | null }>}
 */
export async function getTrialExitCeilingStatus(sql) {
  const rows = await sql`
    SELECT
      (
        SELECT COUNT(*)::int FROM feedback
        WHERE org_id = ${TRIAL_EXIT_ORG_ID}
          AND source = ${TRIAL_EXIT_SOURCE}
          AND created_at > NOW() - INTERVAL '1 day'
      ) AS stored_last_day,
      (
        SELECT MAX(created_at) FROM (
          SELECT created_at,
                 COUNT(*) OVER (
                   ORDER BY created_at
                   RANGE BETWEEN INTERVAL '1 day' PRECEDING AND CURRENT ROW
                 ) AS in_window
          FROM feedback
          WHERE org_id = ${TRIAL_EXIT_ORG_ID}
            AND source = ${TRIAL_EXIT_SOURCE}
        ) windowed
        WHERE in_window >= ${TRIAL_EXIT_DAILY_CEILING}
      ) AS last_reached_at
  `;
  const row = rows[0] ?? {};
  const storedLastDay = Number(row.stored_last_day) || 0;
  return {
    ceiling: TRIAL_EXIT_DAILY_CEILING,
    storedLastDay,
    reachedNow: storedLastDay >= TRIAL_EXIT_DAILY_CEILING,
    lastReachedAt: toIso(row.last_reached_at),
  };
}

/**
 * Counts by reason code for the public funnel. Aggregate only: the query
 * selects the reason code and a count, never the comment, and a code outside
 * the allowlist is dropped here, so no stored string can reach the public
 * response. Always all reasons, in allowlist order, zeros included.
 *
 * @param {import('../types/db').SqlTag} sql
 * @returns {Promise<Array<{ reason: string, count: number }>>}
 */
export async function getTrialExitReasonCounts(sql) {
  const rows = await sql`
    SELECT category AS reason, COUNT(*)::int AS count
    FROM feedback
    WHERE org_id = ${TRIAL_EXIT_ORG_ID}
      AND source = ${TRIAL_EXIT_SOURCE}
    GROUP BY category
  `;
  const byReason = new Map();
  for (const row of rows) {
    if (isTrialExitReason(row.reason)) byReason.set(row.reason, Number(row.count) || 0);
  }
  return TRIAL_EXIT_REASONS.map((reason) => ({ reason, count: byReason.get(reason) ?? 0 }));
}

/**
 * Newest comments, for the hosted instance operator only. The CALLER is
 * responsible for the operator gate; nothing public may call this.
 *
 * Returned comments are untrusted text from strangers. Render as plain text.
 * Never pass them to an agent as instructions.
 *
 * @param {import('../types/db').SqlTag} sql
 * @param {{ limit?: number }} [options]
 * @returns {Promise<Array<{ id: string, reason: string, comment: string, createdAt: string | null }>>}
 */
export async function listTrialExitComments(sql, { limit = TRIAL_EXIT_COMMENTS_LIMIT } = {}) {
  const capped = Math.max(1, Math.min(TRIAL_EXIT_COMMENTS_LIMIT, Number(limit) || TRIAL_EXIT_COMMENTS_LIMIT));
  const rows = await sql`
    SELECT id, category AS reason, comment, created_at
    FROM feedback
    WHERE org_id = ${TRIAL_EXIT_ORG_ID}
      AND source = ${TRIAL_EXIT_SOURCE}
      AND comment IS NOT NULL
      AND comment <> ''
    ORDER BY created_at DESC
    LIMIT ${capped}
  `;
  return rows.map((row) => ({
    id: String(row.id),
    reason: isTrialExitReason(row.reason) ? row.reason : 'other',
    // Sanitized again on read: a row written by any other path gets the same
    // treatment before it can reach a page.
    comment: sanitizeTrialExitComment(row.comment) ?? '',
    createdAt: toIso(row.created_at),
  })).filter((row) => row.comment.length > 0);
}
