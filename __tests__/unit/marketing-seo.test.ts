import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { GET as robotsGET } from '@/robots.txt/route';
import { GET as sitemapGET } from '@/sitemap.xml/route';
import {
  MARKETING_ORIGIN,
  MARKETING_ROUTES,
  STOPS_ROUTES,
  marketingPageMetadata,
} from '@/lib/marketingSeo';
import { getAllStopEntries, getStopEntries } from '@/lib/stops';

function requestWithHost(path: string, host: string): Request {
  return new Request(`http://${host}${path}`, {
    method: 'GET',
    headers: { host },
  });
}

describe('/robots.txt (host-aware, v6.3)', () => {
  it('serves crawl rules + sitemap on the marketing host', async () => {
    for (const host of ['www.dashclaw.io', 'dashclaw.io']) {
      const res = await robotsGET(requestWithHost('/robots.txt', host));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/plain');
      const body = await res.text();
      expect(body).toContain('Allow: /');
      expect(body).toContain('Disallow: /api/');
      expect(body).toContain(`Sitemap: ${MARKETING_ORIGIN}/sitemap.xml`);
      expect(body).not.toMatch(/^Disallow: \/$/m);
    }
  });

  it('disallows everything on non-marketing hosts (hosted trial, self-host, previews)', async () => {
    for (const host of [
      'hosted.dashclaw.io',
      'my-dashclaw.vercel.app',
      'localhost:3000',
      'example.com',
    ]) {
      const res = await robotsGET(requestWithHost('/robots.txt', host));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toMatch(/^Disallow: \/$/m);
      expect(body).not.toContain('Sitemap:');
      expect(body).not.toMatch(/^Allow:/m);
    }
  });

  it('disallows everything when the host header is missing', async () => {
    const res = await robotsGET(new Request('http://x/robots.txt'));
    const body = await res.text();
    expect(body).toMatch(/^Disallow: \/$/m);
  });
});

describe('/sitemap.xml (host-aware, v6.3)', () => {
  it('lists every marketing route as an absolute canonical URL on the marketing host', async () => {
    const res = await sitemapGET(requestWithHost('/sitemap.xml', 'www.dashclaw.io'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/xml');
    const body = await res.text();
    expect(body).toContain('<urlset');
    for (const route of MARKETING_ROUTES) {
      const url = `${MARKETING_ORIGIN}${route === '/' ? '' : route}`;
      expect(body).toContain(`<loc>${url}</loc>`);
    }
    // No fabricated lastmod values.
    expect(body).not.toContain('<lastmod>');
  });

  it('serves an empty urlset on non-marketing hosts', async () => {
    const res = await sitemapGET(requestWithHost('/sitemap.xml', 'hosted.dashclaw.io'));
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<urlset');
    expect(body).not.toContain('<loc>');
  });
});

describe('/stops routes (derived from the stops data module)', () => {
  const published = (getStopEntries() as Array<{ slug: string }>).map((entry) => `/stops/${entry.slug}`);
  const unpublished = (getAllStopEntries() as Array<{ slug: string; publishable: boolean }>)
    .filter((entry) => !entry.publishable)
    .map((entry) => `/stops/${entry.slug}`);

  it('lists the index and exactly one route per published entry', () => {
    expect(published.length).toBeGreaterThan(0);
    expect([...STOPS_ROUTES]).toEqual(['/stops', ...published]);
    for (const route of STOPS_ROUTES) expect(MARKETING_ROUTES).toContain(route);
    // Nothing under /stops is listed by hand: every such route comes from the data module.
    expect(MARKETING_ROUTES.filter((route) => route === '/stops' || route.startsWith('/stops/'))).toEqual([
      ...STOPS_ROUTES,
    ]);
  });

  it('never lists an entry the data module does not publish, which would be a 404', () => {
    for (const route of unpublished) expect(MARKETING_ROUTES).not.toContain(route);
  });

  it('lists no route twice', () => {
    expect(new Set(MARKETING_ROUTES).size).toBe(MARKETING_ROUTES.length);
  });

  it('puts every published page in the sitemap, and no unpublished one', async () => {
    const res = await sitemapGET(requestWithHost('/sitemap.xml', 'www.dashclaw.io'));
    const body = await res.text();
    expect(body).toContain(`<loc>${MARKETING_ORIGIN}/stops</loc>`);
    for (const route of published) expect(body).toContain(`<loc>${MARKETING_ORIGIN}${route}</loc>`);
    for (const route of unpublished) expect(body).not.toContain(`<loc>${MARKETING_ORIGIN}${route}</loc>`);
  });
});

describe('MARKETING_ROUTES reverse coverage', () => {
  it('lists every page that calls marketingPageMetadata', () => {
    const appDir = path.resolve(__dirname, '../../app');
    const pageFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/^page\.(tsx|jsx)$/.test(entry.name)) pageFiles.push(full);
      }
    };
    walk(appDir);

    const routes: string[] = [];
    for (const file of pageFiles) {
      const match = fs
        .readFileSync(file, 'utf8')
        .match(/marketingPageMetadata\(\{[\s\S]*?path:\s*'([^']+)'/);
      if (match?.[1]) routes.push(match[1]);
    }

    expect(routes.length).toBeGreaterThan(0);
    const listed: readonly string[] = MARKETING_ROUTES;
    expect(routes.filter((route) => !listed.includes(route))).toEqual([]);
  });
});

describe('marketingPageMetadata (v6.3)', () => {
  it('builds canonical + page-specific OG/twitter from the page title', () => {
    const meta = marketingPageMetadata({
      title: 'CrewAI Integration Guide - DashClaw',
      description: 'Add governance to CrewAI agents with DashClaw in under 20 minutes.',
      path: '/guides/crewai',
    });
    expect(meta.alternates?.canonical).toBe(`${MARKETING_ORIGIN}/guides/crewai`);
    expect(meta.openGraph?.title).toBe('CrewAI Integration Guide - DashClaw');
    expect(meta.openGraph?.url).toBe(`${MARKETING_ORIGIN}/guides/crewai`);
    expect((meta.openGraph as { type?: string }).type).toBe('website');
    expect(meta.twitter?.title).toBe('CrewAI Integration Guide - DashClaw');
  });

  it('canonicalizes the landing page to the bare origin (no trailing slash mismatch)', () => {
    const meta = marketingPageMetadata({
      title: 't',
      description: 'd',
      path: '/',
    });
    expect(meta.alternates?.canonical).toBe(MARKETING_ORIGIN);
  });

  it('supports the article OG type for blog posts', () => {
    const meta = marketingPageMetadata({
      title: 't',
      description: 'd',
      path: '/blog/codex-parity',
      ogType: 'article',
    });
    expect((meta.openGraph as { type?: string }).type).toBe('article');
  });
});
