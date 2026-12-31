/**
 * Mirrors: the copies of one authored source that other tools read from a
 * fixed path. Each copy is built here and ignored by git on main.
 *
 *   skill   plugins/dashclaw/skills/dashclaw-governance/  (authored, the source)
 *           -> public/downloads/dashclaw-governance/      (served by the site)
 *           -> .agents/, .claude/, .hermes/ skills        (repo-local agents)
 *   hooks   hooks/                                        (authored, the source)
 *           -> plugins/dashclaw/hooks/                    (the plugin's own copy)
 *           -> .claude/hooks/                             (this repo's installed copy)
 */
const SKILL_SOURCE = 'plugins/dashclaw/skills/dashclaw-governance';
const SKILL_COPIES = [
  'public/downloads/dashclaw-governance',
  '.agents/skills/dashclaw-governance',
  '.claude/skills/dashclaw-governance',
  '.hermes/skills/dashclaw-governance',
];
// Only these are copies. hooks.json in the plugin, and the reminder hooks in
// .claude/hooks, are authored where they are.
const HOOK_COPIES = ['plugins/dashclaw/hooks', '.claude/hooks'];
const HOOK_SCRIPTS = [
  'dashclaw_pretool.py',
  'dashclaw_posttool.py',
  'dashclaw_stop.py',
  'dashclaw_db_containment.py',
  'enforcement_liveness_probe.py',
  'dashclaw_scope_sync.py',
  'run_hook.cjs', // starts the others, and checks the call itself where Python is missing
];

export default {
  name: 'mirrors',
  run(ctx) {
    for (const copy of SKILL_COPIES) ctx.mirrorDir(SKILL_SOURCE, copy);
    for (const copy of HOOK_COPIES) {
      for (const script of HOOK_SCRIPTS) ctx.write(`${copy}/${script}`, ctx.shippedBytes(`hooks/${script}`));
      ctx.mirrorDir('hooks/dashclaw_agent_intel', `${copy}/dashclaw_agent_intel`);
    }
  },
};
