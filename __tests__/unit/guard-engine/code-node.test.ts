import { describe, it, expect } from 'vitest';
import { readCode } from '../../../app/lib/guard/engine/code';
import { NODE, stubShell, worst, type Row } from './code-cases';

function label(row: Row, i: number): string {
  return `#${i} ${row[0]} ${row[2]}${row[3] ? '/' + row[3] : ''}: ${row[1].replace(/\s+/g, ' ').slice(0, 90)}`;
}

describe('guard engine code reader: node (JavaScript and TypeScript)', () => {
  NODE.forEach((row, i) => {
    it(label(row, i), () => {
      const [lang, source, harm, kind] = row;
      const effects = readCode(lang, source, stubShell);
      expect(effects.length).toBeGreaterThan(0);
      expect(worst(effects)).toBe(harm);
      if (kind) expect(effects.map((e) => e.kind)).toContain(kind);
      if (harm === 'none') expect(effects.every((e) => e.harm === 'none')).toBe(true);
    });
  });
});
