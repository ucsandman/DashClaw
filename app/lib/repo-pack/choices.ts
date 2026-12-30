// What the owner decided about their repository's pack, kept apart from what the
// generator worked out, so a pack that is rewritten next week still honors it.
//
// One choice so far. When a branch deploys, a push to it ships, and the pack
// asks first. An owner who ships that way many times a day may want those
// pushes written down and not stopped. Only the push and the merge give way:
// the repository's other ship commands and release tags still ask, and a forced
// push over the same branch still asks, because that line protects its history.
//
// Pure: a pack in, a pack out. The generator always writes the asking form;
// this turns it into the recording form.
//
// Spec: docs/superpowers/specs/2026-12-29-repo-pack-generator.md

import { namedForProduction } from '../guard/repo-boundary';
import { PUSH_FORMS, SHIP_FORMS } from './generate';
import type { Evidence, PackLine, PackPolicy, RepoPack } from './types';

export interface PackChoices {
  /** Pushes and merges to a branch that deploys. `ask` when the owner has not said. */
  ship_pushes?: 'ask' | 'record';
}

const NAMES_PER_LINE = 12;

const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

function listed(names: string[], max = 4): string {
  return names.length <= max ? names.join(', ') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`;
}

function isShipRow(policy: PackPolicy): boolean {
  return policy.policy_type === 'repo_boundary' && policy.rules.boundary === 'deploy' && policy.rules.action !== 'warn';
}

/** The branches whose pushes the pack asks about, or null when there is no such choice to make. */
export function pushBranches(pack: RepoPack): string[] | null {
  const row = pack.policies.find(isShipRow);
  const branches = row ? texts(row.rules.branches) : [];
  return branches.length > 0 ? branches : null;
}

/** Choices read from stored or posted JSON: anything unknown is dropped. */
export function readChoices(raw: unknown): PackChoices {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).ship_pushes : undefined;
  return value === 'ask' || value === 'record' ? { ship_pushes: value } : {};
}

/** `pack` as the generator wrote it, with the owner's choices applied. Never changes its argument. */
export function applyChoices(pack: RepoPack, choices: PackChoices): RepoPack {
  const branches = choices.ship_pushes === 'record' ? pushBranches(pack) : null;
  const index = pack.policies.findIndex(isShipRow);
  const ship = pack.policies[index];
  if (!branches || !ship) return pack;
  const { short_list: _asks, ...rest } = ship.rules;
  const merges = ship.rules.merges === true;
  const commands = texts(ship.rules.commands);
  const tags = texts(ship.rules.tags);
  // Publishing a package and scripts that say they ship go on asking.
  const forms = ship.rules.common_forms === true;
  const byName = !branches.some(namedForProduction);
  const also = `${byName && forms ? `${PUSH_FORMS}, ` : ''}${SHIP_FORMS}`;

  const oldLine = pack.lines.find((l) => l.policy === ship.name);
  const evidence: Evidence[] = oldLine?.evidence ?? [];

  const pushes: PackPolicy = {
    name: ship.name.replace(/ship commands$/, 'pushes that deploy'),
    policy_type: ship.policy_type,
    rules: { ...structuredClone(rest), action: 'warn', commands: [], tags: [], reads: [], ...(forms ? { common_forms: false } : {}) },
  };
  const pushNames = [...branches.map((b) => `push to ${b}`), ...(merges ? ['merging a pull request'] : [])];
  const pushLine: PackLine = {
    sentence: `Record, without stopping: ${listed(pushNames)}.`,
    tier: 'watch',
    names: pushNames.slice(0, NAMES_PER_LINE),
    evidence: evidence.filter((e) => branches.some((b) => new RegExp(`(^|[^\\w-])${b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(e.note))),
    policy: pushes.name,
  };

  const policies = [...pack.policies];
  const lines = pack.lines.filter((l) => l.policy !== ship.name);
  const at = oldLine ? pack.lines.indexOf(oldLine) : lines.length;

  if (commands.length > 0 || tags.length > 0 || forms) {
    const names = [...commands, ...tags.map((t) => `push of tag ${t}`)];
    // An empty list still holds a push to a branch named for production. When
    // that is the very branch the owner chose to record, the asking row says
    // nothing about pushes at all.
    const { branches: _pushes, ...asks } = ship.rules;
    policies[index] = { ...ship, rules: { ...structuredClone(asks), ...(byName ? { branches: [] } : {}), merges: false } };
    policies.splice(index + 1, 0, pushes);
    lines.splice(at, 0, {
      sentence: names.length > 0
        ? `Ask before shipping to production: ${listed(names)}.${forms ? ` Also ${also}.` : ''}`
        : `Ask before shipping to production: ${also}.`,
      tier: 'hold',
      names: names.slice(0, NAMES_PER_LINE),
      evidence: evidence.filter((e) => !pushLine.evidence.includes(e)),
      policy: ship.name,
    }, pushLine);
  } else {
    // The pushes were all this row held, so the row itself turns into the
    // recording one under its own name. Under a new name the asking row of a
    // pack that is already on would stay behind and go on stopping pushes.
    policies[index] = { ...pushes, name: ship.name };
    lines.splice(at, 0, { ...pushLine, policy: ship.name });
  }
  return { ...pack, policies, lines };
}
