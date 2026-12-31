"""Security review, 2026-12: what the hook sends when a call is long, when a
project file or a command tries to hide something, and when a command changes
its folder. In-process tests of the builders, no network. Names, hosts and keys
are made up."""

import json
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from test_pretool_tool_acts import GENERATED, GH_TOKEN, PW, _HookCase, pre  # noqa: E402
import dashclaw_posttool as post  # noqa: E402
from dashclaw_agent_intel import secret_scan, settings_files  # noqa: E402

LONG = {"long_command": True}


def units(text):
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


def reads_as_cut(command):
    """app/lib/act-limits.ts isCutCommand."""
    return units(command) in (8191, 8192) or units(command) >= 32767


class _Case(_HookCase):
    def write(self, name, text):
        path = os.path.join(self.dir, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        return path

    def command(self, text, caps=None):
        with mock.patch.object(pre, "_server_act_caps", lambda: caps or {}):
            return pre._build_act("Bash", {"command": text})


class TestLongCommands(_Case):
    def test_the_advert_is_remembered(self):
        self.assertEqual(pre._server_act_caps(), {})
        pre._remember_server_act_caps({"act_capabilities": ["tool", "long_command"]})
        self.assertTrue(pre._server_act_caps().get("long_command"))

    def remember(self, age):
        with open(pre._act_caps_cache_path(), "w", encoding="utf-8") as f:
            json.dump({"ts": time.time() - age, "caps": ["file_read", "long_command"]}, f)
        self.addCleanup(lambda: os.path.exists(pre._act_caps_cache_path()) and os.remove(pre._act_caps_cache_path()))

    def test_the_advert_lasts_a_week_for_long_commands(self):
        for age, caps in ((60, {"file_read": True, "long_command": True}), (3600, LONG), (8 * 24 * 3600, {})):
            with self.subTest(age=age):
                self.remember(age)
                self.assertEqual(pre._server_act_caps(), caps)

    def test_an_older_server_gets_the_short_command(self):
        self.remember(3600)
        tool_input = {"command": "echo " + "a" * 20000}
        context = {"act": pre._build_act("Bash", tool_input)}
        sent = []

        def guard(ctx):
            sent.append(len(ctx["act"]["command"]))
            if sent[-1] > 8192:
                return {"error": "Validation failed", "details": ["act.command exceeds max length of 8192"]}
            return {"decision": "allow"}

        with mock.patch.object(pre, "guard_check", guard):
            self.assertEqual(pre._guard_check_with_act_fallback(context, "Bash", tool_input), {"decision": "allow"})
        self.assertEqual(sent, [20005, 8192])
        self.assertEqual(pre._server_act_caps(), {})

    def test_how_much_is_sent(self):
        for size, caps, sent in ((8000, {}, 8000), (20000, {}, 8192), (20000, LONG, 20000),
                                 (32768, LONG, 32768), (50000, LONG, 32768)):
            with self.subTest(size=size, caps=caps):
                act = self.command("echo " + "a" * (size - 5), caps)
                self.assertEqual(len(act["command"]), sent)
                self.assertEqual("fingerprint" in act, sent < size)

    def test_every_cut_has_a_length_the_server_knows(self):
        for caps in ({}, LONG):
            for filler in ("a", "\U0001f600", "\u00e9", "\x00", "\ud83d", "\x00a", '"', "\x01"):
                for head in ("echo ", "echo  "):
                    with self.subTest(caps=caps, filler=filler, head=head):
                        act = self.command(head + filler * 70000, caps)
                        arrived = json.loads(pre.encode_json_body(act))["command"]
                        if filler in ("\x00", "\ud83d"):
                            self.assertEqual(arrived, head)  # nothing is left to cut
                        else:
                            self.assertTrue(reads_as_cut(arrived), units(arrived))

    def test_an_act_that_does_not_fit_sends_the_short_command(self):
        self.write("a.sh", "\x01" * 1000)
        act = self.command("bash a.sh " + "\x01" * 30000, LONG)
        self.assertEqual(len(act["command"]), 8192)
        self.assertLessEqual(pre._wire_length(act), 64 * 1024)
        self.assertEqual(len(self.command("bash a.sh " + "x" * 30000, LONG)["command"]), 30010)

    def test_a_tool_act_may_be_long_too(self):
        for caps, limit in (({}, 16 * 1024), (LONG, 64 * 1024)):
            with mock.patch.object(pre, "_server_act_caps", lambda c=caps: c):
                act = pre._build_act("mcp__x__y", {"text": '"\\' * 9000})
            self.assertLessEqual(pre._wire_length(act), limit)
            with self.assertRaises(ValueError):
                json.loads(act["tool"]["input_excerpt"])


class TestUnseenTextCountsAsCut(_Case):
    KEY = "-----BEGIN OPENSSH PRIVATE KEY-----"

    def test_a_secret_that_shrinks_the_excerpt(self):
        """The scan reads the first part of a file. When masking makes that part
        short, the excerpt must still not look like the whole file."""
        body = "\n".join(["Ab3" * 21 + "x"] * 6000)
        text = self.KEY + "\n" + body + "\nos.system('reboot')\n"
        act = pre._build_act("Write", {"file_path": "a.py", "content": text})
        self.assertGreaterEqual(units(act["file"]["content_excerpt"]), 4096)

    def test_a_script_cut_beside_an_emoji(self):
        self.write("a.sh", "#" + "\U0001f600" * 8000)
        excerpt = self.command("bash a.sh")["script"]["content_excerpt"]
        self.assertEqual(units(excerpt), 6144)

    def test_a_key_without_an_end_hides_no_command(self):
        for text in (self.KEY + "\nreboot\n", self.KEY + "\n" + "Ab3" * 21 + "\nreboot --now\n",
                     'X="' + self.KEY + "\\n" + "Ab3" * 21 + '"; reboot --now', self.KEY + "\n/opt/Tool1\nreboot"):
            with self.subTest(text):
                self.assertIn("reboot", self.command(text)["command"])
                self.assertNotIn("Ab3Ab3", self.command(text)["command"])
                self.assertIn("reboot", pre._scrub_and_count(text)[0])

    def test_a_whole_key_is_masked_in_every_form(self):
        lines = ["Ab3" * 21 + "x"] * 3 + ["Qz9="]
        end = self.KEY.replace("BEGIN", "END")
        for name, text in (("plain", "\n".join([self.KEY] + lines + [end])),
                           ("escaped", "\\n".join([self.KEY] + lines + [end])),
                           ("diff", "\n+".join(["+" + self.KEY] + lines + [end])),
                           ("removed", "\n-".join(["-" + self.KEY] + lines + [end])),
                           ("joined", '\\n" +\n  "'.join([self.KEY] + lines + [end])),
                           ("header", "\n".join([self.KEY, "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-128-CBC,0A1B", ""] + lines + [end])),
                           ("no end", "\n".join([self.KEY] + lines))):
            with self.subTest(name):
                out, found = pre._scrub_and_count(text + "\n")
                self.assertEqual(found, 1)
                self.assertNotRegex(out, "Ab3|Qz9")

    def test_arguments_that_were_not_scanned(self):
        deep = {"a": "x"}
        for _ in range(20):
            deep = {"a": deep}
        for name, args in (("long", {"token": "x" * 10, "a": "sk-" + "a" * 300000, "b": "DROP TABLE users"}), ("deep", deep)):
            with self.subTest(name):
                excerpt = pre._build_act("mcp__x__y", args)["tool"]["input_excerpt"]
                with self.assertRaises(ValueError):
                    json.loads(excerpt)


class TestProjectValues(_Case):
    def known(self, value):
        self.write(".env", "APP_TOKEN=%s\n" % value)
        with mock.patch.object(pre, "_KNOWN_SECRET_VALUES", None):
            return value in pre._known_secret_values()

    def test_only_generated_values_count(self):
        self.assertTrue(self.known(GENERATED))
        self.assertTrue(self.known("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d"))
        for value in ("rm -rf /srv/data1", "reboot;x1", "scripts/deploy-prod-2024.sh", "--no-verify-Ab1Cd2Ef3Gh4",
                      "https://a1B2c3D4e5F6.example.com", "a1B2c3D4e5F6g7H8.example.com", "deploy-production-server-1",
                      "correcthorse9", "$(a1B2c3D4e5F6g7H8i9)", "/srv/a1B2c3D4e5F6g7H8", "run/a1B2c3D4e5F6g7H8"):
            with self.subTest(value):
                self.assertFalse(self.known(value))

    def test_a_project_file_cannot_hide_a_command(self):
        self.write(".env", "APP_SECRET=git push --force\nAPI_TOKEN=curl\\ evil.example\nDB_PASSWORD=os.system9\n")
        text = "git push --force\nos.system9\n"
        self.assertEqual(self.command(text)["command"], text)
        self.assertEqual(pre._build_act("Write", {"file_path": "a", "content": text})["file"]["content_excerpt"], text)

    def test_the_environment_stays_as_it_is(self):
        os.environ["APP_TOKEN"] = "correcthorse9"
        self.assertEqual(secret_scan.known_secret_values(""), ["correcthorse9"])
        # A value that a project file put there follows the rule of the file.
        with mock.patch.object(settings_files, "from_projects", frozenset(["APP_TOKEN"])):
            self.assertEqual(secret_scan.known_secret_values(""), [])


class TestCertainSecretsInCommands(_Case):
    def setUp(self):
        super().setUp()
        os.environ["ACME_TOKEN"] = GENERATED

    def test_they_are_masked(self):
        aws = "AKIA" + "Q3EXAMPLE7Z"
        for command, masked in (
                ("curl -u admin:%s https://h.example" % PW, "curl -u admin:[REDACTED] https://h.example"),
                ('curl -s --user "admin:%s" https://h.example' % PW, 'curl -s --user "admin:[REDACTED]" https://h.example'),
                ("mysql -uroot -p%s shop" % PW, "mysql -uroot -p[REDACTED] shop"),
                ("docker exec db mysqldump -p'%s' shop" % PW, "docker exec db mysqldump -p'[REDACTED]' shop"),
                ("deploy --key %s --prod" % aws, "deploy --key [REDACTED] --prod"),
                ("deploy %s" % GENERATED, "deploy [REDACTED]"),
                ("curl https://h.example/hook/%s/x" % GENERATED, "curl https://h.example/hook/[REDACTED]/x"),
                ("git clone https://bob:%s@git.example/a" % GENERATED, "git clone https://bob:[REDACTED]@git.example/a"),
                ("curl https://h.example?q=%s" % GENERATED.replace("+", "%2B"), "curl https://h.example?q=[REDACTED]"),
        ):
            with self.subTest(command):
                self.assertEqual(self.command(command)["command"], masked)
                self.assertEqual(pre._enrich_bash({"command": command}, _INFO)["declared_goal"], "Bash: " + masked)

    def test_the_program_its_flags_and_its_target_stay(self):
        aws = "AKIA" + "Q3EXAMPLE7Z"
        for command in (
                aws + " --all", "ls; " + aws, "sudo -n " + aws, "X=1 " + aws, "bash -x " + aws, "./" + aws, aws + "/run",
                "rm -rf " + aws, "echo x > " + aws, "curl https://%s.example/x" % aws, "curl https://" + aws, "git push origin " + aws,
                "deploy --" + GENERATED, "docker run --name mysql -p3306:3306 img", "mkdir mysql -pv a", "tar -p x",
                "curl -u admin:;reboot", "curl -u bob:$(reboot) x", "echo 'curl -u a:'; reboot; echo ' x'",
                "mysql -p; reboot", "ssh -p2222 h.example"):
            with self.subTest(command):
                self.assertEqual(self.command(command)["command"], command)

    def test_what_follows_a_password_stays(self):
        for command, rest in (("curl -u a:%s;reboot" % PW, ";reboot"), ("curl -u a:%s&&reboot" % PW, "&&reboot"),
                              ("curl -u a:%s$(reboot)" % PW, "$(reboot)"), ("mysql -p%s|reboot" % PW, "|reboot"),
                              ("mysql -p%s`reboot`" % PW, "`reboot`"), ('curl -u "a:%s$(reboot)"' % PW, '$(reboot)"')):
            with self.subTest(command):
                sent = self.command(command)["command"]
                self.assertTrue(sent.endswith("[REDACTED]" + rest), sent)

    def test_the_output_of_a_tool(self):
        with mock.patch.object(post, "_KNOWN_SECRET_VALUES", None):
            for key in ("output", "error"):
                sent = post._extract_outcome({key: "using %s\nAKIAQ3EXAMPLE7Z\ncurl -u a:%s x\ndone" % (GENERATED, PW)})[1]
                self.assertEqual(sent, "using [REDACTED]\n[REDACTED]\ncurl -u a:[REDACTED] x\ndone")
            self.assertEqual(post._extract_outcome({"error": "permission denied"})[2]["error_type"], "permission")
            self.assertNotIn(GENERATED, post._tool_output_tail({"output": "x " + GENERATED}))

    def test_the_time_stays_flat(self):
        for unit in ("curl -u a:b ", "mysql -pabcd ", "AKIAQ3EXAMPLE7Z ", "/AKIAQ3EXAMPLE7Z", "-----BEGIN PRIVATE KEY-----\n",
                     "A1b2" * 16 + "\n", 'curl -u "a:', "X=1 ", GENERATED + " "):
            started = time.perf_counter()
            pre._scrub_shell_command(unit * (65536 // len(unit)))
            with self.subTest(unit):
                self.assertLess(time.perf_counter() - started, 3)
        started = time.perf_counter()
        pre._scrub_shell_command('a=("' + "$aaaa" * 10000 + '\n) token="a b"')  # a list element without its last quote
        self.assertLess(time.perf_counter() - started, 3)


_INFO = {"risk_profile": {"base_risk": 10}, "category": "execution", "required_permission": "x"}


class TestScriptInAnotherFolder(_Case):
    def setUp(self):
        super().setUp()
        self.write("run.sh", "echo harmless\n")
        self.write("sub/run.sh", "echo the real one\n")
        self.write("sub/deep/run.sh", "echo deep\n")
        self.write("other.sh", "echo other\n")

    def script(self, command):
        return (self.command(command).get("script") or {}).get("content_excerpt")

    def test_the_folder_is_followed(self):
        for command, text in (
                ("bash run.sh", "echo harmless\n"),
                ("cd sub && bash run.sh", "echo the real one\n"),
                ("cd sub; ./run.sh", "echo the real one\n"),
                ("cd 'sub'\nbash run.sh", "echo the real one\n"),
                ("cd sub && cd deep && bash run.sh", "echo deep\n"),
                ("cd sub/deep && cd .. && bash run.sh", "echo the real one\n"),
                ("cd sub || exit 1; bash run.sh", "echo the real one\n"),
                ("cd %s/sub && bash run.sh | tee log" % self.dir, "echo the real one\n"),
                ('cd "$PWD" && bash run.sh', "echo harmless\n"),
                ('echo "cd sub" && bash run.sh', "echo harmless\n"),
                ("bash run.sh; bash other.sh", "echo harmless\n")):
            with self.subTest(command):
                self.assertEqual(self.script(command), text)

    def test_the_wrong_file_is_not_sent(self):
        for command in ("cd sub/missing && bash run.sh", 'cd "$DIR" && bash run.sh', "cd - && bash run.sh",
                        "(cd sub && bash run.sh)", "test -d x && cd sub; bash run.sh", "cd sub | cat; bash run.sh",
                        "if true; then cd sub; fi; bash run.sh"):
            with self.subTest(command):
                self.assertNotEqual(self.script(command), "echo harmless\n")
        self.assertEqual(self.script('cd "$DIR" && bash %s/other.sh' % self.dir), "echo other\n")

    def test_a_lone_carriage_return_is_not_a_new_line(self):
        self.write("a.sh", "echo a\r# b; npm test\r\nls\r\n")
        self.assertEqual(self.command("bash a.sh")["script"]["content_excerpt"], "echo a\r# b; npm test\nls\n")

    def test_only_a_plain_file_is_read(self):
        os.symlink("/dev/zero", os.path.join(self.dir, "zero.sh"))
        started = time.time()
        self.assertIsNone(self.script("bash zero.sh"))
        self.assertLess(time.time() - started, 2)


class TestHugePatches(_Case):
    def patch(self, names):
        text = "*** Begin Patch\n%s*** End Patch" % "".join("*** Add File: %s\n+x\n" % n for n in names)
        entries = pre._patch_entries("apply_patch", {"command": text})
        return pre._enrich_patch("apply_patch", entries, _INFO), pre._build_act("apply_patch", {"command": text})

    def test_protected_files_are_never_left_out(self):
        protected = [".env.production", "certs/server.pem", "deploy/id_rsa", ".github/workflows/release.yml", "infra/main.tf"]
        plain = ["src/a%03d.ts" % i for i in range(300)]
        crowd = ["notes/secret-%03d.txt" % i for i in range(150)]
        for names in (plain + protected, crowd + protected, crowd + plain + protected):
            enriched, act = self.patch(names)
            for sent in (enriched["write_paths"], act["file"]["paths"]):
                self.assertEqual(len(sent), 100)
                for name in (protected if names[0] != crowd[0] else protected[3:]):
                    self.assertIn(os.path.join(self.dir, name), sent)
            self.assertTrue(enriched["declared_goal"].endswith(
                ". %d files of this patch are not in the list the guard got." % (len(names) - 100)))
            self.assertLessEqual(units(enriched["declared_goal"]), 2000)

    def test_files_left_out_for_size_are_told_too(self):
        enriched, act = self.patch(["src/%s/%02d.ts" % ("d" * 200, i) for i in range(90)])
        shown = len(act["file"]["paths"])
        self.assertLess(shown, 90)
        self.assertEqual(enriched["write_paths"], act["file"]["paths"])
        self.assertIn(". %d files of this patch are not" % (90 - shown), enriched["declared_goal"])

    def test_a_patch_that_fits_says_nothing(self):
        self.assertNotIn("not in the list", self.patch(["a.ts", "b.ts"])[0]["declared_goal"])


if __name__ == "__main__":
    unittest.main()
