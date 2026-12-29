import Link from 'next/link';
import { listCodingAgents } from '../lib/seams/codingAgents';

/**
 * Compact link grid of every coding agent with an enforcement seam. Used by
 * /connect and /self-host. New agents appear here from the seam registry.
 */
export default function CodingAgentGrid({ className = '' }: { className?: string }) {
  return (
    <ul className={`grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 ${className}`}>
      {listCodingAgents().map((agent) => (
        <li key={agent.id}>
          <Link
            href={agent.href}
            className="block h-full rounded-lg border border-border bg-surface-tertiary px-4 py-3 transition-colors hover:border-border-active"
          >
            <span className="block text-sm font-semibold text-text-primary">{agent.title}</span>
            <span className="mt-0.5 block font-mono text-xs text-text-tertiary">{agent.detail}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
