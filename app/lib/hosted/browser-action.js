import { FIRST_HOLD_ACT } from '../first-hold.js';

// The agent id the v5.2 guided first-action card on /connect sends with the
// browser-driven governed action. Shared here (plain .js — Turbopack won't
// map extensionless .js→.ts imports from .jsx importers) so both the client
// card and the server-side funnel can agree on it:
//   - app/connect/FirstGovernedActionCard.jsx re-exports it as
//     FIRST_ACTION_AGENT_ID (the synthetic-exclusion pin test guards it).
//   - hosted-workspace.repository.ts uses it to annotate whether an org's
//     first governed action came through the browser or an agent (v5.3).
// Renaming it to anything matching a synthetic pattern silently vanishes
// browser activations from the funnel — keep the pin test.
export const BROWSER_FIRST_ACTION_AGENT_ID = 'browser-first-action';

// The card's held preset: a force-push over main, which the catastrophe-only
// Short List seeded into every hosted trial holds for approval (pinned in
// catastrophe-only-pack.test.js). Simulated: the guard only grades the act,
// nothing is pushed.
// The goal has the shape the Claude Code hook sends, 'Bash: <command>', so the
// approval card can explain it in plain words. Any other wording makes the first
// card a stranger ever sees say it cannot tell them what the action does. The
// agent name carries the promise that this is only practice.
export const BROWSER_HELD_ACTION = {
  agent_name: 'Browser practice (nothing is pushed)',
  action_type: 'connect.first_action',
  declared_goal: `Bash: ${FIRST_HOLD_ACT.command}`,
  act: FIRST_HOLD_ACT,
};
