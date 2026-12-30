/**
 * Which files the agent wrote in this process, so that a script it wrote and
 * then runs can be read. The hook for Claude Code keeps the same list on disk:
 * hooks/dashclaw_agent_intel/written_paths_ledger.py.
 *
 * Only the path and the time are kept. The text is read from disk when the
 * script is about to run, so it is the text that runs.
 */
/** Remember the absolute paths among the names of a call. */
export declare function rememberWrites(paths: string[], now?: number): void;
/** The text of a script this session wrote: see ScriptText in write-paths.ts. */
export declare function sessionScriptText(path: string, now?: number): string | false | null;
