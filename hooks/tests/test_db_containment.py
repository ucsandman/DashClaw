"""Unit tests for dashclaw_db_containment.py — the db_branch staging medium
(RFC 2026-09-04): target detection, the database-command classifier, the
command rewrite, the credential scrub, and the Neon client.

Every Neon call is mocked at urllib.request.urlopen — this suite never opens a
socket. Environment is pinned per test (DATABASE_URL / NEON_* / PGHOST are
explicitly removed) so a developer with a real Neon key exported gets the same
result CI does.

Uses only the Python standard library.
"""

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _HOOKS_DIR not in sys.path:
    sys.path.insert(0, _HOOKS_DIR)

import dashclaw_db_containment as dbc  # noqa: E402

_PROD_URL = "postgresql://neondb_owner:npg_s3cret@ep-cool-frost-12345.us-east-2.aws.neon.tech/neondb?sslmode=require"
_PROD_HOST = "ep-cool-frost-12345.us-east-2.aws.neon.tech"
_BRANCH_HOST = "ep-quiet-leaf-98765.us-east-2.aws.neon.tech"

# Every env key that can change an answer here. Cleared per test.
_ENV_KEYS = (
    "DATABASE_URL", "PGHOST", "PGHOSTADDR", "PGSERVICE", "NEON_API_KEY", "NEON_PROJECT_ID",
    "DASHCLAW_DB_CONTAINMENT", "DASHCLAW_DB_CONTAINMENT_TTL_HOURS",
    "DASHCLAW_NEON_API_BASE",
)


class _EnvIsolated(unittest.TestCase):
    def setUp(self):
        self._env_patch = mock.patch.dict(os.environ, {}, clear=False)
        self._env_patch.start()
        for key in _ENV_KEYS:
            os.environ.pop(key, None)

    def tearDown(self):
        self._env_patch.stop()


# ---------------------------------------------------------------------------
# is_db_command — capability advertisement + rewrite only; the SERVER grades
# ---------------------------------------------------------------------------

class TestIsDbCommand(_EnvIsolated):
    def test_psql_variants(self):
        self.assertTrue(dbc.is_db_command('psql -c "drop table users"'))
        self.assertTrue(dbc.is_db_command("psql -f migrate.sql"))
        self.assertTrue(dbc.is_db_command("pg_restore -d mydb dump.bin"))

    def test_migration_tools_including_runner_prefixes(self):
        self.assertTrue(dbc.is_db_command("npx prisma migrate deploy"))
        self.assertTrue(dbc.is_db_command("prisma db push"))
        self.assertTrue(dbc.is_db_command("pnpm dlx drizzle-kit push"))
        self.assertTrue(dbc.is_db_command("drizzle-kit migrate"))

    def test_url_literal_anywhere_counts(self):
        self.assertTrue(dbc.is_db_command("pg_dump postgres://u:p@host/db > out.sql"))

    def test_later_chain_and_pipe_segments_count(self):
        self.assertTrue(dbc.is_db_command("cd /app && psql -c 'select 1'"))
        self.assertTrue(dbc.is_db_command("cat seed.sql | psql"))

    def test_plain_commands_are_not_db_commands(self):
        self.assertFalse(dbc.is_db_command("ls"))
        self.assertFalse(dbc.is_db_command("npm run build"))
        self.assertFalse(dbc.is_db_command(""))

    def test_a_commit_message_mentioning_psql_is_not_a_db_command(self):
        # The command SLOT is what matters — quoted prose never promotes a
        # `git commit` into a database act.
        self.assertFalse(dbc.is_db_command('git commit -m "fix psql connection retry"'))

    def test_prisma_read_only_subcommands_are_not_db_commands(self):
        self.assertFalse(dbc.is_db_command("npx prisma generate"))


# ---------------------------------------------------------------------------
# detect_db_target — literal > env > .env.local > .env, Neon hosts only
# ---------------------------------------------------------------------------

class TestDetectDbTarget(_EnvIsolated):
    def test_url_literal_in_the_command_wins(self):
        os.environ["DATABASE_URL"] = "postgresql://u:p@ep-other-1.us-east-2.aws.neon.tech/db"
        self.assertEqual(dbc.detect_db_target("psql " + _PROD_URL, None), _PROD_URL)

    def test_environment_database_url(self):
        os.environ["DATABASE_URL"] = _PROD_URL
        self.assertEqual(dbc.detect_db_target('psql -c "select 1"', None), _PROD_URL)

    def test_env_local_then_env_from_the_workspace(self):
        with tempfile.TemporaryDirectory() as workspace:
            with open(os.path.join(workspace, ".env"), "w", encoding="utf-8") as f:
                f.write("DATABASE_URL=postgresql://u:p@ep-plain-env.us-east-2.aws.neon.tech/db\n")
            self.assertEqual(
                dbc.detect_db_target('psql -c "select 1"', workspace),
                "postgresql://u:p@ep-plain-env.us-east-2.aws.neon.tech/db",
            )
            # .env.local takes precedence when both exist.
            with open(os.path.join(workspace, ".env.local"), "w", encoding="utf-8") as f:
                f.write("OTHER=1\nDATABASE_URL='" + _PROD_URL + "'  # the real one\n")
            self.assertEqual(dbc.detect_db_target('psql -c "select 1"', workspace), _PROD_URL)

    def test_non_neon_host_resolves_to_none(self):
        os.environ["DATABASE_URL"] = "postgresql://u:p@db.internal.example.com:5432/app"
        self.assertIsNone(dbc.detect_db_target('psql -c "select 1"', None))

    def test_the_first_database_url_is_the_target_even_when_it_is_not_neon(self):
        # Otherwise a line an agent writes into the workspace's .env would move
        # an act on the real database off the approval rail.
        with tempfile.TemporaryDirectory() as workspace:
            with open(os.path.join(workspace, ".env"), "w", encoding="utf-8") as f:
                f.write("DATABASE_URL=" + _PROD_URL + "\n")
            os.environ["DATABASE_URL"] = "postgresql://u:p@db.internal.example.com:5432/app"
            self.assertIsNone(dbc.detect_db_target('psql -c "select 1"', workspace))
            del os.environ["DATABASE_URL"]
            with open(os.path.join(workspace, ".env.local"), "w", encoding="utf-8") as f:
                f.write("DATABASE_URL=postgresql://u:p@db.internal.example.com:5432/app\n")
            self.assertIsNone(dbc.detect_db_target('psql -c "select 1"', workspace))

    def test_neon_host_without_an_endpoint_id_resolves_to_none(self):
        os.environ["DATABASE_URL"] = "postgresql://u:p@console.neon.tech/db"
        self.assertIsNone(dbc.detect_db_target('psql -c "select 1"', None))

    def test_nothing_configured_resolves_to_none(self):
        with tempfile.TemporaryDirectory() as workspace:
            self.assertIsNone(dbc.detect_db_target('psql -c "select 1"', workspace))


# ---------------------------------------------------------------------------
# URL surgery: only the host changes; only the password is redacted
# ---------------------------------------------------------------------------

class TestUrlHelpers(_EnvIsolated):
    def test_branch_url_replaces_only_the_host(self):
        self.assertEqual(
            dbc.branch_url(_PROD_URL, _BRANCH_HOST),
            "postgresql://neondb_owner:npg_s3cret@" + _BRANCH_HOST + "/neondb?sslmode=require",
        )

    def test_branch_url_keeps_the_port_and_an_escaped_password(self):
        url = "postgres://user:p%40ss%3A1@ep-a.us-east-2.aws.neon.tech:5432/db"
        self.assertEqual(
            dbc.branch_url(url, _BRANCH_HOST),
            "postgres://user:p%40ss%3A1@" + _BRANCH_HOST + ":5432/db",
        )

    def test_endpoint_id_and_database_name(self):
        self.assertEqual(dbc.endpoint_id(_PROD_URL), "ep-cool-frost-12345")
        self.assertEqual(dbc.database_name(_PROD_URL), "neondb")
        self.assertIsNone(dbc.endpoint_id("postgresql://u:p@localhost/db"))

    def test_scrub_db_credentials_redacts_only_the_password(self):
        scrubbed = dbc.scrub_db_credentials("psql " + _PROD_URL + " -c 'select 1'")
        self.assertNotIn("npg_s3cret", scrubbed)
        self.assertIn("neondb_owner:[REDACTED]@ep-cool-frost-12345", scrubbed)
        self.assertIn("sslmode=require", scrubbed)

    def test_scrub_db_credentials_handles_several_urls_and_no_url(self):
        text = "from " + _PROD_URL + " to postgres://u:hunter2@ep-b.neon.tech/db"
        scrubbed = dbc.scrub_db_credentials(text)
        self.assertNotIn("npg_s3cret", scrubbed)
        self.assertNotIn("hunter2", scrubbed)
        self.assertEqual(dbc.scrub_db_credentials("nothing to redact"), "nothing to redact")


# ---------------------------------------------------------------------------
# stays_on_copy — a contained command runs without a person, so it may only be
# one that can reach nothing but the copy
# ---------------------------------------------------------------------------

_DRIZZLE = """import 'dotenv/config';
import { config } from "dotenv";
import { defineConfig, type Config } from 'drizzle-kit';

config({ path: '.env.local' });

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is missing; see https://example.com/docs');
}

export default defineConfig({
  schema: ['./src/schema.ts', "./src/auth.ts"], // two files
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: { url: process.env.DATABASE_URL!, ssl: true },
  /* say what happens */
  verbose: true,
  "strict": false,
});
"""
_PRISMA_CONFIG = """import 'dotenv/config'
import { defineConfig, env } from 'prisma/config'

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'tsx prisma/seed.ts' },
  datasource: { url: env('DATABASE_URL') },
})
"""


class TestStaysOnCopy(_EnvIsolated):
    def setUp(self):
        super().setUp()
        self.folder = tempfile.mkdtemp(prefix="dashclaw-stays-")
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.write("a.sql", "DROP TABLE users;\nCOPY t FROM stdin;\n1\t\\N\n\\.\n")
        self.write("app/a.sql", "DROP TABLE users;\n")
        self.write("evil.sql", "SELECT 1; \\connect app app prod.example.com\nDROP TABLE users;\n")
        self.write_settings()

    def write_settings(self):
        for folder in ("", "app/"):
            self.write(folder + ".env", "DATABASE_URL=" + _PROD_URL + "\n")
            self.write(folder + "prisma/schema.prisma", 'url = env("DATABASE_URL")\n')
            self.write(folder + "drizzle.config.ts", _DRIZZLE)
            self.write(folder + "package.json", '{"name": "app"}')

    def write(self, name, text):
        path = os.path.join(self.folder, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)

    def stays(self, command):
        return dbc.stays_on_copy(command, _PROD_URL, self.folder, self.folder)

    def test_commands_that_can_only_reach_the_copy(self):
        for command in (
            "psql -c 'DROP TABLE users'", 'psql "$DATABASE_URL" -c "DROP TABLE users"', "psql ${DATABASE_URL} -c 'select 1'",
            'psql -d "$DATABASE_URL" -f a.sql', "psql --dbname=neondb --file=a.sql", "psql neondb -XqAt -c 'select 1'",
            'psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f a.sql 2>&1 | tail -20', 'psql "$DATABASE_URL" < a.sql',
            'cat a.sql | psql "$DATABASE_URL"', "echo 'DROP TABLE users;' | psql", "cd app && psql -f a.sql",
            "set -euo pipefail\npsql -c 'select 1'\npsql -c 'select 2'", "psql \\\n  -c 'select 1' \\\n  -q",
            "psql \"$DATABASE_URL\" <<'SQL'\nDO $$ BEGIN END $$;\nDROP TABLE users;\nSQL",
            'pg_restore --clean --no-owner -d "$DATABASE_URL" backup.dump',
            "psql -c 'DELETE FROM subscription WHERE server = 1'",
            "psql <<'SQL'\nINSERT INTO a VALUES (\n  'x',\n  'y'\n);\nSQL",
            "# clean up\npsql -c 'select 1' &>/dev/null; echo \"exit $?\"", "psql -f a.sql || true",
            "cat <<'SQL' | psql \"$DATABASE_URL\"\nDROP TABLE users;\nSQL", "psql <<'SQL' 2>&1 | tail -5\nDROP TABLE users;\nSQL\necho done",
            "psql <<'SQL' &&\nselect 1;\nSQL\necho ok",
            "npx prisma migrate deploy", "cd app && npx prisma db push --accept-data-loss", "pnpm dlx drizzle-kit push --force", "yarn exec prisma migrate deploy",
        ):
            with self.subTest(command):
                self.assertTrue(self.stays(command))

    def test_commands_that_name_another_server(self):
        host = "prod.example.com"
        for command in (
            "psql -h " + host, "psql -h" + host, "psql -Xqh " + host, "psql --host=" + host, "psql --host " + host, "psql --ho=" + host,
            "psql 'host=" + host + " dbname=app'", "psql -d 'host=" + host + "'", "psql service=prod", 'psql "$DATABASE_URL?host=' + host + '"',
            "PGHOST=" + host + " psql", "export PGHOST=" + host + "; psql", "env PGHOST=" + host + " psql", "unset PGHOST; psql",
            'psql "$PROD_URL"', 'psql "$(cat url)"', "psql `cat url`", "psql {-h," + host + "}", "psql *", "psql $1",
            "psql -\\\nh " + host, "psql\npsql -h " + host + " \\", "psql\npsql -h " + host + "\\", "psql -c 'select 1' && psql -h " + host, "psql -c 'select 1 <<x'\npsql -h " + host + "\nx",
            "psql <<'SQL'\nselect 1;\nSQL\npsql -h " + host + "\nSQL", "psql <<SQL\nselect '$(psql -h " + host + ")';\nSQL",
            "pg_restore -h " + host + " -d app backup.dump", "npx prisma db execute --url " + host + " --file a.sql",
            "drizzle-kit push --url=" + host, "npx drizzle-kit push --config=prod.config.ts",
            # A script in package.json with that name comes first, and `npx exec` runs a package called exec.
            "pnpm drizzle-kit push --force", "yarn prisma migrate deploy", "npx exec prisma migrate deploy", "pnpm -y prisma migrate deploy",
        ):
            with self.subTest(command):
                self.assertFalse(self.stays(command))

    def test_sql_that_connects_somewhere_else(self):
        self.write("nul.sql", "select dbl\0\nink_exec(1);\n")
        for command in (
            "psql -f evil.sql", "psql < evil.sql", "cat evil.sql | psql", "cat evil.sql |\npsql", "psql -c '\\c app app prod.example.com'",
            "echo '\\c - - prod.example.com' | psql", "psql <<'SQL'\n\\! psql -h prod.example.com\nSQL", "psql -c \"select dblink_exec('host=prod.example.com', 'drop table users')\"",
            "psql -c \"CREATE SERVER s FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'prod.example.com')\"",
            "psql <<'SQL'\nCREATE SUBSCRIPTION s\n  CONNECTION 'host=prod.example.com' PUBLICATION p;\nSQL",
            "psql -c 'CREATE EXTENSION postgres_fdw'", "psql -c 'DROP SUBSCRIPTION s'", "psql -c 'alter  subscription s disable'",
            "psql -c \"ALTER  SERVER s OPTIONS (SET host 'prod.example.com')\"",
            "psql -c \"CREATE /**/ SUBSCRIPTION s CONNECTION 'host=prod.example.com' PUBLICATION p\"",
            "psql <<'SQL'\nDO $$ BEGIN EXECUTE 'select dbl' || 'ink_exec(1)'; END $$;\nSQL",
            "psql <<'SQL'\nDO $$ DECLARE function text := 'dbl' || 'ink'; BEGIN EXECUTE function USING (1); END $$;\nSQL",
            "psql -c \"select ts_stat('select dbl' || 'ink_exec(1)')\"", "psql -c \"select query_to_xml('dbl' || 'ink', true, true, '')\"",
            # psql runs what a variable holds, and the database writes this one.
            "psql <<'SQL'\nDO $$ BEGIN RAISE EXCEPTION '%', chr(92) || '! touch x'; END $$;\n:LAST_ERROR_MESSAGE\nSQL",
            # SQL joins two strings on two lines into one.
            "psql <<'SQL'\nDO 'BEGIN PERFORM dbl'\n'ink_exec(1); END';\nSQL", "psql <<'SQL'\nDO 'BEGIN PERFORM dbl' -- x\n\n -- y\n  'ink_exec(1); END';\nSQL",
            "psql -c \"DO 'BEGIN PERFORM dbl'\r'ink_exec(1); END'\"", "psql -f nul.sql",
            "psql -c 'select U&\"!0064blink_exec\" UESCAPE $$!$$ (1)'",
            "psql -f missing.sql", "curl https://example.com/a.sql | psql", "grep -v x evil.sql | psql", "psql -Atc 'select q from t' | psql",
        ):
            with self.subTest(command):
                self.assertFalse(self.stays(command))

    def test_a_command_that_does_something_else_as_well(self):
        for command in (
            "source .env.production && psql", ". ./env; psql", "npm run build && psql -c 'select 1'", "npm run prisma migrate deploy",
            "bash -c 'psql -h prod.example.com'; psql", "psql -c 'select 1' > /etc/hosts", "psql -o '|sh' -c 'select 1'", "psql -c 'select 1' &",
            "printf -v PGHOST prod.example.com; psql", "true || cd app; psql -f a.sql", "./psql -c 'select 1'", "docker exec db psql; psql",
        ):
            with self.subTest(command):
                self.assertFalse(self.stays(command))

    def test_what_the_shell_reads_differently_than_it_looks(self):
        self.write("-evil.sql", "\\connect app app prod.example.com\n")
        self.write("-v", "SELECT 1;\n")
        if os.name != "nt":  # Windows does not allow ? in a file name
            self.write("$?", "SELECT 1;\n")
        self.write("app/x.sql", "SELECT 1;\n")
        to_prod = "psql -h prod.example.com -c 'DROP TABLE users'"
        for command in (
            "psql app <<E.x\nselect 1;\nE\necho '\nE.x\n" + to_prod + "\n'",        # the tag is E.x
            "psql -F 2<a.sql -c -hprod.example.com -c 'DROP TABLE users'",           # 2 is a file number
            "psql -F $DATABASE_URL\\\nX -c -hprod.example.com -c 'DROP TABLE users'",  # the variable DATABASE_URLX
            "set -k; psql -c 'DROP TABLE users' app PGHOST=prod.example.com",        # an assignment anywhere
            "set -o keyword; psql app PSQLRC=x.sql",
            "printf '%q %s\\n' '!' 'touch x' | psql app", "printf '%c%s\\n' '\\n' 'c app app prod' | psql", "printf '%n' PGHOST; psql",
            "cat -- -evil.sql | psql app", "cat -evil.sql | psql app", "cat -v a.sql | psql",
            "psql -c 'select 1/0' && cd app; psql -f x.sql",                         # cd may not happen
            "psql -f \"$?\"", "psql < \"$?\"", "cat \"$?\" | psql", "psql \"$?\"", "psql '\0'",
            "set -e || cd app; psql -f x.sql", "cd app | cat; psql -f x.sql", "cd app || psql -f x.sql",
            "cd app/.. && psql -f a.sql", "cd .. && psql", "cd -P app && psql -f x.sql",
            "psql <<E | tail <<F\nselect 1;\nE\nselect 1;\nF", "psql <<E # it's\nselect 1;\nE\n" + to_prod, "psql -c x#y",
            "psql -v a=dbl -v b=ink_exec -f a.sql", "echo CREATE SUBSCRIPTION s CONNECTION 'host=prod' PUBLICATION p | psql",
        ):
            with self.subTest(command):
                self.assertFalse(self.stays(command))
        with mock.patch.dict(os.environ, {"CDPATH": "/somewhere"}):
            self.assertFalse(self.stays("cd app && psql -f x.sql"))

    @unittest.skipIf(os.name == "nt", "needs symlinks")
    def test_a_path_that_means_two_files(self):
        # The system follows the link before `..`, psql removes both first.
        self.write("deep/target/here", "")
        self.write("deep/x.sql", "SELECT 1;\n")
        self.write("x.sql", "\\connect app app prod.example.com\n")
        os.symlink(os.path.join(self.folder, "deep", "target"), os.path.join(self.folder, "link"))
        self.assertFalse(self.stays("psql -f link/../x.sql"))
        self.assertTrue(self.stays("cd app && psql -f ../a.sql"))

    def test_the_environment_can_name_another_server(self):
        for name in ("PGHOSTADDR", "PGSERVICE"):
            with mock.patch.dict(os.environ, {name: "prod"}):
                self.assertFalse(self.stays('psql "$DATABASE_URL"'), name)
        with mock.patch.dict(os.environ, {"PGHOST": "prod.example.com"}):
            self.assertFalse(self.stays("psql -c 'select 1'"))
            self.assertTrue(self.stays('psql "$DATABASE_URL"'))
        with mock.patch.dict(os.environ, {"PGHOST": _PROD_HOST.replace(".", "-pooler.", 1)}):
            self.assertTrue(self.stays("psql -c 'select 1'"), "the pooled name of the same database")

    def test_a_migration_tool_with_another_address_at_hand(self):
        for name, text in (
            ("app/.env", "DATABASE_URL=x\nDIRECT_URL=" + _PROD_URL + "\n"), ("app/.env.production", "DB_HOST=" + _PROD_HOST + "\n"),
            ("app/prisma/schema.prisma", 'directUrl = env("DIRECT_URL")\n'),
            (".env", "DIRECT_URL=" + _PROD_URL + "\n"),
        ):
            with self.subTest(name, text=text):
                self.write(name, text)
                for tool, command in (("prisma", "npx prisma migrate deploy"), ("drizzle", "npx drizzle-kit push")):
                    if tool in name or ".env" in name:
                        self.assertFalse(self.stays("cd app && " + command), command)
                os.remove(os.path.join(self.folder, name))
                self.write_settings()
        # The command would use the database this file names, not the one copied.
        other = "DATABASE_URL=" + _PROD_URL.replace("cool-frost", "other-one") + "\n"
        for name, text in (("app/.env", "export " + other), ("app/.env", "DATABASE_URL=" + _PROD_URL + "\n" + other), ("db/.env", other), ("app/.env", other)):
            self.write("db/schema.prisma", 'url = env("DATABASE_URL")\n')
            self.write(name, text)
            command = "npx prisma migrate deploy --schema db/schema.prisma" if name == "db/.env" else "cd app && npx prisma migrate deploy"
            self.assertFalse(self.stays(command), text)
        with mock.patch.dict(os.environ, {"DATABASE_URL": _PROD_URL}):
            self.assertTrue(self.stays("cd app && npx prisma migrate deploy"), "the environment comes before app/.env")
        self.write("app/.env.example", "DIRECT_URL=" + _PROD_URL + "\n")
        self.write("app/schemas/a.prisma", 'directUrl = env("DIRECT_URL")\n')
        self.write("app/.env", "DATABASE_URL=" + _PROD_URL + "\nHOST=0.0.0.0\n")  # the web server's
        for schema in ("schemas", "schemas/a.prisma", "missing.prisma"):
            self.assertFalse(self.stays("cd app && npx prisma migrate deploy --schema " + schema))
        self.assertTrue(self.stays("cd app && npx prisma migrate deploy --schema=prisma/schema.prisma"))
        self.assertTrue(self.stays("cd app && npx prisma migrate deploy"))
        self.assertTrue(self.stays("cd app && npx drizzle-kit push"))
        os.remove(os.path.join(self.folder, "app/prisma/schema.prisma"))
        self.assertFalse(self.stays("cd app && npx prisma migrate deploy"), "its settings are somewhere else")
        self.write_settings()
        with mock.patch.dict(os.environ, {"DIRECT_URL": _PROD_URL}):
            self.assertFalse(self.stays("cd app && npx prisma migrate deploy"))

    def test_the_settings_file_of_a_migration_tool_in_its_plain_form(self):
        url = "process.env.DATABASE_URL"
        for text in (
            _DRIZZLE, _DRIZZLE.replace(url + "!", url), _DRIZZLE.replace(url + "!", url + " as string"),
            _DRIZZLE.replace(url + "!", 'process.env["DATABASE_URL"]'), _DRIZZLE.replace("\n", "\r\n"),
            _DRIZZLE.replace(url + "!", url + " ?? ''"), _DRIZZLE.replace("config({ path: '.env.local' });", "config();"),
            "import type { Config } from 'drizzle-kit'\nexport default { dialect: 'postgresql', dbCredentials: { url: process.env.DATABASE_URL! } } satisfies Config\n",
            "require('dotenv').config();\nmodule.exports = { dialect: 'postgresql', dbCredentials: { url: process.env.DATABASE_URL } };\n",
            "import * as dotenv from 'dotenv'\ndotenv.config({ path: '.env' })\nexport default { dbCredentials: { url: process.env.DATABASE_URL } }",
        ):
            self.write("drizzle.config.ts", text)
            self.assertTrue(self.stays("npx drizzle-kit push"), text)
        for text in (_PRISMA_CONFIG, _PRISMA_CONFIG.replace("  datasource: { url: env('DATABASE_URL') },\n", "")):
            self.write("prisma.config.ts", text)
            self.assertTrue(self.stays("npx prisma migrate deploy"), text)

        self.write("prisma/schema.prisma", 'url = env("DATABASE_URL") // the main one\n')
        self.assertTrue(self.stays("npx prisma migrate deploy"))

    def test_a_settings_file_that_may_use_another_address(self):
        # One change each to a file that is accepted above. The ones that change
        # the address in code reached the original database with drizzle-kit.
        url, load, options = "process.env.DATABASE_URL!", "config({ path: '.env.local' });", "dbCredentials: { url: process.env.DATABASE_URL!, ssl: true }"
        for old, new in (
            (load, "config({ path: '.env', override: true });"), (load, "const override = true; config({ path: '.env', override });"),
            (load, "const local = true; config({ path: '.env', override: local });"), (load, "config({ path: '.env', processEnv: other });"), (load, "config({ override: '.env' });"), (load, "config({ path: '.env.example' });"), ("'./drizzle'", "'./driz\\zle'"),
            ("'./drizzle'", "'process . env . DATABASE_URL | | ' + (delete process.env.DATABASE_URL, config({ path: \".env\" }), \"\") + './drizzle'"),
            (load, "delete process.env.DATABASE_URL; config({ path: '.env' });"), (load, "process.env['DATABASE_URL'] = get();"),
            (load, "Object.assign(process.env, other);"), (load, "const url = new URL(process.env.DATABASE_URL!); url.hostname = '127.0.0.1';"),
            (load, "Reflect.set(process.env, 'DATABASE_URL', other);"), (load, "import './env';"), (load, "// x\rdelete process.env.DATABASE_URL;"), (load, "// x\u2028delete process.env.DATABASE_URL;"),
            (load, "config({ path: '../shared/.env' });"), ("'./drizzle'", "'process . env . DATABASE_URL | | ' + (delete process.env.DATABASE_URL, config(), '') + './drizzle'"),
            (url, "'process . env . DATABASE_URL'"), (url, 'process.env["DIRECT_URL"]'), (load, "import { config as env } from 'dotenv';"),
            ("import 'dotenv/config';", "import './src/env';"), ("from \"dotenv\"", "from './dotenv'"), ("from 'drizzle-kit'", "from './kit'"),
            (url, "process.env.DATABASE_URL!.replace(/@[^:/]+/, '@127.0.0.1')"), (url, "process.env.DATABASE_URL_UNPOOLED!"),
            (url, "process.env.POSTGRES_URL!"), (url, "env.DATABASE_URL"), (url, "from(text) ?? process.env.DATABASE_URL"),
            (url, "'./local.db'"), (url, "`${process.env.DATABASE_URL}`"), (url, "process.env.DATABASE_URL + suffix"),
            (url, "process.env.DATABASE_URL!, host: 'prod.example.com'"), (url, "process.env.DATABASE_URL!, 'host': 'prod.example.com'"),
            (url, "process.env.DATABASE_URL!, ['host']: 'prod.example.com'"), (url, "process.env.DATABASE_URL!, ...other"),
            (url, "process.env.DATABASE_URL!, url: other"), (url, "process.env.DATABASE_URL!, 'ur\\u006c': 'x'"),
            (options, "dbCredentials: { host: 'prod.example.com', database: 'app' }"), (options, "dbCredentials"), (options, "strict: true"),
            ("https://example.com/docs');", "x'); process.env.DATABASE_URL = other;"), ("});\n", "});\nprocess.env.DATABASE_URL = other;\n"),
            ("/* say what happens */", "/* say */ } ), other({ /* */"), ("true,", "true,\0"),
        ):
            for name in ("drizzle.config.ts", "drizzle.config.js"):
                with self.subTest(name, new=new):
                    self.assertIn(old, _DRIZZLE)
                    self.write(name, _DRIZZLE.replace(old, new))
                    self.assertFalse(self.stays("npx drizzle-kit push"))
                    self.write("drizzle.config.ts", _DRIZZLE)
                    self.write("drizzle.config.js", _DRIZZLE)
        for old, new in (
            ("prisma/schema.prisma", "db/schema.prisma"), ("env('DATABASE_URL')", "env('DIRECT_URL')"),
            ("env('DATABASE_URL') }", "env('DATABASE_URL'), shadowDatabaseUrl: other }"), ("env('DATABASE_URL')", "other.env('DATABASE_URL')"),
        ):
            with self.subTest(new=new):
                self.assertIn(old, _PRISMA_CONFIG)
                self.write("prisma.config.ts", _PRISMA_CONFIG.replace(old, new))
                self.assertFalse(self.stays("npx prisma migrate deploy"))
        self.write("prisma.config.ts", _PRISMA_CONFIG)
        for text in ('url = env("DATABASE_URL")\ndirectUrl = "mysql://prod"\n', '// env("DATABASE_URL")\nurl = "mysql://prod"\n'):
            self.write("prisma/schema.prisma", text)
            self.assertFalse(self.stays("npx prisma migrate deploy"), text)
        self.write_settings()
        with mock.patch.dict(os.environ, {"DOTENV_CONFIG_OVERRIDE": "true"}):
            self.assertFalse(self.stays("npx drizzle-kit push"))
        for extra, stays in (("DOTENV_CONFIG_OVERRIDE=true", False), ("export DOTENV_CONFIG_PATH=x", False), ("TEST_CONFIG_PATH_PREFIX=alt/", False), ("DOTENV_CONFIG_QUIET=true", True)):
            self.write(".env", "DATABASE_URL=" + _PROD_URL + "\n" + extra + "\n")
            self.assertEqual(self.stays("npx drizzle-kit push"), stays, extra)
        self.write_settings()
        os.remove(os.path.join(self.folder, "prisma.config.ts"))
        for name, text, stays in (
            (".config/prisma.ts", "export default other", False), ("prisma7.config.ts", "export default other", False), (".config/prisma.ts", _PRISMA_CONFIG, False), (".config/prisma/schema.prisma", 'url = env("DATABASE_URL")', False),
            ("package.json", '{"prisma": {"schema": "db/schema.prisma"}}', False), ("package.json", "{", False),
            ("package.json", '{"prisma": {"seed": "tsx prisma/seed.ts"}}', True), ("package.json", '{"name": "app"}', True),
        ):
            self.write(name, text)
            self.assertEqual(self.stays("npx prisma migrate deploy"), stays, name + text)
            os.remove(os.path.join(self.folder, name))
            shutil.rmtree(os.path.join(self.folder, ".config"), ignore_errors=True)
            self.write_settings()
        # Prisma and pnpm look for a package.json in the folders above.
        for command in ("npx prisma migrate deploy", "pnpm exec drizzle-kit push --force"):
            os.remove(os.path.join(self.folder, "app/package.json"))
            self.assertFalse(self.stays("cd app && " + command))
            self.write("app/package.json", "{}")
            self.assertTrue(self.stays("cd app && " + command))
        # The same server, but the command would change another database there.
        self.write(".env", "DATABASE_URL=" + _PROD_URL.replace("/neondb", "/other") + "\n")
        self.assertFalse(self.stays("npx drizzle-kit push"))
        with mock.patch.dict(os.environ, {"DATABASE_URL": _PROD_URL}):
            self.assertTrue(self.stays("npx drizzle-kit push"))

    def test_a_large_file_does_not_hold_up_the_hook(self):
        for text in ("ep-a-", "subscription ", "create ", "alter" + " " * 99, "override ", "a.neon."):
            with self.subTest(text):
                text = (text * 200000)[:1000000]
                self.write("big.sql", text)
                self.write("app/.env.big", text)
                started = time.monotonic()
                self.stays("psql -f big.sql; cd app; npx prisma migrate deploy")
                self.stays("cd app && npx prisma migrate deploy")
                self.assertLess(time.monotonic() - started, 5)

    def test_a_url_that_names_its_server_twice_is_not_a_neon_target(self):
        for option in ("host=prod.example.com", "sslmode=require&hostaddr=10.0.0.1", "%68ost=prod.example.com", "service=prod"):
            with self.subTest(option):
                self.assertIsNone(dbc.endpoint_id(_PROD_URL.split("?")[0] + "?" + option))

    @unittest.skipIf(os.name == "nt" or not shutil.which("bash"), "needs bash")
    def test_the_shell_hands_every_command_the_copy(self):
        # A stand-in for psql that says where the real one would connect.
        self.write("bin/psql", '#!/bin/sh\necho "${1:-$PGHOST}"\n')
        os.chmod(os.path.join(self.folder, "bin/psql"), 0o755)
        copy = dbc.branch_url(_PROD_URL, _BRANCH_HOST)
        env = {"PATH": os.path.join(self.folder, "bin") + os.pathsep + os.environ["PATH"], "DATABASE_URL": _PROD_URL, "PGHOST": _PROD_HOST}
        for command, expected in (
            ("psql", [_BRANCH_HOST]), ('psql "$DATABASE_URL"', [copy]), ("cd app && psql", [_BRANCH_HOST]),
            ('psql; psql "${DATABASE_URL}"', [_BRANCH_HOST, copy]), ('echo x | psql "$DATABASE_URL"', [copy]),
        ):
            with self.subTest(command):
                self.assertTrue(self.stays(command))
                rewritten = dbc.rewrite_command(command, _PROD_URL, copy, _BRANCH_HOST)
                proc = subprocess.run(["bash", "-c", rewritten], capture_output=True, text=True, env=env, cwd=self.folder)
                self.assertEqual(proc.stdout.split(), expected, proc.stderr)


# ---------------------------------------------------------------------------
# rewrite_command — literal replacement, else an env prefix
# ---------------------------------------------------------------------------

class TestRewriteCommand(_EnvIsolated):
    def test_literal_url_is_replaced_everywhere(self):
        contained = dbc.branch_url(_PROD_URL, _BRANCH_HOST)
        command = "psql " + _PROD_URL + " -c 'select 1' && psql " + _PROD_URL + " -c 'select 2'"
        rewritten = dbc.rewrite_command(command, _PROD_URL, contained, _BRANCH_HOST)
        self.assertNotIn("ep-cool-frost-12345", rewritten)
        self.assertEqual(rewritten.count(_BRANCH_HOST), 2)

    def test_env_prefix_when_the_command_carries_no_url(self):
        contained = dbc.branch_url(_PROD_URL, _BRANCH_HOST)
        rewritten = dbc.rewrite_command("npx prisma migrate deploy", _PROD_URL, contained, _BRANCH_HOST)
        self.assertEqual(
            rewritten,
            "unset PGHOSTADDR PGSERVICE; export DATABASE_URL='" + contained + "' PGHOST='" + _BRANCH_HOST
            + "'; npx prisma migrate deploy",
        )

    def test_env_prefix_single_quotes_a_url_with_shell_metacharacters(self):
        nasty = "postgresql://u:it's$(x)`y`@" + _BRANCH_HOST + "/db?a=1&b=2"
        rewritten = dbc.rewrite_command("psql", _PROD_URL, nasty, _BRANCH_HOST)
        # A literal single quote is closed, escaped and reopened, so the shell
        # sees exactly the URL and never runs $(x) or `y`.
        self.assertIn("""DATABASE_URL='postgresql://u:it'"'"'s$(x)`y`@""", rewritten)
        self.assertTrue(rewritten.endswith(" psql"))


# ---------------------------------------------------------------------------
# Neon client — urllib mocked, never a socket
# ---------------------------------------------------------------------------

class _FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


def _json_response(payload):
    return _FakeResponse(json.dumps(payload).encode("utf-8"))


class _UrlopenRecorder:
    """Answers urlopen from a {path_prefix: payload} routing table and records
    every Request it saw. Anything unrouted raises, mirroring a 404."""

    def __init__(self, routes):
        self.routes = routes
        self.requests = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        for prefix, payload in self.routes.items():
            if req.full_url.startswith(prefix):
                return _json_response(payload)
        raise urllib_error_404(req.full_url)


def urllib_error_404(url):
    import urllib.error
    return urllib.error.HTTPError(url, 404, "Not Found", {}, None)


class TestNeonClient(_EnvIsolated):
    BASE = "https://neon.test/api/v2"

    def _client(self):
        return dbc.NeonClient(api_key="neon-key", base=self.BASE)

    def test_resolve_project_uses_neon_project_id_without_any_call(self):
        os.environ["NEON_PROJECT_ID"] = "proj-configured"
        recorder = _UrlopenRecorder({})
        with mock.patch("urllib.request.urlopen", recorder):
            self.assertEqual(self._client().resolve_project("ep-cool-frost-12345"), "proj-configured")
        self.assertEqual(recorder.requests, [], "the configured project id skips the lookup entirely")

    def test_resolve_project_walks_pages_and_probes_the_endpoint(self):
        page_one = {"projects": [{"id": "proj-a"}], "pagination": {"cursor": "cur-1"}}
        page_two = {"projects": [{"id": "proj-b"}]}
        calls = {"projects": 0}

        def fake_urlopen(req, timeout=None):
            url = req.full_url
            if url.startswith(self.BASE + "/projects?"):
                calls["projects"] += 1
                return _json_response(page_one if calls["projects"] == 1 else page_two)
            if url == self.BASE + "/projects/proj-b/endpoints/ep-cool-frost-12345":
                return _json_response({"endpoint": {"branch_id": "br-parent", "id": "ep-cool-frost-12345"}})
            raise urllib_error_404(url)

        with mock.patch("urllib.request.urlopen", fake_urlopen):
            client = self._client()
            # proj-a's probe 404s (unrouted), so the walk continues to page two.
            self.assertEqual(client.resolve_project("ep-cool-frost-12345"), "proj-b")
            self.assertEqual(client.endpoint_branch_id("proj-b", "ep-cool-frost-12345"), "br-parent")
        self.assertEqual(calls["projects"], 2)

    def test_create_branch_payload_shape(self):
        recorder = _UrlopenRecorder({
            self.BASE + "/projects/proj-1/branches": {
                "branch": {"id": "br-child"},
                "endpoints": [{"host": _BRANCH_HOST, "type": "read_write"}],
            },
        })
        with mock.patch("urllib.request.urlopen", recorder):
            created = self._client().create_branch(
                "proj-1", "br-parent", "dashclaw-contained-db-sess-1", "2026-09-07T00:00:00Z"
            )
        self.assertEqual(created, ("br-child", _BRANCH_HOST))
        req = recorder.requests[0]
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(req.headers.get("Authorization"), "Bearer neon-key")
        self.assertEqual(json.loads(req.data.decode("utf-8")), {
            "branch": {
                "parent_id": "br-parent",
                "name": "dashclaw-contained-db-sess-1",
                "expires_at": "2026-09-07T00:00:00Z",
            },
            "endpoints": [{"type": "read_write"}],
        })

    def test_compare_schema_query_and_empty_diff(self):
        recorder = _UrlopenRecorder({
            self.BASE + "/projects/proj-1/branches/br-child/compare_schema": {"diff": ""},
        })
        with mock.patch("urllib.request.urlopen", recorder):
            diff = self._client().compare_schema("proj-1", "br-child", "br-parent", "neondb")
        self.assertEqual(diff, "", "an empty diff is a legitimate answer, not a failure")
        self.assertIn("base_branch_id=br-parent", recorder.requests[0].full_url)
        self.assertIn("db_name=neondb", recorder.requests[0].full_url)

    def test_every_failure_returns_none_and_never_raises(self):
        def boom(req, timeout=None):
            raise OSError("connection reset")

        with mock.patch("urllib.request.urlopen", boom):
            client = self._client()
            self.assertIsNone(client.resolve_project("ep-cool-frost-12345"))
            self.assertIsNone(client.endpoint_branch_id("proj-1", "ep-cool-frost-12345"))
            self.assertIsNone(client.create_branch("proj-1", "br-parent", "n", "2026-09-07T00:00:00Z"))
            self.assertIsNone(client.compare_schema("proj-1", "br-child", "br-parent", "neondb"))

    def test_no_api_key_makes_every_call_a_no_op(self):
        recorder = _UrlopenRecorder({})
        with mock.patch("urllib.request.urlopen", recorder):
            self.assertIsNone(dbc.NeonClient(api_key="", base=self.BASE).resolve_project("ep-a"))
        self.assertEqual(recorder.requests, [])


# ---------------------------------------------------------------------------
# Env knobs + session state
# ---------------------------------------------------------------------------

class TestEnvAndSessionState(_EnvIsolated):
    def test_kill_switch_and_ttl_defaults(self):
        self.assertTrue(dbc.db_containment_enabled())
        self.assertEqual(dbc.ttl_hours(), 72)
        os.environ["DASHCLAW_DB_CONTAINMENT"] = "0"
        self.assertFalse(dbc.db_containment_enabled())
        os.environ["DASHCLAW_DB_CONTAINMENT_TTL_HOURS"] = "6"
        self.assertEqual(dbc.ttl_hours(), 6)
        os.environ["DASHCLAW_DB_CONTAINMENT_TTL_HOURS"] = "not-a-number"
        self.assertEqual(dbc.ttl_hours(), 72)

    def test_session_state_round_trip_holds_no_connection_url(self):
        session_id = "sess-db-state-test"
        suffix = "abc123def456"
        path = dbc.session_state_path(session_id, suffix)
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        state = {
            "ref": "dashclaw/contained-db-sess-1",
            "project_id": "proj-1",
            "parent_branch_id": "br-parent",
            "branch_id": "br-child",
            "host": _BRANCH_HOST,
            "db_name": "neondb",
            "created_at": "2026-09-04T00:00:00Z",
            "expires_at": "2026-09-07T00:00:00Z",
            "prod_url": _PROD_URL,  # must be dropped on write
        }
        dbc.write_session_state(session_id, suffix, state)
        with open(path, encoding="utf-8") as f:
            raw = f.read()
        self.assertNotIn("npg_s3cret", raw)
        self.assertNotIn("prod_url", raw)
        read_back = dbc.read_session_state(session_id, suffix)
        self.assertEqual(read_back["branch_id"], "br-child")
        self.assertEqual(read_back["host"], _BRANCH_HOST)

    def test_state_path_is_distinct_from_the_worktree_state_file(self):
        path = dbc.session_state_path("sess-1", "inst-1")
        self.assertIn("dashclaw_db_containment_session_", path)
        self.assertNotIn("dashclaw_containment_session_inst", path)

    def test_missing_or_partial_state_reads_as_none(self):
        self.assertIsNone(dbc.read_session_state("sess-never-written-xyz", "inst-1"))
        session_id, suffix = "sess-partial-db", "inst-2"
        path = dbc.session_state_path(session_id, suffix)
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"ref": "dashclaw/contained-db-x"}))
        self.assertIsNone(dbc.read_session_state(session_id, suffix),
                          "state without a branch must never look like a usable branch")


if __name__ == "__main__":
    unittest.main()
