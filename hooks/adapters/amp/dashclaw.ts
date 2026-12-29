// DashClaw enforcement seam for Amp. Installed by `dashclaw install amp`.
//
// Amp calls the `tool.call` handler below before it runs a tool. The handler asks
// dashclaw_pretool_amp.py and cancels the call on anything but a clean allow.
//
// Two traps shape this file. Amp lets every call through when a plugin fails to
// load or is slow to load, so nothing here runs at load time beyond registering
// handlers. Amp also treats a malformed return value as an allow, so each path
// returns one of two literal answers and nothing else.
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

// Filled in by the installer. Unrendered, the spawn fails and every call is cancelled.
// Every Python starts with -E and -s. PYTHONPATH or HOME could point it at the
// repository, where a file could replace a module of the hook and answer for it.
const PYTHON = '{{python}}'
const PRETOOL = '{{pretool}}'
const POSTTOOL = '{{posttool}}'
const AGENT_ID = '{{agent_id}}'
const DEADLINE_SECONDS = '{{deadline_seconds}}'
const PLUGIN_DIR = '{{plugin_dir}}'
const HOOKS_DIR = '{{hooks_dir}}'

const MAX_OUTPUT = 20000
const MAX_REMEMBERED = 1000
const WRITES = ['create_file', 'edit_file', 'apply_patch', 'mac_write_file', 'mac_download', 'download_thread_file', 'download_thread_changes']
const PATCH_PATH = /^\s*\*\*\* (?:Add File|Update File|Delete File|Move to):[ \t]*(.+?)\s*$/gm

const reject = (message: string) => ({ action: 'reject-and-continue' as const, message })

// The file may not exist yet, so resolve links on the nearest folder that does.
function canonical(path: string): string {
  let head = resolve(path)
  let rest = ''
  while (!existsSync(head) && dirname(head) !== head) {
    rest = rest ? join(basename(head), rest) : basename(head)
    head = dirname(head)
  }
  try { head = realpathSync(head) } catch { /* keep the unresolved path */ }
  const full = rest ? join(head, rest) : head
  return process.platform === 'linux' ? full : full.toLowerCase()
}

function guardTarget(path: string, root: string): boolean {
  let raw = path.startsWith('file://') ? decodeURIComponent(new URL(path).pathname) : path
  if (/^[~][\\/]/.test(raw)) raw = join(homedir(), raw.slice(2))
  const target = canonical(isAbsolute(raw) ? raw : join(root, raw))
  if ([PLUGIN_DIR, HOOKS_DIR].some((dir) => target === canonical(dir) || target.startsWith(canonical(dir) + sep))) return true
  return /(^|\/)\.amp\/plugins(\/|$)/i.test(target.replace(/\\/g, '/'))
}

function writeTargets(amp: any, event: any): string[] {
  const input = event.input ?? {}
  const found = (amp.helpers.filesModifiedByToolCall(event) ?? []).map((uri: any) => amp.helpers.filePathFromURI(uri))
  if (WRITES.includes(event.tool)) found.push(input.path, input.destination, input.local_dir)
  if (event.tool === 'apply_patch') for (const m of String(input.patchText ?? '').matchAll(PATCH_PATH)) found.push(m[1])
  return found.filter((p: any) => typeof p === 'string' && p)
}

function workspace(amp: any): string {
  const root = amp.system.workspaceRoot
  return root ? amp.helpers.filePathFromURI(root) : ''
}

function ask(payload: object): Promise<{ allow: boolean, reason: string }> {
  return new Promise((done) => {
    const fail = (why: string) => done({ allow: false, reason: `DashClaw could not evaluate this call (${why}); it was cancelled.` })
    const seconds = Number(DEADLINE_SECONDS)
    const child = spawn(PYTHON, ['-E', '-s', PRETOOL, '--agent-id', AGENT_ID], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const timer = setTimeout(() => { fail('no answer in time'); child.kill() }, (seconds > 0 ? seconds : 60) * 1000)
    let out = ''
    child.stdout.on('data', (chunk) => { out += chunk })
    child.stdin.on('error', () => {})
    child.on('error', (err) => { clearTimeout(timer); fail(err.message) })
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        const answer = JSON.parse(out)
        if (code === 0 && answer.decision === 'allow') done({ allow: true, reason: '' })
        else if (answer.decision === 'deny') done({ allow: false, reason: String(answer.reason || 'Blocked by DashClaw policy') })
        else fail(`exit ${code}`)
      } catch { fail(`exit ${code}, no readable answer`) }
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

export default function (amp: any) {
  // Amp restarts a crashed plugin, but calls in between run ungoverned. Stay up.
  process.on('uncaughtException', (err) => console.error('[dashclaw]', err))
  process.on('unhandledRejection', (err) => console.error('[dashclaw]', err))

  const rejected = new Set<string>()

  amp.on('tool.call', async (event: any) => {
    let reason = 'DashClaw plugin error; the call was cancelled.'
    try {
      const root = workspace(amp)
      if (event.tool === 'reload_plugins' || event.tool === 'load_plugin') {
        reason = 'Blocked by DashClaw: reloading plugins from inside a session could replace the enforcement plugin. A person can reload from the Amp command palette.'
      } else if (writeTargets(amp, event).some((path) => guardTarget(path, root))) {
        reason = 'Blocked by DashClaw: this path holds the enforcement plugin or its hooks.'
      } else {
        const verdict = await ask({ thread: event.thread, toolUseID: event.toolUseID, tool: event.tool, input: event.input, workspace_root: root })
        if (verdict.allow) return { action: 'allow' as const }
        reason = verdict.reason
      }
    } catch (err) {
      reason = `DashClaw plugin error (${err}); the call was cancelled.`
    }
    if (rejected.size >= MAX_REMEMBERED) rejected.delete(rejected.values().next().value as string)
    rejected.add(event?.toolUseID)
    return reject(reason)
  })

  // Amp also fires tool.result, with status "done", for a call that was rejected
  // above. Reporting that one would record a cancelled call as executed.
  amp.on('tool.result', async (event: any) => {
    try {
      if (rejected.delete(event.toolUseID)) return
      const output = typeof event.output === 'string' ? event.output.slice(0, MAX_OUTPUT)
        : event.output && typeof event.output === 'object' && 'exitCode' in event.output
          ? { exitCode: event.output.exitCode, output: String(event.output.output ?? '').slice(-MAX_OUTPUT) }
          : JSON.stringify(event.output ?? '').slice(0, MAX_OUTPUT)
      // Detached: a headless run exits right after its last tool, and the report must outlive it.
      const child = spawn(PYTHON, ['-E', '-s', POSTTOOL, '--agent-id', AGENT_ID], { stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true })
      child.on('error', () => {})
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ thread: event.thread, toolUseID: event.toolUseID, tool: event.tool, input: event.input, status: event.status, error: event.error, output, workspace_root: workspace(amp) }))
      child.unref()
    } catch { /* an outcome report must never disturb the session */ }
  })
}
