import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DashClaw, GuardBlockedError, ApprovalDeniedError, ExecutionClaimError, scrubAct } from '../../sdk/dashclaw.js';

/**
 * Evidence-first guard (v4.63.0): runGoverned / guardedFetch / scrubAct.
 * See docs/superpowers/specs/2026-07-05-evidence-first-guard.md §5.
 */

describe('scrubAct', () => {
  it('strips Authorization/Cookie/x-api-key headers from an http act', () => {
    const act = {
      kind: 'http',
      request: {
        method: 'POST',
        url: 'https://x.test',
        headers: {
          Authorization: 'Bearer abc123',
          Cookie: 'session=1',
          'x-api-key': 'k_live_1',
          'Content-Type': 'application/json',
        },
      },
    };
    const out = scrubAct(act);
    expect(out.request.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('masks oc_live_/sk-/ghp_/Bearer tokens and password=/token=/secret= substrings in command', () => {
    const act = {
      kind: 'shell',
      command: 'curl -H "Authorization: Bearer sk-abcdefghij1234" -d "password=hunter2&token=oc_live_zzz111&secret=ghp_abcdefghijklmnopqrst123" https://x',
    };
    const out = scrubAct(act);
    expect(out.command).not.toContain('sk-abcdefghij1234');
    expect(out.command).not.toContain('hunter2');
    expect(out.command).not.toContain('oc_live_zzz111');
    expect(out.command).not.toContain('ghp_abcdefghijklmnopqrst123');
    expect(out.command).toContain('Bearer [REDACTED]');
    expect(out.command).toContain('password=[REDACTED]');
    expect(out.command).toContain('token=[REDACTED]');
    expect(out.command).toContain('secret=[REDACTED]');
  });

  it('masks sql statement and file content_excerpt', () => {
    expect(scrubAct({ kind: 'sql', statement: "UPDATE users SET token='sk-verysecretvalue1'" }).statement)
      .not.toContain('sk-verysecretvalue1');
    expect(scrubAct({ kind: 'file', file: { path: '.env', content_excerpt: 'API_KEY=sk-verysecretvalue1' } }).file.content_excerpt)
      .not.toContain('sk-verysecretvalue1');
  });

  it('masks body_excerpt on an http act', () => {
    const out = scrubAct({ kind: 'http', request: { method: 'POST', url: 'https://x', body_excerpt: 'token=oc_live_abc123' } });
    expect(out.request.body_excerpt).not.toContain('oc_live_abc123');
  });

  it('is a pure function — does not mutate the input', () => {
    const act = { kind: 'shell', command: 'sk-aaaaaaaaaa' };
    const out = scrubAct(act);
    expect(act.command).toBe('sk-aaaaaaaaaa');
    expect(out.command).toBe('[REDACTED]');
  });

  it('passes through non-object / null / undefined unchanged', () => {
    expect(scrubAct(null)).toBeNull();
    expect(scrubAct(undefined)).toBeUndefined();
    expect(scrubAct('rm -rf /')).toBe('rm -rf /');
  });

  it('leaves benign text untouched', () => {
    const out = scrubAct({ kind: 'shell', command: 'ls -la /tmp' });
    expect(out.command).toBe('ls -la /tmp');
  });
});

describe('durable governed approvals', () => {
  const actionId = 'act_durable';
  const approvalExpiresAt = '2030-01-02T00:00:00.000Z';
  const act = { kind: 'file', file: { path: 'job-output.txt' } };
  const context = { action_type: 'file_edit', declared_goal: 'Write reviewed output', target: 'job-output.txt' };
  const decision = {
    decision: 'require_approval', recorded: true, action_id: actionId,
    approval_mode: 'durable', approval_expires_at: approvalExpiresAt,
  };
  const makeClient = () => new DashClaw({ baseUrl: 'http://localhost:3000', apiKey: 'k', agentId: 'agent-1' });

  afterEach(() => vi.useRealTimers());

  it('parks for a human, then resumes from the ID in a new worker after the default wait window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'));
    const firstWorker = makeClient();
    const guard = vi.spyOn(firstWorker, '_post').mockResolvedValue(decision);
    const wait = vi.spyOn(firstWorker, 'waitForApproval');
    const fn = vi.fn().mockResolvedValue('done');
    const request = { ...context, idempotency_key: 'job-42-request-1', approval_window_seconds: 86400 };
    await expect(firstWorker.runGoverned(act, request, fn)).rejects.toMatchObject({ actionId, approvalExpiresAt });
    expect(guard).toHaveBeenCalledWith('/api/guard', expect.objectContaining({
      approval_wait_seconds: 300, approval_window_seconds: 86400, idempotency_key: 'job-42-request-1', act,
    }), { record: true });
    expect(wait).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();

    const secondWorker = makeClient();
    const action = { action_id: actionId, status: 'pending_approval', approval_mode: 'durable', approval_expires_at: approvalExpiresAt };
    vi.spyOn(secondWorker, 'getAction')
      .mockResolvedValueOnce({ action })
      .mockResolvedValueOnce({ action: { ...action, status: 'running', approved_by: 'operator' } });
    vi.spyOn(secondWorker, '_patch').mockImplementation(async (_path, body) => ({
      claimed: true, action_id: actionId, attempt_id: body.attempt_id, approval_mode: 'durable',
    }));
    const outcome = vi.spyOn(secondWorker, 'reportActionOutcome').mockResolvedValue({});
    await expect(secondWorker.resumeGoverned(actionId, act, context, fn)).rejects.toMatchObject({ actionId, approvalExpiresAt });
    expect(secondWorker._patch).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2030-01-01T01:00:00.000Z'));
    await expect(secondWorker.resumeGoverned(actionId, act, context, fn)).resolves.toBe('done');
    expect(secondWorker._patch).toHaveBeenCalledWith(`/api/actions/${actionId}`, expect.objectContaining({
      claim_execution: true, agent_id: 'agent-1', act,
      guard_context: { ...context, client_capabilities: ['execution_claims'] },
    }));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(outcome).toHaveBeenCalledWith(actionId, { status: 'completed' });
  });

  it.each(['changed intent', 'changed policy', 'legacy claim confirmation'])('does not run on %s', async (scenario) => {
    const claw = makeClient();
    vi.spyOn(claw, 'getAction').mockResolvedValue({ action: {
      action_id: actionId, status: 'running', approved_by: 'operator', approval_mode: 'durable',
    } });
    const patch = vi.spyOn(claw, '_patch');
    if (scenario === 'legacy claim confirmation') {
      patch.mockImplementation(async (_path, body) => ({ claimed: true, action_id: actionId, attempt_id: body.attempt_id }));
    } else {
      patch.mockRejectedValue(Object.assign(new Error(scenario), { status: 422 }));
    }
    const fn = vi.fn();
    const current = scenario === 'changed intent' ? { ...context, target: 'changed-output.txt' } : context;
    await expect(claw.resumeGoverned(actionId, act, current, fn)).rejects.toBeInstanceOf(ExecutionClaimError);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch.mock.calls[0][1].guard_context.target).toBe(current.target);
    expect(fn).not.toHaveBeenCalled();
  });

  it('fails closed when an older server does not confirm the durable deadline', async () => {
    const claw = makeClient();
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'require_approval', recorded: true, action_id: actionId });
    const fn = vi.fn();
    await expect(claw.runGoverned(act, { ...context, approval_window_seconds: 86400 }, fn)).rejects.toThrow('did not confirm the durable approval deadline');
    expect(fn).not.toHaveBeenCalled();
  });

  it('rejects evidence that redaction would make ambiguous before any durable request', async () => {
    const claw = makeClient();
    const request = vi.spyOn(claw, '_request');
    const fn = vi.fn();
    const credentialedAct = {
      kind: 'http', request: { url: 'https://example.test', headers: { Cookie: 'fixture' } },
    };
    const submit = { ...context, approval_window_seconds: 86400 };
    await expect(claw.runGoverned(credentialedAct, submit, fn)).rejects.toThrow('without credentials');
    await expect(claw.resumeGoverned(actionId, credentialedAct, context, fn)).rejects.toThrow('without credentials');
    await expect(claw.guardedFetch('https://example.test', {}, submit)).rejects.toThrow('complete act evidence');
    expect(request).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('runGoverned', () => {
  let claw;

  beforeEach(() => {
    claw = new DashClaw({ baseUrl: 'http://localhost:3000', apiKey: 'k', agentId: 'agent-1' });
    vi.spyOn(claw, 'claimExecution').mockImplementation(async (actionId) => ({
      claimed: true,
      action_id: actionId,
      attempt_id: 'test-attempt',
    }));
  });

  it('guard(allow, recorded) -> fn() -> reportActionOutcome(completed), with ONE call (no createAction)', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: true, action_id: 'act_1' });
    const createSpy = vi.spyOn(claw, 'createAction');
    const outcomeSpy = vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('done');

    const result = await claw.runGoverned(
      { kind: 'shell', command: 'ls' },
      { action_type: 'other', declared_goal: 'g' },
      fn,
    );

    expect(result).toBe('done');
    expect(claw.guard).toHaveBeenCalledWith(
      {
        action_type: 'other',
        declared_goal: 'g',
        act: { kind: 'shell', command: 'ls' },
        client_capabilities: ['execution_claims'],
      },
      { record: true },
    );
    expect(createSpy).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
    expect(outcomeSpy).toHaveBeenCalledWith('act_1', { status: 'completed' });
  });

  it('falls back to createAction when the guard response did not record (older server, or recording failed)', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: false, recorded_error: 'boom' });
    const createSpy = vi.spyOn(claw, 'createAction').mockResolvedValue({ action: { status: 'running' }, action_id: 'act_fallback' });
    const outcomeSpy = vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('done');

    const result = await claw.runGoverned(
      { kind: 'shell', command: 'ls' },
      { action_type: 'other', declared_goal: 'g' },
      fn,
    );

    expect(result).toBe('done');
    expect(createSpy).toHaveBeenCalledWith({
      action_type: 'other',
      declared_goal: 'g',
      act: { kind: 'shell', command: 'ls' },
      client_capabilities: ['execution_claims'],
    });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(outcomeSpy).toHaveBeenCalledWith('act_fallback', { status: 'completed' });
  });

  it('falls back to createAction when the guard response is recorded but has no action_id (defensive)', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: true });
    const createSpy = vi.spyOn(claw, 'createAction').mockResolvedValue({ action: { status: 'running' }, action_id: 'act_fallback2' });
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('done');

    await claw.runGoverned({ kind: 'shell', command: 'ls' }, { action_type: 'other', declared_goal: 'g' }, fn);

    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('throws GuardBlockedError on block and never calls createAction or fn', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'block', reason: 'Blocked by policy' });
    const createSpy = vi.spyOn(claw, 'createAction');
    const fn = vi.fn();

    await expect(
      claw.runGoverned({ kind: 'shell', command: 'rm -rf /' }, { action_type: 'security', declared_goal: 'g' }, fn)
    ).rejects.toBeInstanceOf(GuardBlockedError);

    expect(createSpy).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
  });

  it('waits for approval by default when the guard decision is require_approval', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'require_approval', recorded: true, action_id: 'act_2' });
    const createSpy = vi.spyOn(claw, 'createAction');
    const waitSpy = vi.spyOn(claw, 'waitForApproval').mockResolvedValue({});
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('ok');

    await claw.runGoverned({ kind: 'shell', command: 'rm x' }, { action_type: 'cleanup', declared_goal: 'g' }, fn);

    expect(createSpy).not.toHaveBeenCalled();
    expect(waitSpy).toHaveBeenCalledWith('act_2');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('wait: false on a pending approval throws ApprovalPendingError and NEVER runs fn (no silent approval bypass)', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'require_approval', recorded: true, action_id: 'act_3' });
    const createSpy = vi.spyOn(claw, 'createAction');
    const waitSpy = vi.spyOn(claw, 'waitForApproval').mockResolvedValue({});
    const outcomeSpy = vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('ok');

    await expect(
      claw.runGoverned(
        { kind: 'shell', command: 'rm x' },
        { action_type: 'cleanup', declared_goal: 'g', wait: false },
        fn,
      )
    ).rejects.toMatchObject({ name: 'ApprovalPendingError', actionId: 'act_3' });

    expect(createSpy).not.toHaveBeenCalled();
    expect(waitSpy).not.toHaveBeenCalled();
    expect(fn).not.toHaveBeenCalled();
    expect(outcomeSpy).not.toHaveBeenCalled();
    expect(claw.guard.mock.calls[0][0]).not.toHaveProperty('wait');
  });

  it('wait: false with an allow decision runs fn normally (no approval involved)', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: true, action_id: 'act_3b' });
    const waitSpy = vi.spyOn(claw, 'waitForApproval').mockResolvedValue({});
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockResolvedValue('ok');

    const result = await claw.runGoverned(
      { kind: 'shell', command: 'ls' },
      { action_type: 'cleanup', declared_goal: 'g', wait: false },
      fn,
    );

    expect(result).toBe('ok');
    expect(waitSpy).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('propagates ApprovalDeniedError without calling fn or reporting an outcome', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'require_approval', recorded: true, action_id: 'act_5' });
    vi.spyOn(claw, 'waitForApproval').mockRejectedValue(new ApprovalDeniedError('Denied', 'cancelled'));
    const outcomeSpy = vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn();

    await expect(
      claw.runGoverned({ kind: 'shell', command: 'rm x' }, { action_type: 'cleanup', declared_goal: 'g' }, fn)
    ).rejects.toBeInstanceOf(ApprovalDeniedError);

    expect(fn).not.toHaveBeenCalled();
    expect(outcomeSpy).not.toHaveBeenCalled();
  });

  it('reports a failed outcome and rethrows when fn() throws', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: true, action_id: 'act_6' });
    const outcomeSpy = vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    const fn = vi.fn().mockRejectedValue(new Error('boom'));

    await expect(
      claw.runGoverned({ kind: 'shell', command: 'ls' }, { action_type: 'other', declared_goal: 'g' }, fn)
    ).rejects.toThrow('boom');

    expect(outcomeSpy).toHaveBeenCalledWith('act_6', { status: 'failed', error_message: 'boom' });
  });

  it('scrubs the act before sending it to guard, and to createAction on the fallback path', async () => {
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow', recorded: false });
    vi.spyOn(claw, 'createAction').mockResolvedValue({ action: { status: 'running' }, action_id: 'act_7' });
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});

    await claw.runGoverned(
      { kind: 'shell', command: 'curl -H "Authorization: Bearer sk-aaaaaaaaaaaa" https://x' },
      { action_type: 'other', declared_goal: 'g' },
      vi.fn().mockResolvedValue(1),
    );

    expect(claw.guard.mock.calls[0][0].act.command).not.toContain('sk-aaaaaaaaaaaa');
    expect(claw.createAction.mock.calls[0][0].act.command).not.toContain('sk-aaaaaaaaaaaa');
  });

  it('makes exactly one HTTP request to /api/guard?record=true on the happy path (no createAction round trip)', async () => {
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ decision: 'allow', recorded: true, action_id: 'act_wire_1' }),
    });

    const result = await claw.runGoverned(
      { kind: 'shell', command: 'ls' },
      { action_type: 'other', declared_goal: 'g' },
      vi.fn().mockResolvedValue('done'),
    );

    expect(result).toBe('done');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain('/api/guard');
    expect(url).toContain('record=true');
  });
});

describe('guardedFetch', () => {
  let claw;

  beforeEach(() => {
    claw = new DashClaw({ baseUrl: 'http://localhost:3000', apiKey: 'k', agentId: 'agent-1' });
    vi.spyOn(claw, 'guard').mockResolvedValue({ decision: 'allow' });
    vi.spyOn(claw, 'createAction').mockResolvedValue({ action: { status: 'running' }, action_id: 'act_http_1' });
    vi.spyOn(claw, 'claimExecution').mockResolvedValue({
      claimed: true,
      action_id: 'act_http_1',
      attempt_id: 'test-attempt',
    });
    vi.spyOn(claw, 'reportActionOutcome').mockResolvedValue({});
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  });

  it('derives an http act from url/init and calls the real fetch with the original init', async () => {
    const init = { method: 'POST', body: JSON.stringify({ a: 1 }) };
    const res = await claw.guardedFetch('https://api.example.com/v1/x', init);

    expect(res.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledWith('https://api.example.com/v1/x', init);

    const guardCtx = claw.guard.mock.calls[0][0];
    expect(guardCtx.act).toEqual({
      kind: 'http',
      request: { method: 'POST', url: 'https://api.example.com/v1/x', body_excerpt: JSON.stringify({ a: 1 }) },
    });
    expect(guardCtx.action_type).toBe('api');
  });

  it('defaults method to GET and omits body_excerpt when init is omitted', async () => {
    await claw.guardedFetch('https://api.example.com/v1/y');

    const guardCtx = claw.guard.mock.calls[0][0];
    expect(guardCtx.act.request.method).toBe('GET');
    expect(guardCtx.act.request).not.toHaveProperty('body_excerpt');
  });

  it('lets params override the default action_type/declared_goal', async () => {
    await claw.guardedFetch('https://api.example.com/v1/z', {}, { action_type: 'deploy', declared_goal: 'custom goal' });

    const guardCtx = claw.guard.mock.calls[0][0];
    expect(guardCtx.action_type).toBe('deploy');
    expect(guardCtx.declared_goal).toBe('custom goal');
  });

  it.each(['guard', 'claim'])('sends the authenticated scoped HTTP intent and rejects redirects when %s is strict', async (strictStage) => {
    const url = 'https://api.example.test/report';
    const signed = new DashClaw({
      baseUrl: 'http://localhost:3000', apiKey: 'test-key', agentId: 'agent-1', authToken: 'fixture-agent-jwt',
    });
    const stages = [];
    global.fetch.mockImplementation(async (requestUrl, init) => {
      if (requestUrl === url) {
        stages.push('effect');
        expect(init.redirect).toBe('error');
        throw new TypeError('redirect refused');
      }
      expect(init.headers).toMatchObject({ 'x-api-key': 'test-key', Authorization: 'Bearer fixture-agent-jwt' });
      const body = JSON.parse(init.body);
      if (requestUrl.includes('/api/guard')) {
        stages.push('guard');
        expect(body.act.request).toMatchObject({ method: 'POST', url });
        return new Response(JSON.stringify({
          decision: 'allow', action_id: 'act_http_1', recorded: true, strict_execution_claim: strictStage === 'guard',
        }));
      }
      if (init.method === 'PATCH') {
        stages.push('claim');
        expect(body.act.request).toMatchObject({ method: 'POST', url });
        return new Response(JSON.stringify({
          claimed: true, action_id: 'act_http_1', attempt_id: body.attempt_id, strict_execution_claim: strictStage === 'claim',
        }));
      }
      stages.push('outcome');
      expect(body.status).toBe('failed');
      return new Response(JSON.stringify({ ok: true }));
    });
    await expect(signed.guardedFetch(url, { method: 'POST', redirect: 'follow' })).rejects.toThrow('redirect refused');
    expect(stages).toEqual(['guard', 'claim', 'effect', 'outcome']);
  });

  it('refuses a strict HTTP effect when its URL or body lacks complete evidence', async () => {
    claw.claimExecution.mockResolvedValue({ strict_execution_claim: true });
    const url = 'https://api.example.test/report';
    await expect(claw.guardedFetch(`${url}?x=${'x'.repeat(2048)}`)).rejects.toThrow('full URL');
    await expect(claw.guardedFetch(url, { method: 'POST', body: 'x'.repeat(4097) })).rejects.toThrow('complete string body');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refuses strict requests with custom headers or transport options that guard did not review', async () => {
    claw.claimExecution.mockResolvedValue({ strict_execution_claim: true });
    const url = 'https://api.example.test/report';
    await expect(claw.guardedFetch(url, { headers: { 'X-HTTP-Method-Override': 'DELETE' } })).rejects.toThrow('custom headers');
    await expect(claw.guardedFetch(url, { dispatcher: {} })).rejects.toThrow('unreviewed fetch options');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('executes the checked strict request when caller options change during guard', async () => {
    const url = new URL('https://api.example.test/report');
    const init = { method: 'POST', body: 'original', headers: new Headers(), redirect: 'follow' };
    claw.guard.mockImplementation(async () => {
      url.pathname = '/other-resource';
      init.method = 'DELETE';
      init.body = 'changed';
      init.headers.set('X-HTTP-Method-Override', 'DELETE');
      return { decision: 'allow', action_id: 'act_http_1', recorded: true, strict_execution_claim: true };
    });
    await claw.guardedFetch(url, init);
    expect(global.fetch).toHaveBeenCalledWith('https://api.example.test/report', {
      method: 'POST', body: 'original', signal: undefined, redirect: 'error', credentials: 'omit',
    });
  });

  it('throws GuardBlockedError and never calls the real fetch when guard blocks', async () => {
    claw.guard.mockResolvedValue({ decision: 'block', reason: 'no' });

    await expect(claw.guardedFetch('https://api.example.com/v1/blocked')).rejects.toBeInstanceOf(GuardBlockedError);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
