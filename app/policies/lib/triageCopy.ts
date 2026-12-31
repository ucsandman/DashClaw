// app/policies/lib/triageCopy.ts
// Every word a human reads before clicking in "Needs your call" on /policies.
//
// The rule for this file: a person who has never read the code can say, before
// the click, what a button changes, whether it reaches the live guard, and
// whether it can be undone. When a server route changes what a verdict does,
// change its line here in the same commit.

import { GRANT_DEFAULT_TTL_DAYS, GRANT_DEFAULT_MAX_RISK } from '../../lib/policy-shapes';
import type { WarnGroup } from './contractClient';
import type { TuningProposal } from './proposalsClient';
import type { TighteningProposal } from './tighteningClient';
import { isPrecedent, isBudget, type AnyLooseningProposal } from './looseningClient';
import type { CalibrationProposal } from './calibrationClient';
import type { Misfire } from './misfireClient';

// One item per row; discriminated by kind. Keys are prefixed so ids never
// collide across queues.
export type InboxItem =
  | { kind: 'warn'; key: string; group: WarnGroup }
  | { kind: 'tuning'; key: string; proposal: TuningProposal }
  | { kind: 'tighten'; key: string; proposal: TighteningProposal }
  | { kind: 'loosen'; key: string; proposal: AnyLooseningProposal }
  | { kind: 'calibration'; key: string; proposal: CalibrationProposal }
  // Pinned first: one command shape held three times in 24h by ONE Short List
  // line. A report, not a proposal: the exit is a shape-scoped exception.
  | { kind: 'misfire'; key: string; misfire: Misfire };

export type InboxKind = InboxItem['kind'];

/** Name and one plain sentence per group of rows. */
export const SECTION_COPY: Record<InboxKind, { label: string; about: string }> = {
  misfire: { label: 'Asked too often', about: 'One rule keeps stopping the same command.' },
  loosen: { label: 'Rules you could relax', about: 'They ask about things you approve, or more often than you can answer.' },
  warn: { label: 'Repeated warnings', about: 'Your agents did these and got a warning. Nothing was stopped.' },
  tuning: { label: 'Rules that ask too early', about: 'They ask at a risk score you usually approve.' },
  tighten: { label: 'Rules you could add', about: 'High risk actions that ran without asking you.' },
  // Maintainer work: the answer is read by whoever edits the scoring code.
  calibration: { label: 'Risk score feedback', about: 'For people who work on DashClaw\u2019s scoring code. Nothing here changes your guard.' },
};

/** The verbs of a warn row. The proposal kinds get theirs from primaryCopy(). */
export const WARN_VERBS = {
  yes: 'Yes',
  no: 'No',
  hide: 'Hide until next time',
  allow: `Allow for ${GRANT_DEFAULT_TTL_DAYS} days`,
  ask: 'Always ask me first',
} as const;

export interface PrimaryCopy {
  verb: string;
  confirm: string;
  /** Shown at the armed step, before the second click. */
  effect: string;
  /** The line under the buttons. */
  caption: string;
  /** The "What it does" cell of the info table. */
  does: string;
  changesGuard: string;
  undo: string;
  /** The row after it landed. */
  done: string;
}

const AFTER_CONFIRM = 'Yes, after you confirm';
const ASK_FIRST_DOES = 'Adds a Short List rule, so actions like this wait for your approval.';

/** The consequential button of a row: its name, and what it really does. */
export function primaryCopy(item: InboxItem): PrimaryCopy {
  switch (item.kind) {
    case 'warn': {
      const { action_type, target_prefix } = item.group.shape;
      return {
        verb: WARN_VERBS.ask,
        confirm: 'Confirm: always ask me first',
        effect: `Adds a Short List rule: every ${action_type} action${target_prefix ? ` on ${target_prefix}` : ''} waits for your approval.`,
        caption: 'You confirm first, and it can be undone.',
        does: ASK_FIRST_DOES,
        changesGuard: AFTER_CONFIRM,
        undo: 'Yes',
        done: `You will be asked first: ${item.group.shape.label}`,
      };
    }
    case 'misfire':
      return {
        verb: `Stop asking about "${item.misfire.shape_key}"`,
        confirm: 'Confirm: stop asking',
        effect: `"${item.misfire.policy_name}" skips this one command from now on. It keeps working for everything else.`,
        caption: 'Stop asking changes this one rule, after you confirm. Both can be undone.',
        does: 'The rule skips this one command. It keeps working for everything else.',
        changesGuard: AFTER_CONFIRM,
        undo: 'Yes, also later under the rule\u2019s Details in the Short List',
        done: `Stopped asking about "${item.misfire.shape_key}"`,
      };
    case 'tuning':
      return {
        verb: 'Apply change',
        confirm: 'Confirm: apply change',
        effect: `Changes "${item.proposal.policy_name}" now. There is no Undo here: to change it back, edit the rule.`,
        caption: 'Apply change edits the rule, after you confirm. Dismiss changes no rule.',
        does: 'Raises the risk score at which the rule asks you, so it asks less often.',
        changesGuard: AFTER_CONFIRM,
        undo: 'No, edit the rule to change it back',
        done: 'Applied. To change it back, edit the rule.',
      };
    case 'tighten':
      return {
        verb: WARN_VERBS.ask,
        confirm: 'Confirm: always ask me first',
        effect: `Adds a Short List rule: every ${item.proposal.action_type} action waits for your approval. It stays until you turn it off.`,
        caption: 'Always ask me first adds a rule, after you confirm. Dismiss changes no rule.',
        does: ASK_FIRST_DOES,
        changesGuard: AFTER_CONFIRM,
        undo: 'No, turn the rule off in the Short List',
        done: 'Rule added. It stays on until you turn it off in the Short List.',
      };
    case 'loosen': {
      const p = item.proposal;
      // A precedent creates standing authority, so say what it covers and for
      // how long.
      if (isPrecedent(p)) {
        return {
          verb: `Allow for ${p.ttl_days} days`,
          confirm: `Confirm: allow for ${p.ttl_days} days`,
          effect: `Lets this exact kind of action run without asking you for ${p.ttl_days} days. Nothing else changes.`,
          caption: 'Allow changes your guard, after you confirm. Dismiss changes no rule.',
          does: `Lets this exact kind of action run without asking you for ${p.ttl_days} days.`,
          changesGuard: AFTER_CONFIRM,
          undo: 'No, remove the permission under Everything else',
          done: `Allowed for ${p.ttl_days} days. To end it sooner, remove it under Everything else.`,
        };
      }
      if (isBudget(p) || p.rule === 'deactivate_policy') {
        return {
          verb: 'Turn rule off',
          confirm: 'Confirm: turn rule off',
          // The guard's own downgrade of a rule over its budget is temporary.
          // This one is not, so the two must not read alike.
          effect: `Turns "${p.policy_name}" off completely, until you turn it back on.`,
          caption: 'Turn rule off stops the whole rule, after you confirm. Dismiss changes no rule.',
          does: 'Stops the whole rule until you turn it back on.',
          changesGuard: AFTER_CONFIRM,
          undo: 'No, turn the rule back on yourself',
          done: 'Rule turned off. It stays off until you turn it back on.',
        };
      }
      return {
        verb: 'Stop asking',
        confirm: 'Confirm: stop asking',
        effect: `"${p.policy_name}" stops asking about ${p.action_type ?? 'this kind of action'}. The rest of the rule stays.`,
        caption: 'Stop asking edits the rule, after you confirm. Dismiss changes no rule.',
        does: 'Takes this kind of action out of the rule. The rest of the rule stays.',
        changesGuard: AFTER_CONFIRM,
        undo: 'No, edit the rule to change it back',
        done: 'Rule changed. To change it back, edit the rule.',
      };
    }
    case 'calibration': {
      const low = item.proposal.suggested_label !== 'risky';
      const verb = low ? 'Flag as low risk' : 'Flag as high risk';
      return {
        verb,
        confirm: `Confirm: ${verb.toLowerCase()}`,
        effect: 'Saves your answer for whoever works on the scoring code. No score or rule changes.',
        caption: 'Neither button changes your guard. Both can be undone.',
        does: `Saves a note in this DashClaw that the score should be ${low ? 'lower' : 'higher'}. Scores change only when someone edits the scoring code.`,
        changesGuard: 'No',
        undo: 'Yes',
        done: 'Saved. No score or rule changed.',
      };
    }
  }
}

export interface ActionHelp {
  button: string;
  does: string;
  changesGuard: string;
  undo: string;
}

function primaryHelp(item: InboxItem): ActionHelp {
  const { verb, does, changesGuard, undo } = primaryCopy(item);
  return { button: item.kind === 'misfire' ? 'Stop asking' : verb, does, changesGuard, undo };
}

const TUNING_ONLY = 'Only if automatic tuning is on, see Calibration below';

const WARN_HELP: ActionHelp[] = [
  {
    button: WARN_VERBS.yes,
    does: 'Tells automatic tuning to keep asking you at this risk score. Hides the row until it happens again.',
    changesGuard: TUNING_ONLY,
    undo: 'No',
  },
  {
    button: WARN_VERBS.no,
    does: 'Tells automatic tuning that it can ask you less at this risk score. Hides the row until it happens again.',
    changesGuard: TUNING_ONLY,
    undo: 'No',
  },
  {
    button: WARN_VERBS.hide,
    does: 'Hides the row until it happens again. Teaches nothing.',
    changesGuard: 'No',
    undo: 'No, but the row comes back by itself',
  },
  {
    button: WARN_VERBS.allow,
    does: `Stops warnings and approval requests for one file, folder or host, below risk ${GRANT_DEFAULT_MAX_RISK}. Listed under More choices when the row names one.`,
    changesGuard: 'Yes, right away',
    undo: 'Yes',
  },
  {
    button: WARN_VERBS.ask,
    does: `${ASK_FIRST_DOES} Listed under More choices.`,
    changesGuard: AFTER_CONFIRM,
    undo: 'Yes',
  },
  {
    button: 'Hide all',
    does: 'Does the same as Hide until next time, for every row in this group.',
    changesGuard: 'No',
    undo: 'No, but the rows come back by themselves',
  },
  {
    button: 'Clear all up to now',
    does: 'Hides every warning recorded so far, also older ones that are not listed here.',
    changesGuard: 'No',
    undo: 'No, only new warnings show up again',
  },
];

const KEEP_ASKING_HELP: ActionHelp = {
  button: 'Keep asking',
  does: 'Hides the row in this browser for 24 hours.',
  changesGuard: 'No',
  undo: 'Yes',
};

const DISMISS_HELP: ActionHelp = {
  button: 'Dismiss',
  does: 'Hides the suggestion and saves the reason you type.',
  changesGuard: 'No',
  undo: 'Yes',
};

/** The info table of one group: only buttons its rows can show, each once. */
export function sectionHelp(kind: InboxKind, items: InboxItem[]): ActionHelp[] {
  if (kind === 'warn') return WARN_HELP;
  const rows = [
    ...items.map(primaryHelp),
    kind === 'misfire' ? KEEP_ASKING_HELP : DISMISS_HELP,
  ];
  return rows.filter((row, i) => rows.findIndex((r) => r.button === row.button) === i);
}
