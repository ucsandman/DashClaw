import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildZip, crc32, sha256 } from '../../../scripts/release/lib/zip.mjs';
import { manifest } from './shipped.mjs';

/** Minimal central-directory reader: enough to check what buildZip claims. */
function readZip(buf) {
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  expect(at + buf.readUInt32LE(end + 12)).toBe(end);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    expect(buf.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const size = buf.readUInt32LE(at + 24);
    expect(buf.readUInt32LE(local)).toBe(0x04034b50);
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    entries.push({
      name: buf.toString('utf8', at + 46, at + 46 + nameLength),
      method: buf.readUInt16LE(at + 10),
      time: buf.readUInt16LE(at + 12),
      date: buf.readUInt16LE(at + 14),
      crc: buf.readUInt32LE(at + 16),
      compressedSize: buf.readUInt32LE(at + 20),
      size,
      mode: buf.readUInt32LE(at + 38) >>> 16,
      data: buf.subarray(dataAt, dataAt + size),
    });
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  expect(at).toBe(end);
  return entries;
}

const file = (name, text) => ({ name, data: Buffer.from(text) });
const sample = () => [file('top/b.txt', 'bee'), file('top/a.sh', '#!/bin/sh\necho a\n'), file('top/sub/ü.md', '# ü\n')];

describe('buildZip', () => {
  it('gives identical bytes whatever order the input is in', () => {
    const a = buildZip(sample());
    const b = buildZip(sample().reverse());
    expect(b.equals(a)).toBe(true);
    expect(sha256(b)).toBe(sha256(a));
  });

  it('gives different bytes for different content or names', () => {
    const base = buildZip([file('a', 'one')]);
    expect(buildZip([file('a', 'two')]).equals(base)).toBe(false);
    expect(buildZip([file('b', 'one')]).equals(base)).toBe(false);
  });

  it('matches the standard crc32 and sha256 vectors', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(sha256(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('writes a parseable archive: sorted names, stored, fixed date, mode from content', () => {
    const entries = readZip(buildZip(sample()));
    expect(entries.map((e) => e.name)).toEqual(['top/a.sh', 'top/b.txt', 'top/sub/ü.md']);
    const source = Object.fromEntries(sample().map((f) => [f.name, f.data]));
    for (const e of entries) {
      expect(e.method).toBe(0);
      expect(e.time).toBe(0);
      expect(e.date).toBe((1 << 5) | 1); // 1980-01-01
      expect(e.size).toBe(source[e.name].length);
      expect(e.compressedSize).toBe(e.size);
      expect(e.crc).toBe(crc32(source[e.name]));
      expect(e.data.equals(source[e.name])).toBe(true);
    }
    expect(entries.map((e) => e.mode)).toEqual([0o100755, 0o100644, 0o100644]);
  });

  it('normalises backslashes to forward slashes', () => {
    expect(readZip(buildZip([file('a\\b.txt', 'x')]))[0].name).toBe('a/b.txt');
  });

  it.each(['/etc/passwd', '../x', 'a/../../x', 'a\\..\\x', '\\x', ''])('rejects the unsafe name %j', (name) => {
    expect(() => buildZip([file(name, 'x')])).toThrow(/unsafe entry name/);
  });

  it('rejects duplicate names, including ones that differ only by separator', () => {
    expect(() => buildZip([file('a', '1'), file('a', '2')])).toThrow(/duplicate entry/);
    expect(() => buildZip([file('a/b', '1'), file('a\\b', '2')])).toThrow(/duplicate entry/);
  });
});

/**
 * verify.mjs builds a release again with the same filter, so it cannot see that
 * the filter drops a file. Here git lists the files, and release.json the folders.
 */
describe('what a download and a copy hold', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter((f) => f && existsSync(f));
  const inside = (folder, files) => files.filter((f) => f.startsWith(folder)).map((f) => f.slice(folder.length));
  const derived = (step) => manifest.derived.filter((d) => d.step === step);
  const copies = derived('mirrors').flatMap(({ path, from }) => (path.endsWith('/**') ? inside(from, tracked).map((f) => path.slice(0, -2) + f) : [path]));

  it.each(derived('bundles'))('$path holds every file of $from', ({ path, from }) => {
    const wanted = inside(from, [...tracked, ...copies]);
    expect(wanted.length).toBeGreaterThan(1);
    const names = readZip(readFileSync(path)).map((e) => e.name.slice(e.name.indexOf('/') + 1));
    expect(names.sort()).toEqual(wanted.sort());
  });

  it('every copy of a folder holds every file of it', () => {
    expect(copies).toContain('plugins/dashclaw/hooks/dashclaw_agent_intel/__init__.py');
    expect(copies.filter((f) => !existsSync(f))).toEqual([]);
  });
});
