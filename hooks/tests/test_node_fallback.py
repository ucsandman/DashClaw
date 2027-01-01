"""The Node guard that runs when a machine has no Python.

run_hook.cjs is started exactly as an agent starts it, with a PATH that holds
node and nothing else. Until 2026-12-29 that machine got exit 0 and one line on
stderr nobody sees, so the person believed they were governed and was not.
"""

import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

_TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _TESTS_DIR)
sys.path.insert(0, os.path.dirname(_TESTS_DIR))
os.environ.setdefault("DASHCLAW_DISABLE_DOTENV", "1")

import dashclaw_pretool as pretool  # noqa: E402
from dashclaw_agent_intel import bash_classifier as classifier  # noqa: E402
from dashclaw_agent_intel.command_parser import WRAPPERS  # noqa: E402
from dashclaw_agent_intel.tool_recognizer import TOOL_CATALOG  # noqa: E402
from dashclaw_agent_intel.written_paths_ledger import written_paths  # noqa: E402
from hook_stub import (  # noqa: E402
    API_KEY, HOOKS_DIR, NODE, StubServer, hook_env, payload, run_node_hook, run_python_hook,
)

FALLBACK = os.path.join(HOOKS_DIR, "dashclaw_agent_intel", "pretool_fallback.cjs")
VECTORS = os.path.join(os.path.dirname(HOOKS_DIR), "__tests__", "fixtures", "act-masking-vectors.json")
PLUGIN_HOOKS = os.path.join(os.path.dirname(HOOKS_DIR), "plugins", "dashclaw", "hooks")
CLAIMS = {"execution_claim_required": True, "claim_protocol": 1}


def verdict(decision, **extra):
    return {"decision": decision, "recorded": True, "action_id": "act_1", **extra}


@unittest.skipUnless(NODE and os.name != "nt", "needs node and a POSIX PATH")
class NodeFallbackTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = temp.name

    def stub(self, routes=None):
        self.server = StubServer(routes)
        self.addCleanup(self.server.close)
        return self.server

    def run_hook(self, data=None, script="dashclaw_pretool.py", hooks_dir=HOOKS_DIR, **env):
        done = run_node_hook(hook_env(self.home, self.server.url, **env),
                             payload() if data is None else data, script, hooks_dir)
        self.out, self.err = done.stdout.decode(), done.stderr.decode()
        # Every test doubles as a check that the key is never shown or stored.
        self.assertNotIn(API_KEY, self.out + self.err)
        for folder, _, files in os.walk(self.home):
            for name in files:
                if not os.path.islink(os.path.join(folder, name)):
                    with open(os.path.join(folder, name), "rb") as handle:
                        self.assertNotIn(API_KEY.encode(), handle.read(), name)
        return done.returncode

    def guard(self, body, status=200, **routes):
        return self.stub({"POST /api/guard": (status, body), **routes})

    # --- what the person is told ---------------------------------------------

    def test_the_person_is_told_once_per_session(self):
        self.guard(verdict("allow"))
        self.assertEqual(self.run_hook(), 0)
        message = json.loads(self.out)["systemMessage"]
        self.assertIn("no Python 3.9 or newer", message)
        self.assertIn("asks your DashClaw server", message)
        self.assertEqual(self.run_hook(payload(tool_use_id="toolu_2")), 0)
        self.assertEqual(self.out, "")
        self.assertEqual(self.run_hook(payload(session_id="session-2")), 0)
        self.assertIn("systemMessage", self.out)

    def test_session_start_tells_them_before_the_first_tool_call(self):
        self.guard(verdict("allow"))
        start = {"hook_event_name": "SessionStart", "session_id": "session-1"}
        self.assertEqual(self.run_hook(start, "enforcement_liveness_probe.py"), 0)
        self.assertIn("systemMessage", self.out)
        self.assertEqual(self.run_hook(start, "dashclaw_scope_sync.py"), 0)
        self.assertEqual(self.out, "")
        self.assertEqual(self.run_hook(), 0)
        self.assertEqual(self.out, "")

    def test_a_blocked_call_keeps_the_notice_for_the_next_one(self):
        self.guard([])
        self.server.routes["POST /api/guard"] = [(200, verdict("block")), (200, verdict("allow"))]
        self.assertEqual(self.run_hook(), 2)
        self.assertEqual(self.out, "")
        self.assertEqual(self.run_hook(payload(tool_use_id="toolu_2")), 0)
        self.assertIn("systemMessage", self.out)

    def test_someone_who_never_set_it_up_sees_nothing(self):
        self.stub()
        self.assertEqual(self.run_hook(DASHCLAW_BASE_URL=None, DASHCLAW_API_KEY=None), 0)
        self.assertEqual((self.out, self.err, self.server.requests), ("", "", []))

    def test_a_half_finished_setup_says_what_is_missing(self):
        self.stub()
        self.assertEqual(self.run_hook(DASHCLAW_API_KEY=None), 0)
        self.assertIn("DASHCLAW_API_KEY is not set", self.err)

    def test_a_missing_fallback_says_nothing_is_checked(self):
        self.stub()
        partial = os.path.join(self.home, "partial")
        os.makedirs(partial)
        shutil.copy(os.path.join(HOOKS_DIR, "run_hook.cjs"), partial)
        self.assertEqual(self.run_hook(hooks_dir=partial), 0)
        self.assertIn("NOT checking anything", json.loads(self.out)["systemMessage"])

    def test_a_python_too_old_for_the_hooks_counts_as_none(self):
        # Below 3.9 the hooks crash on import, which lets every call through.
        self.guard(verdict("block", reasons=["no"]))
        old = os.path.join(self.home, "old")
        os.makedirs(old)
        with open(os.path.join(old, "python3"), "w", encoding="utf-8") as handle:
            handle.write("#!/bin/sh\nexit 1\n")
        os.chmod(os.path.join(old, "python3"), 0o755)
        env = hook_env(self.home, self.server.url, TEST_PATH=old)
        os.symlink(os.path.join(old, "python3"), os.path.join(old, "python"))
        done = run_node_hook(env, payload())
        self.assertEqual(done.returncode, 2, done.stderr.decode())
        self.assertIn(b"Blocked by policy: no", done.stderr)

    # --- verdicts ------------------------------------------------------------

    def test_allow_claims_in_enforce_and_not_in_observe(self):
        self.stub()
        self.server.routes["POST /api/guard"] = (200, verdict("allow"))
        self.assertEqual(self.run_hook(), 0)
        self.assertEqual(self.run_hook(DASHCLAW_HOOK_MODE="observe"), 0)
        enforce, observe = (r["body"] for r in self.server.sent("POST", "/api/guard"))
        self.assertEqual(enforce["client_capabilities"], ["execution_claims"])
        self.assertTrue(enforce["claim_execution"])
        self.assertGreaterEqual(len(enforce["attempt_id"]), 16)
        for key in ("client_capabilities", "claim_execution", "attempt_id"):
            self.assertNotIn(key, observe)
        self.assertEqual((enforce["enforcement_mode"], observe["enforcement_mode"]), ("enforce", "observe"))
        self.assertEqual(self.err, "")

    def test_warn_prints_the_warning_and_runs(self):
        self.guard(verdict("warn", warnings=["careful"], recovery={"suggestion": "look first"}))
        self.assertEqual(self.run_hook(), 0)
        self.assertIn("Warning: careful", self.err)
        self.assertIn("Recovery: look first", self.err)

    def test_block_stops_in_enforce_and_runs_in_observe(self):
        self.guard(verdict("block", reasons=["not today"], matched_policies=["p1"]))
        self.assertEqual(self.run_hook(), 2)
        self.assertIn("Blocked by policy: not today", self.err)
        self.assertEqual(self.run_hook(DASHCLAW_HOOK_MODE="observe"), 0)
        self.assertIn("Would block: not today", self.err)

    def test_the_secret_warning_names_the_kind_and_never_the_secret(self):
        fake = "FIXTURE0not0a0secret"
        self.guard(verdict("allow", secret_scan={"detected": True, "findings": [
            {"category": fake, "preview": fake}, {"category": "token"}]}))
        self.assertEqual(self.run_hook(), 0)
        self.assertIn("this content may hold a secret (token)", self.err)
        self.assertNotIn(fake, self.out + self.err)

    def approval(self, action, claim=None, **env):
        self.guard(verdict("require_approval", **CLAIMS), **{
            "GET /api/actions/act_1": (200, {"action": {"action_id": "act_1", **action}}),
        })
        self.server.routes["PATCH /api/actions/act_1"] = claim or (
            lambda body: (200, {"claimed": True, "action_id": "act_1", "attempt_id": body["attempt_id"]}))
        return self.run_hook(payload("git push --force origin main"),
                             **{"DASHCLAW_APPROVAL_TIMEOUT": "10", **env})

    def test_an_approval_releases_the_call_and_takes_the_claim(self):
        self.assertEqual(self.approval({"status": "running", "approved_by": "wes"}), 0)
        self.assertIn("Approval required", self.err)
        claim = self.server.sent("PATCH", "/api/actions/act_1")[0]["body"]
        self.assertTrue(claim["claim_execution"])
        self.assertEqual(claim["act"]["command"], "git push --force origin main")

    def test_an_approval_claim_acknowledgement_is_bound_to_its_action(self):
        for action_id in (None, "act_other", "act_1"):
            with self.subTest(action_id=action_id):
                def acknowledgement(body):
                    answer = {"claimed": True, "attempt_id": body["attempt_id"]}
                    if action_id is not None:
                        answer["action_id"] = action_id
                    return 200, answer

                code = self.approval({"status": "running", "approved_by": "fixture_operator"}, claim=acknowledgement)
                self.assertEqual(code, 0 if action_id == "act_1" else 2)
                self.assertEqual(len(self.server.sent("PATCH", "/api/actions/act_1")), 1)
                self.assertEqual(self.server.sent("POST", "/api/actions/act_1/cancel"), [])

    def test_a_claim_answer_for_another_action_follows_the_claim_policy_without_an_approval(self):
        for extra in ({}, {"action_id": "act_other"}):
            with self.subTest(extra=extra):
                self.guard(verdict("allow", **CLAIMS), **{
                    "PATCH /api/actions/act_1": lambda body: (
                        200, {"claimed": True, "attempt_id": body["attempt_id"], **extra}),
                    "GET /api/actions/act_1": (200, {"action": {"action_id": "act_1"}}),
                })
                self.assertEqual(self.run_hook(), 0)
                self.assertIn("its execution claim did not succeed", self.err)
                self.assertEqual(self.run_hook(DASHCLAW_EXECUTION_CLAIM_POLICY="block"), 2)

    def test_a_call_on_an_approval_needs_a_confirmed_claim(self):
        for claim in ((422, {"claimed": False}), (500, {"error": "down"})):
            self.assertEqual(self.approval({"status": "running", "approved_by": "wes"}, claim=claim), 2)
            self.assertIn("did not confirm that the approval is still unused", self.err)
            # Left open: the approval on it may still be good for a retry.
            self.assertEqual(self.server.sent("POST", "/api/actions/act_1/cancel"), [])
        for marker in ("builtin:operator_approval", "builtin:plan_grant"):
            self.guard(verdict("allow", claimed=False, matched_policies=["p1", marker], **CLAIMS),
                       **{"GET /api/actions/act_1": (200, {"action": {"action_id": "act_1"}})})
            self.assertEqual(self.run_hook(), 2)

    def test_a_denial_stops_the_call_and_shows_the_note(self):
        code = self.approval({"status": "failed", "reasoning": "x\n[HITL Decision: DENY by wes]\nReason: use a branch\x1b[31m"})
        self.assertEqual(code, 2)
        self.assertIn("Denied by operator: use a branch[31m", self.err)
        self.assertEqual(self.server.sent("PATCH", "/api/actions/act_1"), [])

    def test_no_answer_stops_the_call(self):
        self.assertEqual(self.approval({"status": "pending_approval"}, DASHCLAW_APPROVAL_TIMEOUT="0"), 2)
        self.assertIn("Nobody answered in time", self.err)

    def test_an_expired_approval_stops_the_call(self):
        self.assertEqual(self.approval({"status": "expired"}), 2)

    def test_observe_does_not_wait_for_an_approval(self):
        self.assertEqual(self.approval({"status": "pending_approval"}, DASHCLAW_HOOK_MODE="observe"), 0)
        self.assertIn("Would require approval", self.err)
        self.assertEqual(self.server.sent("GET", "/api/actions/act_1"), [])

    def test_a_verdict_it_does_not_know_goes_to_a_human(self):
        for body in (verdict("allow_sideways"), {"recorded": True, "action_id": "act_1"}):
            self.guard(body)
            self.assertEqual(self.run_hook(DASHCLAW_APPROVAL_TIMEOUT="0"), 2, body)
            self.assertIn("approval required", self.err.lower())

    def test_a_staged_verdict_it_cannot_carry_out_stops_the_call(self):
        self.guard(verdict("allow_contained"))
        self.assertEqual(self.run_hook(), 2)

    def test_a_claim_held_by_another_attempt_stops_the_call(self):
        self.guard(verdict("allow", claimed=False, **CLAIMS), **{
            "GET /api/actions/act_1": (200, {"action": {"execution_claimed_at": "t", "execution_attempt_id": "someone-else"}}),
        })
        self.assertEqual(self.run_hook(), 2)
        self.assertIn("another attempt", self.err)

    def test_a_strict_policy_needs_a_confirmed_claim(self):
        row = {"GET /api/actions/act_1": (200, {"action": {"status": "running"}})}
        refused = (409, {"error": "no", "claimed": False, "strict_execution_claim": True})
        cancelled = "/api/actions/act_1/cancel"
        self.guard(verdict("allow", claimed=False, strict_execution_claim=True, **CLAIMS), **row)
        self.assertEqual(self.run_hook(), 2)
        self.assertIn("confirmed execution claim", self.err)
        # An approval on the call stays good for the retry.
        self.assertEqual([sent["body"]["keep_approved"] for sent in self.server.sent("POST", cancelled)], [True])
        # The refusal of the claim itself can be what says the policy is strict.
        self.guard(verdict("allow", **CLAIMS), **row, **{"PATCH /api/actions/act_1": refused})
        self.assertEqual(self.run_hook(), 2)
        # The same answers without the strict word let an allowed call run.
        self.guard(verdict("allow", claimed=False, **CLAIMS), **row)
        self.assertEqual(self.run_hook(), 0, self.err)
        # Nothing to claim, or a server that says strict and names no protocol.
        self.guard({"decision": "allow", "strict_execution_claim": True, **CLAIMS}, **{"POST /api/actions": (201, {"action_id": "act_2"})})
        self.assertEqual(self.run_hook(), 2)
        self.assertIn("requires a recorded", self.err)
        self.guard(verdict("allow", strict_execution_claim=True))
        self.assertEqual(self.run_hook(), 2)
        self.assertEqual(self.run_hook(DASHCLAW_HOOK_MODE="observe"), 0)

    def test_an_unknown_claim_protocol_stops_the_call(self):
        self.guard(verdict("allow", execution_claim_required=True, claim_protocol=9))
        self.assertEqual(self.run_hook(), 2)

    # --- no verdict is never a yes in enforce mode ------------------------------

    def test_no_verdict_stops_the_call_in_enforce_mode(self):
        cases = {
            "server error": (500, {"error": "boom"}), "bad key": (401, {"error": "no"}),
            "garbled": (200, "<html>hello"), "a list": (200, []), "null": (200, "null"),
            "a refusal": (400, {"error": "Input rejected", "categories": ["role_override"]}),
        }
        for name, answer in cases.items():
            with self.subTest(name):
                self.stub({"POST /api/guard": answer})
                self.assertEqual(self.run_hook(), 2)
                self.assertIn("[DashClaw] Blocked:", self.err)
                self.assertEqual(self.run_hook(DASHCLAW_HOOK_MODE="observe"), 0)
                self.assertIn("[observe]", self.err)

    def test_an_ended_trial_is_named_and_says_what_to_do(self):
        # A stranger came back after a week to "invalid API key" on every command.
        self.stub({"POST /api/guard": (403, {"error": "trial expired", "trial_ends_at": "2026-12-01"})})
        for run in (run_node_hook, run_python_hook):
            done = run(hook_env(self.home, self.server.url), payload())
            self.assertEqual(done.returncode, 2)
            for words in (b"trial expired", self.server.url.encode() + b"/connect"):
                self.assertIn(words, done.stderr)

    def test_an_unreachable_server_stops_the_call_and_is_logged_for_backfill(self):
        self.stub()
        self.server.close()
        self.assertEqual(self.run_hook(), 2)
        self.assertIn("could not be reached", self.err)
        with open(os.path.join(self.home, ".dashclaw", "orphan-actions.jsonl"), encoding="utf-8") as handle:
            record = json.loads(handle.readline())
        self.assertEqual((record["reason"], record["context"]["act"]["command"]), ("guard_unreachable", "ls"))
        self.assertEqual(self.run_hook(DASHCLAW_GUARD_UNAVAILABLE_POLICY="warn"), 0)
        self.assertIn("DASHCLAW_GUARD_UNAVAILABLE_POLICY is warn", self.err)

    def test_the_outage_setting_cannot_turn_a_refusal_into_a_pass(self):
        self.guard({"error": "Input rejected"}, status=400)
        self.assertEqual(self.run_hook(DASHCLAW_GUARD_UNAVAILABLE_POLICY="allow"), 2)

    def test_an_allowed_call_that_cannot_be_recorded_matches_the_python_hook(self):
        for run in (run_node_hook, run_python_hook):
            self.guard({"decision": "allow"})  # no row, and POST /api/actions answers 404
            for mode, code in (("enforce", 2), ("observe", 0)):
                env = hook_env(self.home, self.server.url, DASHCLAW_HOOK_MODE=mode, DASHCLAW_GUARD_UNAVAILABLE_POLICY="allow")
                done = run(env, payload())
                self.assertEqual(done.returncode, code, (run.__name__, mode, done.stderr.decode()))
                self.assertIn(b"recorded" if run is run_node_hook or mode == "observe" else b"no action_id", done.stderr)

    def test_a_payload_it_cannot_read_stops_the_call(self):
        self.stub()
        for raw in ("{not json", "[1]", '"text"'):
            self.assertEqual(self.run_hook(raw), 2, raw)
            self.assertEqual(self.run_hook(raw, DASHCLAW_HOOK_MODE="observe"), 0, raw)

    def test_a_crash_in_the_python_hook_stops_the_call_too(self):
        self.guard(verdict("allow"))
        for raw in ([1], payload(tool="MultiEdit", tool_input={"file_path": "a", "edits": 5}),
                    payload(tool_input={"command": "ls", "workdir": "~\0x"})):
            for mode, code in (("enforce", 2), ("observe", 0)):
                done = run_python_hook(hook_env(self.home, self.server.url, DASHCLAW_HOOK_MODE=mode), raw)
                self.assertEqual(done.returncode, code, done.stderr)

    def test_the_outcome_closes_the_row(self):
        self.guard(verdict("allow"))
        self.server.routes["PATCH /api/actions/act_1"] = (200, {})
        self.run_hook()
        done = payload(hook_event_name="PostToolUse", tool_response={"stdout": "secret output"})
        self.assertEqual(self.run_hook(done, "dashclaw_posttool.py"), 0)
        self.assertEqual(self.run_hook(done, "dashclaw_posttool.py"), 0)
        patches = self.server.sent("PATCH", "/api/actions/act_1")
        self.assertEqual([p["body"]["status"] for p in patches], ["completed"])
        self.assertNotIn("secret output", json.dumps(patches[0]["body"]))

    def test_observe_leaves_the_same_witness_as_the_python_hook(self):
        self.guard(verdict("block"))
        self.server.routes["PATCH /api/actions/act_1"] = (200, {})
        self.run_hook(DASHCLAW_HOOK_MODE="observe")
        self.run_hook(payload(tool_response={}), "dashclaw_posttool.py", DASHCLAW_HOOK_MODE="observe")
        self.assertEqual(self.server.sent("PATCH", "/api/actions/act_1")[0]["body"], {"executed_despite": "block"})

    # --- what is sent ------------------------------------------------------------

    def sent_for(self, data, **env):
        self.guard(verdict("allow"))
        self.run_hook(data, **env)
        guard = self.server.sent("POST", "/api/guard")
        return guard[0]["body"] if guard else None

    def test_a_shell_command_is_sent_scrubbed_with_its_script_and_target(self):
        with open(os.path.join(self.home, "buy.mjs"), "w", encoding="utf-8") as handle:
            handle.write("fetch('https://x.test/buy', {token: 'sk-abcdefghijklmnop'})")
        body = self.sent_for(payload("FOO=1 node ./buy.mjs --now 2>/dev/null > 'app/secrets/x y' # sk-abcdefghijklmnop",
                                     cwd=self.home))
        self.assertEqual(body["action_type"], "build")
        self.assertNotIn("risk_score", body)
        self.assertEqual(body["target"], "app/secrets/x y")
        self.assertNotIn("sk-abc", json.dumps(body["act"]))
        self.assertEqual(body["act"]["script"]["path"], os.path.join(self.home, "buy.mjs"))
        self.assertIn("x.test/buy", body["act"]["script"]["content_excerpt"])

    def test_every_governed_tool_reaches_the_guard_and_reads_do_not(self):
        for tool in ("Agent", "Task", "Workflow", "Skill", "mcp__stripe__charge", "SomethingNew"):
            self.assertIsNotNone(self.sent_for(payload(tool=tool, tool_input={"a": 1})), tool)
        for tool in ("Read", "Grep", "ExitPlanMode"):
            self.assertIsNone(self.sent_for(payload(tool=tool, tool_input={})), tool)

    def test_the_governed_category_setting_is_honoured_and_reported(self):
        narrowed = {"DASHCLAW_GOVERNED_CATEGORIES": "execution"}
        self.assertIsNone(self.sent_for(payload(tool="Write", tool_input={"file_path": "a"}), **narrowed))
        body = self.sent_for(payload(), **narrowed)
        self.assertEqual(body["ungoverned_categories"], ["file_io", "interactive", "mcp", "orchestration"])

    def test_file_tools_and_identity_match_the_python_hook(self):
        paths = ["a.txt", "src/.env", ".env.example", "../up.txt", "/etc/passwd", "/tmp/x", "keys/id_rsa",
                 "my_token.txt", "certs/a.pem", "certs/a.key", "db_credentials.json", "/etc/nginx/nginx.conf",
                 "passwd.bak", "a/../b.txt", "PASSWORD.md"]
        inputs = {
            "Write": lambda p: {"file_path": p, "content": "password=hunter2 é\n"},
            "Edit": lambda p: {"file_path": p, "old_string": "a", "new_string": "b"},
            "MultiEdit": lambda p: {"file_path": p, "edits": [{"new_string": "x"}, {"new_string": "y"}]},
        }
        cases = [{"tool": t, "input": make(p), "data": d} for t, make in inputs.items() for p in paths
                 for d in ({"tool_use_id": "t1", "session_id": "s"},
                           {"tool_use_id": "t2", "agent_id": "u1", "agent_type": "Code Reviewer!"})]
        ours = self.node("""
            const f = require(process.argv[1]);
            const cases = JSON.parse(require('fs').readFileSync(0, 'utf8'));
            const settings = { agentId: 'claude-code', mode: 'observe', workspace: process.argv[2],
              approvalTimeout: 30, subagentIdentity: 'distinct', apiKey: process.argv[3] };
            console.log(JSON.stringify(cases.map((c) =>
              f.buildContext(settings, c.data, c.tool, c.input, f.lookupTool(c.tool), []))));
        """, json.dumps(cases), FALLBACK, os.path.realpath(self.home), API_KEY)
        self.python_key()
        pretool.WORKSPACE = os.path.realpath(self.home)
        pretool.AGENT_ID = "claude-code"
        self.addCleanup(setattr, pretool, "WORKSPACE", os.getcwd())
        for case, node in zip(cases, ours):
            info = pretool.classify_tool(case["tool"], case["input"])
            theirs = pretool._build_guard_context(case["tool"], info,
                                                  pretool._enrich_tool(case["tool"], case["input"], info), case["input"])
            pretool._SESSION_ID = case["data"].get("session_id", "")
            pretool._attach_harness_session(theirs)
            pretool._attach_autoscan_content(theirs, case["tool"], case["input"])
            pretool._attach_subagent_provenance(theirs, case["data"], case["tool"])
            theirs["idempotency_key"] = pretool.derive_idempotency_key({
                "agent_id": theirs["agent_id"], "action_type": theirs["action_type"],
                "tool_use_id": case["data"]["tool_use_id"]})
            theirs["harness"] = "claude-code"
            theirs["enforcement_mode"] = "observe"
            theirs.pop("approval_wait_seconds"), node.pop("approval_wait_seconds")
            for extra in ("binary_detected",):
                theirs["intel"]["file"].pop(extra)
            # The Python hook measures only a Write's content here; `act.file.bytes` is exact in both.
            theirs["intel"]["file"].pop("size_bytes"), node["intel"]["file"].pop("size_bytes")
            self.assertEqual(node["intel"].pop("hook"), {"runtime": "node_fallback"})
            self.assertEqual(node, theirs, case)
        pretool._SESSION_ID = ""

    def python_key(self):
        """Sign with the key the Node hook is given, so both fingerprints can be compared."""
        patched = mock.patch.object(pretool, "API_KEY", API_KEY)
        patched.start()
        self.addCleanup(patched.stop)

    def contexts(self, *calls):
        """The same calls as both hooks send them: [(node, python), ...]."""
        self.python_key()
        workspace = os.path.realpath(self.home)
        ours = self.node("""
            const f = require(process.argv[1]);
            const settings = { agentId: 'a', mode: 'observe', workspace: process.argv[2], approvalTimeout: 30, apiKey: process.argv[3] };
            console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0, 'utf8')).map(([tool, given]) =>
              f.buildContext(settings, { cwd: settings.workspace }, tool, f.normalizeToolCall(tool, given, settings.workspace)[1], f.lookupTool(tool), []))));
        """, json.dumps(calls), FALLBACK, workspace, API_KEY)
        theirs = []
        with mock.patch.object(pretool, "WORKSPACE", workspace), mock.patch.object(pretool, "_HOOK_CWD", workspace):
            for tool, given in calls:
                name, tool_input = pretool.normalize_tool_call(tool, given, workspace)
                info = pretool.classify_tool(name, tool_input)
                theirs.append(pretool._build_guard_context(name, info, pretool._enrich_tool(name, tool_input, info), tool_input))
        return list(zip(ours, theirs))

    def test_a_command_is_masked_and_bound_as_in_python(self):
        with open(VECTORS, encoding="utf-8") as handle:
            vectors = json.load(handle)
        commands = [row["command"] for row in vectors["commands"]]
        commands += [row["text"].replace("{V}", "Zx9" * 8) for row in vectors["secrets"]]
        masked = [row["masked"] for row in vectors["commands"] + vectors["secrets"]]
        for last in ("echo ok", "reboot"):
            with open(os.path.join(self.home, last[:4] + ".sh"), "w", encoding="utf-8") as handle:
                handle.write("#" + "x" * 6200 + "\ntoken=Zx9Zx9Zx9 " + last)
        extra = ["echo " + "a" * 9000 + "; ls", "deploy --token=[REDACTED]", "deploy --token=abc\n\u00e9 \U0001f600",
                 "bash ./echo.sh", "bash ./rebo.sh"]
        found = self.contexts(*[(tool, {"command": c}) for tool in ("Bash", "PowerShell") for c in commands + extra])
        for (node, python), command in zip(found, (commands + extra) * 2):
            self.assertEqual(node["act"], python["act"], command)
            self.assertEqual(node["declared_goal"], python["declared_goal"], command)
        self.assertEqual([node["act"]["command"] for node, _ in found[:len(masked)]], masked)
        self.assertNotIn("Zx9Zx9Zx9", json.dumps([{k: node[k] for k in ("act", "declared_goal")} for node, _ in found]))
        one, two = (node["act"]["script"] for node, _ in found[len(commands) + 3:len(commands) + 5])
        self.assertEqual(one["content_excerpt"], two["content_excerpt"])

    def test_a_quoted_secret_is_masked_whole_as_in_python(self):
        with open(VECTORS, encoding="utf-8") as handle:
            vectors = json.load(handle)
        rows = [(row["text"], row["masked"]) for row in vectors["quoted"]] + [(text, text) for text in vectors["visible"]]
        found = self.contexts(*[("Bash", {"command": text}) for text, _ in rows],
                              *[("Write", {"file_path": "/w/a.sh", "content": text}) for text, _ in rows])
        for (node, python), (text, masked) in zip(found, rows * 2):
            self.assertEqual(node["act"], python["act"], text)
            act = node["act"]
            self.assertEqual(act["command"] if act["kind"] == "shell" else act["file"]["content_excerpt"], masked)

    def test_a_written_file_is_masked_as_in_python(self):
        with open(VECTORS, encoding="utf-8") as handle:
            vectors = json.load(handle)
        texts = {row["text"] for kind in ("files", "data", "commands") for row in vectors["calls"][kind]}
        texts |= {row["text"] for row in vectors["text"]} | set(vectors["backticks"]["visible"]) | set(vectors["settings"]["visible"])
        texts |= {row["text"] for kind in ("masked", "bare", "only") for row in vectors["settings"][kind]}
        paths = ["/w/a.sh", "/w/a.py", "/w/.env", "C:\\w\\.env.local", "/w/a.ini", "/w/a.toml", "/w/a.properties"]
        calls = [("Write", {"file_path": path, "content": text}) for path in paths for text in sorted(texts)]
        calls += [("Bash", {"command": row["text"]}) for row in vectors["calls"]["commands"]]
        folder = os.path.realpath(self.home)
        bodies = {"cmd.ini": 'command=sh -c "npm start"\n', "db.ini": "[db]\npassword= old\n", "a.properties": "run=a; \\\nnpm start\n",
                  "b.toml": "[db]\npassword= 'old'\n", "c.toml": "run = \'\'\'\nnpm start\n\'\'\'\n", "two.ini": 'npm start\nrun=sh "npm start"\n'}
        for name, body in bodies.items():
            with open(os.path.join(folder, name), "w", encoding="utf-8") as handle:
                handle.write(body)
        for name in [*bodies, "missing.ini"]:
            for old, new in (("npm start", "token= reboot"), ("password= old", "password= abc"), ("password= 'old'", "password= 'abc'"), ("", "password= abc")):
                edit = {"old_string": old, "new_string": new}
                path = os.path.join(folder, name)
                calls += [("Edit", {"file_path": path, **edit}), ("MultiEdit", {"file_path": path, "edits": [edit, {"old_string": "x", "new_string": "y"}]})]
        found = self.contexts(*calls)
        for (node, python), call in zip(found, calls):
            with self.subTest(call):
                self.assertEqual(node["act"], python["act"])
        self.assertIn("password= [REDACTED]", [node["act"].get("file", {}).get("content_excerpt") for node, _ in found[-50:]])

    def test_an_outcome_nobody_saw_is_not_called_completed(self):
        cases = [
            ("Bash", {"tool_response": {"stdout": "ok", "interrupted": False}}, "completed", None),
            ("Bash", {"tool_response": {"stdout": "", "interrupted": True}}, "completed", True),
            ("Bash", {"tool_response": {"stdout": "", "backgroundTaskId": "b1"}}, "completed", True),
            ("Bash", {"tool_response": "plain text from Codex"}, "completed", True),
            ("terminal", {"extra": {"result": '{"output": "x", "exit_code": 0}'}}, "completed", None),
            ("terminal", {"extra": {"result": '{"output": "x", "exit_code": 2}'}}, "failed", None),
            ("Write", {"tool_response": "done"}, "completed", None),
            ("Bash", {"hook_event_name": "PostToolUseFailure", "error": "Exit code 1"}, "failed", None),
            ("Bash", {"hook_event_name": "PostToolUseFailure", "error": "x", "is_interrupt": True}, "completed", True),
        ]
        for script in (run_node_hook, run_python_hook):
            for i, (tool, extra, status, unconfirmed) in enumerate(cases):
                with self.subTest(script.__name__, tool=tool, extra=extra):
                    stub = StubServer({"POST /api/guard": (200, verdict("allow")), "PATCH /api/actions/act_1": (200, {})})
                    self.addCleanup(stub.close)
                    env = hook_env(self.home, stub.url)
                    call = {**payload(tool=tool), "tool_use_id": "outcome-%s-%d" % (script.__name__, i)}
                    call["tool_input"] = {"command": "ls"} if tool != "Write" else {"file_path": "a", "content": "b"}
                    script(env, call, "dashclaw_pretool.py")
                    script(env, {**{k: v for k, v in call.items() if k != "tool_response"}, **extra}, "dashclaw_posttool.py")
                    sent = [r["body"] for r in stub.requests if r["method"] == "PATCH" and "status" in r["body"]]
                    self.assertEqual([(b["status"], b.get("unconfirmed")) for b in sent], [(status, unconfirmed)])

    def test_written_files_are_found_as_in_python(self):
        """Random shell lines, because the two readers are the same code twice."""
        chance = random.Random(7)
        names = ["f1", ".env", "d/f3", "'f 4'", '"f5"', "f\\ 6", "$X"]
        parts = ["echo x", "tee ", "tee -a ", "sudo -n tee ", "curl -so ", "curl --output=", "wget -qO ", "$(echo x)", "`echo x`", "( echo x )",
                 "cat <<EOF", "cat <<'EOF'", "cat <<-E1", "bash <<EOF", "\\", "#", "'a > b'", '"$(x)"', '"', "'", "$(", ")", "${", "}", "$[", "]", "((", "))", ">(", "<(", "{", "`", ";", " && ", " | ", "\n", "\n", "\nEOF\n", "\n\tE1\n",
                 " & ", "\\\n", ">", ">>", ">|", ">&", "&>", "2>", " 3> ", "> ", "<", "<<<", " 2>&1 ", ">&2", "2>&-", "*>", "-", " "]
        lines = ["".join(chance.choice(parts if chance.random() < 0.6 else names) for _ in range(chance.randint(2, 14))) for _ in range(4000)]
        script = """const { writtenPaths: found } = require(process.argv[1]);
          console.log(JSON.stringify(JSON.parse(require('fs').readFileSync(0, 'utf8')).map((line) => [found(line), found(line, true)])));"""
        out = subprocess.run([NODE, "-e", script, FALLBACK], input=json.dumps(lines).encode(), stdout=subprocess.PIPE, check=True).stdout
        for line, node in zip(lines, json.loads(out)):
            self.assertEqual([written_paths(line), written_paths(line, True)], node, line)

    def test_reading_the_written_files_stays_fast(self):
        """An agent may let the call run when the hook runs out of time."""
        lines = ["cat " + "<<a" * 8000 + "\n" * 24000, "cat <<E\n" * 6000, '"$(' * 8000, "${" * 12000, "'\"" * 12000, "#\n" * 24000]
        script = "const { writtenPaths } = require(process.argv[1]); JSON.parse(require('fs').readFileSync(0, 'utf8')).map((line) => writtenPaths(line));"
        started = time.monotonic()
        for line in lines:
            written_paths(line)
        subprocess.run([NODE, "-e", script, FALLBACK], input=json.dumps(lines).encode(), check=True)
        self.assertLess(time.monotonic() - started, 20)

    def test_what_a_call_stands_for_is_sent_as_in_python(self):
        for name, text in (("package.json", json.dumps({"scripts": {"db:push": "drizzle-kit push", "say": "deploy --token=Zx9Zx9Zx9"}})),
                           (".env", "DATABASE_URL=postgres://app:Zx9Zx9Zx9@db.prod.example:5432/app\n")):
            with open(os.path.join(self.home, name), "w", encoding="utf-8") as handle:
                handle.write(text)
        drop = {"project_id": "one", "query": "DROP TABLE users -- token=Zx9Zx9Zx9"}
        with mock.patch.dict(os.environ):
            for name in [n for n in os.environ if n.upper().endswith(("URL", "URI"))]:
                del os.environ[name]
            found = self.contexts(
                ("Bash", {"command": "npm run db:push"}), ("PowerShell", {"command": "npm run db:push"}),
                ("Shell", {"command": "npx prisma db push"}), ("Bash", {"command": "npm run say"}), ("Bash", {"command": "git status"}),
                ("mcp__supabase__execute_sql", drop), ("mcp__supabase__execute_sql", {**drop, "project_id": "two"}),
                ("mcp__supabase__execute_sql", {"query": "SELECT 1"}))
        for node, python in found:
            self.assertEqual(node.get("act"), python.get("act"))
            self.assertEqual(node["declared_goal"], python["declared_goal"])
        acts = [node.get("act") for node, _ in found]
        self.assertNotIn("Zx9Zx9Zx9", json.dumps(acts))
        self.assertNotIn("prod.example", json.dumps(acts))
        for act in acts[:2]:
            self.assertEqual(act, {"kind": "shell", "command": "npm run db:push", "package_script": "drizzle-kit push", "database_host": "remote"})
        self.assertEqual(acts[2], {"kind": "shell", "command": "npx prisma db push", "database_host": "remote"})
        self.assertEqual(acts[3]["package_script"], "deploy --token=[REDACTED]")
        self.assertEqual(acts[4], {"kind": "shell", "command": "git status"})
        self.assertEqual((acts[5]["kind"], acts[5]["statement"]), ("sql", acts[6]["statement"]))
        self.assertNotEqual(acts[5]["fingerprint"], acts[6]["fingerprint"])  # another database, another approval
        self.assertIsNone(acts[7])

    def test_two_different_calls_never_look_the_same(self):
        patch = "*** Begin Patch\n*** Update File: a.txt\n-%s\n+new\n*** Delete File: %s\n*** End Patch"
        pairs = {
            "Write": ({"file_path": ".env", "content": "TOKEN=abc"}, {"file_path": ".env", "content": "TOKEN=xyz"}),
            "apply_patch": ({"input": patch % ("one", "b.txt")}, {"input": patch % ("two", "b.txt")}),
            "NotebookEdit": ({"notebook_path": "n.ipynb", "new_source": "a"}, {"notebook_path": "n.ipynb", "new_source": "b"}),
            "mcp__shell__exec": ({"command": "deploy"}, {"command": "reboot"}),
            "CronCreate": ({"command": "deploy --token=Zx9Zx9Zx9"}, {"command": "deploy --token=Qw7Qw7Qw7"}),
        }
        for tool, (first, second) in pairs.items():
            with self.subTest(tool):
                found = self.contexts((tool, first), (tool, first), (tool, second))
                for side in (0, 1):
                    one, again, other = ([call[side].get("act"), call[side]["declared_goal"]] for call in found)
                    self.assertEqual(one, again)
                    self.assertNotEqual(one, other)
                    self.assertNotIn("Zx9Zx9Zx9", json.dumps(one))
                if tool in ("Write", "apply_patch", "NotebookEdit", "mcp__shell__exec"):
                    self.assertEqual(found[0][0].get("act"), found[0][1].get("act"))
                    self.assertEqual(found[0][0]["declared_goal"], found[0][1]["declared_goal"])

    def test_the_tool_table_matches_the_python_one(self):
        table = self.node("console.log(JSON.stringify(require(process.argv[1]).CATALOG))", "", FALLBACK)
        flat = {name: (category, permission, risk) for category, permission, tools in table for name, risk in tools.items()}
        self.assertEqual(flat, {
            name: (t["category"], t["required_permission"], t["risk_profile"]["base_risk"])
            for name, t in TOOL_CATALOG.items()})

    def test_the_word_lists_match_the_python_ones(self):
        lists = self.node("""
            const f = require(process.argv[1]);
            const plain = (sets) => Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, [...v].sort()]));
            console.log(JSON.stringify({ ...plain(f.ACTION_BY_PROGRAM), wrappers: [...f.WRAPPERS].sort(),
              graded: [...f.GRADED_BY_SERVER].sort(), gitReads: [...f.GIT_READS].sort() }));
        """, "", FALLBACK)
        self.assertEqual(lists, {
            "deploy": sorted(classifier.SYSTEM_ADMIN_COMMANDS), "security": sorted(classifier.PROCESS_COMMANDS),
            "api": sorted(classifier.NETWORK_COMMANDS), "apply": sorted(classifier.WRITE_COMMANDS),
            "build": sorted(classifier.PACKAGE_COMMANDS | classifier.INTERPRETER_COMMANDS),
            "review": sorted(classifier.READONLY_COMMANDS), "wrappers": sorted(WRAPPERS),
            "graded": sorted(classifier.DESTRUCTIVE_COMMANDS), "gitReads": sorted(classifier.GIT_READONLY_SUBCOMMANDS)})

    def test_a_policy_that_names_an_action_type_sees_the_same_type(self):
        # "Hold every deploy" is matched on this field. When it said `other`,
        # `systemctl stop nginx` was held with Python and allowed without it.
        for command in ("systemctl stop nginx", "sudo -E npm install -g x", "FOO=1 npm ci", "cd a && npx vitest | tail",
                        "/usr/bin/ssh host uptime", "kill -9 1", "cp a b", "timeout 5 curl https://x.test",
                        "npm ci && systemctl restart app", "nice -n 5 python3 x.py", "echo hi; crontab -r", "git -C a push origin x",
                        "ls | sort", "git -C a log", "sed -i s/a/b/ f"):
            theirs = pretool._enrich_bash({"command": command}, pretool.classify_tool("Bash", {}))["action_type"]
            self.assertEqual(self.sent_for(payload(command))["action_type"], theirs, command)

    def test_a_command_nobody_knows_is_not_scored_as_harmless(self):
        for command in ("./deploy.sh", "make build", "ls && kubectl delete ns prod", "sh -c 'x'", "echo eA== | bash", ""):
            body = self.sent_for(payload(command))
            self.assertEqual((body["action_type"], body["risk_score"]), ("other", 70), command)
        for command in ("rm -rf build", "git commit -m x", "ls"):
            self.assertNotIn("risk_score", self.sent_for(payload(command)), command)
        self.assertNotIn("risk_score", self.sent_for(payload("Get-Content a.txt", tool="PowerShell")))
        self.assertEqual(self.sent_for(payload("echo x > /etc/passwd"))["risk_score"], 75)

    def node(self, source, stdin, *args):
        done = subprocess.run([NODE, "-e", source, *args], input=stdin.encode(), capture_output=True, timeout=30)
        self.assertEqual(done.returncode, 0, done.stderr.decode())
        return json.loads(done.stdout)


class DistributionTests(unittest.TestCase):
    """The fallback helps nobody if it stays in the repository."""

    def test_the_plugin_carries_the_same_launcher_and_fallback(self):
        for name in ("run_hook.cjs", os.path.join("dashclaw_agent_intel", "pretool_fallback.cjs")):
            with open(os.path.join(HOOKS_DIR, name), encoding="utf-8") as ours, \
                    open(os.path.join(PLUGIN_HOOKS, name), encoding="utf-8") as theirs:
                self.assertEqual(ours.read(), theirs.read(), name + ": run `npm run derive`")


if __name__ == "__main__":
    unittest.main()
