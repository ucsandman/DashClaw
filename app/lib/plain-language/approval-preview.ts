import { isUnboundMaskedAct, UNBOUND_MASKED_ACT_WARNING } from '../act-fingerprint';
import { redactionMarker, scanSensitiveData } from '../security';
import { describeAction } from './index';
import type { PermissionMode } from '../guard/scoped-permissions';
import type { Confidence, PlainDescription } from './types';

export interface ActionReviewInput {
  action_id?: string | null;
  status?: string | null;
  action_type?: string | null;
  declared_goal?: string | null;
  risk_score?: number | null;
  context?: unknown;
  reasoning?: string | null;
  gating_reason?: string | null;
  target?: string | null;
  plain?: PlainDescription | null;
}

export interface ApprovalEvidence {
  kind: 'command' | 'tool' | 'diff' | 'record';
  source: 'guard' | 'agent';
  text: string;
  redacted: boolean;
  incomplete: boolean;
}

export type ApprovalChoice =
  | { decision: 'approve_once' }
  | { decision: 'deny' }
  | { decision: 'preview_grant'; mode: PermissionMode };

export type BinaryApprovalDecision = 'allow' | 'deny';

export interface ApprovalPreview {
  request_id: string | null;
  choices: ApprovalChoice[];
  summary: string;
  confidence: Confidence;
  intent: string | null;
  target: string | null;
  consequences: string[];
  reversibility: 'reversible' | 'irreversible' | 'unknown';
  reason: string | null;
  evidence: ApprovalEvidence[];
}

const HOOK_GOAL_LIMIT = 2000;
const ACT_COMMAND_LIMIT = 8192;
const DISPLAY_LIMIT = 12000;
const REDACTION_MARKER = /\[REDACTED(?::[^\]]*)?\]/i;
// A key that was cut off has no END line. Then only lines that look like a key are hidden.
const PRIVATE_KEY = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----|(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]{20,})*)/g;
const SENSITIVE_KEY = /^(?:authorization|proxy[-_]authorization|cookie|set[-_]cookie|password|passwd|secret|token|access[-_]?token|(?:x[-_])?api[-_]?key|client[-_]?secret|private[-_]?key)$/i;
// A bare value ends at a shell operator and never starts on the next line, and a
// bare word given to a $variable is a PowerShell command, so what runs stays visible.
const INLINE_CREDENTIAL = /(\$[\w:.{[\]]*)?(?:\b(?:password|passwd|token|secret|api[_-]?key)(?:=|[ \t]+=[ \t]*)|--(?:password|passwd|token|secret|api[_-]?key|authorization)[ \t]+)(?:\[REDACTED(?::[^\]]*)?\]|"[^"\n]*"|'[^'\n]*'|([^\s&'"\];|<>()`$]+))/gi;
// What follows a name that is called: `wipe(disk)`, `wipe (disk)`, `wipe<Disk>(disk)`,
// `(token = wipe)()`, `list[0](disk)` and "sh`rm`". The same rule as the clients.
const CALLED = /(?:<[^()`\r\n]{0,200}>|[)\]]+)?[ \t]*[(`]/y;
// `x=Bearer reboot` runs reboot: the same rule as the clients.
const BEARER = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+(\[REDACTED(?::[^\]]*)?\]|"[^"\n]*"|'[^'\n]*'|[^\s&'"\];|<>()`$]+)/gi;
const STORED_BEARER = /(Authorization:[ \t]+)?\[REDACTED:bearer_token\]/gi;
const KEY_TEXT = /^-----BEGIN [A-Z ]+-----(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]{20,})*(?:\s|\\[nr])*(?:-----END [A-Z ]+-----)?$/;

function maskBearer(match: string, header: string | undefined, value: string): string {
  const plainHeader = /^Authorization:[ \t]+$/i.test(header ?? '');
  if (value.startsWith('[REDACTED:') || (plainHeader && value === '[REDACTED]')) return match;
  const token = header || value === '[REDACTED]' || (value.length >= 16 && /\d/.test(value));
  return token ? `${header ?? ''}${redactionMarker('credential', match, !plainHeader || undefined)}` : match;
}

/** `token = wipe(disk)` runs wipe, so a reviewer has to see it. `--token abc (x)` runs nothing. */
function maskInlineCredential(match: string, variable: string | undefined, bare: string | undefined, at: number, whole: string): string {
  if (REDACTION_MARKER.test(match) || (variable && bare)) return match;
  CALLED.lastIndex = at + match.length;
  if (!bare || match.startsWith('--') || bare.endsWith('\\') || !CALLED.test(whole)) return redactionMarker('credential', match);
  // In `f(token=abc,x=wipe())` the part before the comma is no call.
  const comma = match.lastIndexOf(',');
  return comma < 0 ? match : redactionMarker('credential', match.slice(0, comma)) + match.slice(comma);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function readContext(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return record(value) ?? {};
  try { return record(JSON.parse(value)) ?? {}; } catch { return {}; }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** Text with its secrets masked, the way every reviewer sees it. */
export function maskSecrets(value: string): string {
  return scanSensitiveData(value.replace(PRIVATE_KEY, (key) => redactionMarker('private_key', key, !KEY_TEXT.test(key))))
    .redacted.replace(BEARER, maskBearer).replace(STORED_BEARER, (match, header?: string) =>
      header ? match : '[REDACTED:bearer_token_may_hide_a_command]').replace(INLINE_CREDENTIAL, maskInlineCredential)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '\ufffd');
}

function safeText(value: unknown): string | null {
  const original = text(value);
  return original ? maskSecrets(original).slice(0, DISPLAY_LIMIT) : null;
}

function evidence(kind: ApprovalEvidence['kind'], source: ApprovalEvidence['source'], raw: string, incomplete: boolean): ApprovalEvidence {
  const safe = maskSecrets(raw);
  const clipped = safe.length > DISPLAY_LIMIT;
  return { kind, source, text: safe.slice(0, DISPLAY_LIMIT), redacted: REDACTION_MARKER.test(safe), incomplete: incomplete || clipped };
}

function evidenceJson(act: Record<string, unknown>): string | null {
  try {
    // The client's own fingerprint of the act. A field of that name deeper down belongs to the request.
    return JSON.stringify({ ...act, fingerprint: undefined }, (key, value: unknown) => {
      if (SENSITIVE_KEY.test(key)) return '[REDACTED:credential_field]';
      return typeof value === 'string' ? maskSecrets(value) : value;
    }, 2);
  } catch { return null; }
}

/** Chat adapters apply their own routing and safety gates before rendering. */
export function binaryApprovalDecisions(preview: Pick<ApprovalPreview, 'request_id' | 'choices'>): BinaryApprovalDecision[] {
  if (!preview.request_id) return [];
  const decisions: BinaryApprovalDecision[] = [];
  for (const choice of preview.choices) {
    if (choice.decision === 'approve_once') decisions.push('allow');
    else if (choice.decision === 'deny') decisions.push('deny');
  }
  return decisions;
}

/** Review data for local operator surfaces. Treat arbitrary text as untrusted for outbound channels. */
export function buildApprovalPreview(input: ActionReviewInput): ApprovalPreview {
  const requestId = text(input.action_id);
  const context = readContext(input.context);
  const act = record(context.act);
  const command = act?.kind === 'shell' ? text(act.command) : null;
  const file = record(act?.file);
  const request = record(act?.request);
  const script = record(act?.script);
  const target = text(file?.path) ?? text(request?.url) ?? text(context.target) ?? input.target;
  const goal = text(input.declared_goal);
  const agentReasoning = safeText(input.reasoning);
  const unstructuredGoal = goal && !/^[\w.-]+: /.test(goal) ? safeText(goal) : null;
  const legacyCommand = goal?.match(/^(?:Bash|PowerShell): ([\s\S]+)$/)?.[1];
  const translated = (!act && input.plain) || describeAction({
    action_type: input.action_type,
    declared_goal: command ? `Bash: ${command}` : act ? null : goal,
    risk_score: input.risk_score,
    target,
  });
  const translatedEvidence = Boolean(command || (!act && goal && /^[\w.-]+: /.test(goal)))
    && translated.confidence !== 'unknown' && translated.ruleId !== 'conversation';
  const method = text(request?.method)?.toUpperCase();
  const structuredSummary = file ? 'Requests a file operation'
    : method && /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method) ? `Makes a ${method} request`
      : text(act?.statement) ? 'Runs a SQL statement' : null;
  const partialAct = act?.truncated === true || act?.incomplete === true || context.act_truncated === true;
  const shellMetadata = act && command
    ? Object.fromEntries(Object.entries(act).filter(([field]) => !['kind', 'command', 'script', 'fingerprint'].includes(field))) : null;
  const items: ApprovalEvidence[] = [];
  if (command) items.push(evidence('command', 'guard', command, partialAct || command.length >= ACT_COMMAND_LIMIT - 1));
  if (script) {
    const recorded = evidenceJson(script);
    if (recorded) items.push(evidence('tool', 'guard', recorded, true));
  }
  if (shellMetadata && Object.keys(shellMetadata).length > 0) {
    const recorded = evidenceJson(shellMetadata);
    if (recorded) items.push(evidence('tool', 'guard', recorded, true));
  }
  if (act && !command) {
    const recorded = evidenceJson(act);
    if (recorded) items.push(evidence('tool', 'guard', recorded, partialAct || Boolean(file || request && 'body_excerpt' in request)));
  }
  const diff = text(file?.diff) ?? text(act?.diff);
  if (diff) items.push(evidence('diff', 'guard', diff, partialAct));
  const intent = agentReasoning ?? unstructuredGoal;
  const goalRepeatsIntent = Boolean(unstructuredGoal && unstructuredGoal === intent);
  if (goal && !goalRepeatsIntent && (!command || Boolean(legacyCommand && legacyCommand !== command))) {
    items.push(evidence(legacyCommand ? 'command' : 'record', 'agent', legacyCommand ?? goal, goal.length >= HOOK_GOAL_LIMIT || !act));
  }
  const incomplete = !act || items.length === 0 || items.some((item) => item.incomplete || item.redacted);
  return {
    request_id: requestId,
    choices: requestId && input.status === 'pending_approval' ? [
      { decision: 'approve_once' },
      { decision: 'deny' },
      // These choices open the server preview. They confer no permission.
      { decision: 'preview_grant', mode: 'duration' },
      { decision: 'preview_grant', mode: 'task' },
    ] : [],
    summary: (translatedEvidence ? safeText(translated.headline) : null) ?? structuredSummary ?? 'Review the recorded action',
    confidence: translatedEvidence && incomplete ? 'partial' : translatedEvidence ? translated.confidence : structuredSummary ? 'partial' : 'unknown',
    intent,
    target: safeText(target),
    consequences: [
      ...(isUnboundMaskedAct(act) ? [UNBOUND_MASKED_ACT_WARNING] : []),
      ...(translatedEvidence ? translated.warnings.map(maskSecrets)
        : file ? ['The file may be created or changed.']
          : method && /^(?:POST|PUT|PATCH|DELETE)$/.test(method) ? ['The receiving service may change data.'] : []),
    ],
    reversibility: translatedEvidence && translated.reversible === false ? 'irreversible'
      : !incomplete && translated.confidence === 'high' && translated.reversible === true ? 'reversible' : 'unknown',
    reason: safeText(input.gating_reason) ?? safeText(context._gating_reason),
    evidence: items,
  };
}
