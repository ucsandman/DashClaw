/**
 * The guard judges the copy of a command whose secrets are masked. These tests
 * hold every JavaScript mask to the shared vectors, and hold the vectors to the
 * engine: a masked command must read exactly like the command it came from.
 *
 * Python runs the same vectors: hooks/tests/test_act_masking.py and
 * sdk-python/tests/test_act_masking.py.
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { analyze } from '../../app/lib/engine/index';
import { maskParams } from '../../packages/openclaw-plugin/src/tool-call';
import { scrubAct as esmScrubAct } from '../../sdk/dashclaw.js';
import vectors from '../fixtures/act-masking-vectors.json';

type ScrubAct = (act: { kind: 'shell'; command: string }) => { command: string };

const cjs = createRequire(import.meta.url)('../../sdk/index.cjs') as { scrubAct: ScrubAct };
const MASKS: Array<[string, ScrubAct]> = [
  ['sdk/dashclaw.js', esmScrubAct as unknown as ScrubAct],
  ['sdk/index.cjs', cjs.scrubAct],
  ['packages/openclaw-plugin', (act) => maskParams(act) as { command: string }],
];
const CTX = { cwd: '/work/app', home: '/home/dev' };
const VALUE = 'Zx9'.repeat(8);

describe.each(MASKS)('secret mask of %s', (_name, scrubAct) => {
  const mask = (command: string) => scrubAct({ kind: 'shell', command }).command;

  it.each(vectors.commands)('keeps what runs in $command', ({ command, masked }) => {
    expect(mask(command)).toBe(masked);
  });

  it.each(vectors.secrets)('masks $text', ({ text, masked }) => {
    expect(mask(text.replace('{V}', VALUE))).toBe(masked);
  });
});

describe('a masked command gets the verdict of the raw one', () => {
  it.each(vectors.commands)('$tool: $command', ({ tool, command, masked }) => {
    const raw = analyze({ tool, input: { command } }, CTX);
    const sent = analyze({ tool, input: { command: masked } }, CTX);
    expect(raw.verdict).toBe('hold');
    expect(sent.verdict).toBe('hold');
    expect(sent.rules).toEqual(expect.arrayContaining(raw.rules));
  });
});
