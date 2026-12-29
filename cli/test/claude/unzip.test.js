// The hooks bundle is unpacked in process: slim Linux has no `unzip` and GNU
// tar cannot read zip files.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { unzipTo } from '../../lib/claude/unzip.js';
import { downloadHooksBundle } from '../../lib/claude/install.js';
import { makeZip } from '../helpers/zip.js';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dc-unzip-'));

describe('unzipTo', () => {
  it('writes nested files', () => {
    const dir = temp();
    assert.equal(unzipTo(makeZip({ 'hooks/a.py': 'print(1)\n', 'hooks/pkg/b.py': 'x = 2\n' }), dir), 2);
    assert.equal(fs.readFileSync(path.join(dir, 'hooks', 'pkg', 'b.py'), 'utf8'), 'x = 2\n');
  });

  it('refuses an entry that escapes the destination', () => {
    assert.throws(() => unzipTo(makeZip({ '../evil': 'x' }), temp()), /escapes/);
  });

  it('rejects something that is not a zip', () => {
    assert.throws(() => unzipTo(Buffer.from('<html>not found</html>'), temp()), /not a zip/);
  });

  it('installs a downloaded bundle with no unzip or tar on PATH', async () => {
    const dir = temp();
    const zip = makeZip({ 'hooks/dashclaw_pretool.py': 'pass\n' });
    const saved = process.env.PATH;
    process.env.PATH = '';
    try {
      await downloadHooksBundle('http://x', dir, { python: 'python3', fetchImpl: async () => new Response(zip) });
    } finally {
      process.env.PATH = saved;
    }
    assert.ok(fs.existsSync(path.join(dir, 'dashclaw_pretool.py')));
  });
});
