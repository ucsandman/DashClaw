'use client';

import { useState, type ReactNode } from 'react';
import { ExternalLink, FileText, Folder } from 'lucide-react';
import { Card, CardHeader, CardContent } from '../../../components/ui/Card';
import {
  actionFolder, decisionResults, explorerCommand, readAction, summarizeDecision, vsCodeLink,
  type LocalFolder, type ReadoutKind,
} from '../../../lib/decision-readout';
import CopyButton from './CopyButton';

const LABEL: Record<ReadoutKind, string> = { command: 'Command', file: 'File', text: 'Goal' };
const FOLDED_LINES = 14;
const FOLDED_CHARACTERS = 1400;

interface TextBlockProps {
  label: string;
  /** What the reader sees. */
  display: string;
  /** What the button copies, exactly as it was recorded. */
  copy: string;
  mono?: boolean;
  failed?: boolean;
  children?: ReactNode;
}

function TextBlock({ label, display, copy, mono = true, failed = false, children }: TextBlockProps) {
  const [open, setOpen] = useState(false);
  const lines = display.split('\n').length;
  const long = lines > FOLDED_LINES || display.length > FOLDED_CHARACTERS;
  return (
    <section aria-label={label}>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <h3 className={`text-xs font-semibold ${failed ? 'text-error' : 'text-secondary'}`}>{label}</h3>
        <CopyButton text={copy} label={`Copy ${label.toLowerCase()}`} />
      </div>
      <div
        className={`whitespace-pre-wrap rounded-lg border bg-surface-tertiary p-3 text-sm leading-relaxed text-primary [overflow-wrap:anywhere] ${
          failed ? 'border-error/30' : 'border-border'
        } ${mono ? 'font-mono' : ''} ${long && !open ? 'max-h-72 overflow-hidden' : ''}`}
      >
        {display}
      </div>
      {long && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="mt-1.5 text-xs font-medium text-secondary underline underline-offset-2 hover:text-primary"
        >
          {open ? 'Show less' : lines > FOLDED_LINES ? `Show all ${lines} lines` : 'Show all of it'}
        </button>
      )}
      {children}
    </section>
  );
}

function FolderRow({ folder }: { folder: LocalFolder }) {
  const explorer = explorerCommand(folder);
  const label = folder.startOnly ? 'Folder it started in' : 'Folder';
  return (
    <section aria-label={label}>
      <h3 className="mb-1.5 text-xs font-semibold text-secondary">{label}</h3>
      <div className="flex items-center gap-2 font-mono text-sm text-primary [overflow-wrap:anywhere]">
        <Folder size={14} className="shrink-0 text-tertiary" aria-hidden="true" />
        {folder.path}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <CopyButton text={folder.path} label="Copy path" />
        {explorer && <CopyButton text={explorer} label="Copy Explorer command" />}
        <a
          href={vsCodeLink(folder)}
          className="inline-flex items-center gap-1.5 rounded border border-border bg-surface-tertiary px-2 py-1 text-[10px] font-medium text-tertiary transition-colors hover:border-border-hover hover:text-secondary"
        >
          <ExternalLink size={12} aria-hidden="true" /> Open in VS Code
        </a>
      </div>
      {explorer && (
        <p className="mt-2 text-xs text-tertiary">
          A website can&apos;t open Explorer itself. Paste the Explorer command into PowerShell on the computer that has this folder.
        </p>
      )}
    </section>
  );
}

interface DecisionReadoutProps {
  action: any;
  guardDecision: any;
}

/** The decision in plain words: what was asked, where, and what came back. Each text shows here once. */
export default function DecisionReadout({ action, guardDecision }: DecisionReadoutProps) {
  const readout = readAction(action.declared_goal);
  const folder = actionFolder(readout, guardDecision?.context);
  const label = LABEL[readout.kind];
  return (
    <Card hover={false} className="mb-6">
      <CardHeader title="What happened" icon={FileText} />
      <CardContent>
        <div className="space-y-5">
          <p className="text-base text-primary">{summarizeDecision(action, guardDecision, readout)}</p>

          {readout.text && (
            <TextBlock label={label} display={readout.display} copy={readout.text} mono={readout.kind !== 'text'}>
              {readout.kind === 'command' && readout.display !== readout.text && (
                <p className="mt-1.5 text-xs text-tertiary">Shown with one step per line. The copy is exactly what was recorded.</p>
              )}
              {readout.masked && (
                <p className="mt-1.5 text-xs text-warning">Secrets were masked before this was saved, so the copy has [REDACTED] in their place.</p>
              )}
              {readout.cutOff && (
                <p className="mt-1.5 text-xs text-warning">Only the first 2,000 characters were saved, so the end may be missing.</p>
              )}
            </TextBlock>
          )}

          {action.reasoning && (
            <div>
              <h3 className="mb-1 text-xs font-semibold text-secondary">Why, in the agent&apos;s words</h3>
              <p className="whitespace-pre-wrap text-sm text-secondary [overflow-wrap:anywhere]">{action.reasoning}</p>
            </div>
          )}

          {folder ? <FolderRow folder={folder} /> : readout.kind === 'command' && (
            <p className="text-xs text-tertiary">This record doesn&apos;t say which folder the command ran in.</p>
          )}

          {decisionResults(action).map((result) => (
            <TextBlock key={result.label} label={result.label} display={result.text} copy={result.text} failed={result.failed} />
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
