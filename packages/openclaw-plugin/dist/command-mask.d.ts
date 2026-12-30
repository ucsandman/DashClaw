/** The secret mask for text that runs. Same rules as hooks/dashclaw_agent_intel/command_mask.py. */
/** Mask secret-looking substrings before a command leaves the machine. */
export declare function maskCommand(text: string): string;
export declare const SECRET_KEY_RE: RegExp;
/** Whether `name=value` is one the mask above would hide. */
export declare const holdsSecret: (name: string, value: string) => boolean;
