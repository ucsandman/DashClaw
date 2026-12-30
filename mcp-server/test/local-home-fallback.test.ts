import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

// Spawns the real stdio entry. Unwritable directories are simulated by a preload
// that makes mkdirSync fail, because chmod does nothing for root or on Windows.

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const root = realpathSync(mkdtempSync(join(tmpdir(), "dashclaw-fallback-test-")));
const preload = join(root, "deny.cjs");
writeFileSync(
  preload,
  `const fs = require("node:fs");
const mkdir = fs.mkdirSync;
const denied = JSON.parse(process.env.DENY_MKDIR || "[]");
fs.mkdirSync = (p, o) => {
  if (denied.some((d) => String(p).startsWith(d))) {
    throw Object.assign(new Error("EACCES: permission denied, mkdir '" + p + "'"), { code: "EACCES" });
  }
  return mkdir(p, o);
};
require("node:module").syncBuiltinESMExports();
`,
);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function sandbox() {
  const base = mkdtempSync(join(root, "case-"));
  const dirs = { cwd: join(base, "cwd"), home: join(base, "home"), tmp: join(base, "tmp") };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return dirs;
}

interface Run {
  code: number | null;
  messages: Array<{ id?: number; jsonrpc?: string; result?: { serverInfo?: unknown; tools?: unknown[] } }>;
  stderr: string;
}

function start(dirs: ReturnType<typeof sandbox>, deny: string[], extra: Record<string, string> = {}): Promise<Run> {
  const child = spawn(process.execPath, ["--require", preload, "--import", tsx, entry], {
    cwd: dirs.cwd,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: dirs.home,
      USERPROFILE: dirs.home,
      TMPDIR: dirs.tmp,
      TEMP: dirs.tmp,
      TMP: dirs.tmp,
      DASHCLAW_URL: "http://127.0.0.1:9",
      DASHCLAW_API_KEY: "dummy",
      DENY_MKDIR: JSON.stringify(deny),
      ...extra,
    },
  });
  let stdout = "";
  let stderr = "";
  const send = (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  child.stdin.on("error", () => {});
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => {
    stdout += d;
    if (stdout.includes('"id":2')) child.stdin.end();
  });
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list" });
  return new Promise((done, fail) => {
    child.on("error", fail);
    child.on("close", (code) => {
      // JSON.parse throws on anything on stdout that is not a protocol frame.
      const messages = stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      done({ code, messages, stderr });
    });
  });
}

const lines = (run: Run, event: string) => run.stderr.split("\n").filter((l) => l.includes(`"event":"${event}"`));

function expectServing(run: Run) {
  expect(run.messages.every((m) => m.jsonrpc === "2.0")).toBe(true);
  expect(run.messages.find((m) => m.id === 1)?.result?.serverInfo).toBeTruthy();
  expect(run.messages.find((m) => m.id === 2)?.result?.tools?.length).toBeGreaterThan(0);
}

function stateHome(run: Run): string {
  return JSON.parse(lines(run, "server.ready")[0] ?? "{}").stateHome;
}

describe("local state directory selection", { timeout: 30_000 }, () => {
  it("uses the working directory and stays quiet when it is writable", async () => {
    const dirs = sandbox();
    const run = await start(dirs, []);

    expectServing(run);
    expect(stateHome(run)).toBe(join(dirs.cwd, ".dashclaw-local"));
    expect(lines(run, "state.home_fallback")).toHaveLength(0);
  });

  it("falls back to the user home directory with one stderr notice", async () => {
    const dirs = sandbox();
    const run = await start(dirs, [dirs.cwd]);

    expectServing(run);
    expect(stateHome(run)).toBe(join(dirs.home, ".dashclaw-local"));
    expect(existsSync(join(dirs.home, ".dashclaw-local", "state.json"))).toBe(true);
    const notices = lines(run, "state.home_fallback");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("working directory is not writable (EACCES)");
  });

  it("falls back to a per user temp directory when home is not writable either", async () => {
    const dirs = sandbox();
    const run = await start(dirs, [dirs.cwd, dirs.home]);

    expectServing(run);
    expect(stateHome(run).startsWith(join(dirs.tmp, "dashclaw-local-"))).toBe(true);
    const notices = lines(run, "state.home_fallback");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("user home directory is not writable (EACCES)");
  });

  it("fails naming DASHCLAW_LOCAL_HOME instead of falling back from an explicit override", async () => {
    const dirs = sandbox();
    const override = join(dirs.cwd, "explicit");
    const run = await start(dirs, [override], { DASHCLAW_LOCAL_HOME: override });

    expect(run.code).toBe(1);
    expect(run.messages).toHaveLength(0);
    expect(lines(run, "server.fatal")[0]).toContain("DASHCLAW_LOCAL_HOME");
    expect(existsSync(join(dirs.home, ".dashclaw-local"))).toBe(false);
  });
});
