/**
 * Guard engine, data area: strip the runner in front of a tool.
 *
 * `npx prisma migrate reset`, `pnpm exec drizzle-kit drop`, `bundle exec rake
 * db:reset`, `poetry run alembic downgrade base`, `python manage.py flush`,
 * `uv run python manage.py flush`, `dotenv -e .env.test -- npx prisma ...`,
 * `sudo -u postgres psql ...` all end in the same tool call. This returns
 * that call, plus what the runners said about the environment.
 *
 * Some two word tools are folded into one name so they can be looked up:
 *   python manage.py / django-admin / python -m django  -> "manage.py"
 *   php artisan                                         -> "artisan"
 *   php bin/console / symfony console                   -> "symfony-console"
 *   dotnet ef                                           -> "dotnet-ef"
 *   mix ecto.*                                          -> "mix-ecto"
 *
 * Not handled here (they change WHERE the command runs, the core owns them):
 * docker exec, docker compose exec/run, kubectl exec, ssh.
 */
import { toolName } from './args';

export interface Stripped {
  /** The tool call with every runner removed. Same array as the input when nothing was stripped. */
  argv: string[];
  /** Runner names removed, outermost first ("sudo", "npx"). */
  runners: string[];
  /** NAME=value pairs the runners carried (env, cross-env, leading assignments). */
  assigns: Record<string, string>;
  /** Env files named by dotenv style runners (".env.test"). */
  envFiles: string[];
  /** Environment or config name given to a secrets runner (`doppler run -c prd`). */
  envName?: string;
  /** True when the runner injects a hosted environment (`railway run`). */
  hosted?: boolean;
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Skip flags at the front; `valued` flags eat the next word. Stops after `--`. */
function skipFlags(a: string[], valued: ReadonlySet<string>, onFlag?: (name: string, value: string) => void): string[] {
  let i = 0;
  while (i < a.length) {
    const w = a[i] ?? '';
    if (w === '--') { i++; break; }
    if (!w.startsWith('-') || w === '-') break;
    const eq = w.indexOf('=');
    const name = eq >= 0 ? w.slice(0, eq) : w;
    if (eq >= 0) { if (onFlag) onFlag(name, w.slice(eq + 1)); i++; continue; }
    if (valued.has(name)) { if (onFlag) onFlag(name, a[i + 1] ?? ''); i += 2; continue; }
    if (onFlag) onFlag(name, '');
    i++;
  }
  return a.slice(i);
}

const NONE: ReadonlySet<string> = new Set();
const SUDO_V = new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--chdir']);
const NPX_V = new Set(['-p', '--package', '-c', '--call', '--cache', '--registry', '--prefix', '-w', '--workspace']);
const PNPM_V = new Set(['--filter', '-F', '-C', '--dir', '--prefix', '--workspace-concurrency']);
const YARN_V = new Set(['--cwd', '--mutex', '--top-level', '-T']);
const UV_V = new Set(['--with', '--python', '-p', '--env-file', '--project', '--directory', '--group', '--extra', '--package', '--index', '--with-requirements', '--with-editable', '-n', '--name', '--prefix', '--cwd', '-E', '--env', '-e', '--environment', '--only-group', '--no-group', '--refresh-package']);
const PY_V = new Set(['-W', '-X', '-Q', '--check-hash-based-pycs']);
const TIMEOUT_V = new Set(['-s', '--signal', '-k', '--kill-after']);
const DOTENV_V = new Set(['-e', '-f', '-v', '-p', '--env-file', '--file', '-c', '--environments', '--env', '--environment', '--config', '--project', '-P', '--convention', '--fallback']);

const NODE_PATH_TOOLS = ['prisma', 'drizzle-kit', 'knex', 'sequelize-cli', 'sequelize', 'typeorm', 'mikro-orm', 'dbmate'];
const GO_PATH_TOOLS = ['goose', 'atlas', 'dbmate', 'migrate'];

/**
 * Remove runner prefixes from an argv. `known` says whether a name is a tool
 * the caller has a reader for; it lets `pnpm prisma ...` and `yarn knex ...`
 * (a package binary run with no `exec`) be told apart from a package script.
 */
export function stripRunner(argvIn: string[], known?: (name: string) => boolean): Stripped {
  const out: Stripped = { argv: argvIn, runners: [], assigns: {}, envFiles: [] };
  try {
    let a = argvIn.slice();
    const isKnown = (w: string | undefined) => !!w && !!known && known(toolName(w).replace(/@[^/]*$/, ''));
    for (let round = 0; round < 10; round++) {
      // leading NAME=value
      let moved = false;
      while (a.length > 1) {
        const m = ASSIGN.exec(a[0] ?? '');
        if (!m) break;
        out.assigns[m[1] ?? ''] = m[2] ?? '';
        a = a.slice(1);
        moved = true;
      }
      const name = toolName(a[0]);
      const rest = a.slice(1);
      let next: string[] | null = null;
      switch (name) {
        case 'env': {
          let r = skipFlags(rest, new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']));
          while (r.length) {
            const m = ASSIGN.exec(r[0] ?? '');
            if (!m) break;
            out.assigns[m[1] ?? ''] = m[2] ?? '';
            r = r.slice(1);
          }
          next = r;
          break;
        }
        case 'cross-env': case 'cross-env-shell': {
          let r = rest;
          while (r.length) {
            const m = ASSIGN.exec(r[0] ?? '');
            if (!m) break;
            out.assigns[m[1] ?? ''] = m[2] ?? '';
            r = r.slice(1);
          }
          next = r;
          break;
        }
        case 'sudo': case 'doas': next = skipFlags(rest, SUDO_V); break;
        case 'command': case 'exec': case 'nohup': case 'time': case 'setsid': case 'builtin': case 'chronic': case 'unbuffer': case 'stdbuf': case 'ionice': case 'caffeinate': case 'winpty':
          next = skipFlags(rest, new Set(['-o', '-e', '-i', '-c', '-n', '-a']));
          break;
        case 'nice': next = skipFlags(rest, new Set(['-n', '--adjustment'])); break;
        case 'timeout': case 'gtimeout': {
          const r = skipFlags(rest, TIMEOUT_V);
          next = r.slice(1);
          break;
        }
        case 'npx': case 'bunx': case 'pnpx': next = skipFlags(rest, NPX_V); break;
        case 'npm': {
          const r = skipFlags(rest, NPX_V);
          if (r[0] === 'exec' || r[0] === 'x') next = skipFlags(r.slice(1), NPX_V);
          break;
        }
        case 'pnpm': {
          const r = skipFlags(rest, PNPM_V);
          if (r[0] === 'exec' || r[0] === 'dlx') next = skipFlags(r.slice(1), PNPM_V);
          else if (r[0] === 'run' && isKnown(r[1])) next = r.slice(1);
          else if (isKnown(r[0])) next = r;
          break;
        }
        case 'yarn': {
          const r = skipFlags(rest, YARN_V);
          if (r[0] === 'exec' || r[0] === 'dlx') next = skipFlags(r.slice(1), NPX_V);
          else if (r[0] === 'run' && isKnown(r[1])) next = r.slice(1);
          else if (isKnown(r[0])) next = r;
          break;
        }
        case 'bun': {
          const r = skipFlags(rest, new Set(['--cwd', '--env-file', '--config', '-c']), (n, v) => { if (n === '--env-file' && v) out.envFiles.push(v); });
          if (r[0] === 'x') next = r.slice(1);
          else if (r[0] === 'run' && isKnown(r[1])) next = r.slice(1);
          else if (isKnown(r[0])) next = r;
          break;
        }
        case 'bundle': case 'bundler':
          if (rest[0] === 'exec') next = skipFlags(rest.slice(1), new Set(['--gemfile']));
          break;
        case 'poetry': case 'pdm': case 'hatch': case 'rye': case 'pipenv': case 'pixi': case 'uv': {
          let r = skipFlags(rest, UV_V);
          if (name === 'uv' && r[0] === 'tool' && r[1] === 'run') r = ['run', ...r.slice(2)];
          if (r[0] === 'run') {
            next = skipFlags(r.slice(1), UV_V, (n, v) => { if (n === '--env-file' && v) out.envFiles.push(v); });
          }
          break;
        }
        case 'uvx': next = skipFlags(rest, UV_V); break;
        case 'pipx':
          if (rest[0] === 'run') next = skipFlags(rest.slice(1), new Set(['--spec', '--python', '--pip-args']));
          break;
        case 'conda': case 'mamba': case 'micromamba':
          if (rest[0] === 'run') next = skipFlags(rest.slice(1), new Set(['-n', '--name', '-p', '--prefix', '--cwd']));
          break;
        case 'mise': case 'asdf': case 'rtx':
          if (rest[0] === 'exec' || rest[0] === 'x') {
            let r = rest.slice(1);
            const dd = r.indexOf('--');
            if (dd >= 0) r = r.slice(dd + 1);
            else r = skipFlags(r, NONE);
            next = r;
          }
          break;
        case 'dotenv': case 'dotenvx': case 'dotenv-cli': case 'env-cmd': case 'dotenv-flow': {
          let r = rest;
          if (name === 'dotenvx' && r[0] === 'run') r = r.slice(1);
          next = skipFlags(r, DOTENV_V, (n, v) => {
            if ((n === '-e' || n === '-f' || n === '--env-file' || n === '--file') && v) out.envFiles.push(v);
            if ((n === '--environments' || n === '--env' || n === '--environment') && v) out.envName = v;
          });
          if (name === 'dotenv' && next[0] === 'run') next = next.slice(1);
          break;
        }
        case 'doppler': case 'op': case 'infisical': case 'railway': case 'aws-vault': case 'chamber': case 'teller': case 'vault': case 'sops': case 'with-env': case 'phase': {
          const dd = rest.indexOf('--');
          if (rest[0] === 'run' || rest[0] === 'exec' || dd >= 0) {
            const head = dd >= 0 ? rest.slice(0, dd) : rest.slice(0, 1);
            for (let i = 0; i < head.length; i++) {
              const w = head[i] ?? '';
              const m = /^(?:-c|--config|--env|-e|--environment)(?:=(.*))?$/.exec(w);
              if (m) out.envName = m[1] !== undefined ? m[1] : head[i + 1] ?? '';
              const fm = /^--env-file(?:=(.*))?$/.exec(w);
              if (fm) out.envFiles.push(fm[1] !== undefined ? fm[1] : head[i + 1] ?? '');
            }
            if (name === 'railway') out.hosted = true;
            next = dd >= 0 ? rest.slice(dd + 1) : skipFlags(rest.slice(1), new Set(['-c', '--config', '-p', '--project', '--env', '-e', '--environment', '--env-file', '-s', '--service']), (n, v) => {
              if (/^(-c|--config|--env|-e|--environment)$/.test(n) && v) out.envName = v;
            });
          }
          break;
        }
        case 'php': {
          const r = skipFlags(rest, new Set(['-d', '-c']));
          const script = toolName(r[0]);
          if (script === 'artisan') next = ['artisan', ...r.slice(1)];
          else if (script === 'console') next = ['symfony-console', ...r.slice(1)];
          break;
        }
        case 'symfony':
          if (rest[0] === 'console') next = ['symfony-console', ...rest.slice(1)];
          break;
        case 'console':
          if (/(^|\/)bin\/console$/.test((a[0] ?? '').replace(/\\/g, '/'))) next = ['symfony-console', ...rest];
          break;
        case 'dotnet':
          if (rest[0] === 'ef') next = ['dotnet-ef', ...rest.slice(1)];
          else if (rest[0] === 'tool' && rest[1] === 'run' && rest[2] === 'dotnet-ef') next = ['dotnet-ef', ...rest.slice(3)];
          break;
        case 'mix':
          if ((rest[0] ?? '').startsWith('ecto.')) next = ['mix-ecto', ...rest];
          break;
        case 'django-admin': next = ['manage.py', ...rest]; break;
        case 'go':
          if (rest[0] === 'run' || rest[0] === 'tool') {
            const r = skipFlags(rest.slice(1), new Set(['-tags', '-mod', '-C']));
            const p = (r[0] ?? '').replace(/@.*$/, '');
            const seg = p.split('/');
            const last = seg[seg.length - 1] ?? '';
            const hit = GO_PATH_TOOLS.find((t) => last === t || (/^v\d+$/.test(last) && seg[seg.length - 2] === t));
            if (hit && p.includes('/')) next = [hit, ...r.slice(1)];
          }
          break;
        case 'node': case 'nodejs': case 'ts-node': case 'tsx': case 'deno': {
          const r = skipFlags(rest, new Set(['-r', '--require', '--loader', '--import', '--env-file', '-P', '--project', '--experimental-loader']), (n, v) => {
            if (n === '--env-file' && v) out.envFiles.push(v);
          });
          const p = (r[0] ?? '').replace(/\\/g, '/');
          if (p.includes('node_modules/')) {
            const hit = NODE_PATH_TOOLS.find((t) => p.includes(`/.bin/${t}`) || p.includes(`node_modules/${t}/`) || p.includes(`node_modules/.bin/${t}`));
            if (hit) next = [hit, ...r.slice(1)];
          }
          break;
        }
        default: {
          if (/^(python|python\d+(\.\d+)?|py|pypy\d?)$/.test(name)) {
            let i = 0;
            let mod: string | undefined;
            let code = false;
            while (i < rest.length) {
              const w = rest[i] ?? '';
              if (w === '-m') { mod = rest[i + 1]; i += 2; break; }
              if (w === '-c') { code = true; break; }
              if (!w.startsWith('-')) break;
              i += PY_V.has(w) ? 2 : 1;
            }
            const script = rest[i] ?? '';
            if (code) break;
            if (mod) next = mod === 'django' ? ['manage.py', ...rest.slice(i)] : [mod, ...rest.slice(i)];
            else if (/(^|[\\/])manage\.py$/.test(script)) next = ['manage.py', ...rest.slice(i + 1)];
            else if (/(^|[\\/])django-admin(\.py)?$/.test(script)) next = ['manage.py', ...rest.slice(i + 1)];
          }
        }
      }
      if (next && next.length > 0) {
        out.runners.push(name);
        a = next;
        continue;
      }
      if (!moved) break;
    }
    // normalise the tool word itself: version suffix and folded names
    if (a.length && a !== argvIn) {
      const first = a[0] ?? '';
      if (/^[^@/]+@[^/]+$/.test(first)) a[0] = first.replace(/@.*$/, '');
    }
    if (a.length && /(^|[\\/])manage\.py$/.test(a[0] ?? '') && a[0] !== 'manage.py') { a = ['manage.py', ...a.slice(1)]; }
    if (out.runners.length || Object.keys(out.assigns).length || a.length !== argvIn.length || a[0] !== argvIn[0]) out.argv = a;
    return out;
  } catch {
    return { argv: argvIn, runners: [], assigns: {}, envFiles: [] };
  }
}
