import { readDev } from '../../../app/lib/guard/engine/cli/dev';
import { splitWords, worst } from '../../../app/lib/guard/engine/cli/dev/util';
import type { Effect, Harm } from '../../../app/lib/guard/engine/types';

/** Split a plain command the way the shell parser will hand it over, then read it. */
export function read(cmd: string): Effect[] {
  const argv = splitWords(cmd);
  if (!argv) throw new Error(`test command needs a real shell parser: ${cmd}`);
  const effects = readDev(argv, cmd);
  if (!effects) throw new Error(`no dev reader for: ${cmd}`);
  return effects;
}

export function harmOf(cmd: string): Harm {
  return worst(read(cmd));
}

export function rulesOf(cmd: string): string[] {
  return read(cmd).map((e) => e.rule);
}

export type Case = [cmd: string, harm: Harm, rule?: string];
