'use client';

import { useState } from 'react';
import { Copy, Check, X } from 'lucide-react';

interface CopyButtonProps {
  text: string;
  label?: string;
}

export default function CopyButton({ text, label = 'Copy' }: CopyButtonProps) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);
  return (
    <button
      type="button"
      onClick={async (e) => {
        e.preventDefault();
        e.stopPropagation();
        try {
          await navigator.clipboard.writeText(text);
          setResult('copied');
        } catch {
          setResult('failed');
        }
        setTimeout(() => setResult(null), 2000);
      }}
      className="inline-flex shrink-0 items-center gap-1.5 rounded border border-border bg-surface-tertiary px-2 py-1 text-[10px] font-medium text-tertiary transition-colors hover:text-secondary hover:border-border-hover"
    >
      {result === 'copied' ? <Check size={12} className="text-success" /> : result === 'failed' ? <X size={12} className="text-error" /> : <Copy size={12} />}
      <span aria-live="polite">{result === 'copied' ? 'Copied' : result === 'failed' ? "Couldn't copy" : label}</span>
    </button>
  );
}
