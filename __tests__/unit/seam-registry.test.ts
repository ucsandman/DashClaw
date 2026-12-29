import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { SEAM_IDS, getSeamGuide, getSeamManifest, listSeams } from '@/lib/seams/manifests';
import { listCodingAgents } from '@/lib/seams/codingAgents';
import { MARKETING_ROUTES } from '@/lib/marketingSeo';
import { GET as llmsGET } from '@/llms.txt/route';
import { dynamicParams, generateMetadata, generateStaticParams } from '@/guides/[runtime]/page';
import { GUIDE_PAGES } from '../../tests/smoke/pages.js';

const ROOT = path.resolve(__dirname, '../..');
const DISPLAY_ORDER = ['cursor', 'copilot', 'gemini', 'cline', 'windsurf', 'opencode', 'amp', 'openhands'];

describe('seam registry', () => {
  it('lists agents in display order', () => {
    expect(SEAM_IDS.length).toBeGreaterThan(0);
    expect([...SEAM_IDS]).toEqual(DISPLAY_ORDER.filter((id) => (SEAM_IDS as readonly string[]).includes(id)));
  });

  it.each(listSeams().map((entry) => [entry.id, entry] as const))('%s maps to its own files', (id, { manifest, guide }) => {
    expect(manifest.id).toBe(id);
    expect(guide.id).toBe(id);
    expect(manifest).toEqual(JSON.parse(fs.readFileSync(path.join(ROOT, `hooks/adapters/${id}.seam.json`), 'utf8')));
    expect(guide).toEqual(JSON.parse(fs.readFileSync(path.join(ROOT, `app/guides/[runtime]/content/${id}.json`), 'utf8')));
  });

  it.each(listSeams().map((entry) => [entry.id, entry] as const))('%s agrees with itself on install command and verified version', (id, { manifest, guide }) => {
    expect(manifest.install_command).toBe(`dashclaw install ${id}`);
    expect(guide.install.command).toBe(manifest.install_command);
    expect(guide.verified?.version).toBe(manifest.seam.verified_version);
    expect(guide.limits.length).toBeGreaterThan(0);
  });

  it('answers null for an id that is not listed', () => {
    expect(getSeamManifest('nope')).toBeNull();
    expect(getSeamGuide('nope')).toBeNull();
  });
});

describe('every registered agent is discoverable', () => {
  it('builds one guide page each and rejects other ids', async () => {
    expect(dynamicParams).toBe(false);
    expect(generateStaticParams()).toEqual(SEAM_IDS.map((runtime) => ({ runtime })));
    for (const id of SEAM_IDS) {
      const meta = await generateMetadata({ params: Promise.resolve({ runtime: id }) });
      expect(meta.alternates?.canonical).toBe(`https://www.dashclaw.io/guides/${id}`);
    }
  });

  it('is in the sitemap routes, the link grid, the smoke list and llms.txt', async () => {
    const routes: readonly string[] = MARKETING_ROUTES;
    const grid = listCodingAgents().map((agent) => agent.href);
    const smoke = GUIDE_PAGES.map((page: { path: string }) => page.path);
    const llms = await (await llmsGET(new Request('http://www.dashclaw.io/llms.txt', { headers: { host: 'www.dashclaw.io' } }))).text();
    expect(routes).toContain('/compatibility');
    expect(llms).toContain('https://www.dashclaw.io/compatibility');
    for (const id of SEAM_IDS) {
      const route = `/guides/${id}`;
      expect(routes).toContain(route);
      expect(grid).toContain(route);
      expect(smoke).toContain(route);
      expect(llms).toContain(`https://www.dashclaw.io${route}`);
      expect(llms).toContain(`npx dashclaw install ${id}`);
    }
  });
});
