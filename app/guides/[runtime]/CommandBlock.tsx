import CopyButton from '../platform/components/CopyButton';

/** A titled, always visible code block with a labelled copy button. */
export default function CommandBlock({ title, value }: { title: string; value: string }) {
  return (
    <div className="rounded-xl border border-border-hover bg-surface-primary">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <p className="text-sm font-medium text-secondary">{title}</p>
        <CopyButton value={value} />
      </div>
      <pre className="overflow-x-auto whitespace-pre-wrap break-words px-4 py-4 font-mono text-sm text-primary">{value}</pre>
    </div>
  );
}
