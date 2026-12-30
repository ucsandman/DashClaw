/**
 * The files a short program writes, read from its text.
 *
 * An agent can write a file with `python -c "open('x', 'w')"` as easily as
 * with `echo > x`, so ShellReader hands such programs to this module. It does
 * not run or parse them. When a program holds anything that changes files,
 * every name spelled out in it counts as written, except where it is plainly
 * only read. A name that is worked out while the program runs (from parts, an
 * argument, the environment) is not seen, and the caller reports the program
 * for that reason.
 *
 * Same reader as hooks/dashclaw_agent_intel/code_write_paths.py. Change both
 * together: __tests__/fixtures/shell-write-targets.json runs against the two.
 *
 * The text is hostile input, so no pattern here looks further than a fixed length.
 */
export declare const AWK_PROGRAMS: Set<string>;
/** Which language a program speaks, by the name it is started with. Undefined for any other program. */
export declare function interpreterLanguage(name: string): string | undefined;
export declare const inlineFlag: (language: string) => RegExp;
export declare const takesValue: (language: string, flag: string) => boolean;
/** Which language a script is in: its first line decides, then its ending. */
export declare function codeLanguage(path: string, text: string): string;
/**
 * Whether a text from a program is a password or a key and no file name. The
 * name of a file that a rule could protect is never taken for one.
 */
export declare function isSecret(name: string, before?: string): boolean;
/** The character an escape stands for, or nothing when no character has that number. */
export declare const character: (code: number) => string;
export interface CodeWrites {
    names: string[];
    /** The command lines it starts, each a list of words, or a list of one text for a shell to read. */
    commands: string[][];
    /** It changes files at all. */
    writes: boolean;
}
/** What a program writes. `tick` is called often and may throw to end the reading. */
export declare function codeWrites(text: string, language: string, tick?: () => void): CodeWrites;
/** What an awk program writes. `values`: what -v hands to it. `unsure`: a name in it is worked out while it runs. */
export declare function awkWrites(text: string, values: Map<string, string>): {
    names: string[];
    commands: string[];
    unsure: boolean;
};
/** The files `w` names in a sed script: `/x/w file`, `s/a/b/w file`. */
export declare function sedWrites(script: string): string[];
