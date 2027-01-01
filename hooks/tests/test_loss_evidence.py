"""What the hooks look up for a call whose text does not say what it does: the
command behind `npm run`, where a schema push goes, and the SQL in a database
connector's tool call. Every case runs against the Python and the Node code."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HOOKS = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
if HOOKS not in sys.path:
    sys.path.insert(0, HOOKS)

from dashclaw_agent_intel import loss_evidence  # noqa: E402

NODE = shutil.which("node")
PACKAGE = {
    "scripts": {
        "db:push": "drizzle-kit push",
        "db:reset": "npm run db:push -- --force",
        "clean": "rm -rf dist",
        "predeploy": "npm run clean",
        "deploy": "vercel deploy",
        "test": "vitest",
        "loop": "npm run loop",
        "broken": 7,
    },
}
NODE_CODE = """
const e = require(process.argv[1] + '/dashclaw_agent_intel/loss_evidence.cjs');
const calls = JSON.parse(require('fs').readFileSync(0, 'utf8'));
const split = (text) => text.split(/&&|;/).map((p) => p.trim().split(/\\s+/));
process.stdout.write(JSON.stringify(calls.map(([name, ...a]) => {
  if (name === 'script') { const r = e.packageScript(split(a[0]), a[1], split); return [r.lines, r.where]; }
  if (name === 'host') return e.databaseHost(a[0], split(a[0]), a[1], a[2]);
  return e.sqlStatement(a[0]);
})));
"""


def split(text):
    return [part.split() for part in text.replace("&&", ";").split(";")]


def both(*call):
    """The answer of the Python code, after checking that Node gives the same."""
    name, *args = call
    if name == "script":
        lines, where = loss_evidence.package_script(split(args[0]), args[1], split)
        answer = [lines, where]
    elif name == "host":
        answer = loss_evidence.database_host(args[0], split(args[0]), args[1], args[2])
    else:
        answer = loss_evidence.sql_statement(args[0])
    if NODE:
        run = subprocess.run([NODE, "-e", NODE_CODE, HOOKS], input=json.dumps([call]), capture_output=True, text=True, timeout=30)
        assert run.returncode == 0, run.stderr
        assert json.loads(run.stdout) == [answer], (call, answer, run.stdout)
    return answer


class Folder(unittest.TestCase):
    def setUp(self):
        self.root = os.path.realpath(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.write("package.json", json.dumps(PACKAGE))
        os.makedirs(os.path.join(self.root, "src", "db"))

    def write(self, name, text):
        with open(os.path.join(self.root, name), "w", encoding="utf-8") as f:
            f.write(text)


class TestPackageScript(Folder):
    def lines(self, command, folder=None):
        return both("script", command, folder or self.root)[0]

    def test_a_script_is_read_from_package_json(self):
        for command in ("npm run db:push", "pnpm db:push", "yarn db:push", "yarn run db:push", "bun run db:push",
                        "npm run-script db:push", "CI=1 npm run db:push", "npm --silent run db:push"):
            self.assertEqual(self.lines(command), ["drizzle-kit push"], command)

    def test_it_is_found_from_a_folder_below_and_through_cd_and_prefix(self):
        self.assertEqual(self.lines("npm run db:push", os.path.join(self.root, "src", "db")), ["drizzle-kit push"])
        outside = os.path.dirname(self.root)
        name = os.path.basename(self.root)
        self.assertEqual(self.lines("cd %s && npm run db:push" % name, outside), ["drizzle-kit push"])
        self.assertEqual(self.lines("npm --prefix %s run db:push" % name, outside), ["drizzle-kit push"])
        self.assertEqual(self.lines("pnpm -C %s db:push" % name, outside), ["drizzle-kit push"])

    def test_added_words_reach_the_script(self):
        self.assertEqual(self.lines("npm run db:push -- --force"), ["drizzle-kit push --force"])
        self.assertEqual(self.lines("npm run db:push --force"), ["drizzle-kit push"])  # npm keeps this one
        self.assertEqual(self.lines("yarn db:push --force"), ["drizzle-kit push --force"])

    def test_scripts_that_run_scripts_are_followed(self):
        self.assertEqual(self.lines("npm run db:reset"), ["npm run db:push -- --force", "drizzle-kit push --force"])
        self.assertEqual(self.lines("npm run deploy"), ["npm run clean", "rm -rf dist", "vercel deploy"])
        self.assertLess(len(self.lines("npm run loop")), 10)

    def test_what_is_no_package_script_gives_nothing(self):
        for command in ("npm install", "npm ci", "yarn add left-pad", "npm run missing", "npm run broken", "npm", "git status",
                        "echo npm run db:push", "npm run toString"):
            self.assertEqual(self.lines(command), [], command)
        self.assertEqual(self.lines("npm test"), ["vitest"])

    def test_a_broken_package_json_gives_nothing(self):
        for text in ("{", "[]", "null", '{"scripts": []}'):
            self.write("package.json", text)
            self.assertEqual(self.lines("npm run db:push"), [], text)


class TestDatabaseHost(Folder):
    def host(self, command, environ=None):
        return both("host", command, [self.root], environ or {})

    def test_where_the_address_points(self):
        for address, answer in (
                ("postgres://u:p@db.prod.example:5432/app", "remote"), ("postgresql://u:p@10.0.0.4/app", "remote"),
                ("mysql://root@localhost:3306/app", "local"), ("postgres://u:p@127.0.0.1/app", "local"),
                ("postgres://u:p@postgres:5432/app", "local"), ("postgres://u:p@[::1]:5432/app", "local")):
            self.assertEqual(self.host("npx prisma db push", {"DATABASE_URL": address}), answer, address)
            self.write(".env", 'PORT=3000\nexport DATABASE_URL="%s"\n' % address)
            self.assertEqual(self.host("drizzle-kit push"), answer, address)
            os.remove(os.path.join(self.root, ".env"))
            self.assertEqual(self.host("DATABASE_URL=%s npx drizzle-kit push" % address), answer, address)

    def test_an_address_in_the_command_wins(self):
        self.write(".env", "DATABASE_URL=postgres://u:p@db.prod.example/app\n")
        self.assertEqual(self.host("DATABASE_URL=postgres://localhost/app npx prisma db push"), "local")

    def test_spare_databases_and_other_values_do_not_count(self):
        self.write(".env", "SHADOW_DATABASE_URL=postgres://u@db.prod.example/s\nAPI_URL=https://api.example\n# DATABASE_URL=postgres://u@x.example/a\n")
        self.assertIsNone(self.host("npx prisma db push"))

    def test_only_a_schema_push_is_looked_up(self):
        self.write(".env", "DATABASE_URL=postgres://u:p@db.prod.example/app\n")
        for command in ("npm test", "npx prisma generate", "npx prisma migrate dev", "drizzle-kit generate", "git push"):
            self.assertIsNone(self.host(command), command)


class TestSqlStatement(unittest.TestCase):
    def test_sql_that_changes_something(self):
        for given in ({"query": "DROP TABLE users"}, {"sql": "  -- tidy\nDELETE FROM users"}, {"statement": "/* x */ TRUNCATE users"},
                      {"query": "WITH gone AS (DELETE FROM users RETURNING *) SELECT 1"}, {"sql": "UPDATE users SET a = 1"},
                      {"project_id": "x", "query": "ALTER TABLE users DROP COLUMN a"}):
            text = next(v for k, v in given.items() if k != "project_id")
            self.assertEqual(both("sql", given), text)
        self.assertEqual(both("sql", {"queries": ["SELECT 1", "DROP TABLE a", "DROP TABLE b"]}), "DROP TABLE a;\nDROP TABLE b")

    def test_everything_else_is_left_alone(self):
        for given in ({"query": "SELECT * FROM users"}, {"query": "how to drop table users"}, {"query": "delete old invoices"},
                      {"query": "update on the invoice"}, {"text": "Please drop it off"}, {"body": "DROP TABLE users"},
                      {"query": None}, {"query": {"sql": "DROP TABLE users"}}, {}):
            self.assertIsNone(both("sql", given), given)


if __name__ == "__main__":
    unittest.main()
