/**
 * The default OpenAI model for risk prediction and policy drafting changed from
 * the GPT-4.1 pair to gpt-6-luna. These tests run the real provider code against
 * a fake network: what is sent to each provider, and that the risk adjustment
 * follows the same rules whichever model answers, or none does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const keys = vi.hoisted(() => ({ current: [] as string[] }));
vi.mock('@/lib/repositories/settings.repository', () => ({
  getSettings: async () => keys.current.map((key) => ({ key, value: 'test-key', encrypted: false })),
  getModelPricing: async () => null,
}));

import { executeCompletion } from '@/lib/providers';
import { getPredictiveRisk } from '@/lib/predictive-risk';
import { getProviderEntries } from '@/lib/providers/providerRegistry';

type Sent = { url: string; body: Record<string, unknown> };
type Reply = (body: Record<string, unknown>) => { status?: number; text?: string; throws?: string; finish?: string };

let sent: Sent[];
function network(openai: Reply, anthropic: Reply = () => ({ status: 500 })) {
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    sent.push({ url, body });
    const isClaude = url.includes('anthropic');
    const reply = (isClaude ? anthropic : openai)(body);
    if (reply.throws) throw new Error(reply.throws);
    const status = reply.status ?? 200;
    return {
      ok: status < 400,
      status,
      text: async () => reply.text ?? '',
      json: async () => (isClaude
        ? { content: [{ type: 'text', text: reply.text }], usage: {}, model: body.model }
        : { choices: [{ message: { content: reply.text }, finish_reason: reply.finish ?? 'stop' }], usage: {}, model: body.model }),
    };
  }));
}

// 10 executed actions, 6 failed: the statistical part alone is +15.
const sql = Object.assign(
  async () => [{ action_type: 'deploy', status: 'failed', risk_score: 70, created_at: '2026-12-01T00:00:00Z' }],
  { query: async () => [{ total: '10', failures: '6', avg_risk: '70', recent_count: '1' }] },
) as never;
const STATISTICAL = 15;
const predict = () => getPredictiveRisk(sql, 'org_1', 'agent-1', 'deploy', 70, { enabled: true, threshold: 60 });
const answer = (adjustment: unknown) => JSON.stringify({ adjustment, reasoning: 'because' });

beforeEach(() => { keys.current = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY']; });
afterEach(() => { vi.unstubAllGlobals(); });

describe('request sent to each provider', () => {
  const ask = (provider: string, model: string) => {
    keys.current = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'TOGETHER_API_KEY', 'PERPLEXITY_API_KEY'];
    network(() => ({ text: 'ok' }), () => ({ text: 'ok' }));
    return executeCompletion(sql, 'org_1', { primary: { provider, model } }, [{ role: 'user', content: 'hi' }], { max_tokens: 256, temperature: 0.2 });
  };

  it('gpt-6-luna does not think, so the token cap is all answer and the temperature is accepted', async () => {
    await ask('openai', 'gpt-6-luna');
    expect(sent[0]!.body).toEqual({
      model: 'gpt-6-luna',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 256,
      temperature: 0.2,
      reasoning_effort: 'none',
    });
  });

  it('a model that does not think by default gets no reasoning setting', async () => {
    await ask('openai', 'gpt-4.1-mini');
    expect(sent[0]!.body).not.toHaveProperty('reasoning_effort');
  });

  it('every other provider gets the request it got before', async () => {
    for (const { id, models } of getProviderEntries().filter((entry) => entry.id !== 'openai')) {
      await ask(id, models[0]!.id);
      expect(sent[0]!.body, id).toMatchObject({ max_tokens: 256, temperature: 0.2 });
      expect(sent[0]!.body, id).not.toHaveProperty('max_completion_tokens');
      expect(sent[0]!.body, id).not.toHaveProperty('reasoning_effort');
    }
  });
});

describe('risk adjustment after the model change', () => {
  it('asks gpt-6-luna first and uses its answer', async () => {
    network(() => ({ text: answer(10) }));
    const result = await predict();
    expect(sent.map((s) => s.body.model)).toEqual(['gpt-6-luna']);
    expect(result.llm).toMatchObject({ adjustment: 10, model: 'gpt-6-luna' });
    expect(result.total_adjustment).toBe(STATISTICAL + 10);
  });

  it('keeps any answer inside the same limits', async () => {
    for (const [given, used] of [[500, 20], [20, 20], [-20, -20], [-500, -20], ['abc', 0], [null, 0]]) {
      network(() => ({ text: answer(given) }));
      expect((await predict()).total_adjustment, String(given)).toBe(STATISTICAL + Number(used));
    }
  });

  it('a refused model falls back to Claude', async () => {
    network(() => ({ status: 404, text: 'model not found' }), () => ({ text: answer(10) }));
    const result = await predict();
    expect(sent.map((s) => s.body.model)).toEqual(['gpt-6-luna', 'claude-haiku-4-5']);
    expect(result.total_adjustment).toBe(STATISTICAL + 10);
  });

  it.each<[string, Reply]>([
    ['the model is gone', () => ({ status: 404, text: 'model not found' })],
    ['a setting is refused', () => ({ status: 400, text: 'unsupported parameter' })],
    ['the key is refused', () => ({ status: 401 })],
    ['too many requests', () => ({ status: 429 })],
    ['the provider is down', () => ({ status: 503 })],
    ['the call times out', () => ({ throws: 'This operation was aborted' })],
    ['the answer is empty', () => ({ text: '', finish: 'length' })],
    ['the answer is cut off', () => ({ text: '{"adjustment": -20, "reasoning": "looks', finish: 'length' })],
    ['the answer is not JSON', () => ({ text: 'Lower it by 20.' })],
  ])('when %s, the score is what the history alone gives', async (_why, reply) => {
    network(reply, reply);
    const result = await predict();
    expect(sent[0]!.body.model).toBe('gpt-6-luna');
    expect(result.llm).toBeNull();
    expect(result.total_adjustment).toBe(STATISTICAL);
  });
});
