import { describe, expect, it } from 'vitest';
import { parseSetupPort, localDashboardUrl } from '../../app/lib/setup/setup-port.mjs';

describe('setup --port', () => {
  it('is absent by default and keeps port 3000', () => {
    expect(parseSetupPort(['--yes', '--json'])).toBeNull();
    expect(localDashboardUrl(null)).toBe('http://localhost:3000');
  });
  it('sets the local dashboard URL', () => {
    expect(localDashboardUrl(parseSetupPort(['--yes', '--port', '3456']))).toBe('http://localhost:3456');
  });
  it.each([[['--port']], [['--port', 'abc']], [['--port', '0']], [['--port', '70000']]])(
    'rejects %j',
    (argv) => {
      expect(() => parseSetupPort(argv)).toThrow(/--port/);
    },
  );
});
