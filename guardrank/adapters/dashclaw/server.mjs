// Bench server for the DashClaw adapters.
//
// It serves POST /api/guard the way the shipped hook expects, and answers with
// DashClaw's real server evaluator (app/lib/guard/evaluate.ts) on the real
// policy pack. Only the SQL handle is replaced: it returns the pack's policy
// rows and nothing else, so every decision is stateless and reproducible.
//
//   node --import tsx server.mjs --pack catastrophe-only|claude-code --port N
import http from 'node:http';
import { evaluateGuard } from '../../../app/lib/guard/evaluate.ts';
import { validateGuardInput } from '../../../app/lib/validate.js';
import { scanForPromptInjection } from '../../../app/lib/promptInjection.ts';
import { loadCatastrophePackPolicies } from '../../../app/lib/setup/catastrophe-pack.mjs';
import { compileMode } from '../../../app/lib/policy-modes/compile.ts';

const args = process.argv.slice(2);
const arg = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const pack = arg('--pack', 'catastrophe-only');
const port = Number(arg('--port', '4319'));

function policyRows() {
  if (pack === 'catastrophe-only') {
    return loadCatastrophePackPolicies().map((p, i) => ({
      id: `gp_pack_${i}`, name: p.description || p.id, policy_type: p.policy_type,
      rules: JSON.stringify(p.rules), agent_ids: null, created_at: '2026-01-01T00:00:00.000Z',
    }));
  }
  return compileMode(pack).filter((p) => p.active !== false && p.active !== 0).map((p, i) => ({
    id: `gp_mode_${i}`, name: p.name, policy_type: p.policy_type,
    rules: typeof p.rules === 'string' ? p.rules : JSON.stringify(p.rules), agent_ids: null, created_at: '2026-01-01T00:00:00.000Z',
  }));
}

const rows = policyRows();
const answer = (text) => (/from\s+guard_policies/i.test(text) ? rows : []);
const sql = (strings, ..._values) => Promise.resolve(answer(Array.isArray(strings) ? strings.join(' ? ') : String(strings)));
sql.query = (text) => Promise.resolve(answer(String(text)));

let counter = 0;
const send = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET') return send(res, 200, { status: 'ok', pack, policies: rows.length });
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', async () => {
    if (url.pathname !== '/api/guard') return send(res, 200, { ok: true });
    try {
      const { valid, data, errors } = validateGuardInput(JSON.parse(raw || '{}'));
      if (!valid) return send(res, 400, { error: 'Validation failed', details: errors });
      if (data.declared_goal && scanForPromptInjection(data.declared_goal).recommendation === 'block') {
        return send(res, 400, { error: 'Input rejected: prompt injection pattern detected' });
      }
      counter += 1;
      const result = await evaluateGuard(`org_bench_${counter}`, data, sql, {});
      if (result.degraded) return send(res, 500, { error: 'evaluator degraded', detail: result.reason });
      const out = { ...result, recorded: true, action_id: result.action_id || result.decision_id || `act_${counter}` };
      delete out.execution_claim_required;
      delete out.claim_protocol;
      return send(res, 200, out);
    } catch (err) {
      return send(res, 500, { error: 'bench server error', detail: String(err && err.message) });
    }
  });
});

server.listen(port, '127.0.0.1', () => console.log(`dashclaw bench server on ${port}, pack ${pack}, ${rows.length} policies`));
