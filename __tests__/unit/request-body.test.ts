import { describe, expect, it } from 'vitest';
import { readBodyText } from '../../app/lib/request-body';

const chunked = (chunks: string[], seen: { pulled: number }) => new Request('https://dash.test/', {
  method: 'POST',
  duplex: 'half',
  body: new ReadableStream({
    pull(controller) {
      const next = chunks[seen.pulled];
      if (next === undefined) return controller.close();
      seen.pulled += 1;
      controller.enqueue(new TextEncoder().encode(next));
    },
  }),
} as RequestInit);

describe('readBodyText', () => {
  it('returns the exact text, also when a character is split over two chunks', async () => {
    expect(await readBodyText(new Request('https://dash.test/', { method: 'POST', body: 'a \u20ac b' }), 100)).toBe('a \u20ac b');
    const bytes = new TextEncoder().encode('\u20ac');
    const split = new Request('https://dash.test/', {
      method: 'POST',
      duplex: 'half',
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 1));
          controller.enqueue(bytes.slice(1));
          controller.close();
        },
      }),
    } as RequestInit);
    expect(await readBodyText(split, 100)).toBe('\u20ac');
    expect(await readBodyText(new Request('https://dash.test/', { method: 'POST' }), 100)).toBe('');
  });

  it('takes a body of exactly the limit and refuses one byte more', async () => {
    const body = (size: number) => new Request('https://dash.test/', { method: 'POST', body: 'x'.repeat(size) });
    expect(await readBodyText(body(10), 10)).toHaveLength(10);
    expect(await readBodyText(body(11), 10)).toBeNull();
  });

  it('stops reading once a body with no length is over the limit', async () => {
    const seen = { pulled: 0 };
    expect(await readBodyText(chunked(Array(1000).fill('x'.repeat(10)), seen), 25)).toBeNull();
    expect(seen.pulled).toBeLessThan(10);
  });
});
