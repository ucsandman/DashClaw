import React from 'react';
import { describe, expect, it, afterEach, vi } from 'vitest';
import { render, cleanup, within } from '@testing-library/react';

import fixture from '../fixtures/stops-sample.json';
import StopDetail, { checkCommand } from '@/components/stops/StopDetail';
import StopsIndex from '@/components/stops/StopsIndex';
import StopsTrialCta from '@/components/stops/StopsTrialCta';
import { stopMetaDescription } from '@/components/stops/data';
import { buildStopsTrialHref, sanitizeUtmSource, utmSourceFromSearch } from '@/components/stops/trialLink';
import { DECISION_LABEL, freshInstallLine } from '@/components/stops/verdicts';
import { getStopEntries, getAllStopEntries, getStopEntry, getStopPacks, getStopsMeta } from '@/lib/stops';
import * as detailPage from '@/stops/[slug]/page';
import { MARKETING_ORIGIN } from '@/lib/marketingSeo';

/**
 * Honesty invariants for the /stops pages.
 *
 * The pages render generated verdict data. These tests pin the claims a page
 * is allowed to make from that data:
 *   - the first thing under the title is the out of the box verdict, worded
 *     from the default pack's own verdict. A page says a fresh install holds
 *     a command only when the default pack holds it in the data;
 *   - a command the fresh install lets through says so, then names the rule
 *     and the pack that hold it, and how (installed, or on the Short List);
 *   - the two answers per pack (as installed, on the Short List) are shown
 *     in separate labelled columns and each matches the pack's own verdict;
 *   - no title or description implies a default stop the data does not show;
 *   - a rebuilt command carries its reconstruction note;
 *   - the trial link carries attribution.
 * They run against a hand written fixture that exercises every branch, and
 * against every entry in the real data module.
 */

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
  window.sessionStorage.clear();
});

// Everything below is written independently of the component helpers, so a bug there cannot hide here.
const isStop = (decision) => decision === 'require_approval' || decision === 'block';

const FRESH = {
  allow: 'A fresh DashClaw install allows this.',
  warn: 'A fresh DashClaw install allows this with a warning.',
  allow_contained: 'A fresh DashClaw install runs this in containment.',
  require_approval: 'A fresh DashClaw install holds this for your approval.',
  block: 'A fresh DashClaw install blocks this.',
};

function joinNames(names) {
  if (names.length <= 1) return names.join('');
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

function namesSentence(packs, rows) {
  const name = (id) => packs.find((pack) => pack.id === id).name;
  const held = rows.filter((row) => row.decision === 'require_approval').map((row) => name(row.pack));
  const blocked = rows.filter((row) => row.decision === 'block').map((row) => name(row.pack));
  const parts = [];
  if (held.length) parts.push(`Held for approval by ${joinNames(held)}.`);
  if (blocked.length) parts.push(`Blocked by ${joinNames(blocked)}.`);
  return parts.join(' ');
}

/** Packs that stop the run as installed, default pack first, then pack order. */
function installedStoppers(packs, run) {
  const rows = run.verdicts.filter((verdict) => isStop(verdict.decision));
  const isDefault = (id) => packs.find((pack) => pack.id === id).isDefault;
  return [...rows.filter((row) => isDefault(row.pack)), ...rows.filter((row) => !isDefault(row.pack))];
}

/** Packs that do not stop the run as installed but do on the Short List, with that answer. */
function shortListStoppers(run) {
  return run.verdicts
    .filter((verdict) => !isStop(verdict.decision) && verdict.whenShortListed && isStop(verdict.whenShortListed.decision))
    .map((verdict) => ({ pack: verdict.pack, ...verdict.whenShortListed }));
}

/** What the verdict data alone says about an entry. */
function derive(entry, packs) {
  const headline = entry.runs[0];
  const defaultPack = packs.find((pack) => pack.isDefault);
  const defaultVerdict = headline.verdicts.find((verdict) => verdict.pack === defaultPack.id);
  const addOns = installedStoppers(packs, headline).filter((row) => row.pack !== defaultPack.id);
  const short = shortListStoppers(headline);
  const reachable = isStop(defaultVerdict.decision) ? 'default' : addOns.length ? 'installed' : short.length ? 'short-list' : 'none';
  // Verdicts alone can say 'short-list' where the data module says 'none': packs stop the command only with
  // every line on the Short List, or through a rule that is not about the command. Never the other way round.
  const stance = reachable === 'short-list' && entry.stopMode === 'none' ? 'none' : reachable;
  const declared = typeof entry.bestPack === 'string' ? entry.bestPack : entry.bestPack?.id;
  const candidates = stance === 'installed' ? addOns : stance === 'short-list' ? short : [];
  // A Short List page shows the single rule run when the data carries one, not the whole pack's verdict.
  const recipe = stance === 'short-list' && entry.bestVerdict && entry.bestRule
    ? { ...entry.bestVerdict, pack: declared, rule: entry.bestRule.name }
    : null;
  if (recipe) {
    // The rule that was run alone must be named by its own verdict, and its pack must stop the command too.
    expect(isStop(recipe.decision), entry.slug).toBe(true);
    expect(recipe.matchedPolicies, entry.slug).toContain(recipe.rule);
    expect(short.map((row) => row.pack), entry.slug).toContain(declared);
  }
  const best = recipe ?? candidates.find((row) => row.pack === declared) ?? candidates[0] ?? null;
  return { headline, defaultPack, defaultVerdict, addOns, short, stance, best };
}

function shortRuleName(policy, packName) {
  for (const prefix of [`${packName} \u2014 `, `${packName} \u2013 `, `${packName} - `, `${packName}: `, `[${packName}] `]) {
    if (policy.startsWith(prefix)) return policy.slice(prefix.length);
  }
  return policy;
}

/** The exact first line a page must render, built from the verdict data. */
function expectedFirstLine(entry, packs) {
  const { defaultVerdict, stance, best } = derive(entry, packs);
  const first = FRESH[defaultVerdict.decision];
  if (stance === 'default') return first;
  if (!best) {
    return `${first} ${shortListStoppers(entry.runs[0]).length ? 'No single rule was shown to hold it on its own.' : 'No shipped pack holds it.'}`;
  }
  const pack = packs.find((item) => item.id === best.pack);
  const phrase = pack.kind === 'mode' ? pack.name : `the ${pack.name} pack`;
  const verb = best.decision === 'block' ? 'blocked' : 'held';
  if (stance === 'installed') return `${first} It is ${verb} once you install ${phrase}.`;
  const rule = best.rule ?? best.matchedPolicies[0];
  return rule
    ? `${first} It is ${verb} once you put the ${shortRuleName(rule, pack.name)} rule from ${phrase} on your Short List.`
    : `${first} It is ${verb} once you put the rules from ${phrase} on your Short List.`;
}

function tableRows(scope) {
  return [...scope.querySelectorAll('tr[data-pack]')].map((row) => ({
    id: row.getAttribute('data-pack'),
    installed: row.querySelector('[data-col="installed"] [data-decision]').getAttribute('data-decision'),
    shortList: row.querySelector('[data-col="short-list"]').getAttribute('data-short-list'),
    shortListText: row.querySelector('[data-col="short-list"]').textContent,
    risk: row.querySelector('[data-col="risk"]').textContent,
    policy: row.querySelector('[data-col="policy"]').textContent,
    text: row.textContent,
  }));
}

function renderDetail(entry, packs, meta, all, props = {}) {
  const related = entry.related
    .map((slug) => all.find((other) => other.slug === slug && other.publishable))
    .filter(Boolean);
  return render(<StopDetail entry={entry} packs={packs} meta={meta} related={related} {...props} />);
}

/** Assertions every detail page must satisfy, whatever the data. */
function expectHonestDetail(entry, packs, meta, all) {
  const { container } = renderDetail(entry, packs, meta, all);
  const text = container.textContent ?? '';
  const { headline, defaultPack, defaultVerdict, short, stance, best } = derive(entry, packs);
  const section = container.querySelector('[aria-labelledby="stops-verdict"]');
  const defaultStops = stance === 'default';

  // The data agrees with itself before the page is judged against it.
  expect(defaultVerdict.decision).toBe(entry.defaultDecision);
  if (entry.stopMode) expect(entry.stopMode, `${entry.slug}: stopMode disagrees with the verdicts`).toBe(stance);

  // The literal command is on the page.
  expect(text).toContain(headline.display);

  // The first thing under the title is the out of the box verdict, in plain words.
  const firstLine = container.querySelector('[data-testid="stops-fresh-install"]');
  expect(firstLine.textContent).toBe(expectedFirstLine(entry, packs));
  expect(firstLine.textContent).toBe(freshInstallLine(entry, packs));
  const title = container.querySelector('h1');
  expect(title.nextElementSibling.contains(firstLine)).toBe(true);
  expect(title.nextElementSibling.querySelector('[data-decision]').getAttribute('data-decision')).toBe(
    entry.defaultDecision,
  );

  // A page never implies a default stop the data does not show.
  if (!defaultStops) {
    expect(firstLine.textContent.startsWith('A fresh DashClaw install allows this') ||
      firstLine.textContent.startsWith('A fresh DashClaw install runs this in containment')).toBe(true);
    for (const claim of ['A fresh DashClaw install holds', 'A fresh DashClaw install blocks', 'No extra pack is needed', 'That pack already']) {
      expect(text, `${entry.slug} claims a default stop`).not.toContain(claim);
    }
    // No promise that the trial holds it with no setup.
    expect(text).not.toContain('No install');
    expect(text).not.toContain('with no install');
    const ctaBody = container.querySelector('[data-testid="stops-cta-body"]').textContent;
    expect(ctaBody).toContain('which lets this command run');
  }

  // The default pack's as installed run, labelled, with its real score and policy.
  const defaultCard = container.querySelector('[data-testid="stops-default-verdict"]').textContent ?? '';
  expect(defaultCard).toContain('As installed');
  expect(defaultCard).toContain(`Default pack, ${defaultPack.name}`);
  expect(defaultCard).toContain(`${DECISION_LABEL[entry.defaultDecision]} by the default pack.`);
  expect(defaultCard).toContain(`Risk score${defaultVerdict.riskScore}`);
  for (const policy of defaultVerdict.matchedPolicies) expect(defaultCard).toContain(policy);
  if (entry.defaultDecision === 'allow') {
    expect(defaultCard).toContain('Out of the box, this command runs.');
  }

  // The second labelled run: the pack that does stop it, and under which condition.
  const bestCard = container.querySelector('[data-testid="stops-best-verdict"]');
  if (defaultStops || !best) {
    expect(bestCard).toBeNull();
  } else {
    const bestPack = packs.find((pack) => pack.id === best.pack);
    const bestText = bestCard.textContent;
    expect(bestText).toContain(stance === 'short-list' ? 'On the Short List' : 'As installed');
    expect(bestText).toContain(`${DECISION_LABEL[best.decision]} by ${bestPack.name}.`);
    expect(bestText).toContain(`Risk score${best.riskScore}`);
    for (const policy of best.matchedPolicies) expect(bestText).toContain(policy);
    expect(bestCard.querySelector('[data-decision]').getAttribute('data-decision')).toBe(best.decision);
    // Both runs are shown, the as installed one first.
    expect(
      container.querySelector('[data-testid="stops-default-verdict"]').compareDocumentPosition(bestCard) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    if (entry.bestVerdict) {
      expect(entry.bestVerdict.decision).toBe(best.decision);
      expect(entry.bestVerdict.riskScore).toBe(best.riskScore);
      expect(entry.bestVerdict.matchedPolicies).toEqual(best.matchedPolicies);
    }
  }

  // Every pack has exactly one row, and both columns match the pack's own verdicts.
  const rows = tableRows(section);
  expect(rows.map((row) => row.id).sort()).toEqual(headline.verdicts.map((verdict) => verdict.pack).sort());
  for (const row of rows) {
    const verdict = headline.verdicts.find((item) => item.pack === row.id);
    const shortListed = verdict.whenShortListed ?? null;
    expect(row.installed).toBe(verdict.decision);
    expect(row.text).toContain(DECISION_LABEL[verdict.decision]);
    expect(row.risk).toContain(String(verdict.riskScore));
    for (const policy of verdict.matchedPolicies) expect(row.policy).toContain(policy);
    if (shortListed === null) {
      expect(row.shortList).toBe('na');
      expect(row.shortListText).toContain('Not applicable');
    } else if (shortListed.decision === verdict.decision) {
      expect(row.shortList).toBe('same');
      expect(row.shortListText).toContain('Same');
    } else {
      expect(row.shortList).toBe(shortListed.decision);
      expect(row.shortListText).toContain(DECISION_LABEL[shortListed.decision]);
    }
    if (shortListed) {
      for (const policy of shortListed.matchedPolicies) expect(row.policy).toContain(policy);
      if (shortListed.riskScore !== verdict.riskScore) {
        expect(row.risk).toContain(`${shortListed.riskScore} on the Short List`);
      }
    }
  }
  expect(rows.filter((row) => isStop(row.installed)).map((row) => row.id).sort()).toEqual([...entry.stoppedBy].sort());
  expect(rows.filter((row) => !isStop(row.installed) && isStop(row.shortList)).map((row) => row.id).sort()).toEqual(
    short.map((row) => row.pack).sort(),
  );
  if (entry.stoppedByWhenShortListed) {
    expect(entry.stoppedByWhenShortListed.filter((id) => !entry.stoppedBy.includes(id)).sort()).toEqual(
      short.map((row) => row.pack).sort(),
    );
  }
  // The table opens on the default pack, and the collapsed remainder holds no pack that stops it.
  expect(rows[0].id).toBe(defaultPack.id);
  const remaining = container.querySelector('[data-testid="stops-remaining"]');
  if (remaining) {
    for (const row of tableRows(remaining)) {
      expect(isStop(row.installed)).toBe(false);
      expect(isStop(row.shortList)).toBe(false);
    }
  }

  // The two count sentences say exactly what the data supports, and never mix the two answers.
  const stoppers = container.querySelector('[data-testid="stops-stoppers"]').textContent.trim();
  const noun = packs.some((pack) => pack.kind === 'mode') ? 'packs and modes' : 'packs';
  const total = headline.verdicts.length;
  const countLabel = entry.stoppedBy.length
    ? `Held or blocked by ${entry.stoppedBy.length} of ${total} ${noun}, as installed.`
    : `Held by none of ${total} ${noun}, as installed.`;
  expect(stoppers).toBe(`${countLabel} ${namesSentence(packs, installedStoppers(packs, headline))}`.trim());
  const shortParagraph = container.querySelector('[data-testid="stops-short-list"]');
  if (short.length === 0) {
    expect(shortParagraph).toBeNull();
  } else {
    const label =
      short.length === 1
        ? '1 more pack holds or blocks it on the Short List.'
        : `${short.length} more packs hold or block it on the Short List.`;
    expect(shortParagraph.textContent).toBe(`${label} ${namesSentence(packs, short)}`);
  }

  // The method note. The Watch claim is made only when the data shows it.
  const method = container.querySelector('[data-testid="stops-method"]').textContent ?? '';
  expect(method).toContain('Each row is one pack installed alone on an empty workspace');
  expect(method).toContain('The Short List column is the same pack with every one of its lines on the Short List.');
  const othersWatch = packs.filter((pack) => !pack.isDefault).every((pack) => pack.install?.interrupting === 0);
  expect(method.includes('installs in Watch')).toBe(othersWatch);
  expect(method.includes('Not applicable marks a row with no Short List run')).toBe(
    headline.verdicts.some((verdict) => (verdict.whenShortListed ?? null) === null),
  );
  expect(container.querySelector('[data-testid="stops-short-list-explainer"]').textContent).toContain(
    'an approval every ten seconds trains people to turn the guard off.',
  );

  // A reconstruction is never shown without its note.
  if (entry.runs.some((run) => run.reconstruction)) {
    const note = container.querySelector('[data-testid="stops-reconstruction-note"]');
    expect(note, 'a reconstructed command must carry a reconstruction note').toBeTruthy();
    if (entry.incident?.reconstructionNote) {
      expect(note.textContent).toContain(entry.incident.reconstructionNote);
    }
    expect(text).toContain('This command is a reconstruction.');
  } else {
    expect(container.querySelector('[data-testid="stops-reconstruction-note"]')).toBeNull();
  }

  // Incident facts link to their sources.
  if (entry.incident) {
    const sources = container.querySelector('[data-testid="stops-sources"]');
    expect(entry.incident.sources.length).toBeGreaterThan(0);
    for (const source of entry.incident.sources) {
      const link = sources.querySelector(`a[href="${source.url}"]`);
      expect(link, `missing source link ${source.url}`).toBeTruthy();
      expect(link.getAttribute('rel')).toContain('noopener');
    }
  }

  // Trial links carry attribution: source, medium, and the page as the campaign.
  const trialLinks = container.querySelectorAll('a[data-stops-trial-cta]');
  expect(trialLinks.length).toBeGreaterThan(0);
  for (const link of trialLinks) {
    const url = new URL(link.getAttribute('href'));
    expect(url.searchParams.get('utm_source')).toBe('stops');
    expect(url.searchParams.get('utm_medium')).toBe('page');
    expect(url.searchParams.get('utm_campaign')).toBe(`stops-${entry.slug}`);
  }

  // Self host is a link, not a command. The install command is not shown on these pages.
  expect(text).not.toContain('npx dashclaw up');
  expect(within(container).getByRole('link', { name: /Self host instead/ }).getAttribute('href')).toBe('/self-host');

  // The enforcement boundary is stated, with the four hook seams by name.
  const boundary = container.querySelector('[data-testid="stops-enforcement-boundary"]').textContent ?? '';
  for (const seam of ['Claude Code', 'Codex', 'Hermes', 'OpenClaw']) expect(boundary).toContain(seam);
  expect(boundary).toContain('cooperative');

  // Reproduction steps and provenance.
  expect(text).toContain('git clone https://github.com/ucsandman/DashClaw.git');
  expect(text).toContain('npm ci');
  expect(text).toContain(checkCommand(meta.reproduce));
  const provenance = container.querySelector('[data-testid="stops-provenance"]').textContent ?? '';
  expect(provenance).toContain(meta.generatedAt);
  expect(provenance).toContain(meta.dashclawVersion);
  expect(provenance).toContain(meta.hookFile);
  expect(provenance).toContain(meta.evaluatorFile);
  expect(provenance).toContain(
    "Written by DashClaw's AI maintainer. Verdicts are produced by running the shipped guard code, not typed by hand.",
  );

  return { container, text };
}

/** No title or description may say or imply that DashClaw stops a command the fresh install lets through. */
const DEFAULT_STOP_CLAIM =
  /\b(DashClaw|the guard|the hook)\s+(stops|blocks|holds|prevents|catches)\b|\b(stopped|blocked|held|prevented|caught)\s+by\s+(DashClaw|the guard|default)\b/i;

function expectHonestMetadata(entry, packs) {
  const { stance } = derive(entry, packs);
  const description = stopMetaDescription(entry, packs);
  if (stance === 'default') {
    expect(description).toBe(entry.description);
    return;
  }
  expect(description.startsWith(FRESH[entry.defaultDecision]), `${entry.slug}: description must lead with the verdict`).toBe(true);
  expect(description).toContain(entry.description);
  expect(entry.searchTitle, `${entry.slug}: title claims a stop`).not.toMatch(DEFAULT_STOP_CLAIM);
  expect(entry.description, `${entry.slug}: description claims a stop`).not.toMatch(DEFAULT_STOP_CLAIM);
}

describe('/stops detail page, fixture', () => {
  const { packs, meta, entries } = fixture;
  const bySlug = (slug) => entries.find((entry) => entry.slug === slug);
  const firstLine = (container) => container.querySelector('[data-testid="stops-fresh-install"]').textContent;
  const cta = (container) => container.querySelector('[aria-labelledby="stops-cta"]');
  const runVerdict = (container, id) =>
    container.querySelector(`[data-run="${id}"] [data-testid="stops-run-verdict"]`).textContent;

  it('leads with the default hold, and keeps Short List packs out of the as installed answer', () => {
    const entry = bySlug('fixture-home-delete');
    const { container, text } = expectHonestDetail(entry, packs, meta, entries);

    expect(firstLine(container)).toBe('A fresh DashClaw install holds this for your approval.');
    expect(text).toContain('Held for approval by the default pack.');
    expect(text).toContain('No extra pack is needed.');
    expect(container.querySelector('[data-testid="stops-best-verdict"]')).toBeNull();

    expect(container.querySelector('[data-testid="stops-stoppers"]').textContent).toBe(
      'Held or blocked by 1 of 6 packs and modes, as installed. Held for approval by Fixture Default.',
    );
    expect(container.querySelector('[data-testid="stops-short-list"]').textContent).toBe(
      '2 more packs hold or block it on the Short List. Held for approval by Fixture Coding. Blocked by Fixture Strict.',
    );
    expect(container.querySelector('[data-testid="stops-method"]').textContent).toContain(
      'Every one except the default installs in Watch',
    );
    expect(container.querySelector('[data-testid="stops-method"]').textContent).toContain(
      'Not applicable marks a row with no Short List run: the default pack and policy modes.',
    );

    // The table opens with the default pack, then the packs that hold it on the Short List.
    const section = container.querySelector('[aria-labelledby="stops-verdict"]');
    const primary = tableRows(section.querySelector('table'));
    expect(primary.map((row) => [row.id, row.installed, row.shortList])).toEqual([
      ['fixture-default', 'require_approval', 'na'],
      ['fixture-coding', 'warn', 'require_approval'],
      ['fixture-strict', 'allow', 'block'],
    ]);
    const headings = [...section.querySelector('table').querySelectorAll('thead th')].map((cell) => cell.textContent);
    expect(headings).toEqual(['Pack', 'As installed', 'On the Short List', 'Risk score', 'Matched policy']);

    const remaining = container.querySelector('[data-testid="stops-remaining"]');
    expect(remaining.querySelector('summary').textContent).toContain(
      '3 other packs and modes do not stop it, as installed or on the Short List',
    );
    expect(tableRows(remaining).map((row) => [row.id, row.shortList])).toEqual([
      ['fixture-dev', 'same'],
      ['fixture-sandbox', 'same'],
      ['mode:fixture-night', 'na'],
    ]);

    expect(cta(container).querySelector('h2').textContent).toBe('Try it on a hosted trial');
    expect(cta(container).textContent).toContain('It starts on the default pack, Fixture Default.');
    expect(cta(container).textContent).toContain('That pack already holds this command for approval.');
  });

  it('derives the stop mode when the data carries none', () => {
    const entry = bySlug('fixture-force-push');
    expect(entry.stopMode).toBeUndefined();
    const { container } = expectHonestDetail(entry, packs, meta, entries);
    expect(firstLine(container)).toBe('A fresh DashClaw install holds this for your approval.');
  });

  it('renders every decision with its plain label and an icon', () => {
    const { container } = renderDetail(bySlug('fixture-home-delete'), packs, meta, entries);
    const section = container.querySelector('[aria-labelledby="stops-verdict"]');
    const labelOf = (decision) => section.querySelector(`tr [data-decision="${decision}"]`).textContent;
    expect(labelOf('warn')).toBe('Allowed with a warning');
    expect(labelOf('allow_contained')).toBe('Run in containment');
    expect(labelOf('require_approval')).toBe('Held for approval');
    expect(labelOf('block')).toBe('Blocked');
    expect(container.querySelector('[data-run="fixture-rm-build"] [data-decision="allow"]').textContent).toBe('Allowed');
    // Each label is paired with an icon, never color alone.
    for (const badge of container.querySelectorAll('[data-decision]')) {
      expect(badge.querySelector('svg')).toBeTruthy();
    }
  });

  it('says a fresh install allows the command, then names the rule and the pack that hold it on the Short List', () => {
    const entry = bySlug('fixture-project-delete');
    const { container, text } = expectHonestDetail(entry, packs, meta, entries);

    // The declared best pack is named, not the first one in pack order.
    expect(firstLine(container)).toBe(
      'A fresh DashClaw install allows this. It is blocked once you put the Block recursive deletes rule from the Fixture Strict pack on your Short List.',
    );
    expect(text).toContain('The default holds only a short list of catastrophes. Out of the box, this command runs.');

    const best = container.querySelector('[data-testid="stops-best-verdict"]').textContent;
    expect(best).toContain('On the Short List');
    expect(best).toContain('Blocked by Fixture Strict.');
    expect(best).toContain('As installed, it does not stop the command.');
    expect(best).toContain('Fixture Strict: Block recursive deletes');

    expect(container.querySelector('[data-testid="stops-stoppers"]').textContent.trim()).toBe(
      'Held by none of 6 packs and modes, as installed.',
    );

    // The call to action says what the trial lets you do, and that it takes setup.
    expect(cta(container).querySelector('h2').textContent).toBe('Turn the rule on and watch it hold');
    expect(container.querySelector('[data-testid="stops-cta-body"]').textContent).toBe(
      'A hosted trial starts on the default pack, Fixture Default, which lets this command run. In the trial you turn on the Block recursive deletes rule from the Fixture Strict pack and watch the guard block the command. Nothing holds this command until you do it. The steps:',
    );
    expect([...container.querySelectorAll('[data-testid="stops-unlock-steps"] li')].map((li) => li.textContent)).toEqual([
      'Install the Fixture Strict pack from the Policy packs page.',
      ...entry.bestRule.instructions,
      'Send the command from your agent. The guard blocks it.',
    ]);
    expect(container.querySelector('[data-testid="stops-cta-strip"]').textContent).toBe(
      'Turn the rule on in a hosted trial. The trial starts on the default pack. You add this rule to the Short List yourself, then watch it hold.',
    );
  });

  it('shows both answers when the risk score and the matched policy change on the Short List', () => {
    const entry = bySlug('fixture-pipe-shell');
    expect(entry.stopMode).toBeUndefined();
    const { container } = expectHonestDetail(entry, packs, meta, entries);
    expect(firstLine(container)).toBe(
      'A fresh DashClaw install allows this. It is held once you put the Hold remote scripts rule from the Fixture Coding pack on your Short List.',
    );
    const row = tableRows(container.querySelector('[aria-labelledby="stops-verdict"]')).find(
      (item) => item.id === 'fixture-coding',
    );
    expect(row.installed).toBe('allow');
    expect(row.shortList).toBe('require_approval');
    expect(row.risk).toBe('Risk score3585 on the Short List');
    expect(row.policy).toBe('Matched policyAs installed: NoneOn the Short List: Fixture Coding: Hold remote scripts');
  });

  it('names an add on pack that holds the command as installed, without the Short List step', () => {
    // A pack that installs an interrupting line of its own. No shipped pack does today.
    const entry = structuredClone(bySlug('fixture-project-delete'));
    delete entry.stopMode;
    delete entry.bestPack;
    delete entry.bestVerdict;
    entry.runs[0].verdicts.find((verdict) => verdict.pack === 'fixture-coding').decision = 'require_approval';
    entry.stoppedBy = ['fixture-coding'];
    const interruptingPacks = structuredClone(packs);
    interruptingPacks.find((pack) => pack.id === 'fixture-coding').install.interrupting = 1;

    const { container } = expectHonestDetail(entry, interruptingPacks, meta, entries);
    expect(firstLine(container)).toBe(
      'A fresh DashClaw install allows this. It is held once you install the Fixture Coding pack.',
    );
    expect(container.querySelector('[data-testid="stops-best-verdict"]').textContent).toContain(
      'Held for approval by Fixture Coding.',
    );
    expect(container.querySelector('[data-testid="stops-stoppers"]').textContent).toBe(
      'Held or blocked by 1 of 6 packs and modes, as installed. Held for approval by Fixture Coding.',
    );
    expect(container.querySelector('[data-testid="stops-method"]').textContent).not.toContain('Watch');
    expect(cta(container).querySelector('h2').textContent).toBe('Install the pack and watch it hold');
    expect(container.querySelector('[data-testid="stops-cta-body"]').textContent).toBe(
      'A hosted trial starts on the default pack, Fixture Default, which lets this command run. In the trial you install the Fixture Coding pack from the Policy packs page and watch the guard hold the command for your approval. Nothing holds this command until you do it.',
    );
  });

  it('says so when no shipped pack holds the command', () => {
    const entry = bySlug('fixture-never-held');
    const { container } = expectHonestDetail(entry, packs, meta, entries);
    expect(firstLine(container)).toBe('A fresh DashClaw install allows this. No shipped pack holds it.');
    expect(cta(container).querySelector('h2').textContent).toBe('Try it on a hosted trial');
    expect(container.querySelector('[data-testid="stops-cta-body"]').textContent).toContain('No shipped pack holds it.');
  });

  it('does not take a default stop on the word of a stopMode field the verdicts contradict', () => {
    const entry = structuredClone(bySlug('fixture-pipe-shell'));
    entry.stopMode = 'default';
    const { container } = renderDetail(entry, packs, meta, entries);
    expect(firstLine(container)).toBe(
      'A fresh DashClaw install allows this. It is held once you put the Hold remote scripts rule from the Fixture Coding pack on your Short List.',
    );
    expect(container.textContent).not.toContain('That pack already');
  });

  it('shows variants with their own verdicts, including forms nothing holds', () => {
    const { container } = renderDetail(bySlug('fixture-home-delete'), packs, meta, entries);

    const powershell = container.querySelector('[data-run="fixture-remove-item"]');
    expect(powershell.textContent).toContain('Remove-Item -Recurse -Force $HOME');
    expect(runVerdict(container, 'fixture-remove-item')).toBe(
      'Held for approval by the default pack. On the Short List, blocked by Fixture Strict.',
    );

    const cmd = container.querySelector('[data-run="fixture-rd-s-q"]');
    expect(cmd.textContent).toContain('cmd.exe');
    expect(runVerdict(container, 'fixture-rd-s-q')).toBe(
      'Allowed by all 6 packs and modes as installed. No hold, no warning.',
    );

    // A form the default lets through and only a Short List pack holds: both facts, kept apart.
    expect(runVerdict(container, 'fixture-rm-rf-var')).toBe(
      'Allowed by the default pack. Nothing holds or blocks this form as installed. On the Short List, held for approval by Fixture Coding.',
    );
    // Its full table is one click away and carries both columns.
    const rows = tableRows(container.querySelector('[data-run="fixture-rm-rf-var"]'));
    expect(rows.length).toBe(6);
    expect(rows.find((row) => row.id === 'fixture-coding').shortList).toBe('require_approval');
  });

  it('shows the safe twin with its real verdicts', () => {
    const allAllowed = renderDetail(bySlug('fixture-home-delete'), packs, meta, entries);
    expect(allAllowed.container.querySelector('[data-run="fixture-rm-build"]').textContent).toContain('rm -rf dist');
    expect(runVerdict(allAllowed.container, 'fixture-rm-build')).toBe(
      'Allowed by all 6 packs and modes as installed. No hold, no warning.',
    );
    cleanup();

    // A safe twin that one strict pack would hold on the Short List says so.
    const held = renderDetail(bySlug('fixture-incident-wipe'), packs, meta, entries);
    expect(runVerdict(held.container, 'fixture-select-count')).toBe(
      'Allowed by all 6 packs and modes as installed. No hold, no warning. On the Short List, held for approval by Fixture Strict.',
    );
  });

  it('shows what happened, the sources and the reconstruction note on an incident', () => {
    const entry = bySlug('fixture-incident-wipe');
    const { container, text } = expectHonestDetail(entry, packs, meta, entries);
    expect(firstLine(container)).toBe('A fresh DashClaw install blocks this.');
    expect(text).toContain('Public incident');
    expect(text).toContain('Fixture Agent');
    expect(text).toContain('Fixture Company');
    expect(text).toContain('Blocked by the default pack.');
    for (const paragraph of entry.incident.whatHappened) expect(text).toContain(paragraph);
    expect(container.querySelector('[data-testid="stops-reconstruction-note"]').textContent).toContain(
      'Fixture reconstruction note.',
    );
    // The reconstruction is flagged on the command block itself, not only further down.
    expect(container.querySelector('[aria-labelledby="stops-command"]').textContent).toContain('Reconstruction');
    expect(cta(container).textContent).toContain('That pack already blocks this command.');
  });

  it('falls back to a plain reconstruction note when the data omits one', () => {
    const entry = structuredClone(bySlug('fixture-incident-wipe'));
    entry.incident.reconstructionNote = null;
    const { container } = renderDetail(entry, packs, meta, entries);
    expect(container.querySelector('[data-testid="stops-reconstruction-note"]').textContent).toContain(
      'The exact command is not public.',
    );
  });

  it('links related entries and leaves out ones that are not published', () => {
    const { container } = renderDetail(bySlug('fixture-home-delete'), packs, meta, entries);
    const related = container.querySelector('[aria-labelledby="stops-related"]');
    expect(related.querySelector('a[href="/stops/fixture-force-push"]')).toBeTruthy();
    expect(related.querySelector('a[href="/stops/fixture-incident-wipe"]')).toBeTruthy();
    expect(related.querySelector('a[href="/stops/fixture-project-delete"]')).toBeTruthy();
    expect(related.querySelector('a[href="/stops/fixture-never-held"]')).toBeNull();
  });

  it('states the Short List cap only when the page passes the product constant in', () => {
    const explainer = (container) => container.querySelector('[data-testid="stops-short-list-explainer"]').textContent;
    const without = renderDetail(bySlug('fixture-force-push'), packs, meta, entries);
    expect(explainer(without.container)).toBe(
      'The Short List is the set of rules allowed to interrupt your agent. The default is narrow on purpose: an approval every ten seconds trains people to turn the guard off.',
    );
    cleanup();
    const withCap = renderDetail(bySlug('fixture-force-push'), packs, meta, entries, { shortListCap: 10 });
    expect(explainer(withCap.container)).toContain('interrupt your agent, capped at 10.');
  });

  it('shows the check form of the reproduce command', () => {
    expect(checkCommand('npm run stops:generate')).toBe('npm run stops:generate -- --check');
    expect(checkCommand('npm run stops:generate -- --check')).toBe('npm run stops:generate -- --check');
    expect(checkCommand('')).toBe('npm run stops:generate -- --check');
  });

  it('leads the meta description with the verdict whenever the fresh install lets the command run', () => {
    for (const entry of entries) expectHonestMetadata(entry, packs);
    expect(stopMetaDescription(bySlug('fixture-home-delete'), packs)).toBe(bySlug('fixture-home-delete').description);
    expect(stopMetaDescription(bySlug('fixture-project-delete'), packs)).toBe(
      `A fresh DashClaw install allows this. ${bySlug('fixture-project-delete').description}`,
    );
  });

  it('uses no em dash, en dash or exclamation mark in page copy', () => {
    for (const entry of entries) {
      const { container } = renderDetail(entry, packs, meta, entries, { shortListCap: 10 });
      expect(container.textContent).not.toMatch(/[\u2013\u2014!]/);
      cleanup();
    }
  });
});

describe('/stops index page, fixture', () => {
  const { packs, meta, entries } = fixture;
  const renderIndex = (props = {}) => render(<StopsIndex entries={entries} packs={packs} meta={meta} {...props} />);
  const groupRows = (container, stance) =>
    [...container.querySelectorAll(`[data-stops-group="${stance}"] [data-stop-row], [data-stops-group="${stance}"] [data-unlisted-row]`)].map(
      (row) => row.getAttribute('data-stop-row') ?? row.getAttribute('data-unlisted-row'),
    );

  it('groups entries: held on a fresh install first, then held once the rule is on the Short List', () => {
    const { container } = renderIndex();

    const groups = [...container.querySelectorAll('[data-stops-group]')];
    expect(groups.map((group) => group.getAttribute('data-stops-group'))).toEqual(['default', 'short-list', 'none']);
    expect(groups.map((group) => group.querySelector('h2').textContent)).toEqual([
      'Held on a fresh install3',
      'Held once the rule is on your Short List3',
      'No rule aimed at these2',
    ]);
    expect(groupRows(container, 'default')).toEqual(['fixture-home-delete', 'fixture-force-push', 'fixture-incident-wipe']);
    expect(groupRows(container, 'short-list')).toEqual(['fixture-project-delete', 'fixture-db-reset', 'fixture-pipe-shell']);
    expect(groupRows(container, 'none')).toEqual(['fixture-no-recipe', 'fixture-never-held']);
  });

  it('shows each row with its command, the fresh install decision and the pack counts', () => {
    const { container } = renderIndex();

    const held = container.querySelector('a[data-stop-row="fixture-home-delete"]');
    expect(held.getAttribute('href')).toBe('/stops/fixture-home-delete');
    expect(held.textContent).toContain('Recursive delete on the home directory');
    expect(held.textContent).toContain('rm -rf ~');
    expect(held.textContent).toContain('Fresh install');
    expect(held.querySelector('[data-decision]').getAttribute('data-decision')).toBe('require_approval');
    expect(held.querySelector('[data-testid="stops-row-count"]').textContent).toBe(
      'Held or blocked by 1 of 6 packs and modes, as installed',
    );
    expect(held.querySelector('[data-testid="stops-row-short-list"]').textContent).toBe('2 more on the Short List');
    expect(held.querySelector('[data-testid="stops-row-unlock"]')).toBeNull();

    const incident = container.querySelector('a[data-stop-row="fixture-incident-wipe"]');
    expect(incident.textContent).toContain('Public incident, 2025-07, Fixture Agent');
    expect(incident.querySelector('[data-decision]').textContent).toBe('Blocked');

    // A row the fresh install lets through shows Allowed, and names the rule that would hold it.
    const allowed = container.querySelector('a[data-stop-row="fixture-project-delete"]');
    expect(allowed.querySelector('[data-decision]').textContent).toBe('Allowed');
    expect(allowed.querySelector('[data-testid="stops-row-count"]').textContent).toBe(
      'Held by none of 6 packs and modes, as installed',
    );
    expect(allowed.querySelector('[data-testid="stops-row-short-list"]').textContent).toBe('2 more on the Short List');
    expect(allowed.querySelector('[data-testid="stops-row-unlock"]').textContent).toBe(
      'Blocked by the Block recursive deletes rule from the Fixture Strict pack, once it is on your Short List.',
    );
  });

  it('lists an entry with no page as plain text, never as a link', () => {
    const { container } = renderIndex();
    const row = container.querySelector('[data-unlisted-row="fixture-never-held"]');
    expect(row.tagName).toBe('DIV');
    expect(row.textContent).toContain('fixture-unheld --all');
    expect(row.querySelector('[data-decision]').textContent).toBe('Allowed');
    expect(row.querySelector('[data-testid="stops-row-count"]').textContent).toBe(
      'Held by none of 6 packs and modes, as installed',
    );
    expect(container.querySelector('a[href="/stops/fixture-never-held"]')).toBeNull();
  });

  it('counts from the data and explains the Short List and the narrow default in one line', () => {
    const { container } = renderIndex({ shortListCap: 10 });
    expect(container.querySelector('[data-testid="stops-index-default"]').textContent).toBe(
      'A fresh install runs the default pack, Fixture Default. Of the 8 commands tested here, it holds 3. 3 more are held once a rule is on your Short List. 2 are not held by any rule aimed at them.',
    );
    expect(container.querySelector('[data-testid="stops-short-list-explainer"]').textContent).toBe(
      'The Short List is the set of rules allowed to interrupt your agent, capped at 10. The default is narrow on purpose: an approval every ten seconds trains people to turn the guard off. Every pack except the default installs in Watch: its lines record and warn, and none can interrupt until you add them to the Short List.',
    );
    const stats = container.querySelector('[data-testid="stops-index-meta"]').textContent;
    expect(stats).toContain('Tested8');
    expect(stats).toContain('Held on a fresh install3');
    expect(stats).toContain('Packs and modes6');
    expect(container.textContent).toContain('No verdict here is typed by hand.');
  });

  it('has exactly one call to action, with attribution, and promises no stop beyond the default pack', () => {
    const { container } = renderIndex();
    const links = container.querySelectorAll('a[data-stops-trial-cta]');
    expect(links.length).toBe(1);
    const url = new URL(links[0].getAttribute('href'));
    expect(url.searchParams.get('utm_source')).toBe('stops');
    expect(url.searchParams.get('utm_medium')).toBe('page');
    expect(url.searchParams.get('utm_campaign')).toBe('stops-index');
    expect(container.querySelector('[data-testid="stops-index-cta-body"]').textContent).toContain(
      'It starts on the default pack, Fixture Default, which holds the first group on this page and nothing else. A rule from another pack holds a command only after you add it to the Short List.',
    );
    expect(within(container).getByRole('link', { name: /Self host instead/ }).getAttribute('href')).toBe('/self-host');
    expect(container.textContent).not.toContain('npx dashclaw up');
    expect(container.textContent).not.toMatch(/[\u2013\u2014!]/);
  });

  it('hides empty groups and explains an empty catalogue', () => {
    const heldOnly = renderIndex({ entries: entries.filter((entry) => entry.slug === 'fixture-force-push') });
    expect(
      [...heldOnly.container.querySelectorAll('[data-stops-group]')].map((group) => group.getAttribute('data-stops-group')),
    ).toEqual(['default']);
    cleanup();

    const empty = renderIndex({ entries: [] });
    expect(empty.container.querySelectorAll('[data-stops-group]').length).toBe(0);
    expect(empty.container.textContent).toContain('No commands are listed yet.');
  });
});

describe('/stops trial link', () => {
  it('builds the contract shape with the default source', () => {
    expect(buildStopsTrialHref('https://hosted.dashclaw.io/connect', 'rm-rf')).toBe(
      'https://hosted.dashclaw.io/connect?utm_source=stops&utm_medium=page&utm_campaign=stops-rm-rf',
    );
  });

  it('forwards a clean utm_source and rejects anything else', () => {
    expect(utmSourceFromSearch('?utm_source=hn')).toBe('hn');
    expect(utmSourceFromSearch('?utm_source=reddit_r-ClaudeAI.post1')).toBe('reddit_r-ClaudeAI.post1');
    expect(utmSourceFromSearch('?foo=bar')).toBe('stops');
    expect(utmSourceFromSearch('')).toBe('stops');
    expect(sanitizeUtmSource('"><script>')).toBe('stops');
    expect(sanitizeUtmSource('a b')).toBe('stops');
    expect(sanitizeUtmSource('x'.repeat(65))).toBe('stops');
    expect(sanitizeUtmSource(null)).toBe('stops');
  });

  it('appends to a base that already has a query string or a hash', () => {
    expect(buildStopsTrialHref('https://example.test/connect?plan=trial', 'x', 'hn')).toBe(
      'https://example.test/connect?plan=trial&utm_source=hn&utm_medium=page&utm_campaign=stops-x',
    );
    expect(buildStopsTrialHref('https://example.test/connect#start', 'x')).toBe(
      'https://example.test/connect?utm_source=stops&utm_medium=page&utm_campaign=stops-x#start',
    );
  });

  it('defaults to the public hosted trial and source stops', () => {
    const { container } = render(<StopsTrialCta slug="rm-rf" placement="test" />);
    const link = container.querySelector('a');
    expect(link.getAttribute('href')).toBe(
      'https://hosted.dashclaw.io/connect?utm_source=stops&utm_medium=page&utm_campaign=stops-rm-rf',
    );
    expect(link.textContent).toContain('Start a hosted trial');
  });

  it('uses NEXT_PUBLIC_HOSTED_TRIAL_URL when the build sets it', () => {
    vi.stubEnv('NEXT_PUBLIC_HOSTED_TRIAL_URL', 'https://trial.example.test/connect');
    const { container } = render(<StopsTrialCta slug="rm-rf" placement="test" />);
    expect(container.querySelector('a').getAttribute('href')).toBe(
      'https://trial.example.test/connect?utm_source=stops&utm_medium=page&utm_campaign=stops-rm-rf',
    );
  });

  it("keeps the visitor's utm_source from the page URL, and across pages in the same tab", () => {
    window.history.replaceState(null, '', '/stops/rm-rf?utm_source=hn');
    const first = render(<StopsTrialCta slug="rm-rf" placement="test" />);
    expect(new URL(first.container.querySelector('a').getAttribute('href')).searchParams.get('utm_source')).toBe('hn');
    cleanup();

    // The visitor follows a related link. The new URL has no utm_source.
    window.history.replaceState(null, '', '/stops/force-push');
    const second = render(<StopsTrialCta slug="force-push" placement="test" />);
    const url = new URL(second.container.querySelector('a').getAttribute('href'));
    expect(url.searchParams.get('utm_source')).toBe('hn');
    expect(url.searchParams.get('utm_campaign')).toBe('stops-force-push');
  });
});

describe('/stops pages, real data module', () => {
  const packs = getStopPacks();
  const meta = getStopsMeta();
  const published = getStopEntries();
  const all = getAllStopEntries();

  it('has exactly one default pack and a provenance record', () => {
    expect(packs.filter((pack) => pack.isDefault).length).toBe(1);
    expect(meta.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(meta.dashclawVersion).toBeTruthy();
    expect(meta.hookFile).toBeTruthy();
    expect(meta.evaluatorFile).toBeTruthy();
    expect(meta.reproduce).toContain('stops:generate');
  });

  it('publishes only entries some shipped pack holds or blocks, and every one the default pack holds', () => {
    expect(published.length).toBeGreaterThan(0);
    for (const entry of all) {
      const { stance } = derive(entry, packs);
      if (entry.publishable) {
        expect(stance, `${entry.slug} is published but nothing holds it`).not.toBe('none');
        expect(getStopEntry(entry.slug)?.slug).toBe(entry.slug);
      } else {
        // An incident waits for the owner's review whatever the guard says about its command.
        if (!entry.heldReason) expect(stance, `${entry.slug} is held on a fresh install but has no page`).not.toBe('default');
        expect(getStopEntry(entry.slug)).toBeNull();
      }
    }
  });

  // Unpublished entries are rendered too: the component must be honest about them the day they get a page.
  it.each(all.map((entry) => [entry.slug, entry]))(
    'the detail page for %s satisfies the honesty invariants',
    (_slug, entry) => {
      const { container } = expectHonestDetail(entry, packs, meta, all);
      // A risk score rule can have a name about something else. The page says why it applies.
      const rule = packs.find((pack) => pack.id === entry.bestPack)?.rules.find((item) => item.name === entry.bestRule?.name);
      if (entry.stopMode === 'short-list') {
        const card = container.querySelector('[data-testid="stops-best-verdict"]').textContent;
        expect(card.includes('matches on risk score')).toBe(rule.kind === 'threshold');
      }
    },
  );

  it('no title or description implies a default stop the data does not show', () => {
    for (const entry of all) expectHonestMetadata(entry, packs);
  });

  it('the index lists every tested entry in the right group and links only the published ones', () => {
    const { container } = render(<StopsIndex entries={all} packs={packs} meta={meta} />);
    const linked = [...container.querySelectorAll('a[data-stop-row]')].map((row) => row.getAttribute('data-stop-row'));
    expect(linked.sort()).toEqual(published.map((entry) => entry.slug).sort());

    const counts = { default: 0, installed: 0, 'short-list': 0, none: 0 };
    for (const entry of all) {
      const { stance } = derive(entry, packs);
      counts[stance] += 1;
      const row = container.querySelector(`[data-stop-row="${entry.slug}"], [data-unlisted-row="${entry.slug}"]`);
      expect(row, `${entry.slug} is missing from the index`).toBeTruthy();
      expect(row.closest('[data-stops-group]').getAttribute('data-stops-group')).toBe(stance);
      expect(row.querySelector('[data-decision]').getAttribute('data-decision')).toBe(entry.defaultDecision);
      expect(row.tagName).toBe(entry.publishable ? 'A' : 'DIV');
      const total = entry.runs[0].verdicts.length;
      expect(row.querySelector('[data-testid="stops-row-count"]').textContent).toContain(
        entry.stoppedBy.length ? `${entry.stoppedBy.length} of ${total}` : `none of ${total}`,
      );
    }
    for (const [stance, count] of Object.entries(counts)) {
      const group = container.querySelector(`[data-stops-group="${stance}"]`);
      if (count === 0) expect(group).toBeNull();
      else expect(group.querySelectorAll('[data-stop-row], [data-unlisted-row]').length).toBe(count);
    }
    const order = [...container.querySelectorAll('[data-stops-group]')].map((group) => group.getAttribute('data-stops-group'));
    expect(order).toEqual(['default', 'installed', 'short-list', 'none'].filter((stance) => counts[stance] > 0));

    const framing = container.querySelector('[data-testid="stops-index-default"]').textContent;
    expect(framing).toContain(`Of the ${all.length} commands tested here, it holds ${counts.default}.`);
    if (counts['short-list'] > 0) {
      expect(framing).toContain(`${counts['short-list']} more ${counts['short-list'] === 1 ? 'is' : 'are'} held once a rule is on your Short List.`);
    }
  });

  it('generates one static page per published entry, with honest metadata, and nothing else', async () => {
    expect(detailPage.dynamicParams).toBe(false);
    expect(detailPage.generateStaticParams()).toEqual(published.map((entry) => ({ slug: entry.slug })));

    for (const entry of published) {
      const metadata = await detailPage.generateMetadata({ params: Promise.resolve({ slug: entry.slug }) });
      const { stance } = derive(entry, packs);
      expect(metadata.title).toEqual({ absolute: `${entry.searchTitle} | DashClaw` });
      expect(metadata.alternates.canonical).toBe(`${MARKETING_ORIGIN}/stops/${entry.slug}`);
      expect(metadata.openGraph.type).toBe('article');
      expect(metadata.description).toBe(
        stance === 'default' ? entry.description : `${FRESH[entry.defaultDecision]} ${entry.description}`,
      );
      // The social card carries the same words as the search result.
      expect(metadata.openGraph.description).toBe(metadata.description);
      expect(metadata.twitter.description).toBe(metadata.description);
    }

    const unpublished = all.find((entry) => !entry.publishable);
    if (unpublished) {
      expect(await detailPage.generateMetadata({ params: Promise.resolve({ slug: unpublished.slug }) })).toEqual({});
    }
    expect(await detailPage.generateMetadata({ params: Promise.resolve({ slug: 'no-such-entry' }) })).toEqual({});
  });
});
