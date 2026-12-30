import { TriangleAlert } from 'lucide-react';

/** Says why a rule that looks active may never fire. */
export default function NeverFires({ problem }: { problem: string }) {
  return (
    <p className="mt-1 mb-0 flex items-start gap-1.5 text-xs text-warning">
      <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
      <span>This rule may never fire. {problem}</span>
    </p>
  );
}
