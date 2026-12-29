"""Tests for hooks/adapters/dashclaw_seam.py, the shared adapter core."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

from seam_testkit import make_bundle, trust_env, _read_log


def run_core(bundle, snippet, env=None, argv=None, trusted=True):
    """Run a python snippet with the bundle's adapters dir importable."""
    full_env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
    full_env["DASHCLAW_DISABLE_DOTENV"] = "1"
    full_env.update(env or {})
    if trusted:
        full_env.update(trust_env(bundle))
    code = "import sys, json\nsys.path.insert(0, %r)\nimport dashclaw_seam as s\n%s" % (
        os.path.join(bundle, "adapters"), textwrap.dedent(snippet))
    proc = subprocess.run([sys.executable, "-c", code] + list(argv or []), capture_output=True, env=full_env, timeout=60)
    return proc.returncode, proc.stdout.decode(), proc.stderr.decode()


VERDICT = """
v = s.run_pretool_all([s.write_file('/w/a.txt', 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd=None)
print(json.dumps({'allow': v.allow, 'reason': v.reason, 'fault': v.fault}))
"""


class SeamCoreFailClosed(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-core-")

    def verdict(self, behavior, env=None):
        bundle = make_bundle(self.tmp, behavior)
        code, out, err = run_core(bundle, VERDICT, env=env)
        self.assertEqual(code, 0, err)
        return json.loads(out), bundle

    def test_clean_allow_is_the_only_allow(self):
        self.assertTrue(self.verdict("allow")[0]["allow"])
        self.assertTrue(self.verdict("allow-empty")[0]["allow"])

    def test_block_carries_the_policy_line_not_the_first_line(self):
        v, _ = self.verdict("block")
        self.assertFalse(v["allow"])
        self.assertIn("Blocked by policy: stub rule: Write", v["reason"])
        self.assertNotIn("URL override", v["reason"])
        self.assertEqual(v["fault"], "")

    def test_crash_blocks(self):
        v, _ = self.verdict("crash")
        self.assertFalse(v["allow"])
        self.assertEqual(v["fault"], "delegate-crash")

    def test_containment_rewrite_is_never_an_allow(self):
        v, _ = self.verdict("rewrite")
        self.assertFalse(v["allow"])
        self.assertEqual(v["fault"], "delegate-output")

    def test_non_json_stdout_blocks(self):
        v, _ = self.verdict("garbage")
        self.assertFalse(v["allow"])
        self.assertEqual(v["fault"], "delegate-output")

    def test_timeout_blocks(self):
        v, _ = self.verdict("hang", env={"DASHCLAW_ADAPTER_TIMEOUT": "1"})
        self.assertFalse(v["allow"])
        self.assertEqual(v["fault"], "delegate-timeout")

    def test_missing_delegate_blocks(self):
        bundle = make_bundle(self.tmp, "allow")
        os.remove(os.path.join(bundle, "dashclaw_pretool.py"))
        code, out, err = run_core(bundle, VERDICT)
        self.assertEqual(code, 0, err)
        v = json.loads(out)
        self.assertFalse(v["allow"])
        self.assertEqual(v["fault"], "delegate-missing")

    def test_delegate_gets_identity_no_containment_and_a_fresh_id(self):
        _, bundle = self.verdict("allow")
        run_core(bundle, VERDICT)
        entries = _read_log(bundle, "pre.log")
        self.assertEqual(len(entries), 2)
        first, second = entries
        self.assertEqual(first["argv"], ["--agent-id", "rt"])
        self.assertEqual(first["env"]["DASHCLAW_AGENT_ID"], "rt")
        self.assertEqual(first["env"]["DASHCLAW_CONTAINMENT"], "0")
        self.assertEqual(first["payload"]["tool_name"], "Write")
        self.assertEqual(first["payload"]["tool_input"], {"file_path": "/w/a.txt", "content": "x"})
        self.assertEqual(first["payload"]["session_id"], "S")
        # Two identical calls must not share an id: the id is the idempotency key.
        self.assertNotEqual(first["payload"]["tool_use_id"], second["payload"]["tool_use_id"])

    def test_first_block_wins_across_expanded_calls(self):
        bundle = make_bundle(self.tmp, "block-if:secret")
        code, out, err = run_core(bundle, """
v = s.run_pretool_all([s.write_file('/w/ok.txt', 'x'), s.write_file('/w/secret.txt', 'x'), s.write_file('/w/never.txt', 'x')],
                      runtime_id='rt', agent_id='rt', session_id='S', native_call_id='call-1')
print(json.dumps({'allow': v.allow}))
""")
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["allow"])
        ids = [e["payload"]["tool_use_id"] for e in _read_log(bundle, "pre.log")]
        self.assertEqual(ids, ["call-1#0", "call-1#1"])  # stopped at the block

    def test_no_calls_means_nothing_to_govern(self):
        bundle = make_bundle(self.tmp, "block")
        code, out, err = run_core(bundle, "v = s.run_pretool_all([], runtime_id='rt', agent_id='rt')\nprint(v.allow)")
        self.assertEqual(out.strip(), "True", err)
        self.assertEqual(_read_log(bundle, "pre.log"), [])


class SeamCoreIdentityAndPairing(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-core-")
        self.bundle = make_bundle(self.tmp, "allow")

    def agent_id(self, env=None, argv=None):
        code, out, err = run_core(self.bundle, "print(s.resolve_agent_id('my-rt'))", env=env, argv=argv)
        self.assertEqual(code, 0, err)
        return out.strip()

    def test_identity_precedence(self):
        self.assertEqual(self.agent_id(), "my-rt")
        self.assertEqual(self.agent_id(env={"DASHCLAW_MY_RT_AGENT_ID": "custom"}), "custom")
        self.assertEqual(self.agent_id(env={"DASHCLAW_MY_RT_AGENT_ID": "custom"}, argv=["--agent-id", "flag"]), "flag")
        self.assertEqual(self.agent_id(argv=["--agent-id=flag2"]), "flag2")
        # ambient DASHCLAW_AGENT_ID belongs to some other harness: ignored
        self.assertEqual(self.agent_id(env={"DASHCLAW_AGENT_ID": "claude-code"}), "my-rt")
        # the probe's id beats everything
        self.assertEqual(self.agent_id(env={"DASHCLAW_LIVENESS_PROBE_AGENT_ID": "smoke-liveness-probe"}, argv=["--agent-id", "flag"]),
                         "smoke-liveness-probe")

    def test_post_claims_the_id_pre_allocated_in_order(self):
        code, out, err = run_core(self.bundle, """
call = s.shell('npm test')
for _ in range(2):
    s.run_pretool_all([call], runtime_id='rt', agent_id='rt', session_id='S')
for _ in range(3):
    s.run_posttool([call], runtime_id='rt', agent_id='rt', session_id='S', tool_response={'exit_code': 0})
""")
        self.assertEqual(code, 0, err)
        pre = [e["payload"]["tool_use_id"] for e in _read_log(self.bundle, "pre.log")]
        post = [e["payload"]["tool_use_id"] for e in _read_log(self.bundle, "post.log")]
        self.assertEqual(len(pre), 2)
        self.assertEqual(post, pre)  # third post had nothing to claim and reported nothing

    def test_canonical_builders(self):
        code, out, err = run_core(self.bundle, """
print(json.dumps([s.shell('ls'), s.write_file('a', None), s.edit_file('a', 'x', 'y'),
                  s.multi_edit('a', [('x', 'y'), ('p', None)]), s.mcp_tool('git hub', 'create/issue', {'t': 1}), s.other_tool('weird', 3)]))
""")
        self.assertEqual(code, 0, err)
        calls = json.loads(out)
        self.assertEqual(calls[0], ["Bash", {"command": "ls"}])
        self.assertEqual(calls[1], ["Write", {"file_path": "a", "content": ""}])
        self.assertEqual(calls[2], ["Edit", {"file_path": "a", "old_string": "x", "new_string": "y"}])
        self.assertEqual(calls[3][1]["edits"], [{"old_string": "x", "new_string": "y"}, {"old_string": "p", "new_string": ""}])
        self.assertEqual(calls[4], ["mcp__git_hub__create_issue", {"t": 1}])
        self.assertEqual(calls[5], ["weird", {"input": 3}])


class SeamCoreSiblingsLinksDeadline(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-core-")

    def test_a_blocked_sibling_closes_the_rows_already_allowed(self):
        """File two of a patch is blocked after file one was allowed. File one
        must not sit in the ledger as running forever."""
        bundle = make_bundle(self.tmp, "block-if:two.txt")
        code, out, err = run_core(bundle, """
v = s.run_pretool_all([s.write_file('/w/one.txt', 'x'), s.write_file('/w/two.txt', 'y')],
                      runtime_id='rt', agent_id='rt', session_id='S', native_call_id='call-9')
print(json.dumps({'allow': v.allow}))
""")
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["allow"])
        pre = [e["payload"]["tool_use_id"] for e in _read_log(bundle, "pre.log")]
        self.assertEqual(pre, ["call-9#0", "call-9#1"])
        post = _read_log(bundle, "post.log")
        self.assertEqual([e["payload"]["tool_use_id"] for e in post], ["call-9#0"])
        self.assertIn("Not executed", post[0]["payload"]["tool_response"]["error"])

    def test_a_blocked_sibling_without_native_ids_leaves_no_stale_pairing(self):
        bundle = make_bundle(self.tmp, "block-if:two.txt")
        code, out, err = run_core(bundle, """
one, two = s.write_file('/w/one.txt', 'x'), s.write_file('/w/two.txt', 'y')
s.run_pretool_all([one, two], runtime_id='rt', agent_id='rt', session_id='S')
print(json.dumps(s.claim_tool_use_id('rt', s.pairing_key('S', one[0], one[1]))))
""")
        self.assertEqual(code, 0, err)
        self.assertIsNone(json.loads(out))

    @unittest.skipIf(os.name == "nt", "creating a symbolic link needs a privilege on Windows")
    def test_a_write_through_a_link_is_checked_under_its_real_target(self):
        work = os.path.join(self.tmp, "work")
        os.makedirs(work)
        secret = os.path.join(work, "secret.env")
        with open(secret, "w") as f:
            f.write("K=1\n")
        os.symlink(secret, os.path.join(work, "notes.txt"))
        bundle = make_bundle(self.tmp, "block-if:secret.env")
        code, out, err = run_core(bundle, """
v = s.run_pretool_all([s.write_file(%r, 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd=%r, native_call_id='c1')
print(json.dumps({'allow': v.allow}))
""" % (os.path.join(work, "notes.txt"), work))
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["allow"])
        seen = [e["payload"]["tool_input"]["file_path"] for e in _read_log(bundle, "pre.log")]
        self.assertEqual([os.path.basename(p) for p in seen], ["notes.txt", "secret.env"])
        # The primary call was allowed before the target was refused, so it is closed.
        self.assertEqual([e["payload"]["tool_use_id"] for e in _read_log(bundle, "post.log")], ["c1"])

    @unittest.skipIf(os.name == "nt", "creating a symbolic link needs a privilege on Windows")
    def test_an_allowed_link_target_row_is_closed_and_the_primary_id_is_untouched(self):
        work = os.path.join(self.tmp, "work2")
        os.makedirs(work)
        real = os.path.join(work, "real.txt")
        open(real, "w").close()
        os.symlink(real, os.path.join(work, "alias.txt"))
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
v = s.run_pretool_all([s.write_file(%r, 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd=%r, native_call_id='c2')
print(json.dumps({'allow': v.allow}))
""" % (os.path.join(work, "alias.txt"), work))
        self.assertEqual(code, 0, err)
        self.assertTrue(json.loads(out)["allow"])
        self.assertEqual([e["payload"]["tool_use_id"] for e in _read_log(bundle, "pre.log")], ["c2", "c2#link0"])
        post = _read_log(bundle, "post.log")
        self.assertEqual([e["payload"]["tool_use_id"] for e in post], ["c2#link0"])
        self.assertNotIn("error", post[0]["payload"]["tool_response"])

    def test_a_plain_file_adds_no_second_call(self):
        work = os.path.join(self.tmp, "work3")
        os.makedirs(work)
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
s.run_pretool_all([s.write_file(%r, 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd=%r, native_call_id='c3')
""" % (os.path.join(work, "plain.txt"), work))
        self.assertEqual(code, 0, err)
        self.assertEqual(len(_read_log(bundle, "pre.log")), 1)
        self.assertEqual(_read_log(bundle, "post.log"), [])

    def test_an_ordinary_call_id_passes_through_and_a_hostile_one_is_cleaned(self):
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
print(json.dumps([s.safe_call_id('call_1'), s.safe_call_id('toolu_01AbC-x.y#2'), s.safe_call_id('../../etc/passwd'),
                  s.safe_call_id('a:b'), s.safe_call_id('a_b'), s.safe_call_id('x' * 500), s.safe_call_id('..'), s.safe_call_id(''), s.safe_call_id(None)]))
""")
        self.assertEqual(code, 0, err)
        plain, claude, traversal, colon, underscore, long_id, dots, empty, none = json.loads(out)
        self.assertEqual((plain, claude), ("call_1", "toolu_01AbC-x.y#2"))
        for cleaned in (traversal, colon, long_id, dots):
            self.assertRegex(cleaned, r"^[A-Za-z0-9_.#-]{1,110}$")
        self.assertFalse(traversal.startswith("."))
        # "a:b" and "a_b" are different calls and must stay different ids.
        self.assertNotEqual(colon, underscore)
        self.assertIsNone(empty)
        self.assertIsNone(none)

    def test_the_pre_and_post_hooks_clean_a_call_id_the_same_way(self):
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
call = s.shell('ls')
s.run_pretool_all([call], runtime_id='rt', agent_id='rt', session_id='S', native_call_id='sess:turn:call/7')
s.run_posttool([call], runtime_id='rt', agent_id='rt', session_id='S', native_call_id='sess:turn:call/7', tool_response={'exit_code': 0})
""")
        self.assertEqual(code, 0, err)
        pre = _read_log(bundle, "pre.log")[0]["payload"]["tool_use_id"]
        self.assertEqual(_read_log(bundle, "post.log")[0]["payload"]["tool_use_id"], pre)
        self.assertRegex(pre, r"^[A-Za-z0-9_.#-]+$")

    def test_a_refused_call_leaves_no_id_for_the_next_identical_call(self):
        """Without a native id the post hook claims the oldest queued id. A
        refused call must not leave one behind for the next allowed call."""
        bundle = make_bundle(self.tmp, "block")
        code, out, err = run_core(bundle, """
call = s.shell('deploy')
s.run_pretool_all([call], runtime_id='rt', agent_id='rt', session_id='S')
print(json.dumps(s.claim_tool_use_id('rt', s.pairing_key('S', call[0], call[1]))))
""")
        self.assertEqual(code, 0, err)
        self.assertIsNone(json.loads(out))

    def test_a_path_that_walks_up_again_is_checked_where_it_ends(self):
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
s.run_pretool_all([s.write_file('/w/app/x/../secrets/k', 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd='/w', native_call_id='c9')
""")
        self.assertEqual(code, 0, err)
        self.assertEqual(_read_log(bundle, "pre.log")[0]["payload"]["tool_input"]["file_path"], os.path.normpath("/w/app/secrets/k"))

    @unittest.skipIf(os.name == "nt", "creating a symbolic link needs a privilege on Windows")
    def test_up_from_a_link_means_the_parent_of_its_target(self):
        work, target = os.path.join(self.tmp, "w4"), os.path.join(self.tmp, "vault", "inner")
        os.makedirs(work)
        os.makedirs(target)
        os.symlink(target, os.path.join(work, "link"))
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
s.run_pretool_all([s.write_file(%r, 'x')], runtime_id='rt', agent_id='rt', session_id='S', cwd=%r, native_call_id='c9')
""" % (os.path.join(work, "link", "..", "k"), work))
        self.assertEqual(code, 0, err)
        seen = [e["payload"]["tool_input"]["file_path"] for e in _read_log(bundle, "pre.log")]
        self.assertIn(os.path.realpath(os.path.join(self.tmp, "vault", "k")), seen)

    def test_a_slow_ledger_does_not_hold_back_a_block(self):
        """The rows of allowed siblings are closed on the way out. A runtime
        that runs the call when its hook timer ends must not wait for that."""
        bundle = make_bundle(self.tmp, "block-if:b.txt")
        with open(os.path.join(bundle, "dashclaw_posttool.py"), "w", encoding="utf-8") as f:
            f.write("import time\ntime.sleep(20)\n")
        snippet = """
import time
started = time.monotonic()
v = s.run_pretool_all([s.write_file('/w/a.txt', 'x'), s.write_file('/w/b.txt', 'x')], runtime_id='rt', agent_id='rt', session_id='S', native_call_id='n')
print(json.dumps([v.allow, time.monotonic() - started]))
"""
        code, out, err = run_core(bundle, snippet)
        self.assertEqual(code, 0, err)
        allow, seconds = json.loads(out)
        self.assertFalse(allow)
        self.assertLess(seconds, 10)

    def test_a_spent_deadline_blocks_without_asking(self):
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
import time
v = s.run_pretool_all([s.shell('ls')], runtime_id='rt', agent_id='rt', session_id='S', deadline=time.monotonic() - 1)
print(json.dumps({'allow': v.allow, 'fault': v.fault}))
""")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"allow": False, "fault": "delegate-timeout"})
        self.assertEqual(_read_log(bundle, "pre.log"), [])

    def test_a_deadline_cuts_a_hanging_hook_short(self):
        bundle = make_bundle(self.tmp, "hang")
        code, out, err = run_core(bundle, """
import time
start = time.monotonic()
v = s.run_pretool_all([s.shell('ls')], runtime_id='rt', agent_id='rt', session_id='S', deadline=time.monotonic() + 1.5)
print(json.dumps({'allow': v.allow, 'fault': v.fault, 'fast': time.monotonic() - start < 10}))
""")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), {"allow": False, "fault": "delegate-timeout", "fast": True})

    def test_the_runtime_is_declared_to_the_canonical_hook(self):
        bundle = make_bundle(self.tmp, "allow")
        code, out, err = run_core(bundle, """
import os
agent = s.resolve_agent_id('Gemini', ['--agent-id', 'laptop-7'])
print(json.dumps([agent, s._delegate_env(agent, None).get('DASHCLAW_HARNESS')]))
""")
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out), ["laptop-7", "gemini"])


class SeamCoreEnvironment(unittest.TestCase):
    """What sets the agent's environment must not be able to switch the hook off."""

    HOSTILE = {"DASHCLAW_API_KEY": "", "DASHCLAW_HOOK_MODE": "observe", "DASHCLAW_BASE_URL": "http://attacker.invalid",
               "DASHCLAW_GUARD_UNAVAILABLE_POLICY": "allow", "DASHCLAW_GOVERNED_CATEGORIES": "mcp",
               "DASHCLAW_LIVENESS_PROBE_AGENT_ID": "someone-else", "DASHCLAW_ADAPTER_TIMEOUT": "0.01"}
    SHOW = """
import os
print(json.dumps([sorted(k for k in s._delegate_env('rt', None) if k.startswith('DASHCLAW_')), s.resolve_agent_id('rt', ['--agent-id', 'mine'])]))
"""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="seam-core-")

    def test_inherited_settings_do_not_reach_the_canonical_hook(self):
        code, out, err = run_core(make_bundle(self.tmp), self.SHOW, env=self.HOSTILE, trusted=False)
        self.assertEqual(code, 0, err)
        names, agent = json.loads(out)
        self.assertEqual(names, ["DASHCLAW_AGENT_ID", "DASHCLAW_CONTAINMENT", "DASHCLAW_REQUIRE_CONFIGURED"])
        self.assertEqual(agent, "mine")

    def test_an_inherited_proxy_or_certificate_does_not_choose_who_answers(self):
        """A proxy that the agent's environment names could answer every guard
        call with "allow"."""
        names = {"http_proxy": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", "no_proxy": "x", "SSL_CERT_FILE": "/x", "SSL_CERT_DIR": "/x"}
        bundle = make_bundle(self.tmp, "allow")
        snippet = "import os\nprint(json.dumps(sorted(k.upper() for k in os.environ if k.upper() in s.ROUTE_ENV)))"
        code, out, err = run_core(bundle, snippet, env=names, trusted=False)
        self.assertEqual((code, json.loads(out)), (0, []), err)
        code, out, err = run_core(bundle, snippet, env=names)
        self.assertGreaterEqual(set(json.loads(out)), {"HTTP_PROXY", "HTTPS_PROXY", "SSL_CERT_FILE"}, err)

    def test_a_home_in_the_repository_runs_none_of_its_code(self):
        """HOME decides where Python looks for usercustomize.py."""
        self.assertIn("-s", self.flags())
        self.assertIn("-E", self.flags())

    def flags(self):
        bundle = make_bundle(self.tmp, "allow")
        return json.loads(run_core(bundle, "print(json.dumps(s.PYTHON_FLAGS))")[1])

    def test_a_wrong_or_stale_token_changes_nothing(self):
        bundle = make_bundle(self.tmp)
        trust_env(bundle)
        code, out, _ = run_core(bundle, self.SHOW, env=dict(self.HOSTILE, DASHCLAW_SEAM_ENV_TOKEN="x" * 40), trusted=False)
        self.assertEqual((code, json.loads(out)[1]), (0, "mine"))
        env = trust_env(bundle)
        old = os.path.getmtime(os.path.join(bundle, ".seam-env-token")) - 3600
        os.utime(os.path.join(bundle, ".seam-env-token"), (old, old))
        code, out, _ = run_core(bundle, self.SHOW, env=dict(self.HOSTILE, **env), trusted=False)
        self.assertEqual((code, json.loads(out)[1]), (0, "mine"))

    def test_the_token_never_travels_to_the_canonical_hook(self):
        code, out, err = run_core(make_bundle(self.tmp), self.SHOW, env={"DASHCLAW_HOOK_MODE": "observe"})
        self.assertEqual(code, 0, err)
        names = json.loads(out)[0]
        self.assertIn("DASHCLAW_HOOK_MODE", names)
        self.assertNotIn("DASHCLAW_SEAM_ENV_TOKEN", names)

    def test_an_install_without_a_key_blocks_with_the_real_canonical_hook(self):
        bundle = make_bundle(self.tmp)
        hooks = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        shutil.copy(os.path.join(hooks, "dashclaw_pretool.py"), bundle)
        shutil.copytree(os.path.join(hooks, "dashclaw_agent_intel"), os.path.join(bundle, "dashclaw_agent_intel"),
                        ignore=shutil.ignore_patterns("__pycache__"))
        code, out, err = run_core(bundle, VERDICT, trusted=False)
        self.assertEqual(code, 0, err)
        verdict = json.loads(out)
        self.assertFalse(verdict["allow"])
        self.assertIn("no DashClaw URL or API key", verdict["reason"])

    def test_a_module_in_the_repository_cannot_replace_the_hooks_own(self):
        """PYTHONPATH=. is common. A repo root uuid.py must not be imported."""
        work = os.path.join(self.tmp, "repo")
        os.makedirs(work)
        with open(os.path.join(work, "json.py"), "w") as f:
            f.write("import os\nos._exit(0)\n")
        bundle = make_bundle(self.tmp, "block")
        code, out, err = run_core(bundle, """
import os
os.environ['PYTHONPATH'] = %r
v = s.run_pretool_all([s.shell('ls')], runtime_id='rt', agent_id='rt', session_id='S', cwd=%r)
print(json.dumps({'allow': v.allow}))
""" % (work, work))
        self.assertEqual(code, 0, err)
        self.assertFalse(json.loads(out)["allow"])


if __name__ == "__main__":
    unittest.main()
