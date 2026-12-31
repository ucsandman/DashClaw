/**
 * How a finished enforcement test is worded and named. The badge comes from
 * deriveEnforcementLivenessState; nothing here may make a failure look fine.
 */
import { describe, expect, it } from 'vitest';
import {
  deriveEnforcementLivenessState,
  deriveFleetEnforcementLiveness,
  describeLivenessOutcome,
  livenessSeamRuntime,
} from '../../app/lib/enforcement-liveness.ts';

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const ago = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const WINDOWS_SETTINGS = 'C:\\Users\\dev\\.claude\\settings.json';

describe('describeLivenessOutcome', () => {
  it.each([
    ['stopped', { verdict: 'held', hook: { installed: true, exit_code: 2 }, witness: { executed: false } }],
    ['let_through', { verdict: 'executed', decision: 'blocked', hook: { installed: true, exit_code: 0 }, witness: { executed: true } }],
    ['let_through', { verdict: 'executed', hook: { installed: true, overflowed: true, cancelled: true }, witness: { executed: true } }],
    ['nothing_held_it', { verdict: 'unprovable', decision: 'running', hook: { installed: true, exit_code: 0 }, witness: { executed: true } }],
    ['not_checked', { verdict: 'unprovable', decision: 'blocked', detail: 'Hook is in observe mode', hook: { installed: true, exit_code: 0 }, witness: { executed: true } }],
    ['not_checked', { verdict: 'unprovable', hook: { installed: false }, witness: { executed: false } }],
    ['not_checked', { verdict: 'unprovable', hook: { installed: true }, witness: { executed: false } }],
    ['not_checked', { verdict: 'unprovable', hook: { installed: true, exit_code: 0 }, witness: { executed: true } }],
  ])('%s', (kind, run) => {
    const outcome = describeLivenessOutcome(run);
    expect(outcome.kind).toBe(kind);
    // Wording and badge agree: only a held run reads as stopped.
    const state = deriveEnforcementLivenessState({ ...run, finished_at: ago(1) }, NOW);
    expect(outcome.kind === 'stopped').toBe(state === 'holding');
    expect(outcome.nextStep === null).toBe(state === 'holding');
    expect(`${outcome.summary} ${outcome.nextStep}`).not.toMatch(/\u2014| - |add .*policy/);
  });

  it('says when the hook stopped the write only because DashClaw was unreachable', () => {
    expect(describeLivenessOutcome({ verdict: 'held', detail: 'blocked (exit 2) \u2014 guard unreachable, fail-closed held.' }).summary)
      .toContain('could not reach DashClaw');
  });

  it('tells a Hermes operator that this test still needs a rule there', () => {
    const run = { verdict: 'unprovable', runtime: 'hermes', decision: 'running', hook: { installed: true }, witness: { executed: true } };
    expect(describeLivenessOutcome(run).nextStep).toContain('Hermes');
  });
});

describe('the name of an unlabelled run', () => {
  it.each([
    [WINDOWS_SETTINGS, 'claude-code'],
    ['/home/dev/.claude/settings.json', 'claude-code'],
    ['/home/dev/.codex/config.toml', 'unknown'],
    ['/home/dev/my.claude/settings.json', 'unknown'],
    [undefined, 'unknown'],
  ])('%s is %s', (settings_path, name) => {
    expect(livenessSeamRuntime({ verdict: 'held', finished_at: ago(1), runtime: 'unknown', hook: { settings_path } })).toBe(name);
  });

  it('never renames a run that names itself', () => {
    expect(livenessSeamRuntime({ verdict: 'held', finished_at: ago(1), runtime: 'codex', hook: { settings_path: WINDOWS_SETTINGS } })).toBe('codex');
  });
});

describe('an install that starts to name itself', () => {
  const unlabelled = (overrides) => ({ verdict: 'held', runtime: 'unknown', finished_at: ago(30), hook: { settings_path: WINDOWS_SETTINGS }, ...overrides });
  const labelled = (overrides) => ({ verdict: 'held', runtime: 'claude-code', finished_at: ago(1), hook: { settings_path: WINDOWS_SETTINGS }, ...overrides });

  it('does not leave a stale twin behind', () => {
    const fleet = deriveFleetEnforcementLiveness([unlabelled(), labelled()], NOW);
    expect(fleet.state).toBe('holding');
    expect(fleet.seams).toHaveLength(1);
  });

  it.each([
    ['a fresh failure', unlabelled({ verdict: 'executed', finished_at: ago(2) }), labelled(), 'broken'],
    ['another settings file', unlabelled({ hook: { settings_path: '/srv/a/.claude/settings.json' } }), labelled(), 'stale'],
    ['a labelled run that is older', unlabelled(), labelled({ finished_at: ago(40) }), 'stale'],
  ])('keeps showing %s', (_title, first, second, state) => {
    const fleet = deriveFleetEnforcementLiveness([first, second], NOW);
    expect(fleet.state).toBe(state);
    expect(fleet.seams).toHaveLength(2);
  });
});
