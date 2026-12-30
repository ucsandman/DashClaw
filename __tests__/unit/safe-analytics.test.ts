import { describe, expect, it, vi } from 'vitest';

vi.mock('@vercel/analytics/next', () => ({ Analytics: () => null }));

import { redactAnalyticsUrl } from '@/components/SafeAnalytics';

const TOKEN = 'dcl1.AAAAAAAAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB';

describe('analytics never sees an approval link', () => {
  it('removes the link token and the decision from absolute and relative URLs', () => {
    expect(redactAnalyticsUrl(`https://dash.example.com/approve?link=${TOKEN}&d=allow`)).toBe('https://dash.example.com/approve');
    expect(redactAnalyticsUrl(`/approve?link=${TOKEN}&keep=1`)).toBe('/approve?keep=1');
    expect(redactAnalyticsUrl(`https://dash.example.com/approve?keep=1&link=${TOKEN}#${TOKEN}`)).toBe('https://dash.example.com/approve?keep=1');
  });

  it('leaves ordinary URLs exactly as they were', () => {
    for (const url of ['https://dash.example.com/approvals', '/decisions?agent=a', 'https://dash.example.com/']) {
      expect(redactAnalyticsUrl(url)).toBe(url);
    }
  });

  it('reports nothing when the URL cannot be read', () => {
    expect(redactAnalyticsUrl('http://[bad')).toBe('');
  });
});
