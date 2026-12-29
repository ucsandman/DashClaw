import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import snapshot from '@/lib/compat/snapshot.json';
import { DEFAULT_COMPAT_SOURCE_URL, loadCompatTable, parseCompatTable, plainNote } from '@/lib/compat/table';

type Mutable = Record<string, any>;
const RUN_URL = 'https://github.com/ucsandman/DashClaw/actions/runs/1';
const remote = (change: (table: Mutable) => void = () => {}): Mutable => {
  const table = structuredClone(snapshot) as Mutable;
  table.generated_at = '2027-01-02T03:04:05.000Z';
  table.run_url = RUN_URL;
  change(table);
  return table;
};
const NOW = Date.parse('2027-01-02T04:04:05.000Z');

const fetchMock = vi.fn();
const respond = (body: unknown, init?: ResponseInit) =>
  fetchMock.mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), init));

beforeEach(() => {
  vi.stubEnv('AGENT_COMPAT_SOURCE_URL', '');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('loadCompatTable', () => {
  it('returns the published table when it is valid', async () => {
    respond(remote());
    const result = await loadCompatTable(NOW);
    expect(result.origin).toBe('remote');
    expect(result.table.generated_at).toBe('2027-01-02T03:04:05.000Z');
    expect(result.table.run_url).toBe(RUN_URL);
    expect(result.ageMs).toBe(3_600_000);
    expect(fetchMock).toHaveBeenCalledWith(DEFAULT_COMPAT_SOURCE_URL, expect.objectContaining({ next: { revalidate: 900 } }));
  });

  it('reads the address from AGENT_COMPAT_SOURCE_URL', async () => {
    vi.stubEnv('AGENT_COMPAT_SOURCE_URL', 'https://example.test/table.json');
    respond(remote());
    await loadCompatTable(NOW);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://example.test/table.json');
  });

  it.each<[string, () => void]>([
    ['the shape is invalid', () => respond({ schema: 2, runtimes: [] })],
    ['the body is not JSON', () => respond('<html></html>')],
    ['the source answers 404', () => respond(remote(), { status: 404 })],
    ['the fetch fails', () => fetchMock.mockRejectedValue(new Error('timeout'))],
  ])('falls back to the committed snapshot and says so when %s', async (_name, arrange) => {
    arrange();
    const result = await loadCompatTable(NOW);
    expect(result.origin).toBe('snapshot');
    expect(result.table.generated_at).toBe(snapshot.generated_at);
  });
});

describe('parseCompatTable', () => {
  it('accepts the committed snapshot', () => {
    expect(parseCompatTable(snapshot)).not.toBeNull();
  });

  it.each<[string, (table: Mutable) => void]>([
    ['another schema', (t) => { t.schema = 2; }],
    ['no runtimes', (t) => { t.runtimes = []; }],
    ['an unknown verdict', (t) => { t.runtimes[0].status = 'fine'; }],
    ['a missing summary count', (t) => { delete t.summary.cells.executed; }],
    ['a guide link that leaves the site', (t) => { t.runtimes[0].guide = 'https://example.test'; }],
    ['a broken date', (t) => { t.generated_at = 'yesterday'; }],
    ['a case that is not true, false or null', (t) => {
      const program = t.runtimes.flatMap((r: Mutable) => r.programs).find((p: Mutable) => p.versions.length > 0);
      program.versions[0].cases.control = 'yes';
    }],
  ])('rejects %s', (_name, change) => {
    expect(parseCompatTable(remote(change))).toBeNull();
  });

  it('drops a run link that is not on GitHub', () => {
    // eslint-disable-next-line no-script-url
    expect(parseCompatTable(remote((t) => { t.run_url = 'javascript:alert(1)'; }))?.run_url).toBeNull();
  });
});

it('plainNote removes terminal colour codes', () => {
  expect(plainNote('\u001b[31mError: no\u001b[0m')).toBe('Error: no');
});
