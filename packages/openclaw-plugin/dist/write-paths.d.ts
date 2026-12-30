/**
 * Which files a tool call writes, moves or deletes.
 *
 * The server matches a protected path rule against the `target` and
 * `write_paths` it is sent. It does not read paths out of a shell command or a
 * patch, so the client has to. For Claude Code that is
 * hooks/dashclaw_agent_intel/shell_write_paths.py, and ShellReader below reads
 * the same forms in the same way. Change both together:
 * __tests__/fixtures/shell-write-targets.json runs against the two of them.
 *
 * This is a reader, not a shell. It covers the ways an agent normally writes a
 * file from the command line, also through a script the agent wrote itself and
 * through a short program (`python -c "open(...)"`, `awk`, `sed w`). Of such a
 * program it reads the names that are spelled out. It cannot see a name that is
 * worked out while a program runs, nor a write inside a program that was there
 * before (a build script, `tar x`), so a path rule is one layer and not a
 * sandbox. A write it sees but cannot name (`ls | xargs rm`, an unknown
 * variable) is reported in `unresolved`.
 *
 * The command is hostile input: every loop has a limit, and reaching one sets
 * `refused`, which the plugin treats as a block.
 */
/** One path a call writes. */
export interface PathWrite {
    path: string;
    /** Absolute folder a relative path starts from, when a command moved there. */
    dir?: string;
}
/** What a shell command writes, and what the reader could not tell. */
export interface ShellWrites {
    writes: PathWrite[];
    /** Writes that were seen but could not be named. */
    unresolved: string[];
    /** Why the command cannot be checked at all. Treat it as a block. */
    refused: string | null;
}
/**
 * The text of a script this session wrote, `false` when it wrote the file but
 * the text cannot be read, null for any other file. The path is absolute,
 * unless the folder of the command is not known.
 */
export type ScriptText = (path: string) => string | false | null;
/**
 * Every file a shell command writes, moves or deletes, in every part of a
 * chain or pipe, including commands inside `$( )`, `bash -c "..."`, a here
 * document fed to a shell or an interpreter, and a script that the session
 * wrote. `dirs` are the absolute folders it may start in.
 */
export declare function shellWrites(command: string, dirs: string[], powershell?: boolean, scriptText?: ScriptText): ShellWrites;
/** The same for a tool that only has names for its arguments: see tool-arguments.ts. */
export declare function argumentWrites(toolName: string, params: Record<string, unknown> | undefined, dirs: string[], scriptText?: ScriptText): ShellWrites;
/**
 * Every file an `apply_patch` call touches: added, updated, deleted, and the
 * new name of a moved file. A line of patch content starts with `+` or `-`, so
 * it is never read as a header. A context line that quotes a header is, which
 * can only make the check stricter.
 */
export declare function patchPaths(params: Record<string, unknown> | undefined): string[];
/**
 * Follow every symbolic link in an absolute path. Unlike realpath this also
 * answers for a file that does not exist yet, which is the usual case for a
 * write, and for a link whose target does not exist yet.
 */
export declare function followLinks(path: string, known?: Map<string, string>): string;
export interface WritePaths {
    /** Every name a rule could match, the agent's own spelling first. */
    paths: string[];
    /** Files reached only through a symbolic link. */
    links: string[];
    /** Set when there are more names than can be looked up. Treat it as a block. */
    refused?: string | null;
}
/**
 * All the names under which a policy has to see the files of one call: as the
 * agent wrote them, relative to the working folder, as the plain absolute
 * path, and as the file a symbolic link leads to. `bases` are the folders a
 * relative path may start from.
 */
export declare function namesForPolicy(writes: PathWrite[], bases: string[]): WritePaths;
