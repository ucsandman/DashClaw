/**
 * Files and commands in the arguments of a tool this plugin has no reader for.
 *
 * MCP servers and new versions bring tools whose names mean nothing to us, and
 * most of them say plainly what they touch: `write_file {path}`,
 * `move_file {source, destination}`, `run_command {command}`. A path rule has
 * to see those too. The arguments are read by their names, so an argument that
 * hides a path under an unusual name is not found; block the tool itself for
 * that.
 *
 * Same reader as hooks/dashclaw_agent_intel/tool_arguments.py. Change both
 * together: __tests__/fixtures/tool-argument-paths.json runs against the two.
 */
/** One word for a shell, whatever is in it. */
export declare const shellQuote: (word: string) => string;
/** What one call says about files. */
export interface ToolArguments {
    paths: string[];
    /** A command line, or the words of one command, and what it reads on its input. */
    commands: Array<{
        command: string | string[];
        typed: string | null;
    }>;
    programs: Array<{
        text: string;
        language: string;
    }>;
    /** What the call may write without a name for it. */
    unsure: string[];
    /** Whether its commands run on this machine for sure. */
    runsHere: boolean;
    /** Where its commands run. */
    folder: string | null;
    goesAway: boolean;
    /** Why the call cannot be checked. */
    tooMuch: string | null;
}
/** The files a call changes and the commands it runs, by argument name. */
export declare function readArguments(toolName: string, params: Record<string, unknown> | undefined): ToolArguments;
/**
 * What OpenClaw's `process` and `terminal` tools type into a program that is
 * running: `data`, `text`, or the keys of `send-keys` (literal text, then hex
 * bytes, then key tokens, in the order OpenClaw sends them). Enter and control
 * characters end a line.
 */
export declare function typedText(params: Record<string, unknown> | undefined): string;
