// app/lib/rule-scope.ts
// How the `target_prefix` of a rule that RESTRICTS is read. People write a host
// the way they know it: as a full address, with a star, with a port. Compared
// as plain text, such a rule looks active and never fires.
//
// Permissions (allow_grant) do not use this. They keep comparing the text as it
// is written, because reading more into it would widen them.

/** Rule types that use `target_prefix` to say where they apply. */
const SCOPED_RULE_TYPES = new Set(['require_approval', 'block_action_type', 'warn_action_type']);

const MAX_SCOPE_LENGTH = 256;

// Two letters or more, so that `C://Users` stays a folder.
const SCHEME_RE = /^(?:[a-z][a-z0-9+.-]+:)?\/\//i;
const HOST_NAME_RE = /^(?:\*\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+(?::\d+)?\/?$/i;

export interface RuleScope {
  /** Lowercase host with the port and folder that were written, e.g. `example.com:8443/team/`. */
  address: string;
  /** False when the same text may be a file or a folder, e.g. `.env` or `src/`. */
  isHost: boolean;
}

/**
 * `src/**` and `example.com/*` mean everything below, which a folder does
 * anyway. `**` in front means at any depth, which pathInFolder looks at.
 */
export function scopeText(written: string): string {
  // An imported rule can hold any length. Longer text is compared as it is.
  if (written.length > MAX_SCOPE_LENGTH) return written;
  return written.trim().replace(/^(?:\*\*[\\/])+/, '').replace(/([\\/])\*+(?:[\\/]\*+)*$/, '$1');
}

/** One spelling for a path: either slash, any letter case as on Windows and macOS, and no detours through `.` or `..`. */
function pathText(path: string): string {
  const parts: string[] = [];
  for (const part of path.trim().replace(/^file:\/\/\/(?=[a-z]:)/i, '').replace(/^file:\/\/(?=\/)/i, '').toLowerCase().split(/[\\/]/)) {
    const last = parts[parts.length - 1];
    // Nothing is above the root or a drive, so a step up from there stays there.
    const atRoot = parts.length === 1 && /^(?:[a-z]:)?$/.test(last ?? '-');
    if (part === '..' && atRoot) continue;
    if (part === '..' && last && last !== '..') parts.pop();
    else if (part !== '.' && (part !== '' || parts.length === 0)) parts.push(part);
  }
  if (!path.trim()) return '';
  return parts.length === 1 && parts[0] === '' ? '/' : parts.join('/');
}

export interface ScopeFolder {
  path: string;
  /** `github.com` without a slash is more likely a host than a folder, so a full path has to end with it. */
  atEnd: boolean;
}

/** A scope as the folder or file that pathInFolder compares with, or null when it names none. */
export function scopeFolder(written: string): ScopeFolder | null {
  const text = scopeText(written);
  if (text.length > MAX_SCOPE_LENGTH || !text.trim()) return null;
  const path = pathText(text);
  return path ? { path, atEnd: /^[^\\/]+\.[^\\/]+$/.test(text) } : null;
}

const HOME_RE = /^(?:(?:[a-z]:)?\/(?:home|users)\/[^/]+|\/root)(?=\/)/;

/**
 * Is this path the file or inside the folder that a scope names?
 *
 * Many agents report full paths and people write `src/`. DashClaw does not know
 * where the project starts, so a relative scope is also looked for inside a
 * full path.
 */
export function pathInFolder({ path: folder, atEnd }: ScopeFolder, path: string): boolean {
  const full = /^(?:[a-z]:)?\//;
  const text = pathText(path);
  if (!text) return false;
  const name = text === '/' ? text : `${text}/`.replace(/\/+$/, '/');
  if (name.startsWith(folder === '/' ? folder : `${folder}/`)) return true;
  if (!full.test(name) || full.test(folder)) return false;
  if (folder === '~' || folder.startsWith('~/')) return HOME_RE.test(name) && name.replace(HOME_RE, '~').startsWith(`${folder}/`);
  return atEnd ? name.endsWith(`/${folder}/`) : name.includes(`/${folder}/`);
}

/** The scope as an address, or null when it is not one or cannot be read. */
export function readScope(written: string): RuleScope | null {
  if (written.length > MAX_SCOPE_LENGTH) return null;
  const text = scopeText(written);
  const full = SCHEME_RE.test(text);
  const named = text.replace(SCHEME_RE, '');
  // Without a scheme, an `@` is a mail address and one letter with a colon a drive.
  if (named.includes('\\') || (!full && (named.includes('@') || /^[a-z]:/i.test(named)))) return null;

  const dotted = /^\.(?![./])/.test(named);
  let rest = named.replace(/^\*\./, '').slice(dotted ? 1 : 0);
  if (!rest || /^[./]/.test(rest) || rest.includes('*')) return null;
  // Two colons and nothing but hex: an IPv6 address without its brackets.
  if (/^[0-9a-f:.]+$/i.test(rest) && rest.split(':').length > 2) rest = `[${rest}]`;

  let url: URL;
  try {
    url = new URL(`http://${rest}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/\.+$/, '');
  if (!host) return null;
  // Read from the text, because URL drops the port 80.
  const port = /^[^/?#]*:(\d+)(?:[/?#]|$)/.exec(rest)?.[1];
  // `src/` is a folder. `pay.example.com/` is a host with a slash behind it.
  const folder = url.pathname !== '/' || (!full && rest.includes('/') && !host.includes('.')) ? url.pathname : '';
  return {
    address: `${host}${port ? `:${Number(port)}` : ''}${folder}`,
    isHost: full || (!folder && !/[?#]/.test(rest) && (!dotted || host.includes('.'))),
  };
}

function namesHost(part: string): boolean {
  return HOST_NAME_RE.test(SCHEME_RE.test(part) ? part.replace(SCHEME_RE, '').replace(/\/.*$/, '') : part);
}

/**
 * `a.com, b.com` or `src/, docs/`. File names have spaces too, so a space alone
 * only counts between full addresses and hosts with a subdomain.
 */
function namesSeveral(text: string): boolean {
  const listed = text.split(/[,;|]/).map((part) => part.trim()).filter(Boolean);
  const spaced = text.split(/\s+/).filter(Boolean);
  return (listed.length > 1 && listed.every((part) => namesHost(part) || /[\\/]\**$/.test(part)))
    || (spaced.length > 1 && spaced.every((part) => namesHost(part) && (SCHEME_RE.test(part) || part.split('.').length > 2)));
}

/** Text that is clearly meant as a host or an address and is not one. */
function brokenHost(text: string): boolean {
  if (/^https?(?::(?!\/\/)|\/\/)/i.test(text)) return true;
  // Quotes around it, or a comma left behind.
  const head = text.replace(/[>)"'`,;|]+$/, '');
  const bare = head.replace(/^["'`<(]+/, '');
  if (/^(["'`]).*\1$/.test(text) || (bare !== text && namesHost(bare)) || (head !== text && /[\\/]$/.test(head))) return true;
  // A range of IP addresses.
  if (/^(?:\d+(?:\.\d+){3}|[0-9a-f]*:[0-9a-f]*:[0-9a-f:]*)\/\d{1,3}$/i.test(text)) return true;
  const [host = '', port] = text.split(':');
  const meant = /^(?:(?:https?|wss?):)?\/\//i.test(text) || (port !== undefined && (namesHost(host) || /^localhost$/i.test(host)));
  return meant && readScope(text) === null;
}

/** Why a rule with this scope will not fire where it should, or null when it can. */
export function scopeProblem(written: unknown): string | null {
  if (typeof written !== 'string' || written === '') return null;
  // First, so that nothing below ever reads a very long text.
  if (written.length > MAX_SCOPE_LENGTH) return `The host or folder can have ${MAX_SCOPE_LENGTH} characters at most.`;
  const text = written.trim();
  if (/^(?:\.\/)*\.?$/.test(scopeText(text))) return 'The host or folder is empty. Leave it out to cover every target.';
  const shown = `"${text.length > 80 ? `${text.slice(0, 80)}…` : text}"`;

  if (namesSeveral(text)) return `${shown} names more than one host or folder. Create one rule for each.`;
  const pattern = /\{[^{},]*,[^{}]*\}/.test(text) ? '{ }' : scopeText(text).replace(SCHEME_RE, '').replace(/^\*\./, '').includes('*') ? '*' : null;
  if (pattern) {
    return `DashClaw cannot use the ${pattern} in ${shown}. Name one host or folder. A host already covers its subdomains, and a folder everything in it.`;
  }
  if (brokenHost(text)) return `DashClaw cannot read ${shown} as a host. Write it like pay.example.com.`;
  return null;
}

/** The same for a stored rule. Null for rule types that do not use a scope. */
export function ruleScopeProblem(policyType: string, rules: { target_prefix?: unknown } | null | undefined): string | null {
  return SCOPED_RULE_TYPES.has(policyType) ? scopeProblem(rules?.target_prefix) : null;
}

/** The reason to refuse a rule that is being saved, or null. */
export function ruleScopeError(policyType: string, rules: { target_prefix?: unknown }): string | null {
  const written = rules.target_prefix ?? '';
  if (!SCOPED_RULE_TYPES.has(policyType)) return null;
  if (typeof written !== 'string') return 'The host or folder (target_prefix) has to be text.';
  return scopeProblem(written);
}
