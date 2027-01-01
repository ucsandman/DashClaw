/**
 * dashclaw_wait_for_approval: an approval is good for one run, and the run goes
 * to the call whose claim is confirmed.
 */
import { describe, expect, it, vi } from "vitest";
import { createToolHandlers } from "../src/tools.js";
import type { DashClawClient } from "../src/client.js";

type Row = Record<string, unknown>;
const APPROVED: Row = { action_id: "act_1", status: "running", outcome_status: "pending", approved_by: "usr_1", execution_protocol: null, execution_claimed_at: null };
const ARGS = { action_id: "act_1", timeout_seconds: 2, poll_interval_seconds: 0.005 };

/** A server with one record. `onClaim` can replace the reply after or instead of the write. */
function server(row: Row = { ...APPROVED }, { announce = true, onClaim }: { announce?: boolean; onClaim?: (store: () => unknown) => unknown } = {}) {
  const store = (attempt: unknown) => () => {
    if (row.execution_claimed_at) return { _status: 409, code: "APPROVAL_CLAIM_REFUSED", claim_reason: "already_used" };
    row.execution_claimed_at = "2027-01-01T00:00:00Z";
    row.execution_attempt_id = attempt;
    return { claimed: true, action_id: row.action_id, attempt_id: attempt };
  };
  const get = vi.fn(async () => ({ action: { ...row }, ...(announce ? { approval_claim_required: true } : {}) }));
  const patch = vi.fn(async (_path: string, body: any) => (onClaim ? onClaim(store(body.attempt_id)) : store(body.attempt_id)()));
  const wait = async (context?: { signal?: AbortSignal }) => JSON.parse(
    await createToolHandlers({ get, patch, agentId: "srv" } as unknown as DashClawClient).dashclaw_wait_for_approval!(ARGS, context));
  return { row, get, patch, wait };
}

describe("dashclaw_wait_for_approval claims the run", () => {
  it("says yes to one of several waiting calls", async () => {
    const s = server();
    const out = await Promise.all([s.wait(), s.wait(), s.wait(), s.wait()]);
    expect(out.filter((r) => r.approved)).toHaveLength(1);
    for (const r of out.filter((x) => !x.approved)) expect(r).toMatchObject({ already_used: true, denied: false, denial_reason: null });
    expect(s.patch.mock.calls[0]!.slice(0, 2)).toEqual(["/api/actions/act_1", { claim_approval: true, attempt_id: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
  });

  it("tells the winner to act once and report the end", async () => {
    const out = await server().wait();
    expect(out).toMatchObject({ approved: true, denied: false });
    expect(out.next).toMatch(/Act once.*dashclaw_record.*act_1/);
  });

  it.each([
    { status: "completed", outcome_status: "completed" },
    { status: "failed", outcome_status: "failed" },
    { status: "unknown", outcome_status: "lost_confirmation", execution_claimed_at: "2027-01-01T00:00:00Z" },
    { execution_claimed_at: "2027-01-01T00:00:00Z" },
    { execution_protocol: 1, approval_grant_used_at: "2027-01-01T00:00:00Z" },
  ])("gives no second yes once the run is over: %j", async (used) => {
    const s = server({ ...APPROVED, ...used });
    expect(await s.wait()).toMatchObject({ approved: false, already_used: true, denied: false });
    expect(s.patch).not.toHaveBeenCalled();
  });

  it("says that an approval nobody picked up ran out", async () => {
    const out = await server({ ...APPROVED, status: "unknown", outcome_status: "lost_confirmation" }).wait();
    expect(out).toMatchObject({ approved: false, expired: true, denied: false, denial_reason: null });
    expect("already_used" in out).toBe(false);
    expect(out.next).toMatch(/call dashclaw_guard again/);
  });

  it("does not repeat a claim that the connection may not make", async () => {
    const s = server({ ...APPROVED }, { onClaim: () => ({ error: "insufficient scope", _status: 403 }) });
    expect((await s.wait()).next).toMatch(/write access/);
    expect(s.patch).toHaveBeenCalledTimes(1);
  });

  it("keeps its yes when the claim was stored and the reply was lost", async () => {
    const s = server({ ...APPROVED }, { onClaim: (store) => { store(); return { error: "socket hang up", _status: 0 }; } });
    expect((await s.wait()).approved).toBe(true);
    expect((await s.wait())).toMatchObject({ approved: false, already_used: true });
  });

  it("tries again after a server error, and says nothing is confirmed when it stays down", async () => {
    let failures = 1;
    const once = server({ ...APPROVED }, { onClaim: (store) => (failures-- > 0 ? { error: "x", _status: 500 } : store()) });
    expect((await once.wait()).approved).toBe(true);

    const down = server({ ...APPROVED }, { onClaim: () => ({ error: "x", _status: 500 }) });
    const out = await down.wait();
    expect(out).toMatchObject({ approved: false, status_confirmed: false, denied: false });
    expect(out.error).toMatch(/Do not act yet/);
    expect("already_used" in out).toBe(false);
    expect(down.row.execution_claimed_at).toBeNull();
  });

  it("refuses a caller that did not ask for the approval", async () => {
    const s = server({ ...APPROVED }, { onClaim: () => ({ _status: 409, code: "APPROVAL_CLAIM_REFUSED", claim_reason: "other_principal" }) });
    const out = await s.wait();
    expect(out.approved).toBe(false);
    expect(out.next).toMatch(/connection that asked/);
  });

  it("leaves the run to a call that claims its own, and reads an older server as before", async () => {
    const own = server({ ...APPROVED, execution_protocol: 1 }, { announce: false });
    const out = await own.wait();
    expect(out.approved).toBe(true);
    expect(out.next).toMatch(/Repeat the exact call/);
    const older = server({ ...APPROVED }, { announce: false });
    expect((await older.wait()).approved).toBe(true);
    expect(own.patch).not.toHaveBeenCalled();
    expect(older.patch).not.toHaveBeenCalled();
    Object.assign(older.row, { status: "completed", outcome_status: "completed" });
    expect((await older.wait()).next).toMatch(/declared_goal that says it is a repeat/);
  });

  it("does not use the approval for a call that was cancelled", async () => {
    const s = server({ ...APPROVED, status: "pending_approval", approved_by: null });
    const abort = new AbortController();
    const waiting = s.wait({ signal: abort.signal });
    await new Promise((r) => setTimeout(r, 20));
    abort.abort();
    Object.assign(s.row, { status: "running", approved_by: "usr_1" });
    await waiting;
    expect(s.patch).not.toHaveBeenCalled();
    expect((await s.wait()).approved).toBe(true);
  });
});
