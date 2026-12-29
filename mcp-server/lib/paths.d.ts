/**
 * Resolve the `.dashclaw-local/` home directory.
 *
 * Precedence:
 *   1. DASHCLAW_LOCAL_HOME env var (absolute or relative to cwd) — points AT the
 *      .dashclaw-local dir itself. Used by tests for isolation.
 *   2. <cwd>/.dashclaw-local
 *
 * Local-first by design: state lives next to the project the agent works in.
 * This only names the preferred location. The stdio entry calls
 * prepareLocalHome(), which falls back when that location cannot be written.
 */
export declare function localHome(): string;
/**
 * Pick the state directory the server will actually use and make sure it can be
 * written. MCP hosts often start a server in a working directory the user cannot
 * write to (a non root container, a desktop client whose cwd is `/`).
 *
 * Order: DASHCLAW_LOCAL_HOME (never falls back), <cwd>, the user home
 * directory, a per user directory under the temp directory. A fallback is
 * reported once on stderr. stdout belongs to the MCP protocol.
 */
export declare function prepareLocalHome(): string;
export interface LocalPaths {
    home: string;
    state: string;
    memory: string;
    audit: string;
    config: string;
}
export declare function localPaths(home?: string): LocalPaths;
