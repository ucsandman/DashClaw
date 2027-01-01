import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_MARK, runInstallCommand, unexpectedSourceBuild } from '../../scripts/farm/cell-driver.mjs';

// No oc_live_ prefix, so the pattern in scrub() cannot be what hides it. The
// `$&` would paste the mark back in if the key were used as a replace pattern.
const KEY = 'fixture$&key-without-prefix';

describe('the farm cell driver', () => {
  afterEach(() => vi.restoreAllMocks());

  it('hands the key to the installer and never to the log', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const run = vi.fn(() => ({ code: 0, stdout: '', stderr: '' }));
    const command = `dashclaw install openclaw --api-key ${API_KEY_MARK} --agent-id farm-openclaw`;
    runInstallCommand('lx-cell', command, { apiKey: KEY, timeoutMs: 5 }, run);

    expect(run.mock.calls).toEqual([[`dashclaw install openclaw --api-key ${KEY} --agent-id farm-openclaw`, { timeoutMs: 5 }]]);
    const printed = log.mock.calls.flat().join('\n');
    expect(printed).not.toContain(KEY);
    // Which cell, which step and which command are still there.
    expect(printed).toBe('FARM_STEP lx-cell install_agent dashclaw install openclaw --api-key oc_live_*** --agent-id farm-openclaw');
  });

  it('a release install that built the app from source is not a pass', () => {
    const run = { pass: true, app_requested: 'release', app_served: 'source', cli: { version: '1.2.3', has_prebuilt: true }, t_health: 231.6 };
    expect(unexpectedSourceBuild(run)).toMatch(/built from source \(healthy after 231\.6s\)/);
    // Each of these is as it should be, or has already failed for another reason.
    expect(unexpectedSourceBuild({ ...run, app_served: 'prebuilt' })).toBeNull();
    expect(unexpectedSourceBuild({ ...run, app_requested: 'source' })).toBeNull();
    expect(unexpectedSourceBuild({ ...run, cli: { version: '0.1.0', has_prebuilt: false } })).toBeNull();
    expect(unexpectedSourceBuild({ ...run, pass: false })).toBeNull();
  });

  it('still runs when it is started as a program', () => {
    const run = spawnSync(process.execPath, ['scripts/farm/cell-driver.mjs', '--no-such-flag'], { encoding: 'utf8' });
    expect([run.status, run.stderr.trim()]).toEqual([2, 'Unknown flag: --no-such-flag']);
  });
});
