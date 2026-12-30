import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { DashClaw, ApprovalPendingError } from '../sdk/dashclaw.js';
import dotenv from 'dotenv';

dotenv.config();

const claw = new DashClaw({
  baseUrl: process.env.DASHCLAW_BASE_URL || 'http://localhost:3000',
  apiKey: process.env.DASHCLAW_API_KEY,
  agentId: 'node-approval-agent',
});

const stateFile = 'approval-example-pending.json';

// Reconstruct these from current application data when resuming real work.
const act = { kind: 'http', request: { method: 'GET', url: 'https://example.com/' } };
const intent = { action_type: 'api', declared_goal: 'Read the example page' };
const execute = async () => {
  const response = await fetch(act.request.url, { method: act.request.method });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  console.log(`Received HTTP ${response.status}`);
};

async function main() {
  const mode = process.argv[2];
  if (mode === 'start') {
    try {
      await claw.runGoverned(act, {
        ...intent,
        idempotency_key: randomUUID(),
        approval_window_seconds: 86400,
      }, execute);
    } catch (error) {
      if (!(error instanceof ApprovalPendingError)) throw error;
      // A production worker stores this ID with its own durable job record.
      console.log(`Pending ${error.actionId}; expires ${error.approvalExpiresAt}. Review in Approvals, then resume.`);
      await writeFile(stateFile, JSON.stringify({ actionId: error.actionId }, null, 2), { flag: 'wx' });
    }
  } else if (mode === 'resume') {
    const { actionId } = JSON.parse(await readFile(stateFile, 'utf8'));
    await claw.resumeGoverned(actionId, act, intent, execute);
  } else {
    throw new Error('Use start or resume.');
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
