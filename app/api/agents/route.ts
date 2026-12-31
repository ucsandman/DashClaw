import { NextResponse } from 'next/server';
import { getSql } from '../../lib/db';
import { getOrgId } from '../../lib/org';
import { getAgentActivity, listAgentsForOrg } from '../../lib/repositories/agents.repository';
import { FLEET_WINDOW_DAYS } from '../../lib/agent-fleet';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Slim agent roster: the distinct agents an org has governed, derived from
// action_records (with goals/decisions as fallbacks) in the repository layer.
// This is the minimal surface the shared agent-filter picker
// (AgentFilterContext), the identities fleet view, and the policy CustomTab
// agent dropdown consume — each needs { agent_id, agent_name } and nothing
// more. The richer fleet/coverage/connections view was removed in the v5 cull;
// this endpoint intentionally does not restore it.
//
// `?include=activity` is for the Agents list at /fleet: it adds each agent's
// counts over the last week and what is waiting for an approval. It is opt in,
// because every page fetches the plain roster and only one needs the counts.
export async function GET(request: Request) {
  try {
    const sql = getSql();
    const orgId = getOrgId(request);
    const { searchParams } = new URL(request.url);
    const includeSynthetic = searchParams.get('include_synthetic') === 'true';
    const agents = await listAgentsForOrg(sql, orgId, { includeSynthetic });
    if (searchParams.get('include') !== 'activity') {
      return NextResponse.json({ agents, lastUpdated: new Date().toISOString() });
    }
    // The list is still useful without the counts, so a failure there is
    // reported as null and never as zeros.
    const activity = await getAgentActivity(sql, orgId, FLEET_WINDOW_DAYS).catch((error) => {
      console.error('Agents API activity error:', error);
      return null;
    });
    return NextResponse.json({
      agents: activity ? agents.map((a) => ({ ...a, activity: activity.get(a.agent_id) ?? null })) : agents,
      activity_days: activity ? FLEET_WINDOW_DAYS : null,
      lastUpdated: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Agents API error:', error);
    return NextResponse.json(
      { error: 'An error occurred while fetching agents', agents: [] },
      { status: 500 }
    );
  }
}
