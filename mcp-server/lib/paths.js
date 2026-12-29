import { chmodSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { logEvent } from "./logger.js";
import { DashclawError } from "./util.js";
/**
 * Resolve the `.dashclaw-local/` home directory.
 *
 * Precedence:
 *   1. DASHCLAW_LOCAL_HOME env var (absolute or relative to cwd) — points AT the
 *      .dashclaw-local dir itself. Used by tests for isolation.
 *   2. <cwd>/.dashclaw-local
 *
 * Local-first by design: state lives next to the project the agent works in.
 * This only names the preferred location. The stdio entry calls
 * prepareLocalHome(), which falls back when that location cannot be written.
 */
export function localHome() {
    const override = process.env.DASHCLAW_LOCAL_HOME;
    if (override && override.trim().length > 0) {
        return resolve(override);
    }
    return resolve(process.cwd(), ".dashclaw-local");
}
/** Errors that mean "this location is not ours to write", so another is tried. */
const UNWRITABLE_CODES = new Set(["EACCES", "EPERM", "EROFS", "ENOENT"]);
function errorCode(err) {
    return err?.code;
}
/** Create the directory if needed and prove a file can be written in it. */
function ensureWritable(dir) {
    mkdirSync(dir, { recursive: true });
    const probe = resolve(dir, `.write-probe.${process.pid}`);
    writeFileSync(probe, "");
    rmSync(probe, { force: true });
}
/**
 * The temp directory is shared on POSIX and the name is predictable, so refuse
 * a symlink or a directory another user created.
 */
function ensurePrivateDir(dir) {
    try {
        mkdirSync(dir, { mode: 0o700 });
    }
    catch (err) {
        if (errorCode(err) !== "EEXIST")
            throw err;
    }
    const uid = process.getuid?.();
    if (uid !== undefined) {
        const stat = lstatSync(dir);
        if (!stat.isDirectory() || stat.uid !== uid) {
            throw Object.assign(new Error(`${dir} is not a directory owned by this user`), { code: "EACCES" });
        }
        chmodSync(dir, 0o700);
    }
    ensureWritable(dir);
}
function userHomeCandidate() {
    const base = homedir();
    if (!isAbsolute(base)) {
        throw Object.assign(new Error("no user home directory"), { code: "ENOENT" });
    }
    return resolve(base, ".dashclaw-local");
}
function tempCandidate() {
    const user = process.getuid?.() ?? userInfo().username.replace(/[^A-Za-z0-9._-]/g, "_");
    return resolve(tmpdir(), `dashclaw-local-${user}`);
}
/**
 * Pick the state directory the server will actually use and make sure it can be
 * written. MCP hosts often start a server in a working directory the user cannot
 * write to (a non root container, a desktop client whose cwd is `/`).
 *
 * Order: DASHCLAW_LOCAL_HOME (never falls back), <cwd>, the user home
 * directory, a per user directory under the temp directory. A fallback is
 * reported once on stderr. stdout belongs to the MCP protocol.
 */
export function prepareLocalHome() {
    const override = process.env.DASHCLAW_LOCAL_HOME;
    if (override && override.trim().length > 0) {
        try {
            const home = localHome();
            ensureWritable(home);
            return home;
        }
        catch (err) {
            throw new DashclawError(`DASHCLAW_LOCAL_HOME is set to "${override}" but that directory cannot be written. ` +
                `Point it at a writable directory or unset it. ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    const candidates = [
        { label: "working directory", locate: localHome, ensure: ensureWritable },
        { label: "user home directory", locate: userHomeCandidate, ensure: ensureWritable },
        { label: "temporary directory", locate: tempCandidate, ensure: ensurePrivateDir },
    ];
    const failures = [];
    for (const { label, locate, ensure } of candidates) {
        try {
            const home = locate();
            ensure(home);
            if (failures.length > 0) {
                logEvent("warn", "state.home_fallback", {
                    stateHome: home,
                    reason: `Using the ${label} because ${failures.join("; ")}`,
                });
            }
            return home;
        }
        catch (err) {
            const code = errorCode(err);
            if (!code || !UNWRITABLE_CODES.has(code))
                throw err;
            failures.push(`the ${label} is not writable (${code})`);
        }
    }
    throw new DashclawError(`No writable directory for local state: ${failures.join("; ")}. Set DASHCLAW_LOCAL_HOME to a writable directory.`);
}
export function localPaths(home = localHome()) {
    return {
        home,
        state: resolve(home, "state.json"),
        memory: resolve(home, "memory.json"),
        audit: resolve(home, "audit.log"),
        config: resolve(home, "config.yaml"),
    };
}
//# sourceMappingURL=paths.js.map