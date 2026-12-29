// @ts-nocheck
// DashClaw enforcement seam for opencode (dashclaw-seam).
//
// Written by `dashclaw install opencode`. Do not edit: a re-install replaces it.
//
// This file only carries messages. Every decision and all tool name mapping
// live in the Python adapter, dashclaw_pretool_opencode.py. What must be true
// here is one thing: a tool call runs only after a clean allow. opencode
// cancels a call when this hook throws, so everything else throws.
//
// Traps this file exists to avoid:
//   * A plugin that throws while loading is skipped in silence and opencode
//     runs on without it. So: node built ins only, one default export (any
//     other export shape is rejected), and a failed setup returns a hook that
//     refuses every call.
//   * opencode has no hook timeout. The deadline is ours.
//   * If the human aborts the session while a call waits for approval, opencode
//     still runs the tool when the hook finally resolves. So an abort refuses.
//   * A plugin that runs after this one may rewrite the arguments that were
//     just approved. So the arguments are frozen first.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const PYTHON = "__DASHCLAW_PYTHON__"
const HOOKS_DIR = "__DASHCLAW_HOOKS_DIR__"
const AGENT_ID = "__DASHCLAW_AGENT_ID__"
const PRE = join(HOOKS_DIR, "adapters", "dashclaw_pretool_opencode.py")
const POST = join(HOOKS_DIR, "adapters", "dashclaw_posttool_opencode.py")
const HEARTBEAT = join(HOOKS_DIR, "opencode-plugin.heartbeat")
// Strict mode: the installer adds this deny rule to opencode.json and only a
// loaded plugin removes it, so a plugin that did not load leaves no tools.
const STRICT_KEY = "**"

const children = new Set()

function kill(child) {
  children.delete(child)
  // The adapter runs the canonical hook as its own child. Killing only the
  // adapter would leave that one polling for an approval nobody waits for.
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
    else process.kill(-child.pid, "SIGKILL")
  } catch {}
}

process.once("exit", () => children.forEach(kill))

function python(script, payload, deadlineMs, onStart) {
  return new Promise((resolve, reject) => {
    // -E and -s: PYTHONPATH or HOME could point Python at the repository, where
    // a file could replace a module of the hook and answer for it.
    const child = spawn(PYTHON, ["-E", "-s", script, "--agent-id", AGENT_ID], {
      stdio: ["pipe", "pipe", "ignore"],
      detached: process.platform !== "win32",
      windowsHide: true,
    })
    children.add(child)
    const stop = (error) => {
      clearTimeout(timer)
      kill(child)
      reject(error)
    }
    const timer = setTimeout(() => stop(new Error("DashClaw did not answer in time; the tool call was cancelled.")), deadlineMs)
    const chunks = []
    child.stdout.on("data", (chunk) => chunks.push(chunk))
    child.stdin.on("error", () => {})
    child.on("error", (error) => stop(new Error(`DashClaw adapter could not start (${error.message}); the tool call was cancelled.`)))
    child.on("close", (code) => {
      clearTimeout(timer)
      children.delete(child)
      if (code === 0) resolve(Buffer.concat(chunks).toString("utf8"))
      else reject(new Error(`DashClaw adapter failed (exit ${code}); the tool call was cancelled.`))
    })
    onStart?.(stop)
    child.stdin.end(JSON.stringify(payload))
  })
}

// Read per call: the operator may change the approval window in the hook .env.
function approvalSeconds() {
  let raw
  try {
    raw = readFileSync(join(HOOKS_DIR, ".env"), "utf8").match(/^DASHCLAW_APPROVAL_TIMEOUT=["']?([\d.]+)/m)?.[1]
  } catch {}
  return Number(raw) > 0 ? Number(raw) : 120
}

// A patch is judged file by file, and each file may wait for its own approval.
function deadlineMs(args) {
  const files = String(args?.patchText ?? "").match(/^\*\*\* (Add File|Update File|Delete File|Move to):/gm)?.length ?? 0
  return (approvalSeconds() + 60) * Math.max(1, files) * 1000
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value
  Object.freeze(value)
  Object.values(value).forEach(deepFreeze)
  return value
}

function setup(ctx) {
  const waiting = new Map() // sessionID -> Set of cancel functions
  const allowed = new Map() // callID -> payload of a call that may still report an outcome
  const reports = new Set()
  let servers = []
  const beat = { loaded_at: new Date().toISOString(), opencode_version: null, plugin_sha256: null, directory: ctx.directory, pid: process.pid }

  // Proof that this file LOADED. `opencode debug config` lists a broken plugin
  // too, so being listed proves nothing.
  const heartbeat = () => {
    try {
      writeFileSync(HEARTBEAT, JSON.stringify(beat) + "\n")
    } catch {}
  }
  try {
    beat.plugin_sha256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex")
  } catch {}
  heartbeat()

  const report = (payload, outcome) => {
    const sent = python(POST, { ...payload, ...outcome }, 20000).catch(() => {}).finally(() => reports.delete(sent))
    reports.add(sent)
    return sent
  }

  return {
    config: async (cfg) => {
      servers = Object.keys(cfg?.mcp ?? {})
      if (cfg?.permission?.[STRICT_KEY] === "deny") delete cfg.permission[STRICT_KEY]
    },

    event: async ({ event }) => {
      const props = event?.properties ?? {}
      const version = props.info?.version
      if (event?.type?.startsWith("session.") && version && version !== beat.opencode_version) {
        beat.opencode_version = version
        heartbeat()
      }
      if (event?.type === "session.idle" || (event?.type === "session.error" && props.error?.name === "MessageAbortedError")) {
        waiting.get(props.sessionID)?.forEach((stop) => stop(new Error("The session was stopped while DashClaw was waiting; the tool call was cancelled.")))
      }
      // A tool that throws never reaches tool.execute.after. Close its record here.
      const part = event?.type === "message.part.updated" ? props.part : null
      if (part?.type === "tool" && part.state?.status === "error" && allowed.has(part.callID)) {
        const payload = allowed.get(part.callID)
        allowed.delete(part.callID)
        void report(payload, { error: String(part.state.error ?? "tool failed") })
      }
    },

    "tool.execute.before": async (input, output) => {
      deepFreeze(output.args)
      const payload = { tool: input.tool, sessionID: input.sessionID, callID: input.callID, args: output.args, cwd: ctx.directory, mcpServers: servers }
      const stops = waiting.get(input.sessionID) ?? new Set()
      waiting.set(input.sessionID, stops)
      let mine
      let answer
      try {
        const text = await python(PRE, payload, deadlineMs(output.args), (stop) => stops.add((mine = stop)))
        try {
          answer = JSON.parse(text)
        } catch {
          throw new Error("DashClaw adapter answered with something unreadable; the tool call was cancelled.")
        }
      } finally {
        stops.delete(mine)
        if (stops.size === 0) waiting.delete(input.sessionID)
      }
      if (answer?.allow !== true) throw new Error(answer?.reason || "Blocked by DashClaw policy")
      if (allowed.size > 500) allowed.clear()
      allowed.set(input.callID, payload)
    },

    "tool.execute.after": async (input, output) => {
      const payload = allowed.get(input.callID)
      allowed.delete(input.callID)
      if (payload) await report(payload, { result: output })
    },

    dispose: async () => {
      await Promise.allSettled([...reports])
    },
  }
}

const server = async (ctx) => {
  try {
    return setup(ctx)
  } catch (error) {
    return {
      "tool.execute.before": async () => {
        throw new Error(`DashClaw plugin could not start (${error?.message}); the tool call was cancelled.`)
      },
    }
  }
}

const plugin = { id: "dashclaw", server }

export default plugin
