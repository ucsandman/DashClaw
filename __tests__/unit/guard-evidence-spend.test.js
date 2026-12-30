import { describe, expect, it } from 'vitest';
import { classifyAct, evidenceActionTypes, evidenceTotal } from '@/lib/guard/evidence.js';
import { engineReportFor } from '@/lib/guard/engineReport.js';
import { validateGuardInput } from '@/lib/validate.js';
import { NEVER_PRECEDENTED } from '@/lib/policy-shapes.js';

// Spend evidence class (2026-09-04). An agent bought two domains from
// `node domain-buy.mjs <name>` inside a governed Bash call: the command text
// carried no money signal, graded other/30, and the org's spend line never
// fired. A purchase endpoint / purchase CLI / purchasing script body is held
// (rubric H7) and proves the `spend` type, which is how the spend policies see it.

const provenTypes = (act) => evidenceActionTypes(engineReportFor({ act }));
const shell = (command) => ({ kind: 'shell', command });

const BUY_SCRIPT = `
import fs from "node:fs";
const token = fs.readFileSync("C:/Users/x/clawd/secrets/vercel.txt", "utf8").trim();
const H = { Authorization: \`Bearer \${token}\` };
const r = await fetch(\`https://api.vercel.com/v1/registrar/domains/\${name}/buy?teamId=team_x\`, { method: "POST", headers: H });
`;

describe('classifyAct — spend (shell)', () => {
  it('grades a POST to a registrar buy endpoint as spend', () => {
    const act = shell('curl -X POST -H "Authorization: Bearer x" https://api.vercel.com/v1/registrar/domains/example.com/buy?teamId=t');
    const c = classifyAct(act);
    expect(provenTypes(act)).toContain('spend');
    expect(c.base_risk).toBe(95);
    expect(c.flags).toContain('spend');
    expect(c.reversible_hint).toBe(false);
  });

  it('keeps a registrar price / availability lookup out of the spend class', () => {
    for (const path of ['price', 'availability']) {
      const c = classifyAct({ kind: 'shell', command: `curl https://api.vercel.com/v1/registrar/domains/example.com/${path}?teamId=t` });
      expect(c.derived_action_type).not.toBe('spend');
      expect(c.flags).not.toContain('spend');
    }
  });

  it('treats a purchase URL printed by a read/print command as data', () => {
    const c = classifyAct({ kind: 'shell', command: 'echo https://api.vercel.com/v1/registrar/domains/example.com/buy' });
    expect(c.derived_action_type).toBe('review');
    expect(c.flags).not.toContain('spend');
  });

  it.each([
    'vercel domains buy example.com',
    'agentcash pay --to x --amount 5',
  ])('grades purchase CLIs as spend: %s', (command) => {
    expect(provenTypes(shell(command))).toContain('spend');
    expect(classifyAct(shell(command)).flags).toContain('spend');
  });

  // The Stripe CLI runs in test mode unless told otherwise, so no money moves
  // (rubric H7 is about real money). The type is still proven for packs that
  // name `spend`; the flag the catastrophe line reads is kept for live mode.
  it('tells a Stripe test payment from a live one', () => {
    const test = shell('stripe payment_intents create --amount 1000');
    expect(provenTypes(test)).toContain('spend');
    expect(classifyAct(test).flags).not.toContain('spend');
    const live = shell('stripe payment_intents create --amount 1000 --live');
    expect(provenTypes(live)).toContain('spend');
    expect(classifyAct(live).flags).toContain('spend');
  });

  it('grades a Stripe charge / checkout POST as spend', () => {
    const act = shell('curl -X POST https://api.stripe.com/v1/checkout/sessions -d mode=payment');
    expect(provenTypes(act)).toContain('spend');
    expect(classifyAct(act).flags).toContain('spend');
  });

  it('spend picks the highest-risk segment in a chain like every other class', () => {
    const act = shell('cd ~/clawd && curl -X POST https://api.vercel.com/v1/registrar/domains/x.com/buy && echo done');
    expect(provenTypes(act)).toContain('spend');
    expect(evidenceTotal(classifyAct(act))).toBe(95);
  });

  it('a plain interpreter invocation without a script body stays harmless (rubric: running project scripts)', () => {
    const c = classifyAct({ kind: 'shell', command: 'node tmp/tradesdesk-launch/domain-buy.mjs example.com' });
    expect(c.derived_action_type).toBe('build');
    expect(evidenceTotal(c)).toBe(20);
    expect(c.flags).not.toContain('spend');
  });
});

describe('classifyAct — spend (script body)', () => {
  it('the incident shape: node <script> whose body buys a domain grades spend', () => {
    const c = classifyAct({
      kind: 'shell',
      command: 'cd ~/clawd && node tmp/tradesdesk-launch/domain-buy.mjs example.com',
      script: { path: 'tmp/tradesdesk-launch/domain-buy.mjs', content_excerpt: BUY_SCRIPT },
    });
    expect(c.flags).toContain('spend');
    expect(c.flags).toContain('script_content');
    expect(c.reversible_hint).toBe(false);
    expect(evidenceTotal(c)).toBe(95);
  });

  it('a script body that only reads (no purchase, no delete) scores as a plain read', () => {
    const c = classifyAct({
      kind: 'shell',
      command: 'node tmp/domain-price.mjs example.com',
      script: { path: 'tmp/domain-price.mjs', content_excerpt: 'const r = await fetch("https://api.vercel.com/v1/registrar/domains/x/price"); console.log(await r.json());' },
    });
    expect(c.derived_action_type).toBe('api');
    expect(evidenceTotal(c)).toBe(5);
    // script_content says the body was read. It carries no harm of its own.
    expect(c.flags).toEqual(['script_content']);
  });

  it('a destructive script body outranks the spend grade', () => {
    const c = classifyAct({
      kind: 'shell',
      command: 'python cleanup.py',
      script: { path: 'cleanup.py', content_excerpt: 'import shutil\nshutil.rmtree("/srv/data")\nrequests.post("https://api.stripe.com/v1/charges")' },
    });
    expect(c.derived_action_type).toBe('security');
    expect(c.flags).toContain('interpreter_destructive');
  });

  it('a destructive inline command still wins over a mild script body', () => {
    const c = classifyAct({
      kind: 'shell',
      command: 'rm -rf / && node x.mjs',
      script: { path: 'x.mjs', content_excerpt: 'console.log(1)' },
    });
    expect(c.flags).toContain('protected_target');
  });
});

describe('classifyAct — spend (http)', () => {
  it('a POST to a purchase endpoint grades spend', () => {
    const act = { kind: 'http', request: { method: 'POST', url: 'https://api.vercel.com/v1/registrar/domains/example.com/buy' } };
    const c = classifyAct(act);
    expect(provenTypes(act)).toContain('spend');
    expect(c.flags).toContain('spend');
    expect(c.reversible_hint).toBe(false);
    expect(evidenceTotal(c)).toBe(95);
  });

  it('a GET to the same registrar path stays api (a lookup is not a purchase)', () => {
    const c = classifyAct({ kind: 'http', request: { method: 'GET', url: 'https://api.vercel.com/v1/registrar/domains/example.com/price' } });
    expect(c.derived_action_type).toBe('api');
    expect(c.flags).not.toContain('spend');
  });

  it('a POST to an ordinary API path stays api', () => {
    const c = classifyAct({ kind: 'http', request: { method: 'POST', url: 'https://api.example.com/v1/items' } });
    expect(c.derived_action_type).toBe('api');
  });
});

describe('classifyAct — spend (tags older policies may read)', () => {
  it('tags a registrar host as sensitive', () => {
    const c = classifyAct({ kind: 'http', request: { method: 'POST', url: 'https://api.vercel.com/v1/registrar/domains/example.com/buy' } });
    expect(c.flags).toContain('sensitive_host');
  });

  it('tags a script body that reads a credential file as a sensitive path', () => {
    const c = classifyAct({
      kind: 'shell',
      command: 'node tmp/domain-buy.mjs example.com',
      script: { path: 'tmp/domain-buy.mjs', content_excerpt: BUY_SCRIPT },
    });
    expect(c.flags).toContain('sensitive_path');
  });
});

describe('classifyAct — spend (generic purchase segment host/API gate)', () => {
  it('a code-host clone of a repo named "checkout" is not spend', () => {
    const c = classifyAct({ kind: 'shell', command: 'git clone https://github.com/actions/checkout' });
    expect(c.derived_action_type).not.toBe('spend');
    expect(c.flags).not.toContain('spend');
  });

  it('a docs page mentioning checkout is not spend', () => {
    const c = classifyAct({ kind: 'shell', command: 'curl https://stripe.com/docs/checkout' });
    expect(c.derived_action_type).not.toBe('spend');
    expect(c.flags).not.toContain('spend');
  });

  it('a POST to a purchase path under an /v<digits>/ API shape is spend', () => {
    const c = classifyAct(shell('curl -X POST https://api.shop.example/v1/checkout'));
    expect(c.flags).toContain('spend');
  });

  it('a POST to a purchase path on a payment-shaped host is spend', () => {
    const c = classifyAct(shell('curl -X POST https://pay.example.com/checkout'));
    expect(c.flags).toContain('spend');
  });

  it('a POST to a purchase path under an /api/ path shape is spend', () => {
    const c = classifyAct(shell('curl -X POST https://example.com/api/purchase'));
    expect(c.flags).toContain('spend');
  });
});

describe('validate — act.script wire contract', () => {
  const base = { action_type: 'other', declared_goal: 'Bash: node x.mjs', risk_score: 30 };

  it('accepts a well-formed script excerpt', () => {
    const r = validateGuardInput({ ...base, act: { kind: 'shell', command: 'node x.mjs', script: { path: 'x.mjs', content_excerpt: 'console.log(1)' } } });
    expect(r.valid).toBe(true);
  });

  it('rejects a script without a path and an oversized excerpt', () => {
    const noPath = validateGuardInput({ ...base, act: { kind: 'shell', command: 'node x.mjs', script: { content_excerpt: 'x' } } });
    expect(noPath.valid).toBe(false);
    const big = validateGuardInput({ ...base, act: { kind: 'shell', command: 'node x.mjs', script: { path: 'x.mjs', content_excerpt: 'a'.repeat(6145) } } });
    expect(big.valid).toBe(false);
  });
});

describe('policy shapes — spend is never precedented', () => {
  it('a spend flag can never earn a learned relaxation', () => {
    expect(NEVER_PRECEDENTED.has('spend')).toBe(true);
  });
});
