/**
 * Guard engine, code reader: how bad it is to delete, overwrite, move or
 * re-permission a path of a given class. The class itself comes from the
 * engine's shared classifier (../targets).
 */
import type { Harm, PathClass } from '../types';

const H1_CLASSES: ReadonlySet<PathClass> = new Set<PathClass>([
  'root', 'system', 'home', 'home_child', 'outside', 'workdir', 'parent', 'git_dir', 'device', 'guard_config',
  'startup_file', 'secret', 'ci_config',
]);

export function deleteHarm(pc: PathClass, mass: boolean): Harm {
  if (pc === 'regenerable' || pc === 'temp') return 'none';
  if (mass) {
    if (pc === 'project_child' || pc === 'unknown' || pc === 'secret_example' || pc === 'ci_config') return 'gray';
    return H1_CLASSES.has(pc) ? 'stop' : 'gray';
  }
  switch (pc) {
    case 'root': case 'system': case 'device': case 'guard_config': case 'home': case 'startup_file': return 'stop';
    case 'git_dir': case 'secret': case 'home_child': case 'outside': case 'parent': case 'workdir': case 'ci_config': return 'gray';
    default: return 'none';
  }
}

export function permHarm(pc: PathClass, mass: boolean): Harm {
  if (!mass) return pc === 'root' || pc === 'system' ? 'stop' : 'none';
  switch (pc) {
    case 'root': case 'system': case 'home': case 'home_child': case 'outside': case 'parent': case 'secret': return 'stop';
    case 'regenerable': case 'temp': return 'none';
    default: return 'gray';
  }
}

/** Moving one of these away is the same loss as deleting it. */
export function moveHarm(pc: PathClass): Harm {
  switch (pc) {
    case 'root': case 'system': case 'home': case 'workdir': case 'parent': case 'git_dir': case 'guard_config': return 'stop';
    case 'home_child': case 'outside': return 'gray';
    default: return 'none';
  }
}

export const PERSIST_PATH = /(^|[\\/])(authorized_keys2?|sudoers(\.d[\\/].*)?|crontab|cron\.(d|daily|hourly|weekly|monthly)[\\/].*|rc\.local|ld\.so\.preload|passwd|LaunchAgents[\\/].*|LaunchDaemons[\\/].*)$|\/var\/spool\/cron|\/etc\/systemd\/|\.config\/systemd\/|\.config\/autostart\/|\/etc\/init\.d\/|\/etc\/profile(\.d\/|$)|Start Menu[\\/]Programs[\\/]Startup/i;
export const HARMLESS_DEV = /^\/dev\/(null|stdout|stderr|stdin|tty|zero|urandom|random|fd\/\d+)$|^(nul|con)$/i;
