import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

vi.mock('next/headers', () => ({ headers: async () => new Map([['host', 'localhost:3000']]) }));
vi.mock('@/components/PublicNavbar', () => ({ default: () => null }));
vi.mock('@/components/PublicFooter', () => ({ default: () => null }));

afterEach(cleanup);

// `mcp__.*` twice in one Markdown paragraph is read as emphasis: the underscores
// and asterisks disappear and the matcher a reader copies is wrong.
describe('hook matchers in the guides', () => {
  it.each([
    ['codex', () => import('@/guides/codex/page.tsx'), 2],
    ['claude-code', () => import('@/guides/claude-code/page.tsx'), 0],
    ['hermes', () => import('@/guides/hermes/page.tsx'), 0],
  ])('%s keeps every asterisk', async (_name, load, inProse) => {
    const { default: Page } = await load();
    const { container } = render(await Page());
    const text = container.textContent;
    expect(text.match(/mcp__/g)?.length ?? 0).toBeGreaterThan(0);
    expect(text.match(/mcp__(?!\.\*)/g)).toBeNull();
    const prose = [...container.querySelectorAll('p code')].filter((c) => c.textContent.includes('mcp__.*'));
    expect(prose).toHaveLength(inProse);
  });
});
