import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { drillEnv, envFileKeys, parseLocalArgs, strangerNumbers } from '../../../scripts/drills/hosted-local.mjs';
import { startStandin } from '../../../scripts/drills/hosted-local-standin.mjs';

describe('hosted drill, local mode', () => {
  it('cannot be pointed at a server or database on another machine', async () => {
    expect(() => parseLocalArgs(['--local', '--base-url', 'https://hosted.example.com'])).toThrow(/not an option/);
    expect(() => parseLocalArgs(['--local', '--database-url', 'postgres://u:p@ep-x.neon.tech/db'])).toThrow(/on this machine/);
    expect(() => parseLocalArgs(['--local', '--database-url', 'postgres://u:p@localhost.example.com/db'])).toThrow(/on this machine/);
    for (const sneaky of ['postgres://a@localhost:x@db.example.com/db', 'postgres://a@localhost:5432,db.example.com:5432/db', 'postgres://a@localhost/db?host=db.example.com']) {
      expect(() => parseLocalArgs(['--local', '--database-url', sneaky])).toThrow(/on this machine/);
    }
    expect(parseLocalArgs(['--local', '--database-url', 'postgres://u:p@127.0.0.1:5432/db']).port).toBe(3540);
    await expect(startStandin({ port: 0, databaseUrl: 'postgres://u:p@ep-x.neon.tech/db' })).rejects.toThrow(/loopback/);
  });

  it("never hands the server a setting from this checkout's env files or shell", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'drill-env-'));
    try {
      writeFileSync(path.join(dir, '.env.local'), 'TELEGRAM_BOT_TOKEN=real\nexport STRIPE_SECRET_KEY="real"\n# NOPE=1\n');
      writeFileSync(path.join(dir, '.env.example'), 'ONLY_AN_EXAMPLE=1\n');
      const fileKeys = envFileKeys(dir);
      expect(fileKeys.sort()).toEqual(['STRIPE_SECRET_KEY', 'TELEGRAM_BOT_TOKEN']);
      const env = drillEnv({ port: 3540, standinUrl: 'http://127.0.0.1:3541', fileKeys, parent: { PATH: '/bin', DISCORD_BOT_TOKEN: 'real', DATABASE_URL: 'real' } });
      // Set to nothing, not left out: Next.js fills in what is missing.
      expect(env.TELEGRAM_BOT_TOKEN).toBe('');
      expect(env.STRIPE_SECRET_KEY).toBe('');
      expect(env.DISCORD_BOT_TOKEN).toBeUndefined();
      expect(Object.values(env)).not.toContain('real');
      expect(env.PATH).toBe('/bin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts any change outside the drill block as a stranger number moving', () => {
    const read = { computedAt: 'a', funnel: { minted: 3 }, annotations: { bySource: [] }, source: { live: 3 }, drill: { minted: 0 } };
    expect(strangerNumbers({ ...read, computedAt: 'b', drill: { minted: 2 } })).toBe(strangerNumbers(read));
    expect(strangerNumbers({ ...read, funnel: { minted: 4 } })).not.toBe(strangerNumbers(read));
    expect(strangerNumbers({ ...read, source: { live: 4 } })).not.toBe(strangerNumbers(read));
  });

  it.each(['claim-flow.mjs', 'hosted-buyer.mjs', 'hosted-local.mjs'])('%s labels the workspace it seeds by hand', (file) => {
    const source = readFileSync(new URL(`../../../scripts/drills/${file}`, import.meta.url), 'utf8');
    const seeds = source.match(/insert into organizations/gi) || [];
    const labelled = source.match(/insert into organizations \([^)]*trial_mint_source\)[\s\S]{0,300}?, 'drill'\)/gi) || [];
    expect(seeds.length).toBeGreaterThan(0);
    expect(labelled.length).toBe(seeds.length);
  });
});
