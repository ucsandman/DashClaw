import { afterEach, describe, expect, it, vi } from 'vitest';

const { connect } = vi.hoisted(() => ({ connect: vi.fn(() => Object.assign(async () => [], { unsafe: async () => [], end: async () => {} })) }));
vi.mock('postgres', () => ({ default: connect }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('database notices', () => {
  it('hides "already exists, skipping" and still prints warnings', async () => {
    vi.stubEnv('DATABASE_URL', 'postgresql://u:p@localhost:5432/x');
    vi.stubEnv('DASHCLAW_DB_DRIVER', 'postgres');
    vi.resetModules();
    const { getSql } = await import('../../app/lib/db');
    getSql();
    const { onnotice } = connect.mock.calls.at(-1)[1];

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onnotice({ severity: 'NOTICE', message: 'relation "x" already exists, skipping' });
    expect(warn).not.toHaveBeenCalled();
    onnotice({ severity: 'WARNING', message: 'disk is nearly full' });
    expect(warn).toHaveBeenCalledWith('[db] WARNING: disk is nearly full');
  });
});
