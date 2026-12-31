/**
 * Verb vocabulary for cloud and infrastructure command line tools.
 *
 * These lists are the safety net for the long tail: a subcommand no table
 * names is still classified by its verb. Plain data, no logic.
 */

/** Verbs that remove or wipe a remote resource. */
export const DESTROY_VERBS: readonly string[] = [
  'delete', 'del', 'destroy', 'remove', 'rm', 'rb', 'rmi', 'rmdir', 'terminate', 'purge', 'drop',
  'reset', 'wipe', 'nuke', 'uninstall', 'deregister', 'unregister', 'revoke', 'erase', 'kill',
  'teardown', 'prune', 'deprovision', 'decommission', 'flush', 'truncate', 'empty', 'unpublish',
  'obliterate', 'zap', 'shred', 'expunge', 'deleteall', 'destroyall', 'removeall', 'undeploy',
  'rebuild', 'reimage', 'reinstall',
];

/** Verbs that only read. */
export const READ_VERBS: readonly string[] = [
  'list', 'ls', 'll', 'describe', 'desc', 'get', 'show', 'view', 'plan', 'validate', 'diff', 'logs',
  'log', 'status', 'whoami', 'version', 'help', 'info', 'inspect', 'search', 'find', 'check',
  'history', 'top', 'tail', 'events', 'explain', 'preview', 'doctor', 'cat', 'read', 'query',
  'scan', 'head', 'wait', 'output', 'outputs', 'graph', 'print', 'lookup', 'peek', 'count',
  'stat', 'stats', 'du', 'df', 'estimate', 'tree', 'docs', 'open', 'browse', 'watch', 'ping',
  'verify', 'audit', 'analyze', 'analyse', 'detect', 'simulate', 'summarize', 'summary', 'export',
  'download', 'fetch', 'dump', 'ps', 'pricing', 'cost', 'usage',
  'quota', 'quotas', 'trace', 'traces', 'health', 'about', 'dashboard',
  'ui', 'current', 'exists', 'resolve', 'compare', 'calculate', 'hash', 'presign', 'drift',
  'which',
  'batchget', 'filter', 'select', 'sample', 'discover', 'decode', 'test', 'lint', 'can-i',
];

/** Verbs that only do local work (build, render, sign in). */
export const LOCAL_VERBS: readonly string[] = [
  'build', 'synth', 'synthesize', 'package', 'dev', 'serve', 'template', 'render', 'fmt',
  'completion', 'completions', 'autocomplete', 'login', 'logout', 'configure', 'init', 'new',
  'local', 'offline', 'emulators', 'console', 'shell', 'repl', 'generate', 'gen', 'types',
  'link', 'unlink', 'use', 'switch', 'convert', 'vendor', 'tidy', 'hclfmt', 'feedback',
  'telemetry', 'survey', 'proxy', 'tunnel', 'port-forward', 'forward', 'scaffold', 'create-app',
  'get-credentials', 'update-kubeconfig', 'write-kubeconfig', 'kubeconfig', 'pull', 'format',
];

/** Verbs that make a release or deploy public. */
export const PUBLISH_VERBS: readonly string[] = [
  'deploy', 'publish', 'release', 'promote', 'redeploy', 'rollout', 'launch', 'up', 'ship',
];

/** Verbs that switch something off, cut a link or empty a setting. Nothing is lost for good, but service may stop: gray. */
export const SOFT_VERBS: readonly string[] = [
  'stop', 'cancel', 'abort', 'disable', 'deactivate', 'detach', 'disassociate', 'dissociate',
  'suspend', 'reject', 'close', 'leave', 'shutdown', 'poweroff', 'down', 'drain', 'evict', 'archive',
  'unassign', 'unbind', 'unsubscribe', 'unmount', 'unset', 'untag', 'clear', 'clean', 'cleanup',
  'deallocate', 'abandon', 'dismiss', 'discard', 'forget', 'expire', 'retire', 'deauthorize',
  'dispose', 'invalidate', 'ungroup', 'unlabel', 'reboot', 'restart', 'failover',
];

/** Verbs that change a remote resource in a bounded way. */
export const CHANGE_VERBS: readonly string[] = [
  'create', 'update', 'put', 'set', 'add', 'apply', 'run', 'start',
  'scale', 'attach', 'modify', 'enable', 'tag', 'import', 'push',
  'upload', 'copy', 'cp', 'mv', 'move', 'sync', 'rsync', 'patch', 'edit', 'rollback', 'invoke',
  'send', 'exec', 'register', 'associate', 'rotate', 'restore', 'resize', 'rename',
  'authorize', 'grant', 'replace', 'upgrade', 'downgrade', 'install', 'write', 'post',
  'resume', 'pause', 'unpause', 'cordon', 'uncordon', 'taint',
  'untaint', 'label', 'annotate', 'migrate', 'bootstrap', 'clone', 'fork',
  'merge', 'approve', 'deny', 'submit', 'trigger', 'retry', 'rerun', 'recreate',
  'reconcile', 'refresh', 'renew', 'reload', 'rekey', 'seal', 'unseal', 'lock', 'unlock',
  'transfer', 'assign', 'bind', 'expose', 'connect', 'disconnect',
  'join', 'mount', 'load', 'save', 'snapshot', 'backup', 'capture', 'schedule',
  'unschedule', 'activate', 'allocate', 'provision', 'poweron',
  'boot', 'call', 'dispatch', 'signal', 'isolate', 'protect',
  'unprotect', 'share', 'unshare', 'subscribe', 'confirm', 'accept', 'decline',
  'notify', 'mb', 'mk', 'make', 'insert', 'execute', 'change', 'adopt', 'recover', 'undelete',
  'redrive', 'tune', 'compose', 'rewrite', 'setmeta', 'encrypt', 'sign', 'batch',
  'gc', 'ssh', 'scp', 'sftp', 'debug', 'receive',
  'increase', 'decrease', 'extend', 'expand', 'shrink', 'repair', 'heal', 'fix', 'request',
];

/** Verbs that buy something with real money. */
export const SPEND_VERBS: readonly string[] = ['purchase', 'buy', 'checkout', 'order'];

/**
 * First words that only touch the tool's own local settings on most tools
 * (`gcloud config set`, `doctl auth init`, `az extension add`). A tool whose
 * word means something remote lists it in its own table, which wins.
 */
export const LOCAL_GROUPS: readonly string[] = [
  'config', 'configure', 'auth', 'login', 'logout', 'completion', 'completions', 'autocomplete',
  'plugin', 'plugins', 'extension', 'extensions', 'components', 'component', 'telemetry', 'help',
  'version', 'docs', 'feedback', 'self-update', 'selfupdate', 'alias', 'aliases', 'topic',
  'cheat-sheet', 'context', 'contexts', 'profile', 'profiles', 'kubeconfig', 'update-check',
  'settings', 'preferences', 'theme', 'man',
];

/**
 * Nouns that make a delete small: one message, one row, tags, a transient
 * run. A delete verb on these is a bounded change, not a lost resource.
 */
export const MINOR_NOUNS: readonly string[] = [
  'tag', 'tags', 'tagging', 'label', 'labels', 'message', 'messages', 'message-batch', 'item',
  'permission', 'permissions', 'log-stream', 'change-set', 'changeset', 'alarm', 'alarms',
  'attribute', 'attributes', 'parameter-group', 'password', 'object-tagging', 'bucket-tagging',
  'metric-filter', 'subscription-filter', 'policy-version', 'job', 'jobs', 'job-run', 'execution',
  'task', 'tasks', 'session', 'query', 'build', 'operation', 'upload', 'multipart-upload',
  'invalidation', 'annotation', 'annotations', 'cache', 'lock', 'lease', 'access', 'stats', 'iam-policy-binding',
];

/** Same idea for a noun that stands as its own word right before the verb (`apps favorites remove`). */
export const MINOR_GROUPS: readonly string[] = [
  'tag', 'tags', 'label', 'labels', 'favorite', 'favorites', 'annotation', 'annotations', 'metadata',
  'comment', 'comments', 'session', 'sessions', 'operations', 'variable', 'variables', 'var',
  'message', 'messages', 'execution', 'executions', 'bookmark', 'bookmarks', 'invitation', 'invitations',
];
