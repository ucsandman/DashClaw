import io
import json
import threading
import time
import unittest
from unittest.mock import patch

from dashclaw.client import ApprovalPendingError, DashClaw, DashClawError, ExecutionClaimError


class AuditClient(DashClaw):
    def __init__(self, responses=None):
        super().__init__('https://example.test', 'test-key', 'agent-1')
        self.responses = responses or {}
        self.calls = []

    def _request(self, path, method='GET', body=None, params=None, json_payload=None, **kwargs):
        payload = kwargs.get('json', json_payload if json_payload is not None else body)
        effective_path = path
        if params:
            query = '&'.join(f'{key}={str(value).lower() if isinstance(value, bool) else value}' for key, value in params.items())
            effective_path = f'{path}?{query}'
        self.calls.append((effective_path, method, payload))
        response = self.responses.get((method, effective_path), {'ok': True})
        if callable(response):
            return response(payload)
        if isinstance(response, Exception):
            raise response
        return response


class TestDurableApprovals(unittest.TestCase):
    action_id = 'act_durable'
    deadline = '2030-01-02T00:00:00Z'
    act = {'kind': 'file', 'file': {'path': 'job-output.txt'}}
    context = {'action_type': 'file_edit', 'declared_goal': 'Write reviewed output', 'target': 'job-output.txt'}
    approval = {
        'action_id': action_id, 'approval_mode': 'durable', 'approval_expires_at': deadline,
    }

    def test_restart_after_default_wait_window(self):
        first_worker = AuditClient({
            ('POST', '/api/guard?record=true'): {
                'decision': 'require_approval', 'recorded': True, **self.approval,
            },
        })
        ran = []
        callback = lambda: ran.append('ran') or 'done'
        with patch('dashclaw.client.time.time', return_value=1893456000), self.assertRaises(ApprovalPendingError) as pending:
            first_worker.run_governed(self.act, {
                **self.context, 'approval_window_seconds': 86400, 'idempotency_key': 'job-42-request-1',
            }, callback)
        self.assertEqual(pending.exception.action_id, self.action_id)
        self.assertEqual(pending.exception.approval_expires_at, self.deadline)
        self.assertEqual(len(first_worker.calls), 1)
        guard_payload = first_worker.calls[0][2]
        self.assertEqual(guard_payload['approval_wait_seconds'], 300)
        self.assertEqual(guard_payload['approval_window_seconds'], 86400)
        self.assertEqual(guard_payload['idempotency_key'], 'job-42-request-1')
        self.assertEqual(ran, [])

        action = {**self.approval, 'status': 'pending_approval'}
        second_worker = AuditClient({
            ('GET', '/api/actions/act_durable'): {'action': action},
            ('PATCH', '/api/actions/act_durable'): lambda body: {
                'claimed': True, 'attempt_id': body['attempt_id'], **self.approval,
            },
        })
        with self.assertRaises(ApprovalPendingError):
            second_worker.resume_governed(self.action_id, self.act, self.context, callback)
        self.assertEqual(len(second_worker.calls), 1)
        self.assertEqual(ran, [])
        action.update(status='running', approved_by='operator')
        with patch('dashclaw.client.time.time', return_value=1893459600):
            self.assertEqual(second_worker.resume_governed(self.action_id, self.act, self.context, callback), 'done')
        claim = second_worker.calls[2][2]
        self.assertEqual(claim['guard_context'], {**self.context, 'client_capabilities': ['execution_claims']})
        self.assertEqual(claim['act'], self.act)
        self.assertEqual(ran, ['ran'])
        self.assertEqual(second_worker.calls[3], ('/api/actions/act_durable/outcome', 'POST', {'status': 'completed'}))

    def test_fails_closed_on_changed_intent_policy_and_legacy_claim(self):
        for scenario in ('changed intent', 'changed policy', 'legacy claim'):
            with self.subTest(scenario=scenario):
                current = {**self.context}
                if scenario == 'changed intent':
                    current['target'] = 'changed-output.txt'
                claim_response = DashClawError(scenario, status=422)
                if scenario == 'legacy claim':
                    claim_response = lambda body: {
                        'claimed': True, 'attempt_id': body['attempt_id'], 'action_id': self.action_id,
                    }
                worker = AuditClient({
                    ('GET', '/api/actions/act_durable'): {'action': {
                        **self.approval, 'status': 'running', 'approved_by': 'operator',
                    }},
                    ('PATCH', '/api/actions/act_durable'): claim_response,
                })
                ran = []
                with self.assertRaises(ExecutionClaimError):
                    worker.resume_governed(self.action_id, self.act, current, lambda: ran.append('ran'))
                self.assertEqual(len(worker.calls), 2)
                self.assertEqual(worker.calls[1][2]['guard_context']['target'], current['target'])
                self.assertEqual(ran, [])

    def test_rejects_evidence_that_redaction_would_make_ambiguous(self):
        worker = AuditClient()
        act = {'kind': 'http', 'request': {'url': 'https://example.test', 'headers': {'Cookie': 'fixture'}}}
        submit = {**self.context, 'approval_window_seconds': 86400}
        callback = lambda: self.fail('redacted callback ran')
        with self.assertRaisesRegex(ValueError, 'without credentials'):
            worker.run_governed(act, submit, callback)
        with self.assertRaisesRegex(ValueError, 'without credentials'):
            worker.resume_governed(self.action_id, act, self.context, callback)
        self.assertEqual(worker.calls, [])


class TestAuditRunGoverned(unittest.TestCase):
    def test_sends_same_signed_http_intent_at_guard_and_claim(self):
        client = DashClaw('https://dashclaw.test', 'test-key', 'agent-1', auth_token='fixture-agent-jwt')
        act = {'kind': 'http', 'request': {'method': 'POST', 'url': 'https://api.example.test/report'}}
        stages = []

        def respond(request, **kwargs):
            self.assertEqual(request.get_header('Authorization'), 'Bearer fixture-agent-jwt')
            self.assertEqual(request.get_header('X-api-key'), 'test-key')
            body = json.loads(request.data)
            if request.full_url.endswith('/api/guard?record=true'):
                stages.append('guard')
                self.assertEqual(body['act'], act)
                response = {'decision': 'allow', 'action_id': 'act_http_1', 'recorded': True, 'strict_execution_claim': True}
            elif request.method == 'PATCH':
                stages.append('claim')
                self.assertEqual(body['act'], act)
                response = {'claimed': True, 'action_id': 'act_http_1', 'attempt_id': body['attempt_id'], 'strict_execution_claim': True}
            else:
                stages.append('outcome')
                self.assertEqual(body['status'], 'completed')
                response = {'ok': True}
            return io.BytesIO(json.dumps(response).encode())

        with patch('dashclaw.client.urllib.request.urlopen', side_effect=respond):
            client.run_governed(act, {'action_type': 'api', 'declared_goal': 'Publish report'}, lambda: stages.append('effect'))
        self.assertEqual(stages, ['guard', 'claim', 'effect', 'outcome'])

    def test_completion_report_loss_is_not_recorded_as_callback_failure(self):
        outcome_calls = []

        def outcome_response(payload):
            outcome_calls.append(payload)
            if payload['status'] == 'completed':
                raise RuntimeError('completion response lost')
            return {'ok': True}

        client = AuditClient({
            ('POST', '/api/guard?record=true'): {
                'decision': 'allow', 'recorded': True, 'action_id': 'act_1'
            },
            ('PATCH', '/api/actions/act_1'): lambda body: {
                'claimed': True, 'action_id': 'act_1', 'attempt_id': body['attempt_id']
            },
            ('POST', '/api/actions/act_1/outcome'): outcome_response,
        })
        callback_calls = []

        with self.assertRaises(Exception) as ctx:
            client.run_governed(
                {'kind': 'shell', 'command': 'deploy-safe-fixture'},
                {'action_type': 'deploy', 'declared_goal': 'deploy fixture'},
                lambda: callback_calls.append('ran') or 'done',
            )

        self.assertEqual(callback_calls, ['ran'])
        self.assertEqual(outcome_calls, [{'status': 'completed'}])
        self.assertEqual(ctx.exception.__class__.__name__, 'OutcomeConfirmationError')
        self.assertEqual(ctx.exception.action_id, 'act_1')

    def test_claims_exact_scrubbed_act_before_callback(self):
        client = AuditClient({
            ('POST', '/api/guard?record=true'): {
                'decision': 'allow', 'recorded': True, 'action_id': 'act_1'
            },
            ('PATCH', '/api/actions/act_1'): lambda body: {
                'claimed': True, 'action_id': 'act_1', 'attempt_id': body['attempt_id']
            },
        })
        callback_calls = []

        client.run_governed(
            {'kind': 'shell', 'command': 'echo token=oc_live_fixture'},
            {
                'action_type': 'other',
                'declared_goal': 'run fixture',
                'client_capabilities': ['custom'],
            },
            lambda: callback_calls.append('ran'),
        )

        guard_payload = next(body for path, _, body in client.calls if path == '/api/guard?record=true')
        claim_payload = next(body for path, _, body in client.calls if path == '/api/actions/act_1')
        self.assertEqual(guard_payload['client_capabilities'], ['custom', 'execution_claims'])
        self.assertEqual(claim_payload['act']['command'], 'echo token=[REDACTED]')
        self.assertEqual(claim_payload['agent_id'], 'agent-1')
        self.assertTrue(claim_payload['claim_execution'])
        self.assertEqual(callback_calls, ['ran'])

    def test_mismatched_claim_confirmation_does_not_execute(self):
        client = AuditClient({
            ('POST', '/api/guard?record=true'): {
                'decision': 'allow', 'recorded': True, 'action_id': 'act_1'
            },
            ('PATCH', '/api/actions/act_1'): {
                'claimed': True, 'action_id': 'act_OTHER', 'attempt_id': 'wrong'
            },
        })
        callback_calls = []

        with self.assertRaises(Exception) as ctx:
            client.run_governed(
                {'kind': 'shell', 'command': 'echo safe'},
                {'action_type': 'other', 'declared_goal': 'run fixture'},
                lambda: callback_calls.append('ran'),
            )

        self.assertEqual(ctx.exception.__class__.__name__, 'ExecutionClaimError')
        self.assertEqual(ctx.exception.action_id, 'act_1')
        self.assertEqual(callback_calls, [])

    def test_lost_claim_response_is_not_retried_or_executed(self):
        client = AuditClient({
            ('POST', '/api/guard?record=true'): {
                'decision': 'allow', 'recorded': True, 'action_id': 'act_1'
            },
            ('PATCH', '/api/actions/act_1'): DashClawError('not found', status=404),
        })
        callback_calls = []

        with self.assertRaises(Exception) as ctx:
            client.run_governed(
                {'kind': 'shell', 'command': 'echo safe'},
                {'action_type': 'other', 'declared_goal': 'run fixture'},
                lambda: callback_calls.append('ran'),
            )

        claim_calls = [call for call in client.calls if call[0] == '/api/actions/act_1']
        self.assertEqual(len(claim_calls), 1)
        self.assertEqual(callback_calls, [])
        self.assertEqual(ctx.exception.__class__.__name__, 'ExecutionClaimError')
        self.assertEqual(ctx.exception.action_id, 'act_1')
        self.assertIn('upgrade DashClaw', str(ctx.exception))


class ConcurrentWaitClient(DashClaw):
    def __init__(self):
        super().__init__('https://example.test', 'test-key', 'agent-1')
        self.sse_started = threading.Event()
        self.release_sse = threading.Event()
        self.get_action_calls = 0

    def _connect_sse(self, action_id, timeout):
        self.sse_started.set()
        self.release_sse.wait(0.3)
        return None

    def get_action(self, action_id):
        self.get_action_calls += 1
        return {'action': {'action_id': action_id, 'status': 'running', 'approved_by': 'operator-1'}}


class TestConcurrentApprovalReconciliation(unittest.TestCase):
    def test_authoritative_poll_resolves_while_sse_is_still_open(self):
        client = ConcurrentWaitClient()
        started = time.monotonic()
        try:
            result = client.wait_for_approval('act_1', timeout=2, interval=0.01)
        finally:
            client.release_sse.set()

        self.assertTrue(client.sse_started.is_set())
        self.assertLess(time.monotonic() - started, 0.2)
        self.assertEqual(result['action']['approved_by'], 'operator-1')
        self.assertGreaterEqual(client.get_action_calls, 1)


if __name__ == '__main__':
    unittest.main()
