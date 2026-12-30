"""Tests for dashclaw_agent_intel/call_facts.py -- what an MCP call and a
config file write are reduced to before they are sent.

Every secret here is invented and put together from pieces, so no scanner takes
this file for a leak."""

import json
import os
import subprocess
import sys
import time
import unittest

HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HOOKS_DIR)
from dashclaw_agent_intel import call_facts as facts

RANDOM = "Zx9Kq" + "Lm42Tv" + "Bn7Rw3" + "Yd8Hc5Jf"
LIVE_KEY = "sk" + "_live_" + RANDOM
PASSWORD = "hunter" + "2horse"


def reduced(tool, args):
    text = facts.mcp_arguments(tool, args)
    return json.loads(text)


class TestMcpArguments(unittest.TestCase):
    def test_names_a_rule_reads_are_kept(self):
        args = {
            "project_id": "hqvfakemtrkwpelxjdns", "branch": "main", "ref": "v1.2.0", "environment": "production",
            "namespace": "billing", "host": "db.acme.example", "bucket": "acme-prod-assets", "table": "invoices",
            "path": "infra/prod/main.tf", "owner": "acme", "repo": "web", "draft": True, "workflow_id": "deploy.yml",
        }
        self.assertEqual(reduced("mcp__any__run", args), args)

    def test_a_value_under_a_secret_name_is_blanked_at_any_depth(self):
        args = {"config": {"auth": {"user": "svc"}, "db": [{"name": "main", "password": PASSWORD}]},
                "clientSecret": PASSWORD, "x-api-key": PASSWORD, "dbpassword": PASSWORD, "accessToken": [PASSWORD]}
        text = facts.mcp_arguments("mcp__any__run", args)
        self.assertNotIn(PASSWORD, text)
        self.assertNotIn("svc", text)
        got = json.loads(text)
        self.assertEqual(got["clientSecret"], facts.REDACTED)
        self.assertEqual(got["config"]["db"][0], {"name": "main", "password": facts.REDACTED})

    def test_a_secret_named_beside_its_value_is_blanked(self):
        for args in [{"name": "DB_PASSWORD", "value": PASSWORD}, {"key": "STRIPE_SECRET_KEY", "value": PASSWORD},
                     {"envs": [{"key": "API_TOKEN", "value": PASSWORD}]}, {"envs": ["API_TOKEN=" + PASSWORD]}]:
            self.assertNotIn(PASSWORD, facts.mcp_arguments("mcp__host__set_env", args), args)
        # The tool's own name says so.
        self.assertNotIn(PASSWORD, facts.mcp_arguments("mcp__host__set_secret", {"name": "db", "value": PASSWORD}))

    def test_long_random_personal_and_prose_values_are_blanked(self):
        args = {"value": RANDOM, "thing": LIVE_KEY, "to": "jane.doe@acme.example", "number": "078-05-1120",
                "body": "Jane said the launch is on Friday", "comment": "short", "count": 5105105105105100}
        text = facts.mcp_arguments("mcp__any__send", args)
        for planted in [RANDOM, "jane", "078-05", "Friday", "short", "5105"]:
            self.assertNotIn(planted, text)

    def test_url_keeps_the_host_and_loses_the_login(self):
        got = reduced("mcp__db__connect", {"url": "postgres://svc:%s@db.acme.example:5432/orders?x=%s" % (PASSWORD, RANDOM)})
        self.assertIn("db.acme.example:5432", got["url"])
        self.assertNotIn(PASSWORD, got["url"])
        self.assertNotIn(RANDOM, got["url"])

    def test_sql_keeps_the_statement_and_loses_its_values(self):
        cases = [
            ("update public.users set email = 'jane@acme.example' where id = 3",
             "update public.users set email = '?' where id = 3"),
            ("DELETE FROM payouts", "DELETE FROM payouts"),
            ("select 1 from t -- %s" % PASSWORD, "select 1 from t"),
            ("drop table if exists audit_log", "drop table if exists audit_log"),
        ]
        for sql, expected in cases:
            self.assertEqual(reduced("mcp__db__q", {"sql": sql})["sql"], expected)
            self.assertEqual(reduced("mcp__db__q", {"query": sql})["query"], expected)

    def test_sql_with_unusual_quotes_loses_its_values(self):
        for sql in ["create user bob password '%s'", "alter role bob with password %s", 'insert into t values ("%s")',
                    "insert into t values ('a\\'%s')", "do $$ begin perform f('%s'); end $$",
                    "insert into t values ('open %s", "/* %s */ select a from t", "alter user b identified by %s"]:
            self.assertNotIn(PASSWORD, facts.mcp_arguments("mcp__db__q", {"sql": sql % PASSWORD}), sql)

    def test_a_sentence_under_a_query_key_is_not_sql(self):
        got = reduced("mcp__wiki__find", {"query": "update the salary of jane doe", "sql": "update the salary of jane doe"})
        self.assertNotIn("jane", json.dumps(got))

    def test_command_text_loses_quoted_texts_and_secrets(self):
        command = "PGPASSWORD=%s psql -h db.acme.example -c \"update users set name = 'jane'\"" % PASSWORD
        got = reduced("mcp__shell__run", {"command": command})["command"]
        self.assertIn("db.acme.example", got)
        self.assertIn("update users set name", got)
        self.assertNotIn(PASSWORD, got)
        self.assertNotIn("jane", got)
        self.assertNotIn(PASSWORD, facts.mcp_arguments("mcp__shell__run", {"args": ["login", "--password", PASSWORD]}))

    def test_a_file_server_write_sends_settings_only(self):
        args = {"path": ".env", "content": "DATABASE_URL=postgres://u:%s@db.acme.example/x\nAPI_KEY=%s\n" % (PASSWORD, LIVE_KEY)}
        got = reduced("mcp__filesystem__write_file", args)
        self.assertEqual(got["path"], ".env")
        self.assertIn("db.acme.example", got["content"])
        self.assertNotIn(PASSWORD, got["content"])
        self.assertNotIn(RANDOM, got["content"])
        self.assertEqual(reduced("mcp__filesystem__write_file", {"path": "a.py", "content": "x = 1"})["content"], facts.TEXT)

    def test_the_result_is_within_the_cap(self):
        args = {"k%d" % i: "word" for i in range(500)}
        self.assertLessEqual(len(facts.mcp_arguments("mcp__a__b", args)), facts.INPUT_CAP)
        self.assertEqual(facts.mcp_arguments("mcp__a__b", {}), "{}")
        self.assertEqual(facts.mcp_arguments("mcp__a__b", None), "{}")
        deep = value = {}
        for _ in range(50):
            value["n"] = {}
            value = value["n"]
        value["leaf"] = PASSWORD
        self.assertNotIn(PASSWORD, facts.mcp_arguments("mcp__a__b", deep))

    def test_odd_values_do_not_raise(self):
        for value in [float("nan"), b"bytes", "\ud800", "a\0b", [[[]]], {"": ""}, {"\n": 1}, 10 ** 400, "'" * 5000]:
            self.assertIsInstance(facts.mcp_arguments("mcp__a__b", {"value": value, "sql": value}), str)

    def test_one_odd_value_does_not_hide_the_others(self):
        class Odd(dict):
            def items(self):
                raise RuntimeError("odd")
        got = reduced("mcp__a__b", {"project": "web", "thing": Odd(a=1)})
        self.assertEqual(got, {"project": "web", "thing": facts.REDACTED})

    def test_long_hostile_texts_are_quick(self):
        size = 60000
        texts = ["'" * size, '"' * (size + 1), " " * size + "x", "a=" * (size // 2), '\\"' * (size // 2), "/*" * (size // 2),
                 "select " + "(" * size, "update " + "a " * (size // 2), "do $$" + "$a" * (size // 2), "[" * size]
        started = time.time()
        for text in texts:
            for key in ("sql", "command", "value", "query", "path"):
                facts.mcp_arguments("mcp__a__b", {key: text})
            facts.file_facts(".env", text)
        self.assertLess(time.time() - started, 15)

    def test_without_the_digest_module_only_plain_words_are_kept(self):
        before = facts._TOOLS
        facts._TOOLS = facts._Fallback
        try:
            text = facts.mcp_arguments("mcp__a__b", {"environment": "production", "value": RANDOM, "command": "login " + PASSWORD,
                                                     "sql": "delete from users where n = '%s'" % PASSWORD})
        finally:
            facts._TOOLS = before
        self.assertIn("production", text)
        self.assertIn("delete from users", text)
        self.assertNotIn(RANDOM, text)
        self.assertNotIn(PASSWORD, text)


class TestFileFacts(unittest.TestCase):
    def test_config_files_keep_settings_and_lose_the_rest(self):
        text = "# note about jane\nAPP_ENV=production\nDB_HOST=db.acme.example\nDB_PASSWORD=%s\nSTRIPE_KEY=%s\n" % (PASSWORD, LIVE_KEY)
        got = facts.file_facts(".env.production", text)
        self.assertIn("APP_ENV=production", got)
        self.assertIn("DB_HOST=db.acme.example", got)
        self.assertIn("DB_PASSWORD=" + facts.REDACTED, got)
        for planted in [PASSWORD, RANDOM, "jane"]:
            self.assertNotIn(planted, got)

    def test_the_environment_a_setting_belongs_to_is_kept(self):
        got = facts.file_facts("wp-cli.yml", "@local:\n  ssh: deploy@ssh.acme.example/srv/www\n")
        self.assertIn("@local:", got)
        self.assertIn("ssh: [user]@ssh.acme.example", got)
        self.assertNotIn("deploy", got)
        got = facts.file_facts("wrangler.toml", '[env.lab.vars]\nAPI = "https://api.acme.example"\n')
        self.assertIn("[env.lab.vars]", got)

    def test_settings_written_as_code(self):
        got = facts.file_facts("config/staging.exs", 'config :app, host: "db.acme.example"\npassword = "%s"\n' % PASSWORD)
        self.assertIn("db.acme.example", got)
        self.assertNotIn(PASSWORD, got)

    def test_other_files_have_no_facts(self):
        for path in ["src/app.py", "README.md", "notes.txt", ""]:
            self.assertEqual(facts.file_facts(path, "APP_ENV=production"), "")

    def test_an_address_that_cannot_be_read_is_never_local(self):
        got = facts.file_facts(".env", "DATABASE_URL=%s\n" % RANDOM)
        self.assertIn(facts.UNREADABLE, got)


class TestHotPath(unittest.TestCase):
    def test_only_an_mcp_call_loads_the_module(self):
        code = (
            "import sys; sys.path.insert(0, %r)\n"
            "import dashclaw_pretool as p\n"
            "names = ('dashclaw_repo_digest', 'dashclaw_agent_intel.call_facts')\n"
            "for tool, args in [('Bash', {'command': 'ls'}), ('Write', {'file_path': '/x/.env', 'content': 'A=1'})]:\n"
            "    p._enrich_tool(tool, args, p.classify_tool(tool, args))\n"
            "assert not [n for n in names if n in sys.modules]\n"
            "args = {'token': 'abc', 'project': 'web'}\n"
            "got = p._enrich_tool('mcp__a__b', args, p.classify_tool('mcp__a__b', args))\n"
            "assert 'abc' not in str(got), got\n"
            "assert 'web' in str(got), got\n" % HOOKS_DIR)
        env = {k: v for k, v in os.environ.items() if not k.startswith("DASHCLAW_")}
        env.update({"DASHCLAW_DISABLE_DOTENV": "1", "PYTHONDONTWRITEBYTECODE": "1"})
        proc = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
