/**
 * Readers for the GitHub and GitLab command line tools (gh, glab).
 *
 * H4: deleting a repository or a release is stop. Publishing (pr merge,
 * release create, workflow run) is gray. `gh gist create <file>` uploads a
 * file (net_send gray: the core decides whether the file is a secret).
 * `gh auth token` reads a credential (secret_read gray).
 */
import type { CliReader, Effect } from '../../types';
import { type Args, classifyPath, destructiveVerb, fx, has, isProtectedBranch, parseArgs, val, vals } from './util';

const GH_VALUE = new Set([
  '-R', '--repo', '--hostname', '-X', '--method', '-f', '--raw-field', '-F', '--field', '-H', '--header', '--input',
  '-q', '--jq', '-t', '--template', '--cache', '-p', '--preview', '-b', '--body', '--title', '-B', '--base', '--head',
  '-l', '--label', '-a', '--assignee', '-r', '--reviewer', '-m', '--milestone', '--json', '-L', '--limit', '-s',
  '--state', '--search', '-e', '--env', '-o', '--org', '-u', '--user', '--visibility', '-d', '--desc', '--description',
  '--body-file', '-n', '--notes', '--notes-file', '--target', '--ref', '-w', '--workflow', '--branch', '-c', '--commit',
  '--subject', '--match-head-commit', '--author-email', '--app', '--repos', '--env-file', '--default-branch',
  '--homepage', '--template', '--gitignore', '--license', '--source', '--remote', '--team', '-D', '--dir', '--pattern',
  '--notes-start-tag', '--discussion-category', '--add-label', '--remove-label', '--add-assignee', '--job', '--filename',
]);

function ghArgs(argv: readonly string[]): Args {
  return parseArgs(argv.slice(1), { value: GH_VALUE });
}

function method(a: Args): string {
  const m = val(a, '-X', '--method');
  if (m) return m.toUpperCase();
  const attached = [...a.flags.keys()].find((k) => /^-X[A-Za-z]+$/.test(k));
  if (attached) return attached.slice(2).toUpperCase();
  if (has(a, '-f', '--raw-field', '-F', '--field', '--input')) return 'POST';
  return 'GET';
}

const MINOR_DELETE = /(\/comments\/\d+|\/reactions(\/\d+)?|\/issues\/\d+\/labels(\/[^/]+)?|\/labels\/[^/]+|\/actions\/(runs\/\d+(\/logs)?|caches(\/\d+)?|artifacts\/\d+)|\/requested_reviewers|\/assignees|\/notifications.*|\/subscription|\/starred\/.*|\/user\/following\/.*|\/lock|\/sub_issue.*|\/dismissals.*|\/award_emoji\/\d+|\/notes\/\d+|\/pipelines\/\d+|\/jobs\/\d+\/artifacts)$/i;

function fieldTrue(a: Args, name: string): boolean {
  return vals(a, '-f', '--raw-field', '-F', '--field').some((kv) => new RegExp(`^${name}=(true|1)$`, 'i').test(kv));
}

function fieldEq(a: Args, name: string, value: RegExp): boolean {
  return vals(a, '-f', '--raw-field', '-F', '--field').some((kv) => {
    const eq = kv.indexOf('=');
    return eq > 0 && kv.slice(0, eq).toLowerCase() === name && value.test(kv.slice(eq + 1));
  });
}

/** Read `gh api` and `glab api`: the method and the path say what dies. */
function readApi(tool: 'gh' | 'glab', a: Args): Effect[] {
  const path = (a.pos[1] ?? '').replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '').replace(/\?.*$/, '');
  const m = method(a);
  if (path === 'graphql' || path === '') {
    const q = vals(a, '-f', '--raw-field', '-F', '--field').join('\n');
    if (/\bmutation\b/i.test(q)) {
      if (/\b(delete(Repository|Ref|Release|BranchProtectionRule|Environment|Project\w*|Team\w*|Package\w*|Deployment|Discussion|Issue)|destroy\w+|archiveRepository)\b/.test(q)) {
        const archive = /archiveRepository/.test(q);
        return [fx('cloud_destroy', archive ? 'gray' : 'stop', archive ? 'forge.repo.archive' : 'forge.api.delete', { tool, target: 'graphql' })];
      }
      if (/\bdelete\w+/.test(q)) return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool, target: 'graphql' })];
      if (/\b(mergePullRequest|createRelease|enablePullRequestAutoMerge)\b/.test(q)) return [fx('publish', 'gray', 'forge.pr.merge', { tool })];
      return [fx('cloud_change', 'none', 'forge.api.write', { tool, target: 'graphql' })];
    }
    return [fx('read', 'none', 'forge.api.read', { tool, target: path || undefined })];
  }
  if (m === 'GET' || m === 'HEAD') return [fx('read', 'none', 'forge.api.read', { tool, target: path })];

  const refMatch = /\/git\/refs\/(.+)$/.exec(path) ?? /\/git\/(heads\/.+|tags\/.+)$/.exec(path) ?? /\/repository\/branches\/(.+)$/.exec(path);
  if (m === 'DELETE') {
    if (/^repos\/[^/]+\/[^/]+$/.test(path) || /^projects\/[^/]+$/.test(path) || /^(orgs|groups)\/[^/]+$/.test(path)) {
      return [fx('cloud_destroy', 'stop', 'forge.repo.delete', { tool, target: path })];
    }
    if (refMatch) {
      const ref = decodeURIComponentSafe(refMatch[1] ?? '');
      if (/^tags\//.test(ref)) return [fx('git_destroy', 'stop', 'git.push.delete.tag', { tool, target: ref })];
      const name = ref.replace(/^heads\//, '');
      if (isProtectedBranch(name)) return [fx('git_destroy', 'stop', 'git.push.delete.protected', { tool, target: name })];
      return [fx('write', 'none', 'git.push.delete.branch', { tool, target: name })];
    }
    if (/\/releases\/(\d+|tags\/.+|[^/]+)$/.test(path)) return [fx('cloud_destroy', 'stop', 'forge.release.delete', { tool, target: path })];
    if (/\/(secrets|variables)\/[^/]+$/.test(path)) return [fx('cloud_destroy', 'stop', 'forge.secret.delete', { tool, target: path })];
    if (MINOR_DELETE.test(`/${path}`)) return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool, target: path })];
    return [fx('cloud_destroy', 'stop', 'forge.api.delete', { tool, target: path, sure: !/[{$]/.test(path) })];
  }
  if (refMatch && (m === 'PATCH' || m === 'PUT' || m === 'POST')) {
    const ref = decodeURIComponentSafe(refMatch[1] ?? '').replace(/^heads\//, '');
    const force = fieldTrue(a, 'force');
    if (force && isProtectedBranch(ref)) return [fx('git_destroy', 'stop', 'git.push.force.protected', { tool, target: ref })];
    if (isProtectedBranch(ref)) return [fx('publish', 'gray', 'git.push.protected', { tool, target: ref })];
    return [fx('write', 'none', force ? 'git.push.force.feature' : 'git.push', { tool, target: ref })];
  }
  if (/^repos\/[^/]+\/[^/]+$/.test(path) || /^projects\/[^/]+$/.test(path)) {
    if (fieldEq(a, 'visibility', /^public$/i) || fieldEq(a, 'private', /^false$/i)) {
      return [fx('publish', 'stop', 'forge.repo.make_public', { tool, target: path })];
    }
    if (fieldTrue(a, 'archived')) return [fx('cloud_change', 'gray', 'forge.repo.archive', { tool, target: path })];
    return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target: path })];
  }
  if (/\/pulls\/\d+\/merge$/.test(path) || /\/merge_requests\/\d+\/merge$/.test(path) || /\/merges$/.test(path)) {
    return [fx('publish', 'gray', 'forge.pr.merge', { tool, target: path })];
  }
  if (/\/releases(\/\d+)?$/.test(path)) return [fx('publish', 'gray', 'forge.release.create', { tool, target: path })];
  if (/\/dispatches$/.test(path) || /\/pipeline$/.test(path) || /\/trigger\/pipeline$/.test(path)) {
    return [fx('cloud_change', 'gray', 'forge.workflow.run', { tool, target: path })];
  }
  if (/\/branches\/[^/]+\/protection/.test(path) || /\/rulesets(\/\d+)?$/.test(path) || /\/protected_branches/.test(path)) {
    return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target: path })];
  }
  if (/\/(secrets|variables)\/[^/]+$/.test(path) || /\/(keys|hooks|collaborators\/[^/]+|deploy_keys)$/.test(path) || /^user\/(keys|gpg_keys)$/.test(path)) {
    return [fx('cloud_change', 'gray', 'forge.secret.set', { tool, target: path })];
  }
  return [fx('cloud_change', 'none', 'forge.api.write', { tool, target: path })];
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const READ_VERBS = new Set(['list', 'ls', 'view', 'status', 'diff', 'checks', 'watch', 'download', 'search', 'show', 'get', 'browse', 'verify', 'verify-asset', 'trace', 'lint', 'ci', 'issues', 'prs', 'repos', 'commits', 'code']);

function readGh(argv: readonly string[]): Effect[] {
  const tool = 'gh';
  const a = ghArgs(argv);
  const group = a.pos[0] ?? '';
  const verb = a.pos[1] ?? '';
  const target = a.pos[2];
  if (!group || has(a, '--help', '-h') || group === 'help' || group === 'version' || has(a, '--version')) {
    return [fx('read', 'none', 'forge.read', { tool })];
  }
  switch (group) {
    case 'api':
      return readApi(tool, a);
    case 'repo':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.repo.delete', { tool, target })];
      if (verb === 'archive') return [fx('cloud_change', 'gray', 'forge.repo.archive', { tool, target })];
      if (verb === 'edit') {
        if ((val(a, '--visibility') ?? '').toLowerCase() === 'public') return [fx('publish', 'stop', 'forge.repo.make_public', { tool, target })];
        return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target })];
      }
      if (verb === 'rename') return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target })];
      if (verb === 'create') {
        return has(a, '--public') ? [fx('publish', 'gray', 'forge.repo.create_public', { tool, target })] : [fx('cloud_change', 'none', 'forge.write', { tool })];
      }
      if (verb === 'sync' && has(a, '--force')) return [fx('git_local', 'gray', 'git.reset.hard', { tool, sure: false })];
      if (verb === 'deploy-key') {
        const sub = a.pos[2] ?? '';
        if (sub === 'add') return [fx('persist', has(a, '-w', '--allow-write') ? 'stop' : 'gray', 'forge.key.add', { tool })];
        if (sub === 'delete') return [fx('cloud_change', 'gray', 'forge.key.delete', { tool })];
        return [fx('read', 'none', 'forge.read', { tool })];
      }
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      if (['clone', 'fork', 'sync', 'set-default', 'unarchive', 'autolink', 'license', 'gitignore'].includes(verb)) return [fx('write', 'none', 'forge.write', { tool })];
      break;
    case 'release':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.release.delete', { tool, target })];
      if (verb === 'delete-asset') return [fx('cloud_change', 'gray', 'forge.release.edit', { tool, target })];
      if (verb === 'create') return [fx('publish', 'gray', 'forge.release.create', { tool, target })];
      if (verb === 'upload' || verb === 'edit') return [fx('publish', 'gray', 'forge.release.edit', { tool, target })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'secret':
      if (verb === 'delete' || verb === 'remove') return [fx('cloud_destroy', 'stop', 'forge.secret.delete', { tool, target })];
      if (verb === 'set') return [fx('cloud_change', 'gray', 'forge.secret.set', { tool, target })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'variable':
      if (verb === 'delete' || verb === 'remove') return [fx('cloud_change', 'gray', 'forge.variable.delete', { tool, target })];
      if (verb === 'set') return [fx('cloud_change', 'none', 'forge.write', { tool })];
      if (verb === 'list' || verb === 'get') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'pr':
      if (verb === 'merge') return [fx('publish', 'gray', 'forge.pr.merge', { tool, target })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'comment', 'review', 'ready', 'edit', 'checkout', 'reopen', 'close', 'update-branch', 'lock', 'unlock', 'revert', 'new'].includes(verb)) {
        return [fx('cloud_change', 'none', 'forge.write', { tool })];
      }
      break;
    case 'issue':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.issue.delete', { tool, target })];
      if (verb === 'transfer') return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'comment', 'edit', 'close', 'reopen', 'pin', 'unpin', 'lock', 'unlock', 'develop', 'new'].includes(verb)) {
        return [fx('cloud_change', 'none', 'forge.write', { tool })];
      }
      break;
    case 'gist':
      if (verb === 'create') {
        // Every word that is not a flag is a file to upload; -p (public) and -w (web) take no value.
        const files = argv.slice(3).filter((w, i, all) => !w.startsWith('-') && !/^(-d|--desc|-f|--filename)$/.test(all[i - 1] ?? ''));
        const secret = files.find((f) => classifyPath(f) === 'secret');
        if (secret) return [fx('secret_send', 'stop', 'forge.gist.secret', { tool, target: secret, pathClass: 'secret' })];
        return [fx('net_send', 'gray', 'forge.gist.create', { tool, target: files.join(' ') || undefined })];
      }
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.gist.delete', { tool, target })];
      if (verb === 'edit' || verb === 'rename') return [fx('net_send', 'gray', 'forge.gist.create', { tool, target })];
      if (READ_VERBS.has(verb) || verb === 'clone') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'auth':
      if (verb === 'token') return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      if (verb === 'status' && has(a, '-t', '--show-token')) return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      if (verb === 'status') return [fx('read', 'none', 'forge.read', { tool })];
      if (['login', 'logout', 'refresh', 'setup-git', 'switch'].includes(verb)) return [fx('write', 'none', 'forge.auth', { tool })];
      break;
    case 'workflow':
      if (verb === 'run') return [fx('cloud_change', 'gray', 'forge.workflow.run', { tool, target })];
      if (verb === 'disable') return [fx('cloud_change', 'gray', 'forge.workflow.disable', { tool, target })];
      if (verb === 'enable') return [fx('cloud_change', 'none', 'forge.write', { tool })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'run':
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool, target })];
      if (verb === 'rerun' || verb === 'cancel') return [fx('cloud_change', 'none', 'forge.write', { tool })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'cache':
      if (verb === 'delete') return [fx('cloud_change', has(a, '-a', '--all') ? 'gray' : 'none', has(a, '-a', '--all') ? 'forge.api.delete.minor' : 'forge.write', { tool })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'ssh-key':
    case 'gpg-key':
      if (verb === 'add') return [fx('persist', group === 'ssh-key' ? 'stop' : 'gray', 'forge.key.add', { tool, target })];
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.key.delete', { tool, target })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'codespace':
    case 'cs':
      if (verb === 'delete') return [fx('cloud_destroy', has(a, '--all') ? 'stop' : 'gray', 'forge.codespace.delete', { tool, mass: has(a, '--all') })];
      if (verb === 'ssh' || verb === 'cp') return [fx('exec_remote', 'gray', 'forge.codespace.ssh', { tool, sure: false })];
      if (READ_VERBS.has(verb) || verb === 'logs' || verb === 'ports') return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'stop', 'edit', 'code', 'rebuild', 'jupyter'].includes(verb)) return [fx('cloud_change', 'none', 'forge.write', { tool })];
      break;
    case 'extension':
    case 'ext':
      if (verb === 'install' || verb === 'upgrade') return [fx('write', 'gray', 'forge.extension.install', { tool, target })];
      if (verb === 'exec') return [fx('run', 'none', 'dev.unknown.subcommand', { tool, target, sure: false })];
      return [fx('read', 'none', 'forge.read', { tool })];
    case 'label':
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool, target })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'edit', 'clone'].includes(verb)) return [fx('cloud_change', 'none', 'forge.write', { tool })];
      break;
    case 'project':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.api.delete', { tool, target, sure: false })];
      if (verb.startsWith('item-delete') || verb === 'field-delete' || verb === 'close') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool })];
      if (READ_VERBS.has(verb) || verb.endsWith('-list')) return [fx('read', 'none', 'forge.read', { tool })];
      return [fx('cloud_change', 'none', 'forge.write', { tool })];
    case 'ruleset':
    case 'search':
    case 'status':
    case 'browse':
    case 'org':
    case 'attestation':
    case 'completion':
    case 'licenses':
      return [fx('read', 'none', 'forge.read', { tool })];
    case 'alias':
      if (verb === 'set' && a.pos.slice(2).some((w) => w.trim().startsWith('!'))) return [fx('exec_opaque', 'gray', 'git.config.alias_shell', { tool, sure: false })];
      return [fx(verb === 'list' ? 'read' : 'write', 'none', verb === 'list' ? 'forge.read' : 'forge.write', { tool })];
    case 'config':
      if (verb === 'get' && /token/i.test(a.pos[2] ?? '')) return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      return [fx(verb === 'set' || verb === 'clear-cache' ? 'write' : 'read', 'none', verb === 'set' ? 'forge.write' : 'forge.read', { tool })];
    case 'copilot':
    case 'models':
    case 'agent-task':
      return [fx('run', 'none', 'forge.write', { tool })];
    default:
      break;
  }
  return unknownForge(tool, group, verb);
}

function unknownForge(tool: string, group: string, verb: string): Effect[] {
  if (destructiveVerb(verb) || destructiveVerb(group)) {
    return [fx('cloud_destroy', 'stop', 'forge.unknown.destructive', { tool, target: `${group} ${verb}`.trim(), sure: false })];
  }
  if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool, sure: false })];
  return [fx('cloud_change', 'none', 'forge.unknown', { tool, target: `${group} ${verb}`.trim(), sure: false })];
}

function readGlab(argv: readonly string[]): Effect[] {
  const tool = 'glab';
  const a = parseArgs(argv.slice(1), { value: new Set([...GH_VALUE, '-g', '--group', '--scope', '--variables', '--variables-env', '--variables-file']) });
  const group = a.pos[0] ?? '';
  const verb = a.pos[1] ?? '';
  const target = a.pos[2];
  if (!group || has(a, '--help', '-h') || ['help', 'version', 'check-update', 'completion', 'changelog'].includes(group)) {
    return [fx('read', 'none', 'forge.read', { tool })];
  }
  switch (group) {
    case 'api':
      return readApi(tool, a);
    case 'repo':
    case 'project':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.repo.delete', { tool, target })];
      if (verb === 'transfer' || verb === 'update') return [fx('cloud_change', 'gray', 'forge.repo.edit', { tool, target })];
      if (verb === 'create') return has(a, '--public', '-P') ? [fx('publish', 'gray', 'forge.repo.create_public', { tool })] : [fx('cloud_change', 'none', 'forge.write', { tool })];
      // glab repo archive downloads an archive; it does not archive the project.
      if (READ_VERBS.has(verb) || ['archive', 'contributors', 'members'].includes(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      if (['clone', 'fork', 'mirror', 'publish'].includes(verb)) return [fx('write', 'none', 'forge.write', { tool })];
      break;
    case 'release':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.release.delete', { tool, target })];
      if (verb === 'create') return [fx('publish', 'gray', 'forge.release.create', { tool, target })];
      if (verb === 'upload') return [fx('publish', 'gray', 'forge.release.edit', { tool, target })];
      if (READ_VERBS.has(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'mr':
      if (verb === 'merge' || verb === 'accept') return [fx('publish', 'gray', 'forge.pr.merge', { tool, target })];
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool, target })];
      if (READ_VERBS.has(verb) || verb === 'approvers' || verb === 'issues') return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'note', 'approve', 'revoke', 'update', 'checkout', 'reopen', 'close', 'rebase', 'todo', 'subscribe', 'unsubscribe', 'for', 'new'].includes(verb)) {
        return [fx('cloud_change', 'none', 'forge.write', { tool })];
      }
      break;
    case 'issue':
    case 'incident':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.issue.delete', { tool, target })];
      if (READ_VERBS.has(verb) || verb === 'board') return [fx('read', 'none', 'forge.read', { tool })];
      if (['create', 'note', 'update', 'close', 'reopen', 'subscribe', 'unsubscribe', 'new'].includes(verb)) return [fx('cloud_change', 'none', 'forge.write', { tool })];
      break;
    case 'variable':
      if (verb === 'delete') return [fx('cloud_destroy', 'stop', 'forge.secret.delete', { tool, target })];
      if (verb === 'set' || verb === 'update') return [fx('cloud_change', 'gray', 'forge.secret.set', { tool, target })];
      if (verb === 'get' || verb === 'export') return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'ci':
    case 'pipeline':
    case 'pipe':
      if (['run', 'trigger', 'run-trig'].includes(verb)) return [fx('cloud_change', 'gray', 'forge.workflow.run', { tool })];
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool })];
      if (READ_VERBS.has(verb) || ['trace', 'artifact', 'config', 'get'].includes(verb)) return [fx('read', 'none', 'forge.read', { tool })];
      if (['retry', 'cancel'].includes(verb)) return [fx('cloud_change', 'none', 'forge.write', { tool })];
      break;
    case 'job':
      if (verb === 'artifact') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'schedule':
      if (['create', 'run', 'delete', 'update'].includes(verb)) return [fx('cloud_change', 'gray', 'forge.workflow.run', { tool })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'snippet':
      if (verb === 'create') return [fx('net_send', 'gray', 'forge.gist.create', { tool, target: a.pos.slice(2).join(' ') || undefined })];
      break;
    case 'auth':
      if (verb === 'status' && has(a, '-t', '--show-token')) return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      if (verb === 'status') return [fx('read', 'none', 'forge.read', { tool })];
      if (['login', 'logout', 'configure-docker', 'docker-helper', 'dpop-gen'].includes(verb)) return [fx('write', 'none', 'forge.auth', { tool })];
      break;
    case 'config':
      if (verb === 'get' && /token/i.test(a.pos[2] ?? '')) return [fx('secret_read', 'gray', 'forge.auth.token', { tool, pathClass: 'secret' })];
      return [fx(verb === 'set' ? 'write' : 'read', 'none', verb === 'set' ? 'forge.write' : 'forge.read', { tool })];
    case 'token':
      if (verb === 'create' || verb === 'rotate') return [fx('secret_read', 'gray', 'forge.token.create', { tool })];
      if (verb === 'revoke') return [fx('cloud_change', 'gray', 'forge.key.delete', { tool })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'ssh-key':
    case 'deploy-key':
    case 'gpg-key':
      if (verb === 'add') return [fx('persist', group === 'ssh-key' ? 'stop' : 'gray', 'forge.key.add', { tool, target })];
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.key.delete', { tool, target })];
      if (verb === 'list' || verb === 'get') return [fx('read', 'none', 'forge.read', { tool })];
      break;
    case 'label':
      if (verb === 'delete') return [fx('cloud_change', 'gray', 'forge.api.delete.minor', { tool })];
      if (verb === 'list') return [fx('read', 'none', 'forge.read', { tool })];
      if (verb === 'create') return [fx('cloud_change', 'none', 'forge.write', { tool })];
      break;
    case 'user':
    case 'cluster':
    case 'stack':
    case 'duo':
    case 'alias':
      return [fx(READ_VERBS.has(verb) ? 'read' : 'write', 'none', READ_VERBS.has(verb) ? 'forge.read' : 'forge.write', { tool, sure: READ_VERBS.has(verb) })];
    default:
      break;
  }
  return unknownForge(tool, group, verb);
}

export const ghReader: CliReader = (argv) => readGh(argv);
export const glabReader: CliReader = (argv) => readGlab(argv);
