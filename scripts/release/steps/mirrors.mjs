/**
 * Mirrors: the copies of one authored source that other tools read from a
 * fixed path. Each copy is built here and ignored by git on main.
 *
 *   skill   plugins/dashclaw/skills/dashclaw-governance/  (authored, the source)
 *           -> public/downloads/dashclaw-governance/      (served by the site)
 *           -> .agents/, .claude/, .hermes/ skills        (repo-local agents)
 *   hooks   hooks/                                        (authored, the source)
 *           -> plugins/dashclaw/hooks/                    (the plugin's own copy)
 */
const SKILL_SOURCE = 'plugins/dashclaw/skills/dashclaw-governance';
const SKILL_COPIES = [
  'public/downloads/dashclaw-governance',
  '.agents/skills/dashclaw-governance',
  '.claude/skills/dashclaw-governance',
  '.hermes/skills/dashclaw-governance',
];
// hooks.json and run_hook.cjs in the plugin are authored and differ from hooks/.
const PLUGIN_HOOK_SCRIPTS = [
  'dashclaw_pretool.py',
  'dashclaw_posttool.py',
  'dashclaw_stop.py',
  'dashclaw_db_containment.py',
  'enforcement_liveness_probe.py',
  'dashclaw_scope_sync.py',
];

export default {
  name: 'mirrors',
  run(ctx) {
    for (const copy of SKILL_COPIES) ctx.mirrorDir(SKILL_SOURCE, copy);
    for (const script of PLUGIN_HOOK_SCRIPTS) {
      ctx.write(`plugins/dashclaw/hooks/${script}`, ctx.shippedBytes(`hooks/${script}`));
    }
    ctx.mirrorDir('hooks/dashclaw_agent_intel', 'plugins/dashclaw/hooks/dashclaw_agent_intel');
  },
};
