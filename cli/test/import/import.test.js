// `dashclaw import` runs as a real child process against a stub instance.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'dashclaw.js');

/** Import a bundle into an instance that answers with `reply`. */
async function runImport(reply) {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const ok = req.method === 'POST' && req.url === '/api/workspace/import';
      res.writeHead(ok ? 201 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ok ? reply : { error: 'not found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = mkdtempSync(path.join(tmpdir(), 'dashclaw-import-'));
  try {
    const file = path.join(dir, 'bundle.json');
    writeFileSync(file, '{}');
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'import', file], {
        env: {
          ...process.env, HOME: dir, USERPROFILE: dir,
          DASHCLAW_BASE_URL: `http://127.0.0.1:${server.address().port}`, DASHCLAW_API_KEY: 'oc_test',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('dashclaw import', () => {
  it('names each policy the instance refused, and why', async () => {
    const r = await runImport({
      imported: 2, skipped: 1, counts: { guard_policies: { imported: 2, skipped: 1 } },
      refused: [{ id: 'gp_1', name: 'let me\u001b[2J in', reasons: ['needs a target'] }],
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Imported 2 rows \(1 skipped: .*refused\)/);
    assert.match(r.stdout, /let me.* in": needs a target/);
    // The name comes out of the file, so it must not reach the terminal raw.
    assert.ok(!r.stdout.includes('\u001b[2J'));
  });

  it('says nothing about refusals when there are none, or the instance is older', async () => {
    for (const refused of [[], undefined]) {
      const r = await runImport({ imported: 3, skipped: 0, counts: { guard_policies: { imported: 3, skipped: 0 } }, refused });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /Imported 3 rows/);
      assert.doesNotMatch(r.stdout, /refused|Not imported/);
    }
  });
});
