// cli/lib/seams/index.js
//
// `dashclaw install <runtime>` for the adapter seams. One registry, one flow:
//
//   prepareSeamInstall (shared, common.js)  ->  runtime.install (its own config)
//   ->  liveness probe (proof the wired command refuses a forbidden write)
//
// A runtime module lives at cli/lib/<id>/install.js and exports:
//
//   export const runtime = { id, label, defaultAgentId, requiredFiles: [...] };
//   export async function install(ctx, opts)   -> { configPaths: string[], notes?: string[], restart?: string }
//   export async function uninstall(base, opts) -> { configPaths: string[] }
//
// `ctx` is what prepareSeamInstall returns. `base` is { homeDir, env, logger }.

import { homedir } from 'node:os';
import { prepareSeamInstall, removeSeamHooks, runSeamProbe } from './common.js';

/** id -> { label, aliases, load }. The order is the order help text lists them. */
export const SEAM_RUNTIMES = {
  cursor: { label: 'Cursor', aliases: [], load: () => import('../cursor/install.js') },
  copilot: { label: 'GitHub Copilot', aliases: ['github-copilot', 'copilot-cli'], load: () => import('../copilot/install.js') },
  gemini: { label: 'Gemini CLI', aliases: ['gemini-cli'], load: () => import('../gemini/install.js') },
  cline: { label: 'Cline', aliases: [], load: () => import('../cline/install.js') },
  windsurf: { label: 'Windsurf', aliases: ['cascade', 'devin', 'devin-cli'], load: () => import('../windsurf/install.js') },
  opencode: { label: 'opencode', aliases: [], load: () => import('../opencode/install.js') },
  amp: { label: 'Amp', aliases: [], load: () => import('../amp/install.js') },
  openhands: { label: 'OpenHands', aliases: ['open-hands'], load: () => import('../openhands/install.js') },
};

export const SEAM_RUNTIME_IDS = Object.keys(SEAM_RUNTIMES);

/** Canonical runtime id for a CLI target (id or alias), or null. */
export function resolveSeamRuntimeId(target) {
  const wanted = String(target || '').trim().toLowerCase();
  if (!wanted) return null;
  // hasOwn: "constructor" and "__proto__" are not runtimes.
  if (Object.hasOwn(SEAM_RUNTIMES, wanted)) return wanted;
  for (const [id, entry] of Object.entries(SEAM_RUNTIMES)) {
    if (entry.aliases.includes(wanted)) return id;
  }
  return null;
}

async function loadRuntimeModule(id) {
  try {
    return await SEAM_RUNTIMES[id].load();
  } catch (err) {
    if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error(`The ${SEAM_RUNTIMES[id].label} installer is not part of this CLI build yet.`);
    }
    throw err;
  }
}

/** The last line of an install: what is known about enforcement, and no more. */
export function outcomeLine({ label, probe, hookMode }) {
  if (hookMode === 'observe') return `Done. ${label} is recorded by DashClaw (observe mode). Nothing is blocked.`;
  if (!probe) return `Installed for ${label}. The enforcement check was skipped (--no-probe), so it is not proven that calls are blocked.`;
  if (probe.verdict === 'held') {
    return `Done. ${label} is governed by DashClaw (enforce mode). A forbidden test write went through the installed hook and was refused.`;
  }
  const reason = probe.detail ? ` Reason: ${probe.detail}` : '';
  if (probe.verdict === 'executed') return `FAILED. ${label} is NOT governed: a forbidden test write was not refused.${reason}`;
  return `Installed for ${label}, but it is not proven that calls are blocked.${reason}`;
}

/**
 * @param {string} runtimeId canonical id (see resolveSeamRuntimeId)
 * @param {object} opts flags + injectables (endpoint, apiKey, agentId, trial, observe, uninstall,
 *                      noProbe, homeDir, env, fetchImpl, pythonProbe, prompt, promptSecret, logger, flags)
 * @returns {Promise<object>} { runtimeId, configPaths, hooksDir, probe? }
 */
export async function installSeam(runtimeId, opts = {}) {
  const entry = Object.hasOwn(SEAM_RUNTIMES, String(runtimeId)) ? SEAM_RUNTIMES[runtimeId] : null;
  if (!entry) throw new Error(`Unknown runtime: ${runtimeId}`);
  const logger = opts.logger ?? console;
  const homeDir = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;
  const mod = await loadRuntimeModule(runtimeId);

  if (opts.uninstall) {
    logger.log('');
    logger.log(`  Removing the DashClaw seam for ${entry.label} ...`);
    const result = await mod.uninstall({ homeDir, env, logger }, opts);
    const hooksDir = removeSeamHooks({ homeDir, runtimeId, logger });
    for (const path of result?.configPaths ?? []) logger.log(`  Cleaned ${path}`);
    logger.log(`  Done. ${entry.label} is no longer governed by DashClaw on this machine.`);
    return { runtimeId, configPaths: result?.configPaths ?? [], hooksDir, uninstalled: true };
  }

  logger.log('');
  logger.log(`  Installing the DashClaw enforcement seam for ${entry.label}`);
  const ctx = await prepareSeamInstall({ ...opts, runtime: mod.runtime, homeDir, env, logger });
  const result = await mod.install(ctx, opts);

  logger.log('');
  logger.log(`  Hooks:     ${ctx.hooksDir}`);
  for (const path of result?.configPaths ?? []) logger.log(`  Config:    ${path}`);
  logger.log(`  Agent id:  ${ctx.agentId}   Mode: ${ctx.hookMode}`);

  const probe = opts.noProbe ? null : runSeamProbe({ ctx, ...(opts.probeSpawn ? { spawn: opts.probeSpawn } : {}) });

  logger.log('');
  for (const note of result?.notes ?? []) logger.log(`  Note: ${note}`);
  if (result?.restart) logger.log(`  ${result.restart}`);
  logger.log(`  Held actions wait for you at ${ctx.endpoint}/approvals. The record is at ${ctx.endpoint}/decisions.`);
  logger.log(`  To remove: dashclaw install ${runtimeId} --uninstall`);
  logger.log('');
  logger.log(`  ${outcomeLine({ label: entry.label, probe, hookMode: ctx.hookMode })}`);
  return { runtimeId, configPaths: result?.configPaths ?? [], hooksDir: ctx.hooksDir, probe, ctx };
}
