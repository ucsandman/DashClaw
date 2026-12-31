/**
 * guard-bench hook stage, Node side: one long-lived Python process running
 * hook_driver.py, spoken to over stdin/stdout, one JSON line per case.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { BenchCase } from './cases';

/** What the hook did with one step. */
export interface HookStepReply {
  /** True when the hook built a body and would have POSTed it. */
  sent: boolean;
  /** The body, when sent. */
  context?: Record<string, unknown>;
  /** True when the step was a raw guard body and no hook ran. */
  raw?: boolean;
  /** The hook's own decision, when not sent. */
  local?: 'allow' | 'block';
  why?: string;
  category?: string;
  hook_ms: number;
  hook_stderr?: string;
  wrote?: string[];
  not_modelled?: string[];
}

export interface HookCaseReply {
  n: number;
  id?: string;
  steps: HookStepReply[];
  error?: string;
}

type Waiter = { resolve: (reply: HookCaseReply) => void; reject: (err: Error) => void };

export class HookDriver {
  private readonly waiters: Waiter[] = [];
  private stderrTail = '';
  private closed = false;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly sandbox: string,
    readonly pythonVersion: string,
  ) {}

  /** Start the Python process and wait until the hook modules are loaded. */
  static start(repoRoot: string): Promise<HookDriver> {
    const sandbox = mkdtempSync(join(tmpdir(), 'guard-bench-'));
    const python = process.env.GUARD_BENCH_PYTHON || 'python3';
    const child = spawn(
      python,
      ['-u', join(repoRoot, 'scripts', 'guard-bench', 'hook_driver.py'), '--hooks', join(repoRoot, 'hooks'), '--sandbox', sandbox],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    return new Promise<HookDriver>((resolve, reject) => {
      let driver: HookDriver | null = null;
      let stderr = '';
      const fail = (err: Error): void => {
        rmSync(sandbox, { recursive: true, force: true });
        if (driver) driver.failAll(err);
        else reject(err);
      };
      child.on('error', (err) => fail(new Error(`could not start ${python}: ${err.message}`)));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-4000);
        if (driver) driver.stderrTail = stderr;
      });
      child.on('exit', (code) => {
        if (driver?.closed) return;
        fail(new Error(`hook driver exited with code ${code}: ${stderr.trim().slice(-800)}`));
      });
      // A dead driver must surface through 'exit', not as an unhandled EPIPE.
      child.stdin.on('error', () => {});

      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        if (!driver) {
          const ready = message as { ready?: boolean; python?: string };
          if (ready.ready) {
            driver = new HookDriver(child, sandbox, ready.python ?? 'unknown');
            resolve(driver);
          }
          return;
        }
        driver.waiters.shift()?.resolve(message as HookCaseReply);
      });
    });
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w.reject(err);
  }

  /** Send one case; resolves with the hook's answer for each step. Replies come back in order. */
  run(c: BenchCase): Promise<HookCaseReply> {
    if (this.closed) return Promise.reject(new Error(`hook driver is not running: ${this.stderrTail.trim().slice(-400)}`));
    return new Promise<HookCaseReply>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.child.stdin.write(`${JSON.stringify(c)}\n`);
    });
  }

  /** Stop the process and delete the sandbox. */
  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    return new Promise<void>((resolve) => {
      this.child.once('exit', () => {
        rmSync(this.sandbox, { recursive: true, force: true });
        resolve();
      });
      this.child.stdin.end();
    });
  }
}
