import { Terminal } from 'lucide-react';

import type { StopRun } from './types';
import { shellLabel, shellPrompt } from './verdicts';

/**
 * The literal command, exactly as it was sent to the hook. `display` comes
 * from the data module. The header names the tool and shell so a reader can
 * tell a Bash call from a file write at a glance.
 */
export default function TerminalBlock({
  run,
  label,
  size = 'lg',
}: {
  run: Pick<StopRun, 'tool' | 'display' | 'shell' | 'reconstruction'>;
  /** Accessible name for the block, e.g. "The command". */
  label: string;
  size?: 'lg' | 'sm';
}) {
  const shellName = shellLabel(run.shell);
  // A PowerShell tool call in a PowerShell shell is named once.
  const shell = shellName && shellName.toLowerCase() !== run.tool.toLowerCase() ? shellName : null;
  const prompt = shellPrompt(run.shell);
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface-secondary">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-border px-4 py-2">
        <span className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-text-tertiary">
          <Terminal size={13} aria-hidden="true" />
          <span>{run.tool}</span>
          {shell ? (
            <>
              <span className="text-text-disabled" aria-hidden="true">/</span>
              <span>{shell}</span>
            </>
          ) : null}
        </span>
        {run.reconstruction ? (
          <span className="rounded border border-status-warning/30 bg-status-warning-subtle px-1.5 py-0.5 font-mono text-[11px] uppercase tracking-[0.12em] text-status-warning">
            Reconstruction
          </span>
        ) : null}
      </div>
      <pre
        tabIndex={0}
        aria-label={label}
        className={`flex gap-3 overflow-x-auto bg-surface-primary font-mono leading-relaxed text-text-primary ${
          size === 'lg' ? 'px-4 py-4 text-sm sm:px-5 sm:py-5 sm:text-base' : 'px-4 py-3 text-xs sm:text-sm'
        }`}
      >
        {prompt ? (
          <span className="select-none text-text-disabled" aria-hidden="true">
            {prompt}
          </span>
        ) : null}
        <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{run.display}</code>
      </pre>
    </div>
  );
}
