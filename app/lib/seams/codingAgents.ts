import { listSeams } from './manifests';

export interface CodingAgentLink {
  id: string;
  title: string;
  href: string;
  /** How it is installed: a command when there is one, else a short phrase. */
  detail: string;
}

/** Agents whose guides are hand written pages rather than registry entries. */
const NATIVE_AGENTS: CodingAgentLink[] = [
  { id: 'claude', title: 'Claude Code', href: '/guides/claude-code', detail: 'dashclaw install claude' },
  { id: 'codex', title: 'Codex', href: '/guides/codex', detail: 'dashclaw install codex' },
  { id: 'hermes', title: 'Hermes Agent', href: '/guides/hermes', detail: 'DashClaw plugin' },
  { id: 'openclaw', title: 'OpenClaw', href: '/guides/openclaw', detail: 'dashclaw install openclaw' },
];

/** Every coding agent with an enforcement seam, for the link grids. */
export function listCodingAgents(): CodingAgentLink[] {
  return [
    ...NATIVE_AGENTS,
    ...listSeams().map(({ id, guide, manifest }) => ({
      id,
      title: guide.title,
      href: `/guides/${id}`,
      detail: manifest.install_command,
    })),
  ];
}
