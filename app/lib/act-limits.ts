/**
 * How long an act may be, and how to tell that a client cut one.
 *
 * Clients cut a long command and do not say so. The guard then has a command
 * whose end it never saw, so it must not treat it as read.
 */

/** Where hooks up to 5.43 cut a command. They leave this many characters, or one fewer beside an emoji. */
export const ACT_COMMAND_LIMIT_OLD = 8192;

/**
 * Where current hooks cut it, once the server has said it reads that much
 * (`long_command` in ACT_CAPABILITIES). hooks/dashclaw_pretool.py has a copy.
 */
export const ACT_COMMAND_LIMIT = 32768;

export function isCutCommand(command: string): boolean {
  const n = command.length;
  return n === ACT_COMMAND_LIMIT_OLD || n === ACT_COMMAND_LIMIT_OLD - 1 || n >= ACT_COMMAND_LIMIT - 1;
}
