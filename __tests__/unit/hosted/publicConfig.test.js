import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { publicHostedConfig } from '../../../app/lib/hosted/publicConfig.js';

describe('publicHostedConfig', () => {
  const original = { ...process.env };
  beforeEach(() => { process.env = { ...original }; });
  afterEach(() => { process.env = { ...original }; });

  it('returns hostedMode=false when DASHCLAW_HOSTED unset', () => {
    delete process.env.DASHCLAW_HOSTED;
    expect(publicHostedConfig()).toEqual({ hostedMode: false, turnstileSiteKey: null, signupsPaused: false });
  });

  it('returns hostedMode=true when DASHCLAW_HOSTED=true', () => {
    process.env.DASHCLAW_HOSTED = 'true';
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    expect(publicHostedConfig()).toEqual({ hostedMode: true, turnstileSiteKey: null, signupsPaused: false });
  });

  it('includes turnstileSiteKey when NEXT_PUBLIC_TURNSTILE_SITE_KEY is set', () => {
    process.env.DASHCLAW_HOSTED = 'true';
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = 'site-key-abc';
    expect(publicHostedConfig()).toEqual({ hostedMode: true, turnstileSiteKey: 'site-key-abc', signupsPaused: false });
  });

  it('says signups are paused only on a hosted instance with no trial places', () => {
    process.env.HOSTED_MAX_ACTIVE_TRIALS = '0';
    delete process.env.DASHCLAW_HOSTED;
    expect(publicHostedConfig().signupsPaused).toBe(false);
    process.env.DASHCLAW_HOSTED = 'true';
    expect(publicHostedConfig().signupsPaused).toBe(true);
  });

  it('never exposes TURNSTILE_SECRET_KEY', () => {
    process.env.DASHCLAW_HOSTED = 'true';
    process.env.TURNSTILE_SECRET_KEY = 'secret-must-not-leak';
    const config = publicHostedConfig();
    expect(JSON.stringify(config)).not.toContain('secret-must-not-leak');
  });
});
