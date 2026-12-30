/**
 * app/lib/repositories/trial-exit.repository.js: the hosted trial exit
 * answers. Pins the allowlist, the comment sanitizer (length cap, control and
 * invisible characters), that nothing identifying is written, that the public
 * counts never carry text, and the operator read.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  TRIAL_EXIT_REASONS,
  TRIAL_EXIT_COMMENT_MAX,
  TRIAL_EXIT_COMMENTS_LIMIT,
  TRIAL_EXIT_DAILY_CEILING,
  TRIAL_EXIT_ORG_ID,
  TRIAL_EXIT_SOURCE,
  isTrialExitReason,
  sanitizeTrialExitComment,
  recordTrialExit,
  getTrialExitReasonCounts,
  getTrialExitCeilingStatus,
  listTrialExitComments,
} from '../../app/lib/repositories/trial-exit.repository.js';
import {
  TRIAL_EXIT_CHOICES,
  TRIAL_EXIT_COMMENT_MAX as UI_COMMENT_MAX,
} from '../../app/connect/trialExitReasons';
import type { SqlTag } from '../../app/lib/types/db';

type Call = { text: string; values: unknown[] };

function makeSqlMock(responses: unknown[][] = []) {
  const queue = [...responses];
  const calls: Call[] = [];
  const fn = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join(' ? '), values });
    return Promise.resolve(queue.shift() ?? []);
  }) as unknown as SqlTag & { calls: Call[] };
  (fn as unknown as { calls: Call[] }).calls = calls;
  (fn as unknown as { query: unknown }).query = vi.fn(async () => []);
  return fn;
}

const cp = (n: number) => String.fromCodePoint(n);

describe('the reason allowlist', () => {
  it('is exactly the six codes, in display order', () => {
    expect([...TRIAL_EXIT_REASONS]).toEqual([
      'just_looking',
      'setup_too_hard',
      'did_not_catch',
      'too_noisy',
      'self_hosting',
      'other',
    ]);
  });

  it('matches the choices the UI offers, code for code, and every choice has a label', () => {
    expect(TRIAL_EXIT_CHOICES.map((c) => c.code)).toEqual([...TRIAL_EXIT_REASONS]);
    expect(TRIAL_EXIT_CHOICES.every((c) => c.label.length > 0)).toBe(true);
    expect(UI_COMMENT_MAX).toBe(TRIAL_EXIT_COMMENT_MAX);
  });

  it('accepts only allowlisted strings', () => {
    for (const reason of TRIAL_EXIT_REASONS) expect(isTrialExitReason(reason)).toBe(true);
    for (const bad of ['', 'Other', 'other ', 'just_looking; DROP TABLE feedback', 'toString', '__proto__', null, undefined, 3, {}, ['other']]) {
      expect(isTrialExitReason(bad)).toBe(false);
    }
  });
});

describe('sanitizeTrialExitComment', () => {
  it('returns null for anything that is not printable text', () => {
    for (const input of [undefined, null, 5, {}, [], '', '   ', '\n\t\r', cp(0) + cp(7) + cp(0x200b)]) {
      expect(sanitizeTrialExitComment(input)).toBeNull();
    }
  });

  it('caps at 500 characters', () => {
    expect(TRIAL_EXIT_COMMENT_MAX).toBe(500);
    expect(sanitizeTrialExitComment('a'.repeat(5000))).toBe('a'.repeat(500));
    expect(sanitizeTrialExitComment('a'.repeat(500))).toBe('a'.repeat(500));
  });

  it('counts the cap by code point and never splits a surrogate pair', () => {
    const out = sanitizeTrialExitComment(cp(0x1f600).repeat(600)) as string;
    expect(Array.from(out)).toHaveLength(500);
    expect(out.isWellFormed()).toBe(true);
  });

  it('strips C0 and C1 control characters and DEL, including NUL', () => {
    const dirty = `ab${cp(0)}c${cp(0x07)}d${cp(0x1b)}[31me${cp(0x7f)}f${cp(0x85)}g${cp(0x9f)}h`;
    expect(sanitizeTrialExitComment(dirty)).toBe('abcd[31mefgh');
  });

  it('strips invisible format characters: zero width, bidi overrides and isolates, BOM', () => {
    const dirty = `safe${cp(0x202e)}txt${cp(0x200b)}a${cp(0x200f)}b${cp(0x2066)}c${cp(0x2069)}d${cp(0x2060)}e`;
    expect(sanitizeTrialExitComment(`${cp(0xfeff)}${dirty}`)).toBe('safetxtabcde');
  });

  it('turns line breaks, tabs and separator characters into single spaces and trims', () => {
    expect(sanitizeTrialExitComment(`  one\r\n\ttwo${cp(0x2028)}three${cp(0x2029)}four   five  `)).toBe(
      'one two three four five',
    );
  });

  it('leaves no control or format character behind for any input', () => {
    const everything = Array.from({ length: 0x2100 }, (_, i) => cp(i)).join('');
    const out = sanitizeTrialExitComment(everything) as string;
    for (const ch of out) {
      const n = ch.codePointAt(0) as number;
      const banned =
        n <= 0x1f || (n >= 0x7f && n <= 0x9f) || (n >= 0x200b && n <= 0x200f) ||
        (n >= 0x2028 && n <= 0x202e) || (n >= 0x2060 && n <= 0x2069) || n === 0xfeff;
      expect(banned, `U+${n.toString(16)}`).toBe(false);
    }
  });

  it('keeps ordinary text, markup characters included, exactly as typed', () => {
    const text = 'It held <script>alert(1)</script> & "rm -rf" but not `git push --force`.';
    expect(sanitizeTrialExitComment(text)).toBe(text);
  });
});

describe('recordTrialExit', () => {
  it('writes reason, sanitized comment, the sentinel org and the source, and nothing else', async () => {
    const sql = makeSqlMock([[{ id: 'fb_exit_x' }]]);
    const result = await recordTrialExit(sql, { reason: 'too_noisy', comment: `  too${cp(0)} many\nprompts  ` });
    expect(result).toEqual({ stored: true });
    expect(sql.calls).toHaveLength(1);
    const { text, values } = sql.calls[0]!;
    expect(text).toContain('INSERT INTO feedback (id, org_id, source, category, comment)');
    // The five inserted values, then the three used by the daily ceiling check.
    expect(values).toHaveLength(8);
    expect(String(values[0])).toMatch(/^fb_exit_[a-f0-9]{24}$/);
    expect(values.slice(1, 5)).toEqual([TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE, 'too_noisy', 'too many prompts']);
    expect(values.slice(5)).toEqual([TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE, TRIAL_EXIT_DAILY_CEILING]);
  });

  it('stores no IP, user agent, cookie or other identifier column', async () => {
    const sql = makeSqlMock([[{ id: 'x' }]]);
    await recordTrialExit(sql, {
      reason: 'other',
      comment: 'hello',
      // Extra fields a careless caller might pass must go nowhere.
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0',
      orgId: 'org_real',
    } as never);
    const { text, values } = sql.calls[0]!;
    expect(text).not.toMatch(/\bip\b|user_agent|agent_id|action_id|created_by|metadata|tags/i);
    expect(JSON.stringify(values)).not.toMatch(/203\.0\.113\.9|Mozilla|org_real/);
    expect(TRIAL_EXIT_ORG_ID).toBe('hosted_trial_exit');
  });

  it('stores a null comment when none is given or nothing printable is left', async () => {
    const sql = makeSqlMock([[{ id: 'a' }], [{ id: 'b' }]]);
    await recordTrialExit(sql, { reason: 'just_looking' });
    await recordTrialExit(sql, { reason: 'just_looking', comment: ` ${cp(0x200b)} ` });
    expect(sql.calls[0]!.values[4]).toBeNull();
    expect(sql.calls[1]!.values[4]).toBeNull();
  });

  it('refuses a reason outside the allowlist without touching the database', async () => {
    const sql = makeSqlMock();
    await expect(recordTrialExit(sql, { reason: 'because' })).rejects.toThrow(/allowlist/);
    await expect(recordTrialExit(sql, {})).rejects.toThrow(/allowlist/);
    expect(sql.calls).toHaveLength(0);
  });

  it('reports stored:false when the instance wide daily ceiling is reached', async () => {
    const sql = makeSqlMock([[]]); // the guarded INSERT inserted nothing
    expect(await recordTrialExit(sql, { reason: 'other' })).toEqual({ stored: false });
    expect(sql.calls[0]!.text).toMatch(/COUNT\(\*\)[\s\S]*INTERVAL '1 day'/);
  });
});

describe('getTrialExitCeilingStatus (operator read)', () => {
  it('reads the same rolling day as the insert guard, scoped to the sentinel org and source', async () => {
    const sql = makeSqlMock([[{ stored_last_day: 3, last_reached_at: null }]]);
    expect(await getTrialExitCeilingStatus(sql)).toEqual({
      ceiling: TRIAL_EXIT_DAILY_CEILING,
      storedLastDay: 3,
      reachedNow: false,
      lastReachedAt: null,
    });
    const { text, values } = sql.calls[0]!;
    expect(text).toMatch(/created_at > NOW\(\) - INTERVAL '1 day'/);
    expect(text).toMatch(/RANGE BETWEEN INTERVAL '1 day' PRECEDING AND CURRENT ROW/);
    expect(values).toEqual([TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE, TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE, TRIAL_EXIT_DAILY_CEILING]);
    // Counts and a timestamp only. The text column is never selected.
    expect(text).not.toMatch(/comment/i);
  });

  it('says the ceiling holds now once a full day of answers is stored', async () => {
    const at = new Date('2026-12-29T10:00:00.000Z');
    const sql = makeSqlMock([[{ stored_last_day: TRIAL_EXIT_DAILY_CEILING, last_reached_at: at }]]);
    expect(await getTrialExitCeilingStatus(sql)).toEqual({
      ceiling: TRIAL_EXIT_DAILY_CEILING,
      storedLastDay: TRIAL_EXIT_DAILY_CEILING,
      reachedNow: true,
      lastReachedAt: '2026-12-29T10:00:00.000Z',
    });
  });

  it('keeps a past episode after the day rolled on, and reads an empty table as never reached', async () => {
    const past = makeSqlMock([[{ stored_last_day: 0, last_reached_at: '2026-12-20T10:00:00.000Z' }]]);
    expect(await getTrialExitCeilingStatus(past)).toMatchObject({ reachedNow: false, lastReachedAt: '2026-12-20T10:00:00.000Z' });
    const empty = makeSqlMock([[]]);
    expect(await getTrialExitCeilingStatus(empty)).toEqual({
      ceiling: TRIAL_EXIT_DAILY_CEILING,
      storedLastDay: 0,
      reachedNow: false,
      lastReachedAt: null,
    });
  });
});

describe('getTrialExitReasonCounts (public aggregate)', () => {
  it('returns every reason in allowlist order with truthful zeros', async () => {
    const sql = makeSqlMock([[{ reason: 'too_noisy', count: '3' }, { reason: 'just_looking', count: 1 }]]);
    expect(await getTrialExitReasonCounts(sql)).toEqual([
      { reason: 'just_looking', count: 1 },
      { reason: 'setup_too_hard', count: 0 },
      { reason: 'did_not_catch', count: 0 },
      { reason: 'too_noisy', count: 3 },
      { reason: 'self_hosting', count: 0 },
      { reason: 'other', count: 0 },
    ]);
  });

  it('never selects the comment column and scopes to the sentinel org and source', async () => {
    const sql = makeSqlMock([[]]);
    await getTrialExitReasonCounts(sql);
    const { text, values } = sql.calls[0]!;
    expect(text).not.toMatch(/comment/i);
    expect(text).toMatch(/GROUP BY category/);
    expect(values).toEqual([TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE]);
  });

  it('drops any stored string that is not an allowlisted code, and never passes text through', async () => {
    const sql = makeSqlMock([[
      { reason: 'other', count: 2, comment: 'my email is stranger@example.com' },
      { reason: 'stranger@example.com wrote this', count: 9 },
      { reason: null, count: 4 },
    ]]);
    const counts = await getTrialExitReasonCounts(sql);
    expect(counts.map((c) => Object.keys(c))).toEqual(Array(6).fill(['reason', 'count']));
    expect(counts.find((c) => c.reason === 'other')!.count).toBe(2);
    expect(JSON.stringify(counts)).not.toMatch(/stranger|example\.com|email/);
  });
});

describe('listTrialExitComments (operator read)', () => {
  it('returns the newest comments, capped at 50, sanitized again on read', async () => {
    const sql = makeSqlMock([[
      { id: 'fb_exit_1', reason: 'did_not_catch', comment: `It missed${cp(0x202e)} a force push`, created_at: new Date('2026-12-20T10:00:00Z') },
      { id: 'fb_exit_2', reason: 'not_a_code', comment: 'x'.repeat(900), created_at: '2026-12-19T10:00:00Z' },
      { id: 'fb_exit_3', reason: 'other', comment: cp(0x200b), created_at: null },
    ]]);
    const rows = await listTrialExitComments(sql, { limit: 500 });
    expect(rows).toEqual([
      { id: 'fb_exit_1', reason: 'did_not_catch', comment: 'It missed a force push', createdAt: '2026-12-20T10:00:00.000Z' },
      { id: 'fb_exit_2', reason: 'other', comment: 'x'.repeat(500), createdAt: '2026-12-19T10:00:00.000Z' },
    ]);
    const { text, values } = sql.calls[0]!;
    expect(text).toMatch(/ORDER BY created_at DESC/);
    expect(TRIAL_EXIT_COMMENTS_LIMIT).toBe(50);
    expect(values).toEqual([TRIAL_EXIT_ORG_ID, TRIAL_EXIT_SOURCE, 50]);
  });
});
