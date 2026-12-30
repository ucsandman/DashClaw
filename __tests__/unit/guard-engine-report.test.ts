import { describe, expect, it } from 'vitest';
import { engineReportFor } from '@/lib/guard/engineReport';

const shell = (command: string) => ({ kind: 'shell', command });
const bash = (command: string) => ({ tool: 'Bash', input: { command } });

describe('engineReportFor: merging two readings', () => {
  it('lists the rules that hold the call first, whichever payload they came from', () => {
    const gray = 'terraform apply';
    const held = 'rm -rf . && psql -c "DROP TABLE users"';
    const expected = ['H1.cwd', 'H2.drop_table', 'G.prod_change'];
    expect(engineReportFor({ act: shell(gray), tool_call: bash(held) })?.rules).toEqual(expected);
    expect(engineReportFor({ act: shell(held), tool_call: bash(gray) })?.rules).toEqual(expected);
  });

  it('keeps the notes of two gray readings sorted', () => {
    const report = engineReportFor({ act: shell('frobnicate x'), tool_call: bash('terraform apply') });
    expect(report?.rules).toEqual(['G.prod_change', 'N.not_understood']);
  });
});
