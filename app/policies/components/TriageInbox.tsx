'use client';

// Unified "Needs your call" triage inbox for the redesigned /policies page.
// Merges the separate decision queues (warn-group verdicts, tuning, tightening,
// loosening, misfires and calibration) into one list with one decision grammar.
// Each queue keeps its own server semantics (see the *Client modules); this
// component only unifies the surface. Nothing changes until a human clicks.
//
// The list has to be readable by someone who has never seen the code, so: one
// group open at a time, a few rows per group, a line under the buttons on what
// they do, and the full table behind "What do these do?". The words live in
// ../lib/triageCopy.

import {
  useState,
  useEffect,
  useCallback,
  useId,
  useRef,
  type ReactNode,
} from 'react';
import {
  Check,
  RotateCcw,
  TriangleAlert,
  SlidersHorizontal,
  ShieldPlus,
  ShieldMinus,
  Gauge,
  ChevronDown,
  BellOff,
  EyeOff,
  HelpCircle,
} from 'lucide-react';
import styles from '../policies.module.css';
import ApprovalFloodBanner from '../../components/ApprovalFloodBanner';
import { Skeleton } from '../../components/ui/Skeleton';
import { shapeIsGrantable, GRANT_DEFAULT_MAX_RISK, GRANT_DEFAULT_TTL_DAYS } from '../../lib/policy-shapes';
import { fetchReview, postVerdict, type WarnGroup } from '../lib/contractClient';
import {
  fetchProposals,
  dismissProposal,
  undismissProposal,
  acceptProposal,
} from '../lib/proposalsClient';
import {
  fetchTighteningProposals,
  ratifyTighteningProposal,
  dismissTighteningProposal,
  undoTighteningDecision,
} from '../lib/tighteningClient';
import {
  fetchLooseningProposals,
  ratifyLooseningProposal,
  dismissLooseningProposal,
  undoLooseningDecision,
  isPrecedent,
  isBudget,
} from '../lib/looseningClient';
import {
  fetchCalibrationProposals,
  ratifyProposal,
  dismissCalibrationProposal,
  undoCalibrationDecision,
  CALIBRATION_RULE_LABEL,
  type CalibrationProposal,
} from '../lib/calibrationClient';
import {
  addShapeException,
  removeShapeException,
  muteMisfire,
  unmuteMisfire,
  isMisfireMuted,
} from '../lib/misfireClient';
import {
  SECTION_COPY,
  WARN_VERBS,
  primaryCopy,
  sectionHelp,
  type InboxItem,
  type InboxKind,
} from '../lib/triageCopy';

interface TriageInboxProps {
  /** Called after ANY action that alters policies/decisions so the parent
   *  refetches summary/contract/ledger. */
  onChanged: () => void;
  /** Reports total pending items (sum of all five queues) when it changes. */
  onCount?: (pending: number) => void;
}

// Once a user acts, the resolution is the source of truth for that row — it
// survives a background parent refetch (only our own load() resets it).
type Resolution =
  | { type: 'gone' } // warn "fine": cleared review state, no rule, row removed
  // `undoLabel` names an undo that only reopens the suggestion: the server
  // keeps the rule change of a ratified tightening or loosening, so calling
  // that button "Undo" would promise something it does not do.
  | { type: 'strip'; node: ReactNode; undo?: () => Promise<void>; undoLabel?: string };

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return '';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function errMsg(e: unknown): string {
  return (e as Error)?.message ?? 'Something went wrong';
}

const code = (v: ReactNode) => <code className={styles.code}>{v}</code>;

/** The undo of a ratified tightening or loosening: the rule change stays. */
const REOPEN = 'Reopen suggestion';

// ---------------------------------------------------------------------------
// What a row says: one plain sentence, then the facts behind it.
// ---------------------------------------------------------------------------

interface Descriptor {
  lead: ReactNode;
  /** The row in a few words, for the accessible name of its buttons. */
  name: string;
  evidence: ReactNode[];
}

/** What the agent did, in its own words; the generated slug only as fallback. */
function calibrationSubject(p: CalibrationProposal): string {
  const seen = p.representative?.command_shape || p.representative?.declared_goal;
  return truncate(seen || p.suggested_name || 'An action whose risk score looks wrong', 120);
}

function describe(item: InboxItem): Descriptor {
  switch (item.kind) {
    case 'warn': {
      const { shape, count, latest_at, sample_goal } = item.group;
      const evidence: ReactNode[] = [<>last <b>{relativeTime(latest_at)}</b></>];
      if (sample_goal) evidence.push(<>for example: {truncate(sample_goal, 90)}</>);
      return {
        name: shape.label,
        lead: (
          <>
            <b>{count}</b> {code(shape.action_type)} {count === 1 ? 'action' : 'actions'}
            {shape.target_prefix ? <> on {code(shape.target_prefix)}</> : null} got a warning
          </>
        ),
        evidence,
      };
    }
    case 'tuning': {
      const p = item.proposal;
      const { fired, approvals } = p.evidence;
      const next = Number(p.patch?.rules?.threshold);
      const lead = Number.isFinite(next)
        ? `Let "${p.policy_name}" ask only from risk ${next} on`
        : p.title || p.summary;
      return {
        name: lead,
        lead,
        evidence: [
          <>asked you <b>{fired.require_approval}&times;</b></>,
          <>you approved <b>{approvals.approved}</b>, denied <b>{approvals.denied}</b></>,
        ],
      };
    }
    case 'tighten': {
      const p = item.proposal;
      const lead = `No rule asks you about ${p.risk_level} risk "${p.action_type}" actions`;
      return {
        name: lead,
        lead,
        evidence: [
          <>ran <b>{p.evidence.observed_count}&times;</b></>,
          <>highest risk <b>{p.evidence.risk_max}</b></>,
        ],
      };
    }
    case 'loosen': {
      const p = item.proposal;
      // A precedent counts evidence per SHAPE (approvals, spread across days),
      // not per policy, so it has no override rate to show. The day count is
      // the load-bearing number: it is what separates a considered pattern
      // from one frantic session, and the operator should see it.
      if (isPrecedent(p)) {
        return {
          name: p.title,
          lead: p.title,
          evidence: [
            <>you approved it <b>{p.evidence.approved}&times;</b> on <b>{p.evidence.distinct_days}</b> days</>,
            <>never denied</>,
          ],
        };
      }
      // An interruption-budget report has NO approval evidence by design: the
      // whole point is that it fires when nobody resolved anything. Showing an
      // override rate here would be showing a rate over zero samples.
      if (isBudget(p)) {
        const lead = `"${p.policy_name}" asks more often than anyone can answer`;
        return {
          name: lead,
          lead,
          evidence: [
            <>asked <b>{p.evidence.fired}&times;</b> in {p.evidence.window_hours} hours, not counting the ones you denied</>,
            p.auto_demoted
              ? <>only warns <b>for now</b>, that ends by itself</>
              : <><b>still asking</b></>,
          ],
        };
      }
      const { approvals } = p.evidence;
      const resolved = approvals.approved + approvals.denied;
      const lead = `"${p.policy_name}" keeps asking about ${p.action_type ? `"${p.action_type}" actions` : 'things'} you approve`;
      return {
        name: lead,
        lead,
        evidence: [<>you approved <b>{approvals.approved}</b> of <b>{resolved}</b></>],
      };
    }
    case 'misfire': {
      const m = item.misfire;
      // Volume alone is the line (the operator who is drowning is the one who
      // stops clicking). A hold you denied did its job and is not in the count.
      const resolved = m.approvals + m.denials;
      return {
        name: `"${m.shape_key}" on ${m.policy_name}`,
        lead: (
          <>
            &ldquo;{m.shape_key}&rdquo; was held by {m.policy_name} {m.count} times in {m.window_hours} hours
          </>
        ),
        evidence: resolved > 0
          ? [<>you approved <b>{m.approvals}</b>, denied <b>{m.denials}</b></>]
          : [<>not counting the ones you denied</>],
      };
    }
    case 'calibration': {
      const p = item.proposal;
      const evidence: ReactNode[] = [];
      // The mining rule leads: one shape can mine under two rules at once, and
      // those candidates match on name, count, risk band and tier. Without the
      // rule the operator gets two identical rows and no way to tell them apart.
      const ruleLabel = CALIBRATION_RULE_LABEL[p.rule];
      if (ruleLabel) evidence.push(<>{ruleLabel}</>);
      if (p.risk_min != null && p.risk_max != null) {
        evidence.push(
          <>scored <b>{p.risk_min === p.risk_max ? p.risk_min : `${p.risk_min} to ${p.risk_max}`}</b></>,
        );
      }
      if (p.count != null) evidence.push(<>seen <b>{p.count}&times;</b></>);
      const subject = calibrationSubject(p);
      return { name: subject, lead: subject, evidence };
    }
  }
}

// ---------------------------------------------------------------------------
// Row: the sentence and its facts, the buttons with a line under them, and every
// interactive state (more choices / armed / dismissing / resolved-strip). Local state is UI-only; the
// resolution + async live in the parent so optimism survives a refetch.
// ---------------------------------------------------------------------------

interface RowProps {
  item: InboxItem;
  resolution: Resolution | undefined;
  busy: boolean;
  error: string | null;
  onFine: (item: InboxItem) => void;
  onWarnPrimary: (item: InboxItem, verdict: 'always_allow' | 'tighten') => void;
  onRetro: (item: InboxItem, verdict: 'retro_fine' | 'retro_stop') => void;
  onPrimary: (item: InboxItem) => void;
  onDismiss: (item: InboxItem, reason: string) => void;
  onUndo: (item: InboxItem, undo: () => Promise<void>) => void;
}

function InboxRow({
  item,
  resolution,
  busy,
  error,
  onFine,
  onWarnPrimary,
  onRetro,
  onPrimary,
  onDismiss,
  onUndo,
}: RowProps) {
  const [armed, setArmed] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [reason, setReason] = useState('');
  const [moreOpen, setMoreOpen] = useState(false);

  const d = describe(item);
  const primary = primaryCopy(item);
  // Ids tie each button to the line that explains it. The key holds characters
  // an id may not, so React makes them.
  const uid = useId();
  const captionId = `${uid}-caption`;
  const hideId = `${uid}-hide`;
  const effectId = `${uid}-effect`;
  const moreId = `${uid}-more`;
  const allowId = `${uid}-allow`;

  let acts: ReactNode;
  let expansion: ReactNode = null;

  if (resolution?.type === 'strip') {
    acts = (
      <>
        <span role="status" className={styles.landed}>{resolution.node}</span>
        {resolution.undo && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onUndo(item, resolution.undo!)}
            aria-label={`${resolution.undoLabel ?? 'Undo'}: ${d.name}`}
            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
          >
            <RotateCcw size={13} aria-hidden="true" />
            {resolution.undoLabel ?? 'Undo'}
          </button>
        )}
      </>
    );
  } else if (armed) {
    // Second-click confirm for the consequential primary. Cancel takes the
    // focus: the button that armed the row is gone, and Enter must not confirm.
    expansion = <div id={effectId} className={styles.armedEffect}>{primary.effect}</div>;
    acts = (
      <>
        <button
          type="button"
          autoFocus
          onClick={() => setArmed(false)}
          className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setArmed(false);
            if (item.kind === 'warn') onWarnPrimary(item, 'tighten');
            else onPrimary(item);
          }}
          aria-label={`${primary.confirm}, ${d.name}`}
          aria-describedby={effectId}
          className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
        >
          {primary.confirm}
        </button>
      </>
    );
  } else if (dismissing) {
    expansion = (
      <div className={styles.inboxReason}>
        <input
          type="text"
          autoFocus
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Why? (required, saved with the suggestion)"
          aria-label={`Reason for dismissing ${d.name}`}
        />
      </div>
    );
    acts = (
      <>
        <button
          type="button"
          onClick={() => {
            setDismissing(false);
            setReason('');
          }}
          className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !reason.trim()}
          onClick={() => {
            const trimmed = reason.trim();
            setDismissing(false);
            setReason('');
            onDismiss(item, trimmed);
          }}
          aria-label={`Confirm: dismiss, ${d.name}`}
          className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
        >
          Confirm: dismiss
        </button>
      </>
    );
  } else if (item.kind === 'warn') {
    // The buttons on the row itself never touch a rule. The two that do sit
    // under More choices, each beside the sentence that says so.
    acts = (
      <div className={styles.actStack}>
        <div className={styles.actRow}>
          <span className={styles.retroQ}>Would you have wanted these stopped?</span>
          <button
            type="button"
            disabled={busy}
            onClick={() => onRetro(item, 'retro_stop')}
            aria-label={`Yes, ${d.name} should have been stopped`}
            aria-describedby={captionId}
            className={`${styles.btn} ${styles.btnSm}`}
          >
            {WARN_VERBS.yes}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => onRetro(item, 'retro_fine')}
            aria-label={`No, ${d.name} was fine`}
            aria-describedby={captionId}
            className={`${styles.btn} ${styles.btnSm}`}
          >
            {WARN_VERBS.no}
          </button>
        </div>
        <div id={captionId} className={styles.actCaption}>
          Teaches automatic tuning. No rule changes. Can&rsquo;t be undone.
        </div>
        <div className={styles.actRow}>
          <button
            type="button"
            disabled={busy}
            onClick={() => onFine(item)}
            aria-label={`${WARN_VERBS.hide}: ${d.name}`}
            aria-describedby={hideId}
            className={`${styles.btn} ${styles.btnSm}`}
          >
            <EyeOff size={13} aria-hidden="true" />
            {WARN_VERBS.hide}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setMoreOpen((v) => !v)}
            aria-label={`More choices for ${d.name}`}
            aria-expanded={moreOpen}
            aria-controls={moreId}
            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
          >
            More choices
            <ChevronDown size={13} className={`${styles.chev} ${moreOpen ? '' : styles.collapsed}`} aria-hidden="true" />
          </button>
        </div>
        <div id={hideId} className={styles.actCaption}>
          No rule changes. Comes back if it happens again.
        </div>
      </div>
    );
    if (moreOpen) {
      const { action_type, target_prefix } = item.group.shape;
      // A warn group is grantable only when its shape carries a target. Most
      // Bash groups don't: the hook forwards `target` only for a shell
      // redirection or a script-then-execute hit.
      const scoped = shapeIsGrantable(target_prefix);
      // A grant covers a call only when it covers everything the call touches.
      // When no call in the group qualifies, a grant would change nothing.
      const uncovered = item.group.uncovered_count ?? 0;
      const covered = item.group.count - uncovered;
      expansion = (
        <div id={moreId} className={styles.choices}>
          {scoped && covered > 0 ? (
            <div className={styles.choice}>
              <button
                type="button"
                disabled={busy}
                onClick={() => onWarnPrimary(item, 'always_allow')}
                aria-label={`${WARN_VERBS.allow}: ${d.name}`}
                aria-describedby={allowId}
                className={`${styles.btn} ${styles.btnSm}`}
              >
                <Check size={13} aria-hidden="true" />
                {WARN_VERBS.allow}
              </button>
              <span id={allowId}>
                Stops warnings and approval requests for {code(action_type)} on {code(target_prefix)} below
                risk {GRANT_DEFAULT_MAX_RISK}, right away. Can be undone.
                {uncovered > 0 && (
                  <> Covers {covered} of these {item.group.count}: the rest also touched something else.</>
                )}
              </span>
            </div>
          ) : (
            <p className={styles.choiceNote}>
              {scoped ? (
                <>There is no Allow button here. Every one of these also touched something outside {code(target_prefix)}, so it would cover none of them.</>
              ) : (
                <>There is no Allow button here. These actions name no file or host, so it would let every {code(action_type)} action through.</>
              )}
            </p>
          )}
          <div className={styles.choice}>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setMoreOpen(false);
                setArmed(true);
              }}
              aria-label={`${primary.verb}: ${d.name}`}
              aria-describedby={effectId}
              className={`${styles.btn} ${styles.btnSm}`}
            >
              <ShieldPlus size={13} aria-hidden="true" />
              {primary.verb}&hellip;
            </button>
            <span id={effectId}>{primary.effect} {primary.caption}</span>
          </div>
        </div>
      );
    }
  } else {
    // Reports and proposals: the harmless way out on the left, the button that
    // changes something on the right behind its second click, one line below.
    // No reason box on a misfire: "keep asking" means the interruption was
    // RIGHT, which needs no justification.
    const isMisfire = item.kind === 'misfire';
    const canPrimary = item.kind !== 'tuning' || !!item.proposal.patch?.rules;
    // Orange is for what needs the operator. Scoring feedback never does.
    const primaryClass = item.kind === 'calibration' ? '' : styles.btnPrimary;
    acts = (
      <div className={styles.actStack}>
        <div className={styles.actRow}>
          <button
            type="button"
            disabled={busy}
            onClick={() => (isMisfire ? onDismiss(item, 'keep asking') : setDismissing(true))}
            aria-label={`${isMisfire ? 'Keep asking' : 'Dismiss'}: ${d.name}`}
            aria-describedby={captionId}
            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
          >
            {isMisfire ? 'Keep asking' : <>Dismiss&hellip;</>}
          </button>
          {canPrimary && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setArmed(true)}
              aria-label={isMisfire ? `${primary.verb} on ${item.misfire.policy_name}` : `${primary.verb}: ${d.name}`}
              aria-describedby={captionId}
              className={`${styles.btn} ${styles.btnSm} ${primaryClass}`}
            >
              {primary.verb}&hellip;
            </button>
          )}
        </div>
        <div id={captionId} className={styles.actCaption}>{primary.caption}</div>
      </div>
    );
  }

  return (
    <div className={styles.card}>
      <div className={styles.inboxItem}>
        <div className={styles.inboxBody}>
          <div className={styles.lead}>{d.lead}</div>
          <div className={styles.evidence}>
            {d.evidence.map((e, i) => (
              <span key={i}>{e}</span>
            ))}
          </div>
          {expansion}
          {error && <div role="alert" className={styles.rowError}>{error}</div>}
        </div>
        <div className={styles.inboxActs}>{acts}</div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section: one kind of row as a collapsible, capped, bulk-clearable block. On a
// live instance a single queue can be dozens of items, so a page that opens
// every group asks for eighty decisions at once and gets none.
// ---------------------------------------------------------------------------

const SECTION_META: Array<{ kind: InboxKind; Icon: typeof TriangleAlert }> = [
  // Friction-removing first, enforcement last. A page that opens with "here is
  // more enforcement you could add" is a page people close. Misfires are pinned
  // above everything: they are the interruptions happening right now.
  { kind: 'misfire', Icon: BellOff },
  { kind: 'loosen', Icon: ShieldMinus },
  { kind: 'warn', Icon: TriangleAlert },
  { kind: 'tuning', Icon: SlidersHorizontal },
  { kind: 'tighten', Icon: ShieldPlus },
  // Below everything that concerns the operator's own guard, never opened by
  // default and not in the count: only someone who edits the scoring code can
  // act on the answers.
  { kind: 'calibration', Icon: Gauge },
];

/** Rows a group shows at first, and how many more each click adds. */
const SECTION_CAP = 3;
const SECTION_PAGE = 10;

type RowHandlers = Pick<RowProps, 'onFine' | 'onWarnPrimary' | 'onRetro' | 'onPrimary' | 'onDismiss' | 'onUndo'>;

interface SectionProps {
  meta: (typeof SECTION_META)[number];
  items: InboxItem[];
  pendingCount: number;
  defaultOpen: boolean;
  resolutions: Record<string, Resolution>;
  busy: Record<string, boolean>;
  errors: Record<string, string>;
  handlers: RowHandlers;
  onFineAll: (items: InboxItem[]) => void;
  onDismissAll: (items: InboxItem[], reason: string) => void;
  onClearWarnings: () => void;
}

function InboxSection({
  meta,
  items,
  pendingCount,
  defaultOpen,
  resolutions,
  busy,
  errors,
  handlers,
  onFineAll,
  onDismissAll,
  onClearWarnings,
}: SectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [helpOpen, setHelpOpen] = useState(false);
  const [limit, setLimit] = useState(SECTION_CAP);
  const [bulkReason, setBulkReason] = useState<string | null>(null); // null = idle
  const [confirmFine, setConfirmFine] = useState(false);

  const { Icon, kind } = meta;
  const { label, about } = SECTION_COPY[kind];
  const uid = useId();
  const aboutId = `${uid}-about`;
  const helpId = `${uid}-help`;
  const isWarn = kind === 'warn';
  // Muting is per-shape judgment; a "mute all" button is how a report queue
  // becomes decorative.
  const bulkable = kind !== 'misfire';
  const unresolved = items.filter((i) => !resolutions[i.key]);
  const shown = items.slice(0, limit);
  const hiddenCount = items.length - shown.length;

  return (
    <div className={styles.inboxSection}>
      <div className={styles.sectionHead}>
        <button
          type="button"
          className={styles.headBtn}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          aria-label={`${label} (${pendingCount})`}
          aria-describedby={aboutId}
        >
          <ChevronDown size={15} className={`${styles.chev} ${open ? '' : styles.collapsed}`} aria-hidden="true" />
          <Icon size={14} className={styles.sIcon} aria-hidden="true" />
          <span className={styles.sText}>
            <span className={styles.sLabel}>{label}</span>
            <span className={styles.sCount}>{pendingCount}</span>
            <span id={aboutId} className={styles.secHelp}>{about}</span>
          </span>
        </button>

        {open && (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
            onClick={() => setHelpOpen((v) => !v)}
            aria-expanded={helpOpen}
            aria-controls={helpId}
            aria-label={`What do these do? ${label}`}
          >
            <HelpCircle size={13} aria-hidden="true" />
            What do these do?
          </button>
        )}

        {open && unresolved.length > 0 && bulkable &&
          (isWarn ? (
            confirmFine ? (
              <>
                <button type="button" autoFocus className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={() => setConfirmFine(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() => {
                    setConfirmFine(false);
                    onFineAll(unresolved);
                  }}
                >
                  Confirm: hide all {unresolved.length}
                </button>
              </>
            ) : (
              <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={() => setConfirmFine(true)}>
                Hide all {unresolved.length}&hellip;
              </button>
            )
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`}
              onClick={() => setBulkReason((r) => (r == null ? '' : null))}
            >
              Dismiss all {unresolved.length}&hellip;
            </button>
          ))}
      </div>

      {open && helpOpen && (
        <div id={helpId} className={styles.actHelp}>
          <table>
            <thead>
              <tr>
                <th scope="col">Button</th>
                <th scope="col">What it does</th>
                <th scope="col">Changes your guard?</th>
                <th scope="col">Can you undo it?</th>
              </tr>
            </thead>
            <tbody>
              {sectionHelp(kind, items).map((row) => (
                <tr key={row.button}>
                  <th scope="row">{row.button}</th>
                  <td>{row.does}</td>
                  <td data-label="Changes your guard?">{row.changesGuard}</td>
                  <td data-label="Can you undo it?">{row.undo}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>Undo stays in the row until you reload the page.</p>
        </div>
      )}

      {open && !isWarn && bulkReason != null && unresolved.length > 0 && (
        <div className={styles.bulkReason}>
          <input
            type="text"
            autoFocus
            value={bulkReason}
            onChange={(e) => setBulkReason(e.target.value)}
            placeholder={`Why dismiss all ${unresolved.length}? (required)`}
            aria-label={`Reason to dismiss all: ${label}`}
          />
          <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={() => setBulkReason(null)}>
            Cancel
          </button>
          <button
            type="button"
            disabled={!bulkReason.trim()}
            className={`${styles.btn} ${styles.btnSm} ${styles.btnPrimary}`}
            onClick={() => {
              const r = bulkReason.trim();
              setBulkReason(null);
              onDismissAll(unresolved, r);
            }}
          >
            Confirm: dismiss {unresolved.length}
          </button>
        </div>
      )}

      {open && (
        <div className={styles.sectionRows}>
          {shown.map((item) => (
            <InboxRow
              key={item.key}
              item={item}
              resolution={resolutions[item.key]}
              busy={busy[item.key] ?? false}
              error={errors[item.key] ?? null}
              {...handlers}
            />
          ))}
          {(hiddenCount > 0 || limit > SECTION_CAP || isWarn) && (
            <div className={styles.showMoreRow}>
              {hiddenCount > 0 && (
                <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={() => setLimit((n) => n + SECTION_PAGE)}>
                  Show {Math.min(SECTION_PAGE, hiddenCount)} more of {hiddenCount}
                </button>
              )}
              {limit > SECTION_CAP && items.length > SECTION_CAP && (
                <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={() => setLimit(SECTION_CAP)}>
                  Show less
                </button>
              )}
              {isWarn && (
                <button type="button" className={`${styles.btn} ${styles.btnSm} ${styles.btnGhost}`} onClick={onClearWarnings}>
                  Clear all up to now
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// The inbox.
// ---------------------------------------------------------------------------

export default function TriageInbox({ onChanged, onCount }: TriageInboxProps) {
  const [items, setItems] = useState<InboxItem[]>([]);
  const [resolutions, setResolutions] = useState<Record<string, Resolution>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [markAllError, setMarkAllError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const [rev, tun, tig, loo, cal] = await Promise.allSettled([
      fetchReview(),
      fetchProposals(),
      fetchTighteningProposals(),
      fetchLooseningProposals(),
      fetchCalibrationProposals(),
    ]);

    const next: InboxItem[] = [];
    const failedQueues: string[] = [];

    if (rev.status === 'fulfilled') {
      for (const g of rev.value.groups) next.push({ kind: 'warn', key: `warn:${g.shape.key}`, group: g });
    } else failedQueues.push(SECTION_COPY.warn.label);

    if (tun.status === 'fulfilled') {
      // No active policies at all — nothing to tune (parity with the old feed).
      if (tun.value.policies.length > 0) {
        for (const p of tun.value.proposals) {
          if (p.severity === 'actionable') next.push({ kind: 'tuning', key: `tune:${p.id}`, proposal: p });
        }
      }
    } else failedQueues.push(SECTION_COPY.tuning.label);

    if (tig.status === 'fulfilled') {
      for (const p of tig.value.proposals) {
        if (p.status === 'pending') next.push({ kind: 'tighten', key: `tight:${p.id}`, proposal: p });
      }
    } else failedQueues.push(SECTION_COPY.tighten.label);

    if (loo.status === 'fulfilled') {
      for (const p of loo.value.proposals) {
        if (p.status === 'pending') next.push({ kind: 'loosen', key: `loose:${p.id}`, proposal: p });
      }
      // Misfires ride the same payload — one report, one request.
      for (const m of loo.value.misfires ?? []) {
        if (isMisfireMuted(m.policy_id, m.shape_key)) continue;
        next.push({ kind: 'misfire', key: `misfire:${m.policy_id}:${m.shape_key}`, misfire: m });
      }
    } else failedQueues.push(SECTION_COPY.loosen.label);

    if (cal.status === 'fulfilled') {
      for (const p of cal.value.proposals) {
        if (p.status === 'pending') next.push({ kind: 'calibration', key: `cal:${p.candidate_id}`, proposal: p });
      }
    } else failedQueues.push(SECTION_COPY.calibration.label);

    setItems(next);
    setFailed(failedQueues);
    setResolutions({});
    setErrors({});
    setBusy({});
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // ----- pending count reported up (ref keeps onCount out of the dep list) -----
  const pending = items.filter((it) => !resolutions[it.key]).length;
  const onCountRef = useRef(onCount);
  useEffect(() => {
    onCountRef.current = onCount;
  }, [onCount]);
  useEffect(() => {
    onCountRef.current?.(pending);
  }, [pending]);

  const clearErr = (key: string) =>
    setErrors((prev) => {
      if (!(key in prev)) return prev;
      const nextErrs = { ...prev };
      delete nextErrs[key];
      return nextErrs;
    });
  const setErr = (key: string, msg: string) => setErrors((prev) => ({ ...prev, [key]: msg }));
  const setBusyKey = (key: string, v: boolean) =>
    setBusy((prev) => {
      if (v) return { ...prev, [key]: true };
      const nextBusy = { ...prev };
      delete nextBusy[key];
      return nextBusy;
    });
  const resolve = (key: string, res: Resolution) => setResolutions((prev) => ({ ...prev, [key]: res }));
  const unresolve = (key: string) =>
    setResolutions((prev) => {
      const nextRes = { ...prev };
      delete nextRes[key];
      return nextRes;
    });

  const warnShape = (g: WarnGroup) => ({
    action_type: g.shape.action_type,
    target_prefix: g.shape.target_prefix ?? null,
  });

  async function deletePolicy(id: string): Promise<void> {
    const res = await fetch(`/api/policies?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Undo failed (${res.status})`);
    }
  }

  // warn "fine": optimistic remove, no rule created, revert on error.
  const handleFine = useCallback(async (item: InboxItem): Promise<void> => {
    if (item.kind !== 'warn') return;
    const { key } = item;
    clearErr(key);
    resolve(key, { type: 'gone' });
    try {
      await postVerdict('fine', warnShape(item.group));
      onChanged();
    } catch (e) {
      unresolve(key);
      setErr(key, errMsg(e));
    }
  }, [onChanged]);

  // warn "always allow" / "tighten": create a rule, land a strip + Undo (delete).
  const handleWarnPrimary = useCallback(
    (item: InboxItem, verdict: 'always_allow' | 'tighten') => {
      if (item.kind !== 'warn') return;
      const { key } = item;
      clearErr(key);
      setBusyKey(key, true);
      postVerdict(verdict, warnShape(item.group), verdict === 'tighten' ? { short_list: true } : undefined)
        .then((res) => {
          const pid = res.policy?.id ?? null;
          const node = verdict === 'always_allow'
            ? `Allowed for ${GRANT_DEFAULT_TTL_DAYS} days: ${item.group.shape.label}`
            : primaryCopy(item).done;
          resolve(key, { type: 'strip', node, undo: pid ? () => deletePolicy(pid) : undefined });
          onChanged();
        })
        .catch((e) => setErr(key, errMsg(e)))
        .finally(() => setBusyKey(key, false));
    },
    [onChanged],
  );

  // Retrospective verdict: one click, no arm. It creates no rule and stops
  // nothing: it labels a group the operator has already lived with, which is
  // the only calibration feedstock a quiet posture can produce. Append-only by
  // contract (spec §2.5), so the strip carries no Undo and says so.
  const handleRetro = useCallback(
    (item: InboxItem, verdict: 'retro_fine' | 'retro_stop') => {
      if (item.kind !== 'warn') return;
      const { key } = item;
      clearErr(key);
      setBusyKey(key, true);
      postVerdict(verdict, warnShape(item.group))
        .then((res) => {
          // The server hides the row either way, but learning is best effort:
          // say so when it did not take the answer.
          resolve(key, {
            type: 'strip',
            node: res.adjudicated === false
              ? 'Hidden, but your answer was not saved for automatic tuning.'
              : 'Saved for automatic tuning. This can\u2019t be undone.',
          });
          onChanged();
        })
        .catch((e) => setErr(key, errMsg(e)))
        .finally(() => setBusyKey(key, false));
    },
    [onChanged],
  );

  // proposal primary (ratify/apply) — dispatched by kind.
  const handlePrimary = useCallback(
    (item: InboxItem) => {
      const { key } = item;
      clearErr(key);
      setBusyKey(key, true);
      let work: Promise<{ undo?: () => Promise<void>; undoLabel?: string }>;
      switch (item.kind) {
        case 'tuning':
          work = acceptProposal(item.proposal.policy_id, item.proposal.patch!.rules).then(() => ({}));
          break;
        case 'tighten':
          work = ratifyTighteningProposal(item.proposal).then(() => ({
            undo: () => undoTighteningDecision(item.proposal.id),
            undoLabel: REOPEN,
          }));
          break;
        case 'loosen':
          work = ratifyLooseningProposal(item.proposal).then(() => ({
            undo: () => undoLooseningDecision(item.proposal.id),
            undoLabel: REOPEN,
          }));
          break;
        case 'misfire':
          work = addShapeException(item.misfire.policy_id, item.misfire.shape_key).then(() => ({
            undo: () => removeShapeException(item.misfire.policy_id, item.misfire.shape_key),
          }));
          break;
        case 'calibration':
          work = ratifyProposal(item.proposal).then(() => ({
            undo: () => undoCalibrationDecision(item.proposal.candidate_id),
          }));
          break;
        default:
          setBusyKey(key, false);
          return;
      }
      work
        .then(({ undo, undoLabel }) => {
          resolve(key, { type: 'strip', node: primaryCopy(item).done, undo, undoLabel });
          onChanged();
        })
        .catch((e) => setErr(key, errMsg(e)))
        .finally(() => setBusyKey(key, false));
    },
    [onChanged],
  );

  // proposal dismiss (with reason) — dispatched by kind, undoable.
  const handleDismiss = useCallback(
    async (item: InboxItem, reason: string): Promise<void> => {
      const { key } = item;
      clearErr(key);
      setBusyKey(key, true);
      let call: Promise<void>;
      let undo: () => Promise<void>;
      switch (item.kind) {
        case 'tuning':
          call = dismissProposal(item.proposal.id, reason);
          undo = () => undismissProposal(item.proposal.id);
          break;
        case 'tighten':
          call = dismissTighteningProposal(item.proposal, reason);
          undo = () => undoTighteningDecision(item.proposal.id);
          break;
        case 'loosen':
          call = dismissLooseningProposal(item.proposal, reason);
          undo = () => undoLooseningDecision(item.proposal.id);
          break;
        case 'calibration':
          call = dismissCalibrationProposal(item.proposal, reason);
          undo = () => undoCalibrationDecision(item.proposal.candidate_id);
          break;
        case 'misfire': {
          // "Keep asking" changes nothing about the org: the operator said the
          // interruption was right. It is a 24h mute in this browser so the
          // same report can come back when it happens again.
          const { policy_id, shape_key } = item.misfire;
          muteMisfire(policy_id, shape_key);
          call = Promise.resolve();
          undo = async () => unmuteMisfire(policy_id, shape_key);
          break;
        }
        default:
          setBusyKey(key, false);
          return;
      }
      try {
        await call;
        resolve(key, {
          type: 'strip',
          node: item.kind === 'misfire' ? 'Hidden here for 24 hours. No rule changed.' : 'Dismissed. No rule changed.',
          undo,
        });
        onChanged();
      } catch (e) {
        setErr(key, errMsg(e));
      } finally {
        setBusyKey(key, false);
      }
    },
    [onChanged],
  );

  // strip Undo — run the stored undo, then return the row to pending.
  const handleUndo = useCallback(
    (item: InboxItem, undo: () => Promise<void>) => {
      const { key } = item;
      clearErr(key);
      setBusyKey(key, true);
      undo()
        .then(() => {
          unresolve(key);
          onChanged();
        })
        .catch((e) => setErr(key, errMsg(e)))
        .finally(() => setBusyKey(key, false));
    },
    [onChanged],
  );

  // Bulk clear a whole section. Reuses the per-item paths so optimism + undo
  // still work on each row. One request at a time: the server keeps these
  // answers in one stored list that every request reads and writes back whole,
  // so sending them together lets the last write drop the others, and the rows
  // return on the next load.
  const handleFineAll = useCallback(async (its: InboxItem[]) => {
    its.forEach((it) => resolve(it.key, { type: 'gone' }));
    for (const it of its) await handleFine(it);
  }, [handleFine]);
  const handleDismissAll = useCallback(async (its: InboxItem[], reason: string) => {
    its.forEach((it) => setBusyKey(it.key, true));
    for (const it of its) await handleDismiss(it, reason);
  }, [handleDismiss]);

  const handleMarkAll = useCallback(async () => {
    setMarkAllError(null);
    try {
      await postVerdict('mark_all_reviewed');
      onChanged();
      await load();
    } catch (e) {
      setMarkAllError(errMsg(e));
    }
  }, [load, onChanged]);

  const visibleItems = items.filter((it) => resolutions[it.key]?.type !== 'gone');
  // The number beside the title counts decisions about the operator's own
  // guard. Scoring feedback is not one, so it only counts in its own group.
  const ownPending = items.filter((it) => it.kind !== 'calibration' && !resolutions[it.key]).length;
  // One group open at a time to start with: the first that has rows.
  const firstKind = SECTION_META.find((m) => m.kind !== 'calibration' && visibleItems.some((it) => it.kind === m.kind))?.kind;

  // An empty queue renders nothing at all — no card, no "nothing waiting" box.
  // An empty to-do list still reads as homework, and on day 0 this section is
  // empty by design. The flood banner still gets its chance: a flood is a live
  // condition, not a proposal, and it self-hides when there is none.
  if (!loading && visibleItems.length === 0 && failed.length === 0) {
    return (
      <div id="needs-your-call">
        <ApprovalFloodBanner
          onResolved={() => {
            load();
            onChanged();
          }}
        />
      </div>
    );
  }

  return (
    <section id="needs-your-call" aria-labelledby="triage-heading">
      {/* Section header */}
      <div className={styles.secHead}>
        <div className={styles.lhs}>
          <h2 id="triage-heading">Needs your call</h2>
          {ownPending > 0 && <span className={styles.countPill}>{ownPending}</span>}
          <span className={styles.secHelp}>
            You can leave this list alone. Your guard keeps working the way it does now.
          </span>
        </div>
      </div>
      {markAllError && <div className={styles.rowError}>{markAllError}</div>}

      {/* Flood banner (self-hides when there is no flood) */}
      <ApprovalFloodBanner
        onResolved={() => {
          load();
          onChanged();
        }}
      />

      {/* Unified inbox list */}
      {loading ? (
        <div className={styles.inbox}>
          {[0, 1, 2].map((i) => (
            <div key={i} className={styles.card}>
              <div className={styles.inboxItem}>
                <Skeleton className="h-10 w-full" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <div>
            {SECTION_META.map((meta) => {
              const kindItems = visibleItems.filter((it) => it.kind === meta.kind);
              if (kindItems.length === 0) return null;
              const pendingCount = kindItems.filter((it) => !resolutions[it.key]).length;
              return (
                <InboxSection
                  key={meta.kind}
                  meta={meta}
                  items={kindItems}
                  pendingCount={pendingCount}
                  defaultOpen={meta.kind === firstKind}
                  resolutions={resolutions}
                  busy={busy}
                  errors={errors}
                  handlers={{
                    onFine: handleFine,
                    onWarnPrimary: handleWarnPrimary,
                    onRetro: handleRetro,
                    onPrimary: handlePrimary,
                    onDismiss: handleDismiss,
                    onUndo: handleUndo,
                  }}
                  onFineAll={handleFineAll}
                  onDismissAll={handleDismissAll}
                  onClearWarnings={handleMarkAll}
                />
              );
            })}
          </div>
        </>
      )}

      {failed.length > 0 && (
        <div style={{ color: 'var(--color-text-tertiary)', fontSize: '12px', marginTop: '8px' }}>
          Couldn&apos;t load: {failed.join(', ')}.
        </div>
      )}
    </section>
  );
}
