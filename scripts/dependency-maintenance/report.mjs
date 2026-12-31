// Turns evaluated pull requests and open alerts into the daily exception report.
import { compareVersions, inRange } from './policy.mjs';

const RANK = { critical: 0, high: 1, medium: 2, low: 3 };
const CHECKS = ['check-failed', 'check-missing', 'check-skipped', 'check-pending', 'check-expired'];
// Titles and check names come from pull requests, so they never render as markup.
const safe = (text) => String(text).replace(/\s+/g, ' ').replace(/[&\\|`<>[\]*_@~]/g, (c) => `&#${c.charCodeAt(0)};`);

const has = (r, ...codes) => r.reasons.some((x) => codes.includes(x.code));
/** Reason details, in the order the codes are given. */
const details = (r, ...codes) => codes.flatMap((code) => r.reasons.filter((x) => x.code === code).map((x) => safe(x.detail)));

/** One label and one recommended action per pull request, most decisive first. */
export function classify(r) {
  const row = (label, action) => ({ label, action });
  const review = (...codes) => row('Human review', `Review by hand: ${details(r, ...codes)[0]}.`);
  if (has(r, 'untrusted-author', 'head-changed', 'integrity-mismatch')) return row('Untrusted', 'Do not merge. Check who pushed to this branch.');
  if (has(r, 'superseded')) return row('Superseded', 'Close it. The base branch already has these versions.');
  if (has(r, 'workflow-file')) return row('Workflow file', 'Review by hand. Actions run with repository access.');
  if (r.changes.some((c) => c.bump === 'major') && has(r, 'runtime-requirement-changed')) {
    const needs = details(r, 'runtime-requirement-changed');
    const named = needs.find((d) => safe(r.title).includes(` ${d.split(' ')[0]} `));
    return row('Breaking', `Plan it as its own change: ${named ?? needs[0]}.`);
  }
  if (has(r, 'conflict')) return row('Conflict', 'Comment "@dependabot recreate", or close it if a group replaces it.');
  if (has(r, 'check-failed')) return row('Failed check', `Read the failure first: ${details(r, 'check-failed').join('; ')}.`);
  if (has(r, 'human-review-target', 'no-package-tests')) return review('human-review-target', 'no-package-tests');
  if (has(r, 'sensitive')) return review('sensitive');
  const other = ['not-a-patch', 'production-dependency', 'mixed-group', 'package-set-changed', 'runtime-requirement-changed', 'install-script', 'not-allowlisted', 'unrecognized-change'];
  if (has(r, ...other)) return review(...other);
  if (has(r, 'human-hold')) return row('On hold', `${details(r, 'human-hold')[0]}.`);
  if (has(r, 'release-too-new')) return row('Safe patch, too new', `Wait: ${details(r, 'release-too-new').join('; ')}. Then comment "@dependabot rebase". Review by hand if you need it sooner.`);
  if (has(r, 'behind-base')) return row('Safe patch, stale', 'Comment "@dependabot rebase" so the checks run on current code.');
  if (has(r, ...CHECKS)) return row('Safe patch, waiting', `Checks: ${details(r, ...CHECKS).join('; ')}.`);
  return r.eligible ? row('Eligible', 'Passes every rule.') : row('Safe patch, waiting', `${safe(r.reasons[0].detail)}.`);
}

/** Groups alerts by lockfile and package, and finds the open updates that fix them. */
export function groupAlerts(alerts, results) {
  const groups = new Map();
  for (const a of alerts) {
    const manifest = a.dependency.manifest_path;
    const name = a.dependency.package.name;
    const key = `${manifest}\0${name}`;
    const g = groups.get(key) ?? { manifest, name, severity: 'low', count: 0, fix: null, unfixable: false, ranges: [] };
    const fix = a.security_vulnerability.first_patched_version?.identifier ?? null;
    g.count += 1;
    g.ranges.push(a.security_vulnerability.vulnerable_version_range);
    if (RANK[a.security_advisory.severity] < RANK[g.severity]) g.severity = a.security_advisory.severity;
    if (!fix) g.unfixable = true;
    else if (!g.fix || compareVersions(fix, g.fix) > 0) g.fix = fix;
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const touching = results.filter((r) => r.files.includes(g.manifest) && !has(r, 'superseded') && g.name in r.installed);
    const enough = (r) => !r.installed[g.name].some((v) => g.ranges.some((range) => inRange(v, range)));
    g.full = touching.filter(enough).map((r) => r.number);
    g.partial = touching.filter((r) => !enough(r)).map((r) => r.number);
  }
  return [...groups.values()].sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.count - a.count);
}

const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => ' --- ').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const link = (r) => `[#${r.number}](${r.url})`;

/**
 * alerts is null when they could not be read, and the report then says so.
 * Run summaries are public, so an alert with no open pull request is only counted.
 */
export function buildReport({ results, alerts, alertsError, errors, mode, digest, serverSide, repo, date }) {
  const rows = results.map((r) => ({ r, ...classify(r) }));
  const live = rows.filter((x) => x.label !== 'Superseded');
  const groups = alerts ? groupAlerts(alerts, results) : [];
  const isUrgent = (g) => RANK[g.severity] <= 1;
  const urgent = groups.filter(isUrgent);
  const covered = groups.filter((g) => g.full.length || g.partial.length);
  const uncovered = groups.filter((g) => !g.full.length && !g.partial.length);
  const failing = live.filter(({ r }) => has(r, 'check-failed', 'check-missing', 'check-skipped'));
  const conflicts = live.filter(({ r }) => has(r, 'conflict'));
  const untrusted = live.filter((x) => x.label === 'Untrusted');
  const attention = !alerts || [errors, urgent, failing, conflicts, untrusted].some((x) => x.length > 0);

  const out = [
    `# Dependency report, ${date}`,
    '',
    `**${results.length} updates checked. ${alerts ? `${alerts.length} security alerts open` : 'Security alerts could not be read'}. ${attention ? 'Something needs you.' : 'Nothing needs you.'}**`,
    '',
    mode.mode === 'enforce'
      ? 'Automatic merging is ON for the approved policy.'
      : `Automatic merging is OFF: ${mode.why}. This run only looked.`,
    '',
    table(['What', 'Count'], [
      ['Packages with critical or high alerts', alerts ? urgent.length : 'unknown'],
      ['Updates with failed, skipped or missing checks', failing.length],
      ['Updates with conflicts', conflicts.length],
      ['Stale updates', live.filter(({ r }) => has(r, 'behind-base')).length],
      ['Superseded updates, safe to close', rows.length - live.length],
      ['Eligible to merge now', results.filter((r) => r.eligible).length],
    ]),
  ];
  if (alertsError) out.push('', `**Security alerts could not be read:** ${safe(alertsError)}. Do not read this as zero alerts.`);
  if (errors.length) out.push('', '## Updates that could not be checked', '', ...errors.map((e) => `- #${e.number}: ${safe(e.message)}`));
  if (alerts) {
    out.push('', '## Pending security fixes', '');
    if (!groups.length) out.push('None.');
    if (covered.length) {
      out.push(table(['Package', 'Where', 'Worst', 'Alerts', 'Fully fixed in', 'Pull request'], covered.map((g) => [
        safe(g.name), safe(g.manifest), g.severity, g.count, g.unfixable ? 'no full fix yet' : g.fix,
        [...g.full.map((n) => `#${n}`), ...g.partial.map((n) => `#${n} (partial)`)].join(', '),
      ])));
    }
    if (uncovered.length) {
      out.push('', `${uncovered.length} more package(s) with alerts have no open update, ${uncovered.filter(isUrgent).length} of them critical or high. Maintainers can see them in the [private alert list](https://github.com/${repo}/security/dependabot).`);
    }
  }
  if (failing.length) {
    out.push('', '## Failed, skipped or missing checks', '', table(['Pull request', 'Checks'], failing.map(({ r }) => [
      link(r), r.reasons.filter((x) => CHECKS.includes(x.code)).map((x) => `${x.code.replace('check-', '')}: ${safe(x.detail)}`).join('; '),
    ])));
  }
  out.push('', '## Every open update', '', table(['Pull request', 'Update', 'Commits behind', 'Verdict', 'Recommended'], rows.map(({ r, label, action }) => [
    link(r), safe(r.title.replace(/^chore\(deps(-dev)?\): /, '')), r.behindBy, label, action,
  ])));
  out.push('', `Checks enforced by GitHub itself: ${serverSide.enforced ? 'yes' : `no. Missing: ${serverSide.missing.join(', ')}`}.`);
  out.push('', `Policy fingerprint: \`${digest}\``);
  return { markdown: `${out.join('\n')}\n`, attention };
}
