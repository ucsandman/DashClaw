'use client';

import type { ElementType, ReactNode } from 'react';
import {
  CheckCircle2, XCircle, Clock, Target,
  ShieldCheck, ShieldAlert, Rocket
} from 'lucide-react';
import { Card, CardHeader, CardContent } from '../../../components/ui/Card';
import { OutcomeBadge } from '../../../components/OutcomeBadge';
import { visibleOutcome } from '../../../lib/action-lifecycle';
import { approvedOpenStatus, readAction } from '../../../lib/decision-readout';
import { parseJsonArray } from '../../../lib/parseJson';
import { formatTime, getStatusVariant } from './helpers';

interface ChronologicalTimelineProps {
  timelineEvents: any[];
  /** With the action, the timeline always ends in its status, also before it has an end time. */
  action?: any;
  trace?: any;
}

interface EntryProps {
  icon: ElementType;
  tone: string;
  title: string;
  time?: any;
  children: ReactNode;
}

function Entry({ icon: Icon, tone, title, time, children }: EntryProps) {
  return (
    <div className="flex gap-3 py-3">
      <div className="flex flex-col items-center">
        <div className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full ${tone}`}>
          <Icon size={14} />
        </div>
        <div className="mt-2 w-px flex-1 bg-white/[0.06]" />
      </div>
      <div className="min-w-0 flex-1 pb-2">
        <div className="mb-1 flex items-center gap-2 text-xs text-tertiary">
          {time && <span className="tabular-nums">{formatTime(time)}</span>}
          <span className="font-medium">{title}</span>
        </div>
        {children}
      </div>
    </div>
  );
}

const DECISION_TONE: Record<string, { text: string; circle: string }> = {
  allow: { text: 'text-success', circle: 'bg-success-subtle text-success' },
  allow_contained: { text: 'text-info', circle: 'bg-info-subtle text-info' },
  warn: { text: 'text-warning', circle: 'bg-warning-subtle text-warning' },
  require_approval: { text: 'text-warning', circle: 'bg-warning-subtle text-warning' },
  block: { text: 'text-error', circle: 'bg-error-subtle text-error' },
};
const UNKNOWN_TONE = { text: 'text-secondary', circle: 'bg-white/5 text-secondary' };

function GuardEntry({ event }: { event: any }) {
  const { decision, risk_score, reason, matched_policies } = event.data;
  const tone = DECISION_TONE[decision] ?? UNKNOWN_TONE;
  const policies = parseJsonArray(matched_policies);
  return (
    <Entry icon={ShieldCheck} tone={tone.circle} title="Checked by DashClaw" time={event.timestamp}>
      <div className="text-sm text-secondary">
        <span className={`font-semibold ${tone.text}`}>{decision?.toUpperCase().replace(/_/g, ' ')}</span>
        {risk_score != null && <span className="ml-2 text-tertiary">risk {risk_score}</span>}
      </div>
      {reason && <div className="mt-1 text-sm text-secondary [overflow-wrap:anywhere]">{reason}</div>}
      {policies.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {policies.map((policy: any, i: number) => (
            <span key={i} className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[10px] text-secondary">
              {typeof policy === 'string' ? policy : policy.name || policy.id}
            </span>
          ))}
        </div>
      )}
    </Entry>
  );
}

function OutcomeEntry({ data, timestamp }: { data: any; timestamp?: any }) {
  const ok = getStatusVariant(data.status) === 'success';
  const open = data.status === 'running' || data.status === 'pending' || data.status === 'pending_approval';
  const outcome = visibleOutcome(data.status, data.outcome_status);
  const tone = ok ? 'bg-success-subtle text-success' : open ? 'bg-info-subtle text-info' : 'bg-error-subtle text-error';
  return (
    <Entry icon={ok ? CheckCircle2 : open ? Clock : XCircle} tone={tone} title="Final Outcome" time={timestamp}>
      <div className="flex items-center gap-2 text-sm">
        <span className={`font-semibold ${ok ? 'text-success' : open ? 'text-info' : 'text-error'}`}>
          {String(approvedOpenStatus(data) ?? data.status ?? 'unknown').toUpperCase().replace(/_/g, ' ')}
        </span>
        {/* The badge says something only when it differs from the status. */}
        {outcome && outcome !== data.status && <OutcomeBadge status={outcome} size="sm" />}
      </div>
      {data.outcome_status === 'lost_confirmation' && (
        <div className="mt-1 text-sm text-secondary">No outcome was reported in time.</div>
      )}
      <div className="mt-1 flex gap-3 text-xs text-tertiary">
        {data.duration_ms > 0 && <span>{(data.duration_ms / 1000).toFixed(2)}s</span>}
        {data.cost_estimate > 0 && <span>${parseFloat(data.cost_estimate).toFixed(4)}</span>}
        {(data.tokens_in > 0 || data.tokens_out > 0) && (
          <span>{data.tokens_in} in / {data.tokens_out} out</span>
        )}
      </div>
    </Entry>
  );
}

/**
 * When each thing happened and what decided it. The command and what came back
 * are in DecisionReadout, so they only show here as one short line.
 */
export default function ChronologicalTimeline({ timelineEvents, action, trace }: ChronologicalTimelineProps) {
  const signals: any[] = trace?.root_cause_indicators ?? [];
  const ended = timelineEvents.some((event) => event.type === 'outcome');
  const checked = timelineEvents.some((event) => event.type === 'guard');
  return (
    <Card hover={false}>
      <CardHeader title="Timeline" icon={Clock} count={timelineEvents.length} />
      <CardContent>
        {timelineEvents.length === 0 && !action && (
          <div className="py-4 text-sm text-tertiary">No timeline events to display.</div>
        )}
        {action && !checked && (
          <div className="py-2 text-sm text-tertiary">No guard evaluation recorded for this decision.</div>
        )}
        {timelineEvents.map((event, idx) => {
          if (event.type === 'guard') return <GuardEntry key={`guard-${idx}`} event={event} />;
          if (event.type === 'action_start') {
            return (
              <Entry key={`start-${idx}`} icon={Rocket} tone="bg-info-subtle text-info" title="Request recorded" time={event.timestamp}>
                <div className="text-sm text-secondary [overflow-wrap:anywhere]">{readAction(event.data.declared_goal).headline}</div>
              </Entry>
            );
          }
          if (event.type === 'human_approval') {
            return (
              <Entry key={`approval-${idx}`} icon={ShieldCheck} tone="bg-info-subtle text-info" title="Human approval recorded" time={event.timestamp}>
                <div className="text-sm text-secondary">Approval is recorded. It does not establish execution.</div>
              </Entry>
            );
          }
          if (event.type === 'execution_claim') {
            return (
              <Entry key={`claim-${idx}`} icon={Rocket} tone="bg-info-subtle text-info" title="Execution claimed" time={event.timestamp}>
                <div className="text-sm text-secondary">The agent claimed the attempt. The outcome is separate.</div>
              </Entry>
            );
          }
          if (event.type === 'assumption') {
            const { validated, invalidated, assumption, assumption_id } = event.data;
            return (
              <Entry
                key={`asm-${assumption_id || idx}`}
                icon={Target}
                tone="bg-purple-500/20 text-purple-400"
                title={validated ? 'Assumption, confirmed' : invalidated ? 'Assumption, found wrong' : 'Assumption, not checked yet'}
                time={event.timestamp}
              >
                <div className={`text-sm [overflow-wrap:anywhere] ${invalidated ? 'text-error' : 'text-secondary'}`}>{assumption}</div>
              </Entry>
            );
          }
          if (event.type === 'outcome') return <OutcomeEntry key={`outcome-${idx}`} data={event.data} timestamp={event.timestamp} />;
          return null;
        })}
        {signals.length > 0 && (
          <Entry icon={ShieldAlert} tone="bg-warning-subtle text-warning" title="Risk signals">
            {signals.map((signal, i) => (
              <div key={i} className="text-sm text-warning">{signal.type.replace(/_/g, ' ')} detected ({signal.count})</div>
            ))}
          </Entry>
        )}
        {action && !ended && <OutcomeEntry data={action} />}
      </CardContent>
    </Card>
  );
}
