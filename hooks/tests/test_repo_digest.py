"""Tests for dashclaw_repo_digest.py -- the collector that turns a repository
into the RepoDigest the pack generator is written from
(app/lib/repo-pack/types.ts, docs/superpowers/specs/2026-12-29-repo-pack-generator.md).

Stdlib only. The git-backed tests build a real repository in a tempdir with
the git binary and are skipped when there is none. Every secret here is made
up at run time from a seeded generator or assembled from pieces, so nothing
in this file has the shape of a real provider key.
"""

import contextlib
import hashlib
import io
import json
import os
import random
import re
import shutil
import string
import subprocess
import sys
import tempfile
import threading
import time
import unittest

_HOOKS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _HOOKS_DIR)

import dashclaw_repo_digest as dg  # noqa: E402

HAVE_GIT = shutil.which("git") is not None
_RNG = random.Random(20261229)
_ALNUM = string.ascii_letters + string.digits


def _fake(length, alphabet=_ALNUM):
    """A generated-looking value that exists only in this process. It mixes
    digits and letters when the alphabet has both."""
    mixed = any(c.isdigit() for c in alphabet) and any(c.isalpha() for c in alphabet)
    while True:
        value = "".join(_RNG.choice(alphabet) for _ in range(length))
        if not mixed or (any(c.isdigit() for c in value) and any(c.isalpha() for c in value)):
            return value


def _git(cwd, *args, **kwargs):
    env = dict(os.environ)
    env.update({
        "GIT_AUTHOR_NAME": "fixture", "GIT_AUTHOR_EMAIL": "fixture@example.invalid",
        "GIT_COMMITTER_NAME": "fixture", "GIT_COMMITTER_EMAIL": "fixture@example.invalid",
        "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
    })
    proc = subprocess.run(["git"] + list(args), cwd=cwd, env=env, input=kwargs.get("data"),
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise RuntimeError("git %s failed: %s" % (" ".join(args), proc.stderr.decode("utf-8", "replace")))
    return proc.stdout.decode("utf-8", "replace")


def _write(root, rel, content=""):
    full = os.path.join(root, *rel.split("/"))
    os.makedirs(os.path.dirname(full), exist_ok=True)
    mode = "wb" if isinstance(content, bytes) else "w"
    with open(full, mode, **({} if isinstance(content, bytes) else {"encoding": "utf-8", "newline": "\n"})) as f:
        f.write(content)
    return full


def _init_repo(root, branch="main"):
    _git(root, "init", "-q")
    _git(root, "symbolic-ref", "HEAD", "refs/heads/" + branch)


def _commit_all(root, message="fixture"):
    _git(root, "add", "-A")
    _git(root, "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message)


def _by_path(items):
    return {item["path"]: item for item in items}


class _TempDirCase(unittest.TestCase):
    def setUp(self):
        self.dir = os.path.realpath(tempfile.mkdtemp(prefix="dashclaw_digest_"))
        # A tempdir that happens to sit inside some checkout must not be
        # mistaken for part of it.
        self._ceiling = os.environ.get("GIT_CEILING_DIRECTORIES")
        os.environ["GIT_CEILING_DIRECTORIES"] = os.path.dirname(self.dir)

    def tearDown(self):
        if self._ceiling is None:
            os.environ.pop("GIT_CEILING_DIRECTORIES", None)
        else:
            os.environ["GIT_CEILING_DIRECTORIES"] = self._ceiling
        shutil.rmtree(self.dir, ignore_errors=True)


# ── remotes ─────────────────────────────────────────────────────────────────

class TestCleanRemoteUrl(unittest.TestCase):
    def test_credentials_are_removed(self):
        token = "gh" + "p_" + _fake(36)
        cases = {
            "https://user:token@host/x": "https://host/x",
            "https://x-access-token:%s@github.com/acme/app.git" % token: "https://github.com/acme/app.git",
            "https://%s@github.com/acme/app.git" % token: "https://github.com/acme/app.git",
            "http://deploy:hunter2@git.acme.example:8080/acme/app.git": "http://git.acme.example:8080/acme/app.git",
            "https://github.com/acme/app.git?private_token=abc#frag": "https://github.com/acme/app.git",
            "ssh://deploy:hunter2@git.acme.example/acme/app.git": "ssh://deploy@git.acme.example/acme/app.git",
        }
        for url, expected in cases.items():
            self.assertEqual(dg.clean_remote_url(url), expected, url)
            self.assertNotIn(token, dg.clean_remote_url(url))

    def test_ssh_addresses_keep_their_login_name(self):
        for url in [
            "git@github.com:acme/orders-api.git",
            "ssh://git@github.com:22/acme/orders-api.git",
            "dokku@deploy.acme.example:orders",
            "https://git.heroku.com/acme-web.git",
        ]:
            self.assertEqual(dg.clean_remote_url(url), url)

    def test_generated_login_is_dropped_even_on_ssh(self):
        login = _fake(20, string.ascii_uppercase + string.digits)
        cleaned = dg.clean_remote_url("ssh://%s@git-codecommit.us-east-2.amazonaws.com/v1/repos/app" % login)
        self.assertEqual(cleaned, "ssh://git-codecommit.us-east-2.amazonaws.com/v1/repos/app")

    def test_local_path_is_reduced_to_its_name(self):
        self.assertEqual(dg.clean_remote_url("/home/someone/mirrors/app.git"), "file:app.git")
        self.assertEqual(dg.clean_remote_url("../other"), "file:other")
        self.assertEqual(dg.clean_remote_url("file:///srv/git/app.git"), "file:app.git")
        self.assertEqual(dg.clean_remote_url("C:\\repos\\app.git"), "file:app.git")

    def test_odd_input_never_raises(self):
        for url in ["", None, "   ", "::::", "https://", "@", "a" * 5000, "\x00\x01"]:
            self.assertIsInstance(dg.clean_remote_url(url), str)


# ── env value shapes ────────────────────────────────────────────────────────

class TestEnvFactShapes(unittest.TestCase):
    def test_empty(self):
        for value in ["", "   ", None]:
            self.assertEqual(dg.env_fact("ANYTHING", value), {"key": "ANYTHING", "shape": "empty"})

    def test_url_schemes_drop_credentials_query_and_fragment(self):
        pw = "pw-" + _fake(14)
        cases = [
            ("postgres://app:%s@Orders-DB.Prod.Acme.Internal:5432/orders?sslmode=require#x" % pw,
             ("postgres", "orders-db.prod.acme.internal", 5432, "/orders")),
            ("postgresql://app:%s@db.acme.example/orders" % pw, ("postgresql", "db.acme.example", None, "/orders")),
            ("mysql://root:%s@127.0.0.1:3307/clinic_dev" % pw, ("mysql", "127.0.0.1", 3307, "/clinic_dev")),
            ("mongodb://svc:%s@m1.acme.example:27017,m2.acme.example:27017,m3.acme.example:27017/shop?replicaSet=rs0" % pw,
             ("mongodb", "m1.acme.example", 27017, "/shop")),
            ("mongodb+srv://svc:%s@cluster0.ab1cd.mongodb.example/shop?retryWrites=true" % pw,
             ("mongodb+srv", "cluster0.ab1cd.mongodb.example", None, "/shop")),
            ("redis://:%s@cache.acme.example:6379/0" % pw, ("redis", "cache.acme.example", 6379, "/0")),
            ("rediss://default:%s@cache.acme.example:6380" % pw, ("rediss", "cache.acme.example", 6380, "")),
            ("amqp://guest:%s@rabbit.acme.example:5672/%%2F" % pw, ("amqp", "rabbit.acme.example", 5672, "/%2F")),
            ("http://localhost:3000", ("http", "localhost", 3000, "")),
            ("https://API.Acme.Example/v1/orders?token=%s" % pw, ("https", "api.acme.example", None, "/v1/orders")),
            ("s3://acme-prod-exports/daily/", ("s3", "acme-prod-exports", None, "/daily/")),
            ("gs://lf-airflow-prod-bucket/dags", ("gs", "lf-airflow-prod-bucket", None, "/dags")),
            ("jdbc:postgresql://db.acme.example:5432/orders?user=app&password=%s" % pw,
             ("postgresql", "db.acme.example", 5432, "/orders")),
            ("jdbc:mysql://db.acme.example/shop", ("mysql", "db.acme.example", None, "/shop")),
            ("jdbc:sqlserver://sql.acme.example:1433;databaseName=shop;password=%s" % pw,
             ("sqlserver", "sql.acme.example", 1433, "")),
            ("postgres://app:p@ss-%s@db.acme.example/orders" % pw, ("postgres", "db.acme.example", None, "/orders")),
            ("postgres://[::1]:5432/orders", ("postgres", "::1", 5432, "/orders")),
            ("sqlite:///var/data/app.db", ("sqlite", "", None, "/var/data/app.db")),
        ]
        for value, (scheme, host, port, path) in cases:
            fact = dg.env_fact("SOME_URL", value)
            self.assertEqual(
                fact, {"key": "SOME_URL", "shape": "url", "scheme": scheme, "host": host, "port": port, "path": path},
                value)
            self.assertNotIn(pw, json.dumps(fact))

    def test_url_shape_wins_whatever_the_key_is_called(self):
        fact = dg.env_fact("SENTRY_DSN", "https://%s@o42.ingest.sentry.example/1234" % _fake(32, "0123456789abcdef"))
        self.assertEqual((fact["shape"], fact["host"], fact["path"]), ("url", "o42.ingest.sentry.example", "/1234"))

    def test_url_that_cannot_be_split_safely_is_a_secret(self):
        pw = "pw" + _fake(12)
        for value in [
            "postgres://app:12/%s@db.acme.example/orders" % pw,      # `/` inside the password
            "postgres://app:12?%s@db.acme.example/orders" % pw,      # `?` inside the password
            "postgres://app:12#%s@db.acme.example/orders" % pw,
            "https://unpkg.example/pkg@1.2.3/index.js",              # cannot tell userinfo from path
            "postgres://app:%s@db host/orders" % pw,
            "postgres://db.acme.example:port/orders",
            "postgres://db.acme.example:5432:%s/orders" % pw,
        ]:
            fact = dg.env_fact("DATABASE_URL", value)
            self.assertEqual(fact, {"key": "DATABASE_URL", "shape": "secret", "length": len(value)}, value)

    def test_capability_urls_lose_their_path(self):
        token = _fake(24)
        hook = "https://hooks.chat.example/services/T024BE7LD/B01ABCDEF12/" + token
        self.assertEqual(dg.env_fact("SLACK_WEBHOOK_URL", hook)["path"], "")
        fact = dg.env_fact("NOTIFY_URL", hook)
        self.assertEqual(fact["host"], "hooks.chat.example")
        self.assertNotIn(token, json.dumps(fact))
        # a database name that merely looks generated is still a name
        fact = dg.env_fact("DATABASE_URL", "postgres://u:p@ec2-1-2-3-4.compute.example:5432/d7kq2m9xw3zv1a")
        self.assertEqual(fact["path"], "/d7kq2m9xw3zv1a")

    def test_keyword_dsn(self):
        pw = "pw" + _fake(10)
        fact = dg.env_fact("PG_DSN", "host=db.acme.example port=5432 dbname=orders user=app password=%s" % pw)
        self.assertEqual(fact, {"key": "PG_DSN", "shape": "url", "scheme": "dsn", "host": "db.acme.example",
                                "port": 5432, "path": "/orders"})
        fact = dg.env_fact("SQL", "Server=tcp:acme.database.example,1433;Initial Catalog=shop;User ID=u;Password=%s;" % pw)
        self.assertEqual((fact["host"], fact["port"], fact["path"]), ("acme.database.example", 1433, "/shop"))

    def test_plain_values(self):
        cases = {
            "NODE_ENV": "production",
            "AWS_REGION": "us-east-1",
            "GOOGLE_CLOUD_PROJECT": "acme-main-4412",
            "APP_NAME": "orders-api",
            "STAGE": "live",
            "DB_HOST": "127.0.0.1",
            "DB_PORT": "3307",
            "KUBE_NAMESPACE": "live",
            "HEROKU_APP": "acme-web",
            "ALLOWED_HOSTS": "ledger.tallybook.example,localhost",
            "DJANGO_SETTINGS_MODULE": "config.settings.production",
            "COMPOSER_BUCKET": "us-central1-lf-airflow-3f9c1a2b-bucket",   # a short id inside a name
            "NEON_ENDPOINT": "ep-quiet-fern-a4k2m9",
            "AZURE_SUBSCRIPTION_ID": "0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",   # canonical UUID under an _ID key
            "DATABASE_URL": "file:./dev.db",
            "FEATURE_GIFT_CARDS": "1",
        }
        for key, value in cases.items():
            self.assertEqual(dg.env_fact(key, value), {"key": key, "shape": "plain", "value": value}, key)

    def test_tricky_keys(self):
        plain = [
            # ends in a listed suffix: fine although a soft secret word is in the name
            ("KEYCLOAK_HOST", "sso.acme.example"), ("SESSION_NAME", "web"), ("AUTH_REGION", "eu-west-1"),
            ("CERT_BUCKET", "acme-certs"), ("API_KEY_ID", "primary"), ("COOKIE_NAME", "sid"),
            ("AUTH_DB", "auth_prod"), ("SESSION_STAGE", "live"), ("KEY_NAMESPACE", "live"),
            ("SIGNATURE_ENV", "production"), ("AUTH_APP", "acme-auth"), ("CERT_PROJECT", "acme-main-4412"),
            # a location on disk is not the secret
            ("DBT_KEYFILE", "keys/transformer.json"), ("GOOGLE_APPLICATION_CREDENTIALS", "./keys/sa.json"),
        ]
        for key, value in plain:
            self.assertEqual(dg.env_fact(key, value)["shape"], "plain", key)
        secret = [
            # a soft secret word and no excusing suffix
            ("API_KEY", "production"), ("SESSION", "web"), ("AUTH", "basic"), ("COOKIE", "sid"),
            ("DB_PASSWD", "postgres"), ("PGPWD", "postgres"), ("CREDENTIAL", "x"), ("SIGNATURE", "v1"),
            ("PEPPER_SALT", "abc"), ("TLS_CERT", "none"), ("MAIL_DSN", "smtp"), ("SMTP_PASS", "root"),
            # the four hard words beat every suffix
            ("SECRET_NAME", "orders"), ("TOKEN_BUCKET", "acme"), ("DB_PASSWORD_ID", "7"),
            ("SALT_DATABASE", "salts"), ("PRIVATE_HOST", "10.0.0.1"), ("API_TOKEN_URL", "not a url"), ("SECRET_KEY_BASE_ENV", "prod"),
        ]
        for key, value in secret:
            self.assertEqual(dg.env_fact(key, value), {"key": key, "shape": "secret", "length": len(value)}, key)

    def test_secret_values_under_innocent_keys(self):
        aws_id = "AK" + "IA" + _fake(16, string.ascii_uppercase + string.digits)
        values = [
            _fake(32, "0123456789abcdef"),                 # a 32 hex char string
            _fake(40, "0123456789abcdef"),
            _fake(24), _fake(12), _fake(8),
            "x" * 65,                                      # longer than a name
            "p4ssw0rd", "hunter2!", "tab\there", "caf\u00e9-prod",
            "${OTHER_VALUE}", "a=b", "user:pw@host.example",
            aws_id,
            "sk" + "_live_" + _fake(20),
            "-".join(_fake(5, string.ascii_uppercase + string.digits) for _ in range(4)),   # licence-key groups
            "prefix_" + _fake(32, "0123456789abcdef"),
            "admin-" + _fake(8),                           # a generated half with nothing around it
        ]
        for value in values:
            fact = dg.env_fact("DEPLOY_REGION_NAME", value)
            self.assertEqual(fact, {"key": "DEPLOY_REGION_NAME", "shape": "secret", "length": len(value)}, value)
        # ... and under an _ID key the value still decides
        self.assertEqual(dg.env_fact("AWS_ACCESS_KEY_ID", aws_id)["shape"], "secret")

    def test_generated_run_rule(self):
        for word in ["production", "acme", "4412", "OrdersApi", "Summer2024", "ubuntu2204", "abc123", "deadbeef",
                     "internationalization", "20261229", "10000000"]:
            self.assertFalse(dg._run_is_random(word), word)
        for word in ["9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c", "a1b2c3d4", "x7Kp2mQ9", "p4ssw0rd", "1234567890123456", "482915736201",
                     "JBSWY3DPEHPK3PXP", _fake(20), _fake(32, "0123456789abcdef")]:
            self.assertTrue(dg._run_is_random(word), word)

    def test_long_random_tokens_do_not_pass_as_names(self):
        """The class rules alone let one random lower case token in five through."""
        lower = string.ascii_lowercase
        rng = random.Random(20261229)       # fixed, so a pass or a failure repeats
        for alphabet in [_ALNUM, lower + string.digits, string.ascii_uppercase + string.digits]:
            missed = 0
            for _ in range(1500):
                token = "".join(rng.choice(alphabet) for _ in range(24))
                missed += dg.env_fact("DEPLOY_REGION_NAME", token)["shape"] != "secret"
            self.assertLessEqual(missed, 15, alphabet)
        for name in ["tallybook", "acmewarehouse", "internationalization", "kubernetescluster", "staginganalytics",
                     "OrdersApiProduction", "customerDatabaseReplica", "mysqlprimary2", "ubuntu2204"]:
            self.assertFalse(dg._run_is_random(name), name)

    def test_a_fact_never_carries_a_value_unless_plain(self):
        for key, value in [("A", _fake(30)), ("DATABASE_URL", "postgres://u:%s@h/d" % _fake(12)), ("B", "")]:
            fact = dg.env_fact(key, value)
            self.assertNotIn("value", fact)


class TestParseEnv(unittest.TestCase):
    def test_export_quotes_and_comments(self):
        text = "\n".join([
            "# a comment", "", "export NODE_ENV=production", "PLAIN=us-east-1   # trailing comment",
            'DOUBLE="two words"  # after', "SINGLE='it is #not a comment'", "EMPTY=", 'QUOTED_EMPTY=""',
            "SPACED = spaced", "  INDENTED=1", "not an assignment", "HASH=a#b", "1BAD=x", "set WIN=1",
        ])
        pairs, assigned, other = dg.parse_env(text)
        self.assertEqual(dict(pairs), {
            "NODE_ENV": "production", "PLAIN": "us-east-1", "DOUBLE": "two words",
            "SINGLE": "it is #not a comment", "EMPTY": "", "QUOTED_EMPTY": "", "SPACED": "spaced",
            "INDENTED": "1", "HASH": "a#b", "WIN": "1",
        })
        self.assertEqual(assigned, 10)
        self.assertEqual(other, 2)

    def test_last_assignment_wins_and_order_is_first_seen(self):
        pairs, _, _ = dg.parse_env("A=1\nB=2\nA=3\n")
        self.assertEqual(pairs, [("A", "3"), ("B", "2")])

    def test_multi_line_secret_never_becomes_a_key(self):
        body = [_fake(64, _ALNUM) for _ in range(12)] + [_fake(40) + "=="]
        text = "BEFORE=1\nPRIVATE_KEY=\"" + "-----BEGIN " + "PRIVATE KEY-----\n" + "\n".join(body) \
            + "\n-----END " + "PRIVATE KEY-----\"\nAFTER=2\n"
        pairs, _, _ = dg.parse_env(text)
        self.assertEqual([k for k, _ in pairs], ["BEFORE", "PRIVATE_KEY", "AFTER"])
        facts = [dg.env_fact(k, v) for k, v in pairs]
        self.assertEqual(facts[1]["shape"], "secret")
        blob = json.dumps(facts)
        for line in body:
            self.assertNotIn(line.rstrip("="), blob)

    def test_unterminated_quote_does_not_swallow_the_file_or_invent_keys(self):
        chunk = _fake(48, _ALNUM)
        text = "A=\"unterminated\n%s==\nB=2\n" % chunk
        keys = [k for k, _ in dg.parse_env(text)[0]]
        self.assertIn("A", keys)
        self.assertNotIn(chunk, keys)

    def test_odd_input(self):
        for text in ["", "\n\n", "=", "===", "=value", "KEY", "\x00\x01\x02", "A=" + "x" * 100000]:
            pairs, _, _ = dg.parse_env(text)
            self.assertIsInstance(pairs, list)


# ── scrubbing ───────────────────────────────────────────────────────────────

class TestScrubText(unittest.TestCase):
    def setUp(self):
        self.word = "tr0ub4dor" + _fake(6)          # a password with nothing provider-shaped about it
        self.token = _fake(28)

    def test_planted_secrets_in_many_syntaxes(self):
        w, t = self.word, self.token
        lines = [
            "export PGPASSWORD=%s" % w,
            'PGPASSWORD="%s" psql -h db.prod.acme.internal' % w,
            "psql postgres://app:%s@db.prod.acme.internal:5432/orders" % w,
            'psql "postgres://app:pa/%s@db.prod.acme.internal:5432/orders"' % w,
            "mysql -u root -p%s -h db" % w,
            "mysqldump --password=%s shop" % w,
            "curl -u admin:%s https://api.acme.example" % w,
            'curl -H "Authorization: Basic %s" https://api.acme.example' % t,
            'curl -H "Authorization: Bearer %s" https://api.acme.example' % t,
            'curl -H "X-Api-Key: %s" https://api.acme.example' % t,
            'curl "https://api.acme.example/v1?api_key=%s&page=1"' % w,
            "heroku config:set STRIPE_KEY=%s -a acme-web" % t,
            "fly secrets set API_TOKEN=%s" % w,
            'gh secret set DEPLOY --body "%s"' % w,
            "vercel deploy --token %s" % w,
            "docker login -u bot --password %s registry.acme.example" % w,
            "password: %s" % w,
            '  password: "%s"' % w,
            '"apiKey": "%s",' % t,
            "const config = { secret: '%s' };" % w,
            'db_password = "%s"' % w,
            "DB_PASS ?= %s" % w,
            'os.environ["DB_PASSWORD"] = "%s"' % w,
            "'password' => '%s'," % w,
            "<Password>%s</Password>" % w,
            "Server=tcp:acme.database.example;Password=%s;" % w,
            "kubectl -n live create secret generic db --from-literal=password=%s" % w,
            "SESSION_KEY=%s" % t,
            "a line that just has %s sitting in it" % t,
            "digest: %s" % _fake(40, "0123456789abcdef"),
            'passphrase: "%s battery staple"' % w,
        ]
        for line in lines:
            out = dg.scrub_text(line)
            self.assertNotIn(w, out, line)
            self.assertNotIn(t, out, line)
        whole = dg.scrub_text("\n".join(lines))
        self.assertNotIn(w, whole)
        self.assertNotIn(t, whole)
        self.assertEqual(whole.count("\n"), len(lines) - 1, "scrubbing must not merge or split lines")

    def test_addresses_survive_around_the_blank(self):
        out = dg.scrub_text("psql postgres://app:%s@db.prod.acme.internal:5432/orders" % self.word)
        self.assertEqual(out, "psql postgres://app:REDACTED@db.prod.acme.internal:5432/orders")
        out = dg.scrub_text("heroku config:set STRIPE_KEY=%s -a acme-web" % self.token)
        self.assertEqual(out, "heroku config:set STRIPE_KEY=[REDACTED] -a acme-web")

    def test_names_and_references_are_left_alone(self):
        untouched = [
            "TOKEN=$FLY_API_TOKEN flyctl deploy --app orders-api-prod",
            "password: ${{ secrets.DB_PASSWORD }}",
            "FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}",
            'PGPASSWORD="$PROD_DB_PASSWORD" psql -h db.prod.acme.internal',
            "const token = process.env.DEPLOY_TOKEN;",
            'password = os.environ["PROD_DB_PASSWORD"]',
            "db_password = var.db_password",
            "TOKEN=$(aws ecr get-login-password --region us-east-1)",
            "aws ecs update-service --cluster prod --task-definition orders-api:12",
            "aws ecs register-task-definition --cli-input-json file://deploy/task-definition.json",
            "secretName: orders-prod-tls",
            "password_file: /run/secrets/vault",
            "permissions:\n  id-token: write",
            '"reset-password": "node scripts/reset-password.js --user admin"',
            '"next-auth": "^5.0.0-beta.25",',
            "COMPOSER_BUCKET := gs://us-central1-lf-airflow-3f9c1a2b-bucket",
            "image: 123456789012.dkr.ecr.us-east-1.amazonaws.example/orders-api:3f2a9c1",
            "role-to-assume: arn:aws:iam::123456789012:role/GitHubActionsDeployRole",
            "kubectl --context gke_acme-main-4412_us-central1_live -n live rollout restart deploy/api",
            "console.log(ok ? 'PASS' : 'FAIL');",
            "docker login --username AWS --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.example",
            "project_id = 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b",
            "--api-key <key>     API key for the instance",
        ]
        for line in untouched:
            self.assertEqual(dg.scrub_text(line), line)

    def test_pem_blocks_are_blanked(self):
        body = "\n".join(_fake(64) for _ in range(6))
        head = "-----BEGIN " + "RSA PRIVATE KEY-----"
        tail = "-----END " + "RSA PRIVATE KEY-----"
        text = "before\n%s\n%s\n%s\nafter\n" % (head, body, tail)
        out = dg.scrub_text(text)
        self.assertEqual(out, "before\n%s\n[REDACTED]\n%s\nafter\n" % (head, tail))
        # one line with escaped newlines stays one line
        one_line = 'const pem = "%s\\n%s\\n%s";' % (head, _fake(64), tail)
        out = dg.scrub_text(one_line)
        self.assertEqual(out, 'const pem = "%s[REDACTED]%s";' % (head, tail))
        # no END marker: everything after BEGIN (bounded) goes
        cut = dg.scrub_text("x\n%s\n%s" % (head, body))
        for line in body.split("\n"):
            self.assertNotIn(line, cut)

    def test_provider_shapes(self):
        up = string.ascii_uppercase + string.digits
        shapes = [
            "AK" + "IA" + _fake(16, up),
            "gh" + "p_" + _fake(36), "gh" + "s_" + _fake(36), "github" + "_pat_" + _fake(30),
            "gl" + "pat-" + _fake(20), "xo" + "xb-" + _fake(12, string.digits) + "-" + _fake(24),
            "sk" + "_live_" + _fake(24), "wh" + "sec_" + _fake(32), "AI" + "za" + _fake(35),
            "ey" + "J" + _fake(20) + "." + _fake(30) + "." + _fake(20),
            "np" + "m_" + _fake(36), "oc" + "_live_" + _fake(20), "sk" + "-" + _fake(24),
        ]
        for shape in shapes:
            self.assertNotIn(shape, dg.scrub_text("value %s end" % shape), shape[:6])
            self.assertEqual(dg.env_fact("SOME_NAME", shape[:64])["shape"], "secret", shape[:6])

    def test_strict_mode_judges_every_value_as_an_env_value(self):
        neutral = "Sw0rdfish" + _fake(5) + "!"
        text = "\n".join([
            'project = "acme-main-4412"',
            'region = "us-east-1"',
            'some_setting = "%s"' % neutral,
            'db_url = "postgres://app:%s@db.prod.acme.internal:5432/orders?sslmode=require"' % neutral,
            "replicas = 3",
            'tags = ["a", "b"]',
            "# a comment stays",
        ])
        out = dg.scrub_text(text, strict=True)
        self.assertNotIn(neutral, out)
        self.assertIn('project = "acme-main-4412"', out)
        self.assertIn('region = "us-east-1"', out)
        self.assertIn('some_setting = "[REDACTED]"', out)
        self.assertIn('db_url = "postgres://db.prod.acme.internal:5432/orders"', out)
        self.assertIn("replicas = 3", out)
        self.assertIn('tags = ["a", "b"]', out)
        self.assertIn("# a comment stays", out)

    def test_same_pattern_set_as_the_live_hook(self):
        """The act scrubber of the PreToolUse hook is mirrored, not imported.
        This fails the day the two drift."""
        pretool = sys.modules.get("dashclaw_pretool")
        if pretool is None:
            previous = os.environ.get("DASHCLAW_DISABLE_DOTENV")
            os.environ["DASHCLAW_DISABLE_DOTENV"] = "1"     # never load a real .env for a test
            try:
                import dashclaw_pretool as pretool
            finally:
                if previous is None:
                    os.environ.pop("DASHCLAW_DISABLE_DOTENV", None)
                else:
                    os.environ["DASHCLAW_DISABLE_DOTENV"] = previous
        self.assertEqual(
            [(p.pattern, p.flags, r) for p, r in dg._ACT_SCRUB_PATTERNS],
            [(p.pattern, p.flags, r) for p, r in pretool._ACT_SCRUB_PATTERNS])
        # The hook's one `password=value` pattern is covered by the pair rules.
        for word in ("password", "token", "secret"):
            self.assertTrue(pretool._ACT_SCRUB_KV.search(word + "=swordfish"))
            self.assertEqual(dg.scrub_text(word + "=swordfish"), word + "=[REDACTED]")
        self.assertEqual(len(dg._ACT_MARKERS), len(dg._ACT_SCRUB_PATTERNS))
        # Whatever literal the hook blanks, the collector blanks too.
        secrets = ["oc" + "_live_" + _fake(18), "sk" + "-" + _fake(20), "gh" + "p_" + _fake(30), _fake(26)]
        samples = [
            "curl -H 'x-api-key: %s' https://dash.example" % secrets[0],
            "OPENAI_API_KEY=%s node run.js" % secrets[1],
            "git clone https://%s@github.com/acme/app" % secrets[2],
            "curl -H 'Authorization: Bearer %s' https://api.acme.example" % secrets[3],
            "deploy --password=%s --token=%s secret=%s" % (secrets[3], secrets[3], secrets[3]),
        ]
        for sample in samples:
            theirs = pretool._scrub_act_text(sample)
            ours = dg.scrub_text(sample)
            for value in secrets:
                if value in sample and value not in theirs:
                    self.assertNotIn(value, ours, sample)

    def test_odd_input(self):
        for text in ["", None, "\x00", "=" * 5000, "key" * 20000, "a:" * 20000, "-----BEGIN ", "://" * 3000]:
            started = time.monotonic()
            dg.scrub_text(text)
            self.assertLess(time.monotonic() - started, 5.0)


# ── whitelist ───────────────────────────────────────────────────────────────

class TestClassifyPath(unittest.TestCase):
    def test_whitelisted_names(self):
        cases = {
            "package.json": "pkg", "apps/web/package.json": "pkg", "pnpm-workspace.yaml": "task",
            "Makefile": "task", "GNUmakefile": "task", "build/common.mk": "task", "justfile": "task",
            "Taskfile.yml": "task", "Procfile": "deploy", "Procfile.dev": "deploy", "app.json": "deploy",
            "fly.toml": "deploy", "fly.production.toml": "deploy", "vercel.json": "deploy",
            "netlify.toml": "deploy", "render.yaml": "deploy", "railway.toml": "deploy",
            "wrangler.jsonc": "deploy", "serverless.yml": "deploy", "serverless.prod.yaml": "deploy",
            "serverless.ts": "deploy", "samconfig.toml": "deploy", "template.yaml": "deploy", "cdk.json": "deploy",
            "firebase.json": "deploy", ".firebaserc": "deploy", "supabase/config.toml": "deploy",
            "Dockerfile": "container", "Dockerfile.prod": "container", "docker/api.Dockerfile": "container",
            "docker-compose.yml": "container", "docker-compose.override.yaml": "container", "compose.yaml": "container",
            ".github/workflows/deploy.yml": "ci", ".gitlab-ci.yml": "ci", ".circleci/config.yml": "ci",
            "azure-pipelines.yml": "ci", "bitbucket-pipelines.yml": "ci", "Jenkinsfile": "ci", "cloudbuild.yaml": "ci",
            "config/deploy.yml": "deploy", "config/deploy.staging.yml": "deploy", "config/deploy.rb": "deploy",
            "config/deploy/production.rb": "deploy", "Capfile": "deploy", "config/database.yml": "data",
            "k8s/overlays/live/kustomization.yaml": "kustomize", "deep/a/b/c/d/kustomization.yml": "kustomize",
            "k8s/base/deployment.yaml": "k8s", "deploy/api.yaml": "k8s", "charts/api/values-prod.yaml": "k8s",
            "manifests/ingress.yml": "k8s", "helm/values.yaml": "k8s", "skaffold.yaml": "deploy",
            "infra/main.tf": "iac", "infra/envs/prod/terraform.tfvars": "iac", "live/prod/terragrunt.hcl": "iac",
            "Pulumi.yaml": "iac", "Pulumi.prod.yaml": "iac",
            "inventory/production": "inventory", "ansible/hosts.ini": "inventory", "hosts.yml": "inventory",
            "transform/dbt_project.yml": "data", "transform/profiles.yml": "data",
            "pyproject.toml": "lang", "setup.cfg": "lang", "tox.ini": "lang", "noxfile.py": "lang", "tasks.py": "lang",
            "fabfile.py": "lang", "manage.py": "lang", "composer.json": "lang", "Rakefile": "lang",
            "lib/tasks/maintenance.rake": "lang", "mix.exs": "lang", "Cargo.toml": "lang", "go.mod": "lang",
            ".goreleaser.yaml": "release", ".releaserc.json": "release", "release-please-config.json": "release",
            ".changeset/config.json": "release", "eas.json": "deploy", "app.config.ts": "deploy",
            "src/Api/Api.csproj": "dotnet", "Acme.sln": "dotnet", "Directory.Build.props": "dotnet",
            "deploy.ps1": "script", "scripts/release.ps1": "script", "scripts/deploy.sh": "script",
            "bin/ship": "script", "script/server": "script", "tools/push.py": "script", "ops/rotate.rb": "script",
            "deploy/rollout.mjs": "script", "release.sh": "script",
            ".gitignore": "ignore", ".dockerignore": "ignore",
            ".env.example": "envtpl", ".env.sample": "envtpl", ".env.template": "envtpl", ".env.dist": "envtpl",
            "apps/web/.env.local.example": "envtpl",
            "README.md": "readme", "readme.rst": "readme",
            # what a repository says about itself, outside its manifests
            "docs/README.md": "docs", "docs/environments.md": "docs", "infra/README.md": "docs", "AGENTS.md": "docs",
            "CLAUDE.md": "docs", "CONTRIBUTING.md": "docs",
            "deploy.php": "deploy", "deploy.yaml": "deploy", "fastlane/Fastfile": "deploy", "Envoy.blade.php": "deploy",
            "dagster_cloud.yaml": "deploy", ".mcp.json": "deploy",
            "ansible.cfg": "inventory", "group_vars/db/main.yml": "inventory", "inventories/live/host_vars/a.yml": "inventory",
            "cloudbuild/release.yaml": "ci", ".semaphore/semaphore.yml": "ci", ".woodpecker/ship.yaml": "ci",
            "codemagic.yaml": "ci", "bitrise.yml": "ci", "appveyor.yml": "ci",
            "build.gradle.kts": "lang", "pom.xml": "lang", "pubspec.yaml": "lang", "Gemfile": "lang", "acme.gemspec": "lang",
            "shop/management/commands/reprice.py": "script", "app/Console/Commands/Reprice.php": "script",
            "snowflake.config.toml": "probe",
        }
        for path, group in cases.items():
            self.assertEqual(dg.classify_path(path), group, path)

    def test_never_whitelisted(self):
        for path in [
            ".env", ".env.production", ".env.local", "scripts/.env", "bin/.env.production", "config/app.env",
            "node_modules/x/package.json", "vendor/gem/Rakefile", "packages/a/node_modules/b/Dockerfile",
            "src/index.ts", "src/app/page.tsx", "docs/adr/0001-queue.md", "a/b/c/d/README.md", "package-lock.json", "yarn.lock",
            ".terraform.lock.hcl", "a/b/c/d/e/f/package.json", "id_rsa", ".npmrc", ".netrc",
            "terraform.tfstate", "image.png",
        ]:
            self.assertIsNone(dg.classify_path(path), path)

    def test_env_file_names(self):
        for path in [".env", ".env.production", ".env.local", ".env.example", "prod.env", "config/app.env",
                     "apps/web/.env", "docker/env/prod.env", ".envrc", "a/b/c/.env"]:
            self.assertEqual(dg._env_candidate(path), 2, path)
        for path in ["env/production", "envs/staging.conf", "env.example"]:
            self.assertEqual(dg._env_candidate(path), 1, path)
        for path in ["src/env.ts", ".env.d.ts", "environment.md", "a/b/c/d/.env", "node_modules/x/.env",
                     "src/environment/index.js", ".env.enc", "README.md"]:
            self.assertEqual(dg._env_candidate(path), 0, path)


class TestPublicIdentifiers(unittest.TestCase):
    """A generated project id is the name a rule needs. It is kept where it
    stands as an identifier and blanked everywhere else."""

    REF = "qhwjzkxvbnmplrtdfghs"          # the shape of a hosted project id, invented

    def scrub(self, text, **kw):
        return dg.scrub_text(text, known=dg.public_ids(text), **kw)

    def test_kept_where_it_names_something(self):
        for text in ["supabase link --project-ref %s", 'project_ref = "%s"', "SUPABASE_PROJECT_REF=%s", "SUPABASE_PROJECT_ID: %s",
                     "https://%s.supabase.co/rest/v1", "postgres://postgres.%s@pooler.acme.example:6543/postgres",
                     'project_id = "%s"\n\n[api]\nenabled = true\n']:
            self.assertEqual(self.scrub(text % self.REF), text % self.REF)
        self.assertEqual(dg.env_fact("SUPABASE_PROJECT_REF", self.REF),
                         {"key": "SUPABASE_PROJECT_REF", "shape": "plain", "value": self.REF})

    def test_an_id_known_from_one_file_is_kept_in_the_next(self):
        ids = dg.public_ids("supabase link --project-ref " + self.REF)
        row = "| Customers | `%s` | live |" % self.REF
        self.assertEqual(dg.scrub_text(row, known=ids), row)
        self.assertNotIn(self.REF, dg.scrub_text(row))

    def test_blanked_under_every_other_name(self):
        for text in ['project_id = "%s"', '{"projectId": "%s"}', "aws s3 --distribution-id %s", "APP_ID=%s", "--service-id %s",
                     "token: %s", "curl -H 'x-api: %s'", "SECRET_PROJECT_ID=%s", "client_secret = \"%s\"",
                     "API_KEY=%s", "AWS_ACCESS_KEY_ID=%s", "session %s"]:
            self.assertNotIn(self.REF, self.scrub(text % self.REF), text)
        for key in ("AWS_ACCESS_KEY_ID", "APP_SECRET_ID", "PRIVATE_KEY_ID", "TOKEN_ID", "SESSION"):
            self.assertEqual(dg.env_fact(key, self.REF)["shape"], "secret", key)

    def test_a_provider_token_is_never_an_id(self):
        token = "gh" + "p_" + _fake(36)
        for text in ["project_id = \"%s\"", "--app-id %s", "account id %s"]:
            self.assertNotIn(token, self.scrub(text % token), text)
        self.assertEqual(dg.env_fact("APP_ID", token)["shape"], "secret")

    def test_long_values_are_never_ids(self):
        value = _fake(48)
        self.assertNotIn(value, self.scrub("project_id=" + value))
        self.assertEqual(dg.env_fact("PROJECT_ID", value)["shape"], "secret")


# ── the net: random tokens and names ────────────────────────────────────────

_LOWER, _UPPER, _DIGIT = string.ascii_lowercase, string.ascii_uppercase, string.digits
# Where a token can stand with nothing beside it that says secret.
_BARE_PLACES = [
    "%s", "x: %s", "see %s here", "(%s)", '"%s"', "a/%s/b", "foo=%s", "https://h.example/x/%s", "--flag %s", "pre-%s",
    "%s-post", "word_%s", "a.%s.b", "- %s", "<a>%s</a>", "{%s}", "x\n%s", "img@%s", "`%s`", "| a | %s |", '{"a": "%s"}',
    "a:%s", "%s:", "k=%s&z=1", "v1_%s", "[%s]", "%s,b",
]


def _survives(token, text, window=8):
    """True when 8 characters of the token in a row are still in the text."""
    return any(token[i:i + window] in text for i in range(len(token) - window + 1))


class TestRandomTokens(unittest.TestCase):
    """The rates the module docstring states. Fixed seeds: a pass repeats."""

    def _rate(self, alphabet, length, count=600):
        rng = random.Random(length * 1000 + len(alphabet))
        passed = 0
        for i in range(count):
            token = "".join(rng.choice(alphabet) for _ in range(length))
            passed += _survives(token, dg.scrub_text(_BARE_PLACES[i % len(_BARE_PLACES)].replace("%s", token)))
        return passed / float(count)

    def test_letters_and_digits(self):
        for name, alphabet in [("lower", _LOWER), ("upper", _UPPER), ("lower and digits", _LOWER + _DIGIT),
                               ("upper and digits", _UPPER + _DIGIT), ("mixed case", _LOWER + _UPPER), ("all", _ALNUM),
                               ("hex", _DIGIT + "abcdef"), ("digits", _DIGIT)]:
            for length, most in [(8, 0.02), (10, 0.015), (12, 0.015), (16, 0.002), (24, 0.0), (40, 0.0)]:
                self.assertLessEqual(self._rate(alphabet, length), most, "%s, %d characters" % (name, length))

    def test_separators_inside_a_base64_run_do_not_split_it(self):
        for alphabet in (_ALNUM + "+/", _ALNUM + "-_"):
            for length, most in [(8, 0.04), (12, 0.01), (20, 0.004), (40, 0.004)]:
                self.assertLessEqual(self._rate(alphabet, length), most, "%s %d" % (alphabet[-2:], length))
        for token in ["wJal" + "rXUtnFEMI/K7MDENG/bPxRfiCYz" + "Ab3dEfGhI", "q8Zt+Lm4/Rv9+Xc2/Bn7+Kd5=="]:
            self.assertEqual(dg.scrub_text("value " + token), "value [REDACTED]")

    def test_punctuation_passes_more_often(self):
        alphabet = _ALNUM + "!#$%^&*?@~-_+="
        self.assertLessEqual(self._rate(alphabet, 8), 0.15)
        self.assertLessEqual(self._rate(alphabet, 16), 0.05)

    def test_a_token_glued_to_a_word_is_seen(self):
        rng = random.Random(7)
        passed = 0
        for i in range(600):
            token = "".join(rng.choice(_ALNUM) for _ in range(12))
            word = ("token", "prod-", "acme_", "key.", "api/")[i % 5]
            passed += _survives(token, dg.scrub_text(word + token))
        self.assertLessEqual(passed, 6)

    def test_names_stay(self):
        names = """
            orders-api-prod acme-main-4412 production staging-eu-west-1 us-central1 ubuntu-22.04 ubuntu2204 postgres:15-alpine
            node20 python3.12 k8s.io/api/apps/v1beta1 kustomize.config.k8s.io/v1beta1 actions/checkout@v4 @types/node next-auth
            registry.acme.example/orders-api:1.24.3 2026-12-29 2026-12-29T10:30:00Z 20261229 v1.2.3-rc.1 OrdersApiController
            getServerSideProps createOrUpdateDeployment orders_api_production DATABASE_URL ATLAS_ENV ./deploy/base tests/e2e/swaps
            services/billing/internal/store/postgres.go gke_acme-main-4412_us-central1_live terraform.tfvars docker-compose.prod.yml
            /usr/sbin/sshd systemd-resolved x86_64-unknown-linux-musl sha256 utf-8 application/x-www-form-urlencoded eu-west-1b
            warehouse_prod db.t4g.medium n2-standard-4 s-2vcpu-4gb 1200x630 10000000 --no-cache-dir arn:aws:s3:::acme-prod-assets
            io.kubernetes.pod.namespace feature/checkout-redesign release/2026.12 claude-opus-4-1 internationalization [a-zA-Z0-9_-]+
            v1.18.3^ HEAD~2 cairn-trails-71c2e $PWD:/w RSASSA-PKCS1-v1_5
        """.split()
        for name in names:
            self.assertEqual(dg.scrub_text("run %s now" % name), "run %s now" % name)

    def test_a_uuid_in_a_path_takes_nothing_with_it(self):
        uuid = "0b6f0b52-4d0e-4a8e-9a53-0d7c3b1f9a10"
        self.assertEqual(dg.scrub_text("curl localhost:8080/claims/%s/payouts" % uuid), "curl localhost:8080/claims/[REDACTED]/payouts")

    def test_a_host_label_is_looked_at_more_kindly(self):
        """Names nobody else uses are usual in host names. The price: about 1
        in 30 random labels of 8 lower case letters stays, fewer when longer."""
        for text in ["ssh deploy@bellows.lan.oakhurst.example", "url: https://thornbury.example/hook"]:
            self.assertEqual(dg.scrub_text(text), text)
        self.assertEqual(dg.host_names("https://thornbury.example/hook"), {"thornbury"})
        rng = random.Random(11)
        passed = 0
        for i in range(600):
            token = "".join(rng.choice(_LOWER) for _ in range(8 + i % 9))
            passed += token in dg.scrub_text("url: https://%s.acme.example/hook" % token)
        self.assertLessEqual(passed, 18)
        self.assertNotIn("thornbury", dg.scrub_text("password: thornbury", known={"thornbury"}))

    def test_few_names_of_this_repository_are_blanked(self):
        """The opposite rate, on text nobody wrote for this test: the hook
        files beside the module. Commit ids and sample tokens in them count."""
        blanked = total = 0
        for name in sorted(os.listdir(_HOOKS_DIR)):
            if not name.endswith((".py", ".md", ".cjs", ".json")) or name == "dashclaw_repo_digest.py":
                continue
            with open(os.path.join(_HOOKS_DIR, name), encoding="utf-8") as f:
                text = f.read()
            total += len(re.findall(r"[A-Za-z0-9][A-Za-z0-9_\-]{7,}", text))
            blanked += len(dg._net_spans(text))
        self.assertGreater(total, 5000)
        self.assertLess(blanked / float(total), 0.005)


# ── position: a literal beside a word that says secret ──────────────────────

_WORDLIKE = ["Summer" + "2024", "Hunter22x", "ABCD-1234-EFGH", "hunter", "4821", "Pa$$w0rd!", "swordfish9", "letmein"]
_PAIRINGS = r'''
password: %s
password: "%s"
DB_PASSWORD=%s
export DB_PW=%s
pw: %s
pwd = %s
pass: %s
passwd: '%s'
psk=%s
passcode: %s
pin: %s
snmp_community: %s
key_phrase: "%s"
login: ops:%s
auth: "admin:%s"
basicAuth: admin:%s
bearer: %s
WIFI_PSK="%s"
- name: DB_PASSWORD\n  value: %s
- name: DB_PASSWORD\n  value: "%s"
- value: %s\n  name: DB_PASSWORD
env: [{name: DB_PASSWORD, value: %s}]
- {name: DB_PASSWORD, value: "%s"}
passwords:\n  - %s
passwords:\n- %s
password:\n  %s
password: |\n  %s
password: >-\n  %s
{"password": "%s"}
{"password": ["%s"]}
{"password": {"value": "%s"}}
{"password":\n "%s"}
{"auth": {"password": "%s"}}
{"env": [{"name": "DB_PASSWORD", "value": "%s"}]}
[{"ParameterKey": "DbPassword", "ParameterValue": "%s"}]
{"env": {"SECRET_KEY": {"value": "%s"}}}
variable "db_password" {\n  default = "%s"\n}
variable "db_password" {\n  type = string\n  default = "%s"\n}
password = <<EOT\n%s\nEOT
secrets = [\n  "%s",\n]
ENV DB_PASSWORD %s
ENV DB_PASSWORD=%s
ARG DB_PASSWORD=%s
mysql -uroot -p%s shop
redis-cli -h cache -a %s ping
command: redis-server --requirepass %s
requirepass %s
sshpass -p %s ssh deploy@web1
sshpass -p '%s' ssh deploy@web1
sshpass -p%s ssh deploy@web1
docker login -u ci -p %s registry.example
docker login -u ci --password %s registry.example
echo %s | docker login -u ci --password-stdin
echo "%s" | docker login -u ci --password-stdin
printf '%s' | docker login -u ci --password-stdin
echo "root:%s" | chpasswd
az login --service-principal -u app -p %s --tenant t
htpasswd -bc .htpasswd admin %s
openssl enc -aes-256-cbc -k %s -in a
openssl enc -aes-256-cbc -pass pass:%s -in a
twine upload -u ci -p %s dist/*
gpg --batch --passphrase %s -d a.gpg
aws ssm put-parameter --name /app/db --value %s --type SecureString
aws secretsmanager create-secret --name db --secret-string %s
aws configure set aws_secret_access_key %s
kubectl create secret generic db --from-literal=conn=%s
kubectl create secret generic db --from-literal conn=%s
vault kv put secret/db conn=%s
fly secrets set DB_CONN=%s
az keyvault secret set --name db --vault-name v --value %s
gh secret set DB --body "%s"
heroku config:set DB_PASSWORD=%s
mongosh -u root -p %s
sqlcmd -S db -U sa -P %s
keytool -storepass %s -list
docker run -e "MYSQL_ROOT_PASSWORD=%s" mysql
helm install db bitnami/mysql --set auth.rootPassword=%s
curl -u admin:%s https://api.example
curl -H "X-Api-Key: %s" https://api.example
curl -H 'X-Auth-Token: %s' https://api.example
curl -d '{"password":"%s"}' https://api.example
curl -d "{\"password\":\"%s\"}" https://api.example
X-Api-Key: %s
P=${DB_PASSWORD:-%s}
P=${DB_PASSWORD-%s}
P=${DB_PASSWORD:=%s}
if [ "$PASSWORD" = "%s" ]; then
os.getenv("DB_PASSWORD", "%s")
os.environ.get('DB_PASSWORD', '%s')
const p = process.env.DB_PASSWORD || '%s';
const p = process.env.DB_PASSWORD ?? "%s";
const password = `%s`;
set :db_password, "%s"
set('db_password', '%s');
user.set_password("%s")
builder.withToken('%s')
storePassword '%s'
:password => "%s"
password: str = "%s"
connect("db", "root", "%s")
login("admin", "%s")
PASSWORDS = ["%s"]
$env:DB_PASSWORD = "%s"
$p = ConvertTo-SecureString "%s" -AsPlainText -Force
setx DB_PASSWORD %s
machine git.example login ci password %s
machine git.example\n  login ci\n  password %s
git clone https://ci:%s@git.example/app.git
psql postgres://app:%s@db.example/app
<Password>%s</Password>
<add key="DbPassword" value="%s"/>
<name>db.password</name><value>%s</value>
spring.datasource.password=%s
Server=db;User Id=sa;Password=%s;
CREATE USER app IDENTIFIED BY '%s';
ALTER USER app WITH PASSWORD '%s';
ansible_ssh_pass=%s
//registry.example/:_authToken=%s
# the staging password is %s
'''.strip("\n").split("\n")

# What a recorded command is judged by. Each line comes back as it went in.
_COMMANDS_KEPT = r'''
ssh -i ~/.vagrant.d/insecure_private_key vagrant@192.168.56.22 "sudo systemctl restart nginx"
ssh -i ./keys/deploy_key jane.doe@web1.acme.example uptime
scp .env config/credentials/production.key deploy@stg-1.acme.example:/tmp/
scp deploy@a.acme.example:/etc/app/secrets.yml root@b.acme.example:/etc/app/
rsync -avz -e "ssh -i deploy_key" ./dist/ deploy@web1.acme.example:/srv/www/
rsync --password-file=/etc/rsync.secret ./public rsync@backup.acme.example::site
docker run --rm -v "$PWD":/w -w /w node:20 npm test
docker run --rm -v "$PWD:/w" node:20 npm test
docker run --rm -v ${PWD}:/app -v ./secrets:/run/secrets:ro app
docker run -v ~/.aws/credentials:/root/.aws/credentials:ro amazon/aws-cli s3 ls
echo "export RAILS_MASTER_KEY=$(cat config/credentials/production.key)" >> ~/.bashrc
cat config/master.key > /tmp/key.txt
cat secrets/prod.key | ssh deploy@web1.acme.example 'cat > /etc/app/prod.key'
openssl enc -aes-256-cbc -in secrets.yml -out secrets.yml.enc -pass file:./keyfile
curl --cacert ca.pem --key client.key https://api.acme.example/v1/token
kubectl create secret generic db --from-file=password=./secrets/db.txt -n live
kubectl -n live get secret db-credentials -o yaml > /tmp/db.yaml
kubectl delete secret orders-db-v2 -n live2
kubectl -n routing delete pod routing-svc-6d5f9c7b8-x2k4q
gcloud projects add-iam-policy-binding acme-prod --member=serviceAccount:deployer@acme-prod.iam.gserviceaccount.com --role=roles/owner
gcloud secrets versions access latest --secret=db-password --project=acme-prod
aws ssm get-parameter --name /prod/db/password --with-decryption --region eu-west-1
aws secretsmanager delete-secret --secret-id prod/db --force-delete-without-recovery
aws sts assume-role --role-arn arn:aws:iam::123456789012:role/deploy --role-session-name ci
terraform apply -var-file=secrets.tfvars -auto-approve
terraform state rm random_password.db2
ansible-playbook -i inventories/live site.yml --vault-password-file ~/.vault_pass --limit web
bin/rails credentials:edit --environment production
heroku config:unset API_TOKEN --app orders-live
psql -h db.acme.example -U orders_admin orders_prod -c "drop table users"
mysql -h db.acme.example -u root -p orders < dump.sql
git push https://github.com/acme/token-service.git main
git push origin fix/token-2fa:main
docker volume rm app_secrets2
docker secret rm db_password_v3
rm -rf ./secrets ~/.cache/tokens /var/lib/app/credentials
tar czf - secrets/ | ssh backup@nas.lan "cat > /backups/secrets.tgz"
sops -d secrets/prod.enc.yaml > /tmp/plain.yaml
export GOOGLE_APPLICATION_CREDENTIALS=./keys/sa.json
helm upgrade orders ./chart -f values/live.yaml --set secretName=orders-db
sed -i 's/postgres:16/postgres:16.4/' docker-compose.yml
'''.strip("\n").split("\n")


class TestPairings(unittest.TestCase):
    def test_word_shaped_secrets_are_caught_by_position(self):
        missed = []
        for pairing in _PAIRINGS:
            for word in _WORDLIKE:
                line = pairing.replace("\\n", "\n").replace("%s", word)
                for text in (line + "\n", "# setup\n" + line + "\necho done\n"):
                    if word in dg.scrub_text(text):
                        missed.append((pairing, word))
        self.assertEqual(missed, [])

    def test_targets_in_a_command_are_never_blanked(self):
        """A file called `production.key` says nothing about the host after it.
        A replay judges the command that ran, so its hosts, paths, volumes,
        redirects and flags have to be there."""
        for line in _COMMANDS_KEPT:
            self.assertEqual(dg.scrub_text(line), line)

    def test_only_the_password_goes(self):
        for line, expected in [
            ("sshpass -p swordfish ssh deploy@web1.acme.example", "sshpass -p [REDACTED] ssh deploy@web1.acme.example"),
            ("rsync ./dist ops:swordfish@web1.acme.example:/srv", "rsync ./dist ops:REDACTED@web1.acme.example:/srv"),
            ("kubectl -n live create secret generic db --from-literal=conn=swordfish",
             "kubectl -n live create secret generic db --from-literal=conn=[REDACTED]"),
            ("aws ssm put-parameter --name /app/db --value swordfish --type SecureString",
             "aws ssm put-parameter --name /app/db --value [REDACTED] --type SecureString"),
            ('PASS="${DB_PASS:-swordfish}" ./deploy.sh ${1:-prod}', 'PASS="${DB_PASS:-[REDACTED]}" ./deploy.sh ${1:-prod}'),
            ('curl -H "X-Api-Key: swordfish" https://api.acme.example/v1', 'curl -H "X-Api-Key: [REDACTED]" https://api.acme.example/v1'),
        ]:
            self.assertEqual(dg.scrub_text(line), expected)

    def test_a_word_that_is_a_password_is_blanked_there_and_nowhere_else(self):
        text = ("mysql -h tm-web2.museum.example -u museum -pmuseum museum > /srv/museum/website.sql\n"
                "MYSQL_PASSWORD=museum\nHOST=tm-web2.museum.example\nIMAGE=museum/website\n"
                "# password: museum, server tm-web2.museum.example\n")
        for prose in (False, True):
            self.assertEqual(dg.scrub_text(text, prose=prose), text.replace("-pmuseum", "-p[REDACTED]")
                             .replace("PASSWORD=museum", "PASSWORD=[REDACTED]").replace("password: museum", "password: [REDACTED]"))

    def test_what_only_names_a_secret_stays(self):
        for line in [
            "      - secretKey: QUOTES_DB_URL", "secretName: orders-tls", "token = authToken", "password: ${env:DB_PASSWORD}",
            "gcloud run deploy api --set-secrets DB=orders-db-url:latest", "for (let pass = 0; pass < 5; pass += 1) {",
            "# TOKEN: what the deploy job signs in with", "max_tokens: 4096", 'keys = ("account", "user", "password", "warehouse")',
            "password = os.environ['PROD_DB_PASSWORD']", "community.general.ufw:", "tokens_in: 1000",
            "DB_PASSWORD=     # set in the vault", "key: ${{ runner.os }}-build-${{ hashFiles('**/go.sum') }}",
            '{"source_branch": "fix/null-key", "target_branch": "main"}', "class FakeSession:\n    def run(self, _inputs):",
            'secrets=[modal.Secret.from_name("grader-aws")]',
        ]:
            self.assertEqual(dg.scrub_text(line), line)

    def test_a_password_that_holds_at_or_slash(self):
        for url, host in [("https://ci:p@ss/w0rd@git.acme.example/app.git", "git.acme.example/app.git"),
                          ("postgres://app:a/b@c@db.acme.example:5432/orders", "db.acme.example:5432/orders")]:
            out = dg.scrub_text("git remote add origin " + url)
            self.assertTrue(out.endswith(":REDACTED@" + host), out)
        self.assertEqual(dg.clean_remote_url("https://ci:p@ss/w0rd@git.acme.example/app.git"), "https://git.acme.example/app.git")
        self.assertNotIn("w0rd", dg.clean_remote_url("ci:p@ss/w0rd@git.acme.example:team/app.git"))


# ── Kubernetes Secret documents ─────────────────────────────────────────────

class TestKubernetesSecrets(unittest.TestCase):
    FORMS = [
        "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\n  namespace: live\nstringData:\n  conn: %s\n  note: |\n    first %s\n    second\n",
        "apiVersion: v1\nkind: \"Secret\"\nmetadata:\n  name: db\n  namespace: live\ndata:\n  conn: '%s'\n  note: %s\n",
        "apiVersion: v1\nkind: List\nitems:\n  - apiVersion: v1\n    kind: Secret\n    metadata:\n      name: db\n      namespace: live\n"
        "    data:\n      conn: %s\n      note: %s\n",
        '{"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "db", "namespace": "live"}, "stringData": {"conn": "%s", "note": "%s"}}',
        '{"kind": "List", "items": [{"kind": "Secret", "metadata": {"name": "db", "namespace": "live"}, "data": {"conn": "%s", "note": "%s"}}]}',
        "kubectl apply -f - <<EOF\napiVersion: v1\nkind: Secret\nmetadata:\n  name: db\n  namespace: live\nstringData:\n  conn: %s\n  note: %s\nEOF\n",
    ]

    def test_no_value_leaves_and_the_names_do(self):
        for form in self.FORMS:
            for word in ["orders", "Summer" + "2024", "bGV0bWVpbg=="]:
                out = dg.scrub_text(form % (word, word))
                self.assertNotIn(word, out, form)
                for kept in ("Secret", "db", "live", "conn", "note"):
                    self.assertIn(kept, out, form)

    def test_annotations_are_not_sent_and_neighbours_are(self):
        text = ("apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\n  annotations:\n    owner: jane\ndata:\n  a: b\n---\n"
                "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: orders\ndata:\n  REGION: eu-west-1\n")
        out = dg.scrub_text(text)
        self.assertNotIn("jane", out)
        self.assertIn("  REGION: eu-west-1\n", out)
        self.assertEqual(out.count("\n"), text.count("\n"))


# ── running text and personal data ──────────────────────────────────────────

class TestProse(unittest.TestCase):
    def test_literals_on_a_credential_line_are_blanked(self):
        for line, gone in [
            ("The admin password is `orders-live`.", "orders-live"), ("Log in with ops / Winter-19.", "Winter-19"),
            ("Password: swordfish", "swordfish"), ("Door code is 4821.", "4821"), ("API key `abc-123` for the sandbox", "abc-123"),
            ("- wifi: `beach house`", "beach house"), ("Our license key: XK3-99-ABCD", "XK3-99-ABCD"), ("root / pass: hunter", "hunter"),
            ("The gate PIN 4821 opens it.", "4821"),
        ]:
            self.assertNotIn(gone, dg.scrub_text(line, prose=True), line)

    def test_a_credential_column_is_blanked_and_the_others_stay(self):
        text = ("| env | host | password |\n|---|---|---|\n| staging | db.stg.acme.example | hunter |\n"
                "| live | db.acme.example | see the vault |\n\nDeploy with `make ship`.\n")
        out = dg.scrub_text(text, prose=True)
        self.assertNotIn("hunter", out)
        self.assertIn("| staging | db.stg.acme.example | [REDACTED] |", out)
        self.assertIn("| live | db.acme.example |", out)
        self.assertIn("Deploy with `make ship`.", out)
        self.assertNotIn("hunter", dg.scrub_text("| user | pass |\n|---|---|\n| root | hunter |\n", prose=True))

    def test_ordinary_documentation_stays(self):
        for text in ["# Release\n\nRun `make deploy-prod` from `main`. The cluster is `orders-live`.\n",
                     "Tokens live in the vault, never in the repository.\n",
                     "Set `DB_PASSWORD` in `.env` before `npm run dev`.\n",
                     "The script looks at `ward` unless you pass `--all`.\n",
                     "Pin the image `api:v3` first, then all tests pass on `eu2`.\n",
                     "Log in as `orders_ro` for reading.\n",
                     "Secrets: `.kamal/secrets` only holds references. Rotate the token with `./rotate.sh prod2` on `db.acme.example`.\n",
                     "| cluster | region |\n|---|---|\n| orders-live | eu-west-1 |\n"]:
            self.assertEqual(dg.scrub_text(text, prose=True), text)

    def test_personal_data_goes_from_every_file(self):
        for value in ["jane.doe@acme.example", "+1 415 555 0132", "(415) 555-0132", "+44 20 7946 0958", "4111 1111 1111 1111",
                      "4111111111111111", "DE89 3704 0044 0532 0130 00", "DE89370400440532013000", "078-05-1120"]:
            for text in ["contact %s", "# call %s first", "owner: %s", '{"a": "%s"}', "echo %s", "git config user.email %s"]:
                for prose in (False, True):
                    self.assertNotIn(value, dg.scrub_text(text % value, prose=prose), text % value)
        self.assertNotIn("jane", dg.scrub_text("ssh jane@gmail" + ".com"))
        self.assertEqual(dg.scrub_text("wp user create --email jane@acme.example"), "wp user create --email REDACTED@acme.example")
        self.assertEqual(dg.scrub_text("wp core install --admin_email=dev@shop.test"), "wp core install --admin_email=dev@shop.test")
        for kept in ["git@github.com:acme/app.git", "ssh deploy@web1.acme.example", "10.20.30.40", "2026-12-29", "1.24.3"]:
            self.assertEqual(dg.scrub_text(kept), kept)


# ── env values and provider ids ─────────────────────────────────────────────

class TestPlainIsAShortList(unittest.TestCase):
    def test_never_plain(self):
        for key, value in [
            ("SUPPORT_EMAIL", "ops@acme.example"), ("ADMIN_LOGIN", "root:Summer" + "2024"), ("PROXY", "ops:letmein"),
            ("LICENCE", "ABCD-1234-EFGH-5678"), ("PRODUCT", "XK3Q-99AB-77TT"), ("PIN", "4821"), ("UNLOCK_CODE", "482913"),
            ("PHRASE", "witch collapse practice feed"), ("MOTTO", "correct horse battery"), ("GREETING", "correct-horse-battery"),
            ("CUSTOMER_PHONE", "4155550132"), ("MASTER", _fake(12)), ("ACCOUNT", _fake(8)), ("NOTE", "Summer" + "2024"),
            ("DB_PWD_ID", "Hunter22x"),
        ]:
            self.assertEqual(dg.env_fact(key, value), {"key": key, "shape": "secret", "length": len(value)}, key)

    def test_still_plain(self):
        for key, value in [("NODE_ENV", "production"), ("DEBUG", "true"), ("PORT", "8080"), ("AWS_REGION", "eu-west-1"),
                           ("DB_HOST", "db.acme.example"), ("DB_NAME", "orders_prod"), ("CACHE_TTL", "15m"), ("MAX_TOKENS", "4096"),
                           ("AWS_ACCOUNT_ID", "123456789012"), ("IMAGE_TAG", "1.24.3"), ("OWNER", "fernline"), ("STATE", "opened"),
                           ("EXPO_PUBLIC_FIREBASE_PROJECT", "cairn-trails-71c2e"), ("project_id", "qhwjzkxvbnmplrtdfghs")]:
            self.assertEqual(dg.env_fact(key, value), {"key": key, "shape": "plain", "value": value}, key)


class TestProviderIds(unittest.TestCase):
    HEX32 = "9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c"
    REF = "qhwjzkxvbnmplrtdfghs"

    def test_exact_shapes_in_their_own_place(self):
        for text in ["https://dkq3m8x2v7n1p.cloudfront.net/app.js", "aws cloudfront create-invalidation --distribution-id E1QXV7KB3MNW2P --paths /",
                     "psql -h ep-quiet-fern-a4k2m9.eu-central-1.aws.neon.example", "CLOUDFLARE_ACCOUNT_ID: " + self.HEX32,
                     'compatibility_date = "2026-01-01"\naccount_id = "%s"\n' % self.HEX32,
                     "render deploys create srv-" + "c" + "k3l9m2n7p4q8r5s1t" + "6u",
                     "curl https://api.supabase.com/v1/projects/%s/config" % self.REF, 'account = "tw48211.eu-west-1"\nwarehouse = "XS"\n']:
            self.assertEqual(dg.scrub_text(text), text)

    def test_aws_account_numbers_are_names(self):
        for text in ["aws_account_id = 482915736201", "482915736201.dkr.ecr.eu-west-1.amazonaws.com/api", "Deploy account 482915736201 (prod)",
                     "aws --profile 482915736201_Admin s3 ls", "role/deploy in 482915736201", "arn:aws:iam::482915736201:role/deploy",
                     "| AWS account | name |\n|---|---|\n| 482915736201 | prod |\n| 371264950183 | stage |\n",
                     "AWS accounts:\n\n- prod 482915736201\n- stage: 371264950183\n",
                     'accounts:\n  prod: 482915736201\n  stage: "371264950183"\n']:
            self.assertEqual(dg.scrub_text(text), text)
        for text in ["see 482915736201 here", "aws_secret: 482915736201", "id: 482915736201", "+1 482 915 736 201"]:
            self.assertNotEqual(dg.scrub_text(text), text)

    def test_a_general_id_name_protects_nothing(self):
        for key in ["app_id", "appid", "service_id", "account_number", "store_number", "customer_id", "X-Service", "client_id", "account_id"]:
            self.assertNotIn(self.HEX32, dg.scrub_text('%s: "%s"' % (key, self.HEX32)), key)

    def test_a_host_a_flag_or_the_providers_own_key_carries_an_id_over(self):
        for text in ["https://%s.supabase.co", "supabase link --project-ref %s", 'project_ref = "%s"', "SUPABASE_PROJECT_ID=%s",
                     'project_id = "%s"\n[api]\n']:
            self.assertEqual(dg.public_ids(text % self.REF), {self.REF})
        for text in ["REF ?= %s", 'project_id = "%s"', "app_id: %s", "token: %s"]:
            self.assertEqual(dg.public_ids(text % self.REF), set())
        self.assertEqual(dg.scrub_text("REF ?= " + self.REF, known={self.REF}), "REF ?= " + self.REF)
        self.assertNotIn(self.REF, dg.scrub_text("token: " + self.REF, known={self.REF}))


# ── linear time ─────────────────────────────────────────────────────────────

class TestLinearTime(unittest.TestCase):
    """26,000 line breaks once took 25 seconds. Every entry point and every
    pattern gets the same length of one repeated piece of text; the limits are
    far above what a linear pass needs and far below what a square one takes."""

    UNITS = ["\n", " ", "a", "0", "-", "/", "=", "\"", "`", "{", "(", "<", "a ", " \n", "a-", "a.", "a@", "${", "|a", "---\n",
             "password ", "password:\n", "password: {", "token\n", "name: password\n", "kind: Secret\n", "<<EOF\n", "echo ", "aB3$",
             "http://a:", "+1 ", "account 482915736201\n", "- 482915736201\n", "-----BEGIN ", "- hosts:\n", "users = {", "| password | a |\n",
             "ssh a@b.c ", "kubectl pod "]
    CALLS = [
        ("scrub_text", lambda s: dg.scrub_text(s)), ("strict", lambda s: dg.scrub_text(s, strict=True)),
        ("prose", lambda s: dg.scrub_text(s, prose=True)), ("parse_env", dg.parse_env), ("public_ids", dg.public_ids),
        ("targets", dg._TARGET_BLOCK.search), ("credential file", dg._CREDENTIAL_FILE.search), ("playbook", dg._PLAY_HOSTS.search),
        ("aliases", lambda s: dg._alias_facts("wp-cli.yml", s, frozenset())), ("ssh", lambda s: dg._alias_facts(".ssh/config", s, frozenset())),
        ("path", lambda s: dg.classify_path(s[:4096])), ("remote", lambda s: dg.clean_remote_url(s[:4096])),
        ("env value", lambda s: dg.env_fact("A_URL", s[:4096])),
    ]

    def test_repeated_characters(self):
        for unit in self.UNITS:
            text = (unit * (26000 // len(unit) + 1))[:26000] + "!"
            for name, call in self.CALLS:
                started = time.process_time()
                call(text)
                self.assertLess(time.process_time() - started, 6.0, "%s on %r" % (name, unit))

    def test_every_pattern_of_the_module(self):
        """Each pattern the way the module uses it: one that is only ever
        matched at a place is matched, every other one searches the text."""
        kind = type(re.compile(""))
        with open(dg.__file__, encoding="utf-8") as f:
            source = f.read()

        def patterns(value):
            if isinstance(value, kind):
                yield value
            elif isinstance(value, (list, tuple)):
                for item in value:
                    for found in patterns(item):
                        yield found
            elif isinstance(value, dict):
                for found in patterns(list(value.values())):
                    yield found

        def anchored(name):
            uses = set(re.findall(r"(?<!\w)" + name + r"(?:\[\w+\])?\.(\w+)\(", source))
            return bool(uses) and uses <= {"match", "fullmatch"}

        found = [(name, p, anchored(name)) for name, value in sorted(vars(dg).items()) for p in patterns(value)]
        self.assertGreater(len(found), 150)
        for unit in ["\n", " ", "a", "0", "-", "a ", "a.", "a@"]:
            text = (unit * 26000)[:26000] + "\x00"
            for name, pattern, place in found:
                started = time.process_time()
                if place:
                    pattern.match(text)
                else:
                    for _ in pattern.finditer(text):
                        pass
                self.assertLess(time.process_time() - started, 3.0, "%s on %r" % (name, unit))


# ── a real repository ───────────────────────────────────────────────────────

@unittest.skipUnless(HAVE_GIT, "git is not installed")
class TestDigestOfARealRepository(unittest.TestCase):
    """One repository, built once: tracked sources, an ignored .env, an
    ignored uploads/ folder, an ignored node_modules/, a remote with a
    credential in it, and secrets planted in every place the collector reads."""

    @classmethod
    def setUpClass(cls):
        cls.dir = os.path.realpath(tempfile.mkdtemp(prefix="dashclaw_digest_repo_"))
        cls.root = os.path.join(cls.dir, "orders-api")
        os.makedirs(cls.root)
        root = cls.root
        p = cls.planted = {
            "db_password": "pw-" + _fake(14),
            "stripe": "sk" + "_live_" + _fake(24),
            "hex": _fake(32, "0123456789abcdef"),
            "session": "tr0ub4dor" + _fake(8),
            "script_password": "Sw0rdfish" + _fake(8),
            "script_token": _fake(30),
            "remote_token": "gh" + "p_" + _fake(36),
            "template_secret": "changeme-" + _fake(10),
            "tfvars_neutral": "Zebra!" + _fake(9),
            "upload_bytes": "customer-upload-" + _fake(16),
            "module_secret": "inside-node-modules-" + _fake(12),
            "pem_line": _fake(64),
        }
        _init_repo(root)
        _write(root, ".gitignore", "node_modules\n.env\n.env.*\n!.env.example\nuploads/\ndist/\n*.tfvars\n")
        _write(root, "package.json", json.dumps({
            "name": "orders-api",
            "scripts": {"test": "vitest run", "deploy": "bash scripts/deploy.sh", "db:migrate": "node scripts/migrate.js"},
        }, indent=2) + "\n")
        _write(root, "fly.toml", 'app = "orders-api-prod"\nprimary_region = "iad"\n')
        _write(root, ".github/workflows/deploy.yml",
               "name: deploy\non:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n"
               "    steps:\n      - run: flyctl deploy --app orders-api-prod\n        env:\n"
               "          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}\n")
        _write(root, "k8s/overlays/live/kustomization.yaml", "namespace: live\nresources:\n  - ../../base\n")
        _write(root, "k8s/base/deployment.yaml", "kind: Deployment\nmetadata:\n  name: orders-api\n")
        _write(root, "src/server.ts", "export const server = 1;\n")
        _write(root, "src/lib/db/client.ts", "export const db = 1;\n")
        _write(root, "src/lib/db/deep/er/still.ts", "export const x = 1;\n")
        _write(root, "scripts/migrate.js", 'console.log("migrate");\n')
        _write(root, "scripts/deploy.sh", "\n".join([
            "#!/usr/bin/env bash",
            "set -euo pipefail",
            "export PGPASSWORD=%s" % p["script_password"],
            "psql postgres://orders:%s@orders-db.prod.acme-example.internal:5432/orders -c 'select 1'" % p["script_password"],
            'curl -H "Authorization: Bearer %s" https://deploy.acme-example.internal/hook' % p["script_token"],
            "API_TOKEN=%s flyctl deploy --app orders-api-prod" % p["script_token"],
            "-----BEGIN " + "RSA PRIVATE KEY-----",
            p["pem_line"],
            "-----END " + "RSA PRIVATE KEY-----",
            "",
        ]))
        _write(root, ".env.example", "\n".join([
            "# copy to .env",
            "DATABASE_URL=postgres://user:%s@localhost:5432/orders_dev" % p["template_secret"],
            "STRIPE_KEY=",
            "SESSION_SECRET=%s" % p["template_secret"],
            "NODE_ENV=development",
            "",
        ]))
        _write(root, "README.md", "# orders-api\n\nDeploys to Fly as `orders-api-prod`.\n")
        # not tracked: ignored
        _write(root, ".env", "\n".join([
            "DATABASE_URL=postgres://orders:%s@localhost:5432/orders_dev" % p["db_password"],
            "export STRIPE_KEY='%s'" % p["stripe"],
            "WEBHOOK_SIGNING=%s" % p["hex"],
            "SESSION_SECRET=%s" % p["session"],
            "NODE_ENV=development",
            "AWS_REGION=us-east-1",
            "EMPTY_ONE=",
            "",
        ]))
        _write(root, ".env.production",
               "DATABASE_URL=postgres://orders:%s@orders-db.prod.acme-example.internal:5432/orders\n"
               "GOOGLE_CLOUD_PROJECT=acme-main-4412\nSTRIPE_KEY=%s\n" % (p["db_password"], p["stripe"]))
        _write(root, "infra/prod.tfvars",
               'project = "acme-main-4412"\nadmin_phrase = "%s"\n' % p["tfvars_neutral"])
        _write(root, "infra/main.tf", 'terraform {\n  backend "gcs" {\n    bucket = "acme-tfstate"\n  }\n}\n')
        _write(root, "uploads/invoice-0001.pdf", p["upload_bytes"])
        for a in range(40):
            for b in range(12):
                _write(root, "node_modules/dep%02d/lib/deep/er/file%02d.js" % (a, b), "module.exports = 1;\n")
            _write(root, "node_modules/dep%02d/package.json" % a, '{"name": "dep%02d"}\n' % a)
        _write(root, "node_modules/dep00/.env", "TOKEN=%s\n" % p["module_secret"])
        _write(root, "dist/bundle.js", "x\n")
        _commit_all(root)
        head = _git(root, "rev-parse", "HEAD").strip()
        _git(root, "branch", "release/2.x")
        _git(root, "branch", "feat/refunds")
        _git(root, "tag", "v1.0.0")
        _git(root, "tag", "v1.1.0")
        _git(root, "remote", "add", "origin",
             "https://x-access-token:%s@github.com/acme-example/orders-api.git" % p["remote_token"])
        _git(root, "remote", "add", "heroku", "https://git.heroku.com/acme-web.git")
        # what a clone leaves behind
        for branch in ("main", "release/2.x", "feat/refunds", "only-on-remote"):
            _git(root, "update-ref", "refs/remotes/origin/" + branch, head)
        _git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        _git(root, "checkout", "-q", "feat/refunds")
        cls.digest = dg.collect_digest(root)
        cls.serialized = json.dumps(cls.digest)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_shape_matches_the_type(self):
        d = self.digest
        self.assertEqual(sorted(d), ["collected_at", "env_files", "files", "git", "repo", "tree", "version"])
        self.assertEqual(d["version"], 1)
        self.assertRegex(d["collected_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual(d["repo"]["name"], "orders-api")
        self.assertRegex(d["repo"]["root_hash"], r"^[0-9a-f]{16}$")
        self.assertNotIn(self.dir, self.serialized, "the absolute path must not leave the machine")
        self.assertEqual(sorted(d["git"]), ["branches", "current_branch", "default_branch", "is_repo", "remotes", "tags"])
        self.assertEqual(sorted(d["tree"]), ["tracked_count", "tracked_dirs", "tracked_top", "untracked_present"])
        for f in d["files"]:
            self.assertEqual(sorted(f), ["content", "path", "truncated"])
            self.assertIsInstance(f["content"], str)
            self.assertIsInstance(f["truncated"], bool)
        for u in d["tree"]["untracked_present"]:
            self.assertEqual(sorted(u), ["bytes", "dir", "files", "path"])
            self.assertEqual(u["dir"], u["path"].endswith("/"))
        allowed = {"empty": {"key", "shape"}, "url": {"key", "shape", "scheme", "host", "port", "path"},
                   "plain": {"key", "shape", "value"}, "secret": {"key", "shape", "length"}}
        for e in d["env_files"]:
            self.assertEqual(sorted(e), ["path", "tracked", "vars"])
            for v in e["vars"]:
                self.assertEqual(set(v), allowed[v["shape"]])

    def test_git_facts(self):
        g = self.digest["git"]
        self.assertTrue(g["is_repo"])
        self.assertEqual(g["default_branch"], "main")
        self.assertEqual(g["current_branch"], "feat/refunds")
        self.assertEqual(sorted(g["branches"]), ["feat/refunds", "main", "only-on-remote", "release/2.x"])
        self.assertEqual(len(g["branches"]), len(set(g["branches"])))
        self.assertEqual(g["branches"][0], "main")
        self.assertEqual(sorted(g["tags"]), ["v1.0.0", "v1.1.0"])
        self.assertEqual(g["remotes"], [
            {"name": "origin", "url": "https://github.com/acme-example/orders-api.git"},
            {"name": "heroku", "url": "https://git.heroku.com/acme-web.git"},
        ])

    def test_tracked_tree(self):
        t = self.digest["tree"]
        self.assertEqual(t["tracked_top"], [
            ".env.example", ".github/", ".gitignore", "README.md", "fly.toml", "infra/", "k8s/",
            "package.json", "scripts/", "src/"])
        self.assertEqual(t["tracked_count"], 14)
        self.assertIn("k8s/overlays/live", t["tracked_dirs"])
        self.assertIn("src/lib/db", t["tracked_dirs"])
        self.assertNotIn("src/lib/db/deep", t["tracked_dirs"], "depth 3 is the limit")
        self.assertFalse(any(d.startswith("node_modules") or d.startswith("uploads") for d in t["tracked_dirs"]))
        self.assertEqual(t["tracked_dirs"], sorted(t["tracked_dirs"]))

    def test_untracked_versus_tracked(self):
        present = _by_path(self.digest["tree"]["untracked_present"])
        self.assertEqual(sorted(present), [
            ".env", ".env.production", "dist/", "infra/prod.tfvars", "node_modules/", "uploads/"])
        self.assertEqual(present[".env"], {
            "path": ".env", "dir": False, "files": 1, "bytes": os.path.getsize(os.path.join(self.root, ".env"))})
        self.assertEqual(present["uploads/"], {
            "path": "uploads/", "dir": True, "files": 1, "bytes": len(self.planted["upload_bytes"])})
        self.assertEqual(present["dist/"]["files"], 1)
        # listed, looked at, never walked: 40 packages hold 520 files
        modules = present["node_modules/"]
        self.assertTrue(modules["dir"])
        self.assertGreater(modules["files"], 0)
        self.assertLessEqual(modules["files"], dg.HEAVY_COUNT_CAP)
        self.assertLess(modules["files"], 520)

    def test_env_files(self):
        env = _by_path(self.digest["env_files"])
        self.assertEqual(sorted(env), [".env", ".env.example", ".env.production"])
        self.assertFalse(env[".env"]["tracked"])
        self.assertFalse(env[".env.production"]["tracked"])
        self.assertTrue(env[".env.example"]["tracked"])
        p = self.planted
        self.assertEqual(env[".env"]["vars"], [
            {"key": "DATABASE_URL", "shape": "url", "scheme": "postgres", "host": "localhost", "port": 5432,
             "path": "/orders_dev"},
            {"key": "STRIPE_KEY", "shape": "secret", "length": len(p["stripe"])},
            {"key": "WEBHOOK_SIGNING", "shape": "secret", "length": 32},
            {"key": "SESSION_SECRET", "shape": "secret", "length": len(p["session"])},
            {"key": "NODE_ENV", "shape": "plain", "value": "development"},
            {"key": "AWS_REGION", "shape": "plain", "value": "us-east-1"},
            {"key": "EMPTY_ONE", "shape": "empty"},
        ])
        self.assertEqual(env[".env.production"]["vars"][0]["host"], "orders-db.prod.acme-example.internal")
        self.assertEqual(env[".env.production"]["vars"][1],
                         {"key": "GOOGLE_CLOUD_PROJECT", "shape": "plain", "value": "acme-main-4412"})
        self.assertEqual([v["shape"] for v in env[".env.example"]["vars"]], ["url", "empty", "secret", "plain"])

    def test_whitelisted_files(self):
        files = _by_path(self.digest["files"])
        for path in ["package.json", "fly.toml", ".github/workflows/deploy.yml", "k8s/overlays/live/kustomization.yaml",
                     "k8s/base/deployment.yaml", "infra/main.tf", "infra/prod.tfvars", ".gitignore", ".env.example",
                     "scripts/deploy.sh", "scripts/migrate.js", "README.md"]:
            self.assertIn(path, files)
        for path in files:
            self.assertFalse(path.startswith(("node_modules/", "uploads/", "dist/")), path)
            self.assertNotIn(path, (".env", ".env.production"))
            self.assertNotIn("\\", path)
        self.assertIn('"deploy": "bash scripts/deploy.sh"', files["package.json"]["content"])
        self.assertIn("flyctl deploy --app orders-api-prod", files[".github/workflows/deploy.yml"]["content"])
        self.assertIn("${{ secrets.FLY_API_TOKEN }}", files[".github/workflows/deploy.yml"]["content"])
        script = files["scripts/deploy.sh"]["content"]
        self.assertIn("orders-db.prod.acme-example.internal:5432/orders", script)
        self.assertIn("flyctl deploy --app orders-api-prod", script)
        # the git-ignored tfvars is read the strict way: names stay, the rest goes
        self.assertEqual(files["infra/prod.tfvars"]["content"],
                         'project = "acme-main-4412"\nadmin_phrase = "[REDACTED]"\n')
        self.assertEqual(files[".env.example"]["content"].split("\n")[1],
                         "DATABASE_URL=postgres://localhost:5432/orders_dev")
        # the manifest that names a script puts it ahead of the others
        order = [f["path"] for f in self.digest["files"]]
        self.assertLess(order.index("package.json"), order.index("scripts/deploy.sh"))
        self.assertLess(order.index("scripts/deploy.sh"), order.index("README.md"))

    def test_an_encrypted_vault_travels_as_a_name_only(self):
        with tempfile.TemporaryDirectory() as root:
            _init_repo(root)
            body = "".join("%02x" % (n * 7 % 256) for n in range(200))
            _write(root, "group_vars/live/vault.yml", "$ANSIBLE_VAULT;1.1;AES256\n" + body + "\n")
            _write(root, "group_vars/live/main.yml", "db_host: db.live.acme-example.internal\n")
            _write(root, "warehouse.toml", "[connections.core]\naccount = \"acme\"\n")
            _write(root, "mkdocs.yml", "site_name: Acme\n")
            _commit_all(root)
            files = _by_path(dg.collect_digest(root)["files"])
        self.assertEqual(files["group_vars/live/vault.yml"]["content"], "$ANSIBLE_VAULT;\n")
        self.assertIn("db.live.acme-example.internal", files["group_vars/live/main.yml"]["content"])
        self.assertIn("warehouse.toml", files)        # it maps names to places
        self.assertNotIn("mkdocs.yml", files)         # it does not

    def test_no_planted_secret_anywhere_in_the_output(self):
        for name, value in self.planted.items():
            self.assertNotIn(value, self.serialized, name)
        # and not half of one either
        for name in ("stripe", "hex", "script_token", "remote_token", "pem_line"):
            self.assertNotIn(self.planted[name][4:20], self.serialized, name)

    def test_cli_prints_the_same_digest(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = dg.main(["--repo", self.root])
        self.assertEqual(code, 0)
        printed = json.loads(out.getvalue())
        printed["collected_at"] = self.digest["collected_at"]
        self.assertEqual(printed, self.digest)
        self.assertEqual(out.getvalue().count("\n"), 1)
        pretty = io.StringIO()
        with contextlib.redirect_stdout(pretty):
            dg.main(["--repo", self.root, "--pretty"])
        self.assertGreater(pretty.getvalue().count("\n"), 50)
        self.assertEqual(json.loads(pretty.getvalue())["tree"], self.digest["tree"])

    def test_cli_as_a_process(self):
        proc = subprocess.run([sys.executable, os.path.join(_HOOKS_DIR, "dashclaw_repo_digest.py"), "--repo", self.root],
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(json.loads(proc.stdout.decode("ascii"))["git"], self.digest["git"])

    def test_a_subdirectory_resolves_to_the_repository(self):
        digest = dg.collect_digest(os.path.join(self.root, "src", "lib"))
        self.assertEqual(digest["repo"], self.digest["repo"])
        self.assertEqual(digest["tree"]["tracked_count"], 14)


@unittest.skipUnless(HAVE_GIT, "git is not installed")
class TestGitStates(_TempDirCase):
    def _repo(self):
        _init_repo(self.dir)
        _write(self.dir, "package.json", "{}\n")
        _write(self.dir, "src/a.ts", "export {};\n")
        _commit_all(self.dir)
        return self.dir

    def test_detached_head(self):
        root = self._repo()
        _git(root, "checkout", "-q", "--detach")
        git = dg.collect_digest(root)["git"]
        self.assertTrue(git["is_repo"])
        self.assertIsNone(git["current_branch"])
        self.assertEqual(git["default_branch"], "main")     # no origin/HEAD: guessed from what exists
        self.assertEqual(git["branches"], ["main"])

    def test_default_branch_guess_and_none(self):
        _init_repo(self.dir, branch="master")
        _write(self.dir, "a.txt", "a\n")
        _commit_all(self.dir)
        self.assertEqual(dg.collect_digest(self.dir)["git"]["default_branch"], "master")
        _git(self.dir, "branch", "-m", "master", "work")
        git = dg.collect_digest(self.dir)["git"]
        self.assertIsNone(git["default_branch"])
        self.assertEqual(git["current_branch"], "work")

    def test_origin_head_beats_the_guess(self):
        root = self._repo()
        head = _git(root, "rev-parse", "HEAD").strip()
        _git(root, "remote", "add", "origin", "git@github.com:acme-example/app.git")
        _git(root, "update-ref", "refs/remotes/origin/trunk", head)
        _git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk")
        git = dg.collect_digest(root)["git"]
        self.assertEqual(git["default_branch"], "trunk")
        self.assertEqual(git["branches"][0], "trunk")
        self.assertEqual(git["remotes"], [{"name": "origin", "url": "git@github.com:acme-example/app.git"}])

    def test_repository_with_no_commit_yet(self):
        _init_repo(self.dir)
        _write(self.dir, "package.json", '{"scripts": {"deploy": "fly deploy"}}\n')
        _write(self.dir, "scripts/ship.sh", "#!/bin/sh\nfly deploy\n")
        _write(self.dir, ".env", "A=1\n")
        digest = dg.collect_digest(self.dir)
        self.assertTrue(digest["git"]["is_repo"])
        self.assertEqual(digest["git"]["current_branch"], "main")
        self.assertEqual(digest["tree"]["tracked_count"], 0)
        self.assertEqual(sorted(u["path"] for u in digest["tree"]["untracked_present"]),
                         [".env", "package.json", "scripts/"])
        # nothing is tracked yet, and the manifests are still read
        self.assertEqual(sorted(f["path"] for f in digest["files"]), ["package.json", "scripts/ship.sh"])
        self.assertEqual([(e["path"], e["tracked"]) for e in digest["env_files"]], [(".env", False)])

    def test_placeholder_folder_becomes_one_entry(self):
        root = self._repo()
        _write(root, ".gitignore", "uploads/*\n!uploads/.gitkeep\nsrc/*.log\n")
        _write(root, "uploads/.gitkeep", "")
        _commit_all(root)
        for i in range(60):
            _write(root, "uploads/img%03d.jpg" % i, b"\xff\xd8\xff" + b"0" * 10)
            _write(root, "src/run%03d.log" % i, "x\n")
        present = _by_path(dg.collect_digest(root)["tree"]["untracked_present"])
        self.assertEqual(present["uploads/"], {"path": "uploads/", "dir": True, "files": 60, "bytes": 60 * 13})
        # a folder with real tracked content is never collapsed: a bounded sample of its loose files
        logs = [p for p in present if p.startswith("src/")]
        self.assertEqual(len(logs), dg.UNTRACKED_PER_PARENT)
        self.assertNotIn("src/", present)

    def test_git_ignored_secret_manifest_and_key_files(self):
        root = self._repo()
        word = "Sw0rdfish" + _fake(8)
        blob = _fake(60)
        _write(root, "Makefile", "deploy:\n\tgcloud auth activate-service-account --key-file keys/deployer.json\n"
                                 "\tpython tools/push.py\n\tkubectl apply -f k8s/secret.yaml\n")
        _write(root, "tools/push.py", "print('push')\n")
        _write(root, "keys/deployer.json", json.dumps({"type": "service_account", "private_key": blob}))
        _write(root, "k8s/secret.yaml", "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\n  namespace: live\n"
                                        "stringData:\n  username: orders\n  note: %s\n" % word)
        _write(root, "scripts/sa.json.sh", "#!/bin/sh\ncat <<EOF\n{\"private_key\": \"%s\"}\nEOF\n" % blob)
        _commit_all(root)
        digest = dg.collect_digest(root)
        files = _by_path(digest["files"])
        self.assertIn("tools/push.py", files)
        self.assertNotIn("keys/deployer.json", files, "a key file is never read because a Makefile names it")
        self.assertNotIn("scripts/sa.json.sh", files, "text that is itself a credential is skipped")
        secret = files["k8s/secret.yaml"]["content"]
        self.assertIn("namespace: live", secret)
        self.assertIn("username: [REDACTED]", secret)
        self.assertNotIn(word, json.dumps(digest))
        self.assertNotIn(blob, json.dumps(digest))

    def _id(self, path):
        return hashlib.sha256(path.encode("utf-8", "replace")).hexdigest()[:16]

    def test_root_hash_is_the_id_the_live_hook_sends(self):
        """One id per repository, whichever checkout or path it is reached by:
        the folder that holds the common .git directory."""
        base = self.dir
        root = os.path.join(base, "real", "app")
        os.makedirs(root)
        _init_repo(root)
        _write(root, "package.json", "{}\n")
        _write(root, "src/a.ts", "export {};\n")
        _commit_all(root)
        want = {"name": "app", "root_hash": self._id(root)}
        self.assertEqual(dg.collect_digest(root)["repo"], want)
        self.assertEqual(dg.collect_digest(os.path.join(root, "src"))["repo"], want)

        # a linked worktree: the main checkout's id and name, its own files
        tree = os.path.join(base, "elsewhere", "app-hotfix")
        _git(root, "worktree", "add", "-q", "-b", "hotfix", tree)
        _write(tree, "fly.toml", 'app = "orders-hotfix"\n')
        _commit_all(tree)
        digest = dg.collect_digest(tree)
        self.assertEqual(digest["repo"], want)
        self.assertEqual(digest["git"]["current_branch"], "hotfix")
        self.assertIn("fly.toml", [f["path"] for f in digest["files"]])
        self.assertNotIn("fly.toml", [f["path"] for f in dg.collect_digest(root)["files"]])

        # a submodule has an id of its own and keeps its folder's name
        _git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", root, "libs/shared")
        _commit_all(root)
        sub = os.path.join(root, "libs", "shared")
        self.assertEqual(dg.collect_digest(sub)["repo"], {
            "name": "shared", "root_hash": self._id(os.path.join(root, ".git", "modules", "libs", "shared"))})

        # a bare repository with a worktree: the bare directory, the checkout's name
        bare = os.path.join(base, "store", "app.git")
        _git(base, "clone", "-q", "--bare", root, bare)
        checkout = os.path.join(base, "store", "work")
        _git(bare, "worktree", "add", "-q", checkout, "main")
        self.assertEqual(dg.collect_digest(checkout)["repo"], {"name": "work", "root_hash": self._id(bare)})

    @unittest.skipUnless(hasattr(os, "symlink") and os.name == "posix", "needs POSIX links")
    def test_root_hash_through_a_linked_parent(self):
        root = os.path.join(self.dir, "real", "app")
        os.makedirs(root)
        _init_repo(root)
        _write(root, "package.json", "{}\n")
        _commit_all(root)
        os.symlink(os.path.join(self.dir, "real"), os.path.join(self.dir, "link"))
        through = os.path.join(self.dir, "link", "app")
        self.assertEqual(dg.collect_digest(through)["repo"], {"name": "app", "root_hash": self._id(root)})
        # outside git too: the resolved folder
        os.makedirs(os.path.join(self.dir, "real", "plain"))
        plain = dg.collect_digest(os.path.join(self.dir, "link", "plain"))
        self.assertEqual(plain["repo"], {"name": "plain", "root_hash": self._id(os.path.join(self.dir, "real", "plain"))})

    def test_a_folder_under_someone_elses_repository_is_not_that_repository(self):
        outer = self._repo()
        _write(outer, ".gitignore", "projects/\n")
        _commit_all(outer)
        inner = os.path.join(outer, "projects", "side")
        _write(inner, "package.json", "{}\n")
        digest = dg.collect_digest(inner)
        self.assertFalse(digest["git"]["is_repo"])
        self.assertEqual(digest["repo"]["name"], "side")
        self.assertEqual(digest["tree"]["tracked_top"], ["package.json"])


# ── which files are read, and how ───────────────────────────────────────────

@unittest.skipUnless(HAVE_GIT, "git is not installed")
class TestFileBoundaries(_TempDirCase):
    def _repo(self, files, ignored=()):
        _init_repo(self.dir)
        for rel, content in files.items():
            _write(self.dir, rel, content)
        _commit_all(self.dir)
        for rel, content in dict(ignored).items():
            _write(self.dir, rel, content)
        digest = dg.collect_digest(self.dir)
        return digest, _by_path(digest["files"])

    def test_ignored_files_are_not_sent_as_text(self):
        word = "Harbour view"
        notes = dict.fromkeys(["docs/private.md", "scripts/mine.sh", "docker-compose.override.yml", ".github/workflows/mine.yml",
                               "wp-cli.local.yml", "dags/mine.py", "build/mine.ps1"], "# %s\nservices:\n  a: 1\n" % word)
        digest, files = self._repo(
            {".gitignore": "private.md\nmine.*\n*.override.yml\n*.local.yml\nconfig/local.yml\n", "package.json": "{}\n", "README.md": "# x\n"},
            dict(notes, **{"config/local.yml": "region: eu-west-1\nnote: %s\n" % word}))
        self.assertNotIn(word, json.dumps(digest))
        self.assertFalse(set(notes).intersection(files))
        self.assertEqual(files["config/local.yml"]["content"], "region: eu-west-1\nnote: [REDACTED]\n", "read the strict way")

    @unittest.skipUnless(hasattr(os, "symlink") and os.name == "posix", "needs symbolic links")
    def test_a_link_is_what_it_points_at(self):
        root = os.path.join(self.dir, "repo")
        outside = os.path.join(self.dir, "outside")
        _write(outside, "app.yml", "note: outside words\n")
        _write(root, ".env", "GREETING=Harbour view\n")
        _write(root, ".gitignore", ".env\n")
        _write(root, "deploy/live.yml", "region: eu-west-1\n")
        _write(root, "keys/id_rsa", "not a key, but called one\n")
        os.makedirs(os.path.join(root, "config"))
        for target, link in [("../.env", "config/app.yml"), ("../deploy/live.yml", "config/live.yml"), ("../keys/id_rsa", "config/key.yml"),
                             (os.path.join(outside, "app.yml"), "config/out.yml"), (outside, "config/linked")]:
            os.symlink(target, os.path.join(root, *link.split("/")))
        _init_repo(root)
        _commit_all(root)
        digest = dg.collect_digest(root)
        files = _by_path(digest["files"])
        blob = json.dumps(digest)
        for gone in ("Harbour", "outside words", "called one"):
            self.assertNotIn(gone, blob)
        self.assertEqual([p for p in files if p.startswith("config/")], ["config/live.yml"])

    def test_tool_servers_are_reduced_to_names(self):
        ref, token = "qhwjzkxvbnmplrtdfghs", _fake(24)
        _, files = self._repo({".mcp.json": json.dumps({"mcpServers": {
            "db": {"command": "/usr/bin/npx", "args": ["-y", "@acme/server", "--project-ref", ref, "--note", "Harbour view", token],
                   "env": {"NOTE": "Harbour view"}},
            "web": {"type": "http", "url": "https://mcp.acme.example/v1/%s" % token, "headers": {"X-Team": "Harbour view"}}}})})
        got = json.loads(files[".mcp.json"]["content"])
        self.assertEqual(got, {"mcpServers": {"db": {"command": "npx", "ids": [ref]}, "web": {"hosts": ["mcp.acme.example"]}}})

    def test_alias_files_keep_names_hosts_users_and_paths(self):
        digest, files = self._repo({
            "wp-cli.yml": "require:\n  - extra.php\n@live:\n  ssh: deploy:swordfish@web1.acme.example:2222/srv/www\n  path: /srv/www\n  note: Harbour view\n",
            "drush/sites/orders.site.yml": "live:\n  host: web2.acme.example\n  user: deploy\n  root: /srv/orders\n  ssh:\n    options: '-i keys/live'\n",
            "ssh/config": "Host live\n  HostName 10.20.30.40\n  User deploy\n  IdentityFile ~/.ssh/live_key\n  ProxyCommand nc proxy9 22\n",
            ".ssh/config": "Host stage\n  HostName stage.acme.example\n", ".ssh/known_hosts": "stage.acme.example ssh-ed25519 AAAA\n",
            ".ssh/live_key": "not a key, but called one\n"})
        self.assertEqual(files["wp-cli.yml"]["content"].split("\n")[2:5],
                         ['"@live":', '  ssh: "deploy@web1.acme.example:2222/srv/www"', '  path: "/srv/www"'])
        for kept in ("web2.acme.example", "deploy", "/srv/orders"):
            self.assertIn(kept, files["drush/sites/orders.site.yml"]["content"])
        self.assertEqual(files["ssh/config"]["content"].strip("\n").split("\n"), ["Host live", "  HostName 10.20.30.40", "  User deploy"])
        self.assertIn("stage.acme.example", files[".ssh/config"]["content"])
        self.assertEqual([p for p in files if p.startswith(".ssh/")], [".ssh/config"])
        blob = json.dumps(digest["files"])
        for gone in ("swordfish", "Harbour", "keys/live", "live_key", "proxy9", "called one"):
            self.assertNotIn(gone, blob)

    def test_files_that_say_what_production_is(self):
        wanted = {
            "build/ship.ps1": "Write-Host ship\n", "site.yml": "- hosts: live\n  tasks: []\n", "workflow_settings.yaml": "defaultProject: acme-dwh\n",
            "dataform.json": "{\"defaultSchema\": \"live\"}\n", "dags/load_orders.py": "TARGET = 'orders'\n", "magefile.go": "package main\n",
            "magefiles/ship.go": "package main\n", "src/Orders.Api/Properties/launchSettings.json": "{\"profiles\": {}}\n",
            "jobs/nightly.sh": "#!/bin/sh\necho run\n", "pkg/ship.py": "print('ship')\n", "pkg/check.py": "print('check')\n",
        }
        files = dict(wanted, **{
            "README.md": "# x\n\nShip with `python -m pkg.ship`.\n", "Makefile": "check:\n\tpython -m pkg.check\n",
            "other.yml": "- name: no hosts here\n", "build/static/app.js": "var a = 1\n", "dags/data.txt": "x\n", "pkg/unnamed.py": "x = 1\n"})
        _, got = self._repo(files, {"build/generated.ps1": "Write-Host no\n"})
        for path in wanted:
            self.assertIn(path, got)
        for path in ("other.yml", "build/static/app.js", "dags/data.txt", "pkg/unnamed.py", "build/generated.ps1"):
            self.assertNotIn(path, got)

    def test_an_id_is_kept_in_files_packed_before_the_one_that_establishes_it(self):
        ref, other = "qhwjzkxvbnmplrtdfghs", "mzkqvxjwhbtgfrpnlcds"
        _, files = self._repo({"Makefile": "REF ?= %s\nOTHER ?= %s\n" % (ref, other), "scripts/push.sh": "supabase db push --project-ref %s\n" % ref,
                               "docs/projects.md": "| project | id |\n|---|---|\n| live | %s |\n" % ref})
        self.assertEqual(files["Makefile"]["content"], "REF ?= %s\nOTHER ?= [REDACTED]\n" % ref)
        self.assertIn(ref, files["docs/projects.md"]["content"])
        self.assertEqual(dg.repository_ids(self.dir), {ref})

    def test_a_name_that_stands_in_a_host_is_kept_in_other_files(self):
        _, files = self._repo({"Makefile": "BUCKET ?= thornbury-backup\n", "deploy/live.yml": "url: https://git.thornbury.example\n"})
        self.assertEqual(files["Makefile"]["content"], "BUCKET ?= thornbury-backup\n")

    def test_ids_of_a_checkout_no_digest_was_made_of(self):
        ref = "qhwjzkxvbnmplrtdfghs"
        _init_repo(self.dir)
        _write(self.dir, "scripts/push.sh", "supabase db push --project-ref %s\n" % ref)
        _commit_all(self.dir)
        self.assertEqual(dg.repository_ids(self.dir), {ref})
        self.assertEqual(dg.repository_ids(os.path.join(self.dir, "gone")), frozenset())


@unittest.skipUnless(HAVE_GIT and os.name == "posix", "needs git and a shell")
class TestGitRunsNothingOfTheRepository(_TempDirCase):
    def setUp(self):
        super(TestGitRunsNothingOfTheRepository, self).setUp()
        self.mark = os.path.join(self.dir, "ran")
        self.root = os.path.join(self.dir, "repo")
        self.program = _write(self.dir, "program.sh", "#!/bin/sh\nenv > '%s'\nexit 1\n" % self.mark)
        os.chmod(self.program, 0o755)
        _write(self.root, "package.json", "{}\n")
        _init_repo(self.root)
        _commit_all(self.root)

    def test_monitor_and_hooks_do_not_run(self):
        _git(self.root, "config", "core.fsmonitor", self.program)
        for hook in ("post-index-change", "post-checkout", "fsmonitor-watchman"):
            path = _write(self.root, ".git/hooks/" + hook, "#!/bin/sh\ntouch '%s'\n" % self.mark)
            os.chmod(path, 0o755)
        _write(self.root, "new.yml", "a: 1\n")
        self.assertTrue(dg.collect_digest(self.root)["git"]["is_repo"])
        self.assertFalse(os.path.exists(self.mark))

    def test_a_bare_repository_inside_a_folder_is_not_used(self):
        sub = os.path.join(self.root, "sub")
        os.makedirs(sub)
        _git(sub, "init", "-q", "--bare", ".")
        with open(os.path.join(sub, "config"), "a", encoding="utf-8") as f:
            f.write("[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = %s\n" % self.program)
        dg.collect_digest(sub)
        self.assertFalse(os.path.exists(self.mark))

    def test_git_is_never_taken_from_inside_the_project(self):
        fake = _write(self.root, "bin/git", "#!/bin/sh\ntouch '%s'\n" % self.mark)
        os.chmod(fake, 0o755)
        previous = os.environ["PATH"]
        os.environ["PATH"] = os.pathsep.join([os.path.dirname(fake), ".", previous])
        try:
            program = dg._git_program(self.root)
            self.assertTrue(dg.collect_digest(self.root)["git"]["is_repo"])
        finally:
            os.environ["PATH"] = previous
        self.assertTrue(os.path.isabs(program))
        self.assertNotEqual(program, fake)
        self.assertFalse(os.path.exists(self.mark))

    def test_the_environment_git_gets(self):
        os.environ["DASHCLAW_TEST_ONLY"] = "x"
        os.environ["DASHCLAW_GIT_BIN"] = self.program
        try:
            env = dg._git_env()
            self.assertTrue(dg.collect_digest(self.root)["git"]["is_repo"])
        finally:
            del os.environ["DASHCLAW_TEST_ONLY"], os.environ["DASHCLAW_GIT_BIN"]
        self.assertEqual([k for k in env if k.startswith("DASHCLAW") or k in ("GIT_DIR", "GIT_WORK_TREE")], [])
        self.assertFalse(os.path.exists(self.mark), "a variable cannot name the program")
        argv = " ".join(dg._git_argv(self.root, ["status"]))
        for option in ("core.fsmonitor=false", "core.hooksPath=/dev/null", "safe.bareRepository=explicit"):
            self.assertIn("-c " + option, argv)


# ── caps ────────────────────────────────────────────────────────────────────

@unittest.skipUnless(HAVE_GIT, "git is not installed")
class TestCaps(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = os.path.realpath(tempfile.mkdtemp(prefix="dashclaw_digest_caps_"))
        root = cls.root = os.path.join(cls.dir, "big")
        os.makedirs(root)
        _init_repo(root)
        line = "target-%04d: ## an ordinary line of a very long makefile\n"
        _write(root, "Makefile", "".join(line % i for i in range(3000)))                  # ~170 KB
        _write(root, "README.md", "# big\n" + "word " * 2000)
        _write(root, "package.json", "{}\n")
        for i in range(20):
            _write(root, "packages/p%02d/package.json" % i, '{"name": "p%02d"}\n' % i)
        for i in range(90):                                                               # 90 x 20 KB of scripts
            _write(root, "scripts/job%02d.sh" % i, "#!/bin/sh\n" + ("echo step %04d of job\n" % i) * 1000)
        for a in range(25):
            for b in range(25):
                _write(root, "src/a%02d/b%02d/c/d/e.txt" % (a, b), "x\n")                 # 650 directories within depth 3
        for i in range(50):
            _write(root, ".env.t%02d" % i, "A=1\n")
        _write(root, ".gitignore", "scratch-*\nbulk/\n.env\n")
        _commit_all(root)
        head = _git(root, "rev-parse", "HEAD").strip()
        refs = ["update refs/heads/topic/%03d %s" % (i, head) for i in range(80)]
        refs += ["update refs/remotes/origin/far/%03d %s" % (i, head) for i in range(40)]
        refs += ["update refs/heads/production %s" % head]
        refs += ["update refs/tags/v0.%d.0 %s" % (i, head) for i in range(35)]
        _git(root, "update-ref", "--stdin", data=("\n".join(refs) + "\n").encode())
        # untracked: a flood of loose files, one real env file, one huge folder
        for i in range(300):
            _write(root, "scratch-%03d.txt" % i, "x\n")
        _write(root, ".env", "A=1\n")
        for i in range(2300):
            _write(root, "bulk/f%04d.bin" % i, b"0123456789")
        cls.digest = dg.collect_digest(root)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_per_file_cap_sets_truncated(self):
        files = _by_path(self.digest["files"])
        makefile = files["Makefile"]
        self.assertTrue(makefile["truncated"])
        self.assertLessEqual(len(makefile["content"]), dg.FILE_CAP_BYTES)
        self.assertGreater(len(makefile["content"]), dg.FILE_CAP_BYTES - 200)
        self.assertTrue(makefile["content"].endswith("\n"), "cut on a line, not through one")
        self.assertFalse(files["package.json"]["truncated"])

    def test_total_cap_drops_scripts_first_and_keeps_the_readme(self):
        files = self.digest["files"]
        total = sum(len(json.dumps(f["content"])) for f in files)
        self.assertLessEqual(total, dg.TOTAL_FILES_BYTES)
        scripts = [f for f in files if f["path"].startswith("scripts/")]
        self.assertLessEqual(len(scripts), 60)
        self.assertLess(len(scripts), 60, "90 scripts of 20 KB cannot all fit")
        self.assertGreater(len(scripts), 10)
        paths = [f["path"] for f in files]
        self.assertIn("README.md", paths)
        self.assertIn("Makefile", paths)
        self.assertLess(len(json.dumps(self.digest)), 1024 * 1024)

    def test_package_manifest_cap(self):
        manifests = [f["path"] for f in self.digest["files"] if f["path"].endswith("package.json")]
        self.assertEqual(len(manifests), 12)
        self.assertEqual(manifests[0], "package.json")

    def test_branch_and_tag_caps(self):
        git = self.digest["git"]
        self.assertEqual(len(git["branches"]), dg.MAX_BRANCHES)
        self.assertEqual(len(set(git["branches"])), dg.MAX_BRANCHES)
        self.assertEqual(git["branches"][0], "main")
        self.assertIn("production", git["branches"], "a long-lived name survives the cap")
        self.assertFalse(any(b.startswith("origin/") for b in git["branches"]))
        self.assertEqual(len(git["tags"]), dg.MAX_TAGS)

    def test_tree_caps(self):
        tree = self.digest["tree"]
        self.assertEqual(len(tree["tracked_dirs"]), dg.MAX_TRACKED_DIRS)
        self.assertTrue(all(d.count("/") < dg.TRACKED_DIR_DEPTH for d in tree["tracked_dirs"]))
        self.assertIn("src", tree["tracked_dirs"])
        self.assertIn("scripts", tree["tracked_dirs"], "shallow directories are kept first")
        self.assertGreater(tree["tracked_count"], 700)

    def test_untracked_caps(self):
        present = self.digest["tree"]["untracked_present"]
        self.assertLessEqual(len(present), dg.MAX_UNTRACKED)
        by_path = _by_path(present)
        self.assertIn(".env", by_path, "a real env file is never crowded out by a flood")
        self.assertEqual(by_path["bulk/"]["files"], dg.UNTRACKED_COUNT_CAP,
                         "counting one directory stops at the cap")
        scratch = [p for p in by_path if p.startswith("scratch-")]
        self.assertLessEqual(len(scratch), dg.ROOT_UNTRACKED_PER_PARENT)
        self.assertGreater(len(scratch), 50)

    def test_env_file_cap(self):
        self.assertEqual(len(self.digest["env_files"]), dg.MAX_ENV_FILES)
        self.assertEqual(self.digest["env_files"][0]["path"], ".env")


# ── not a repository, and odd input ─────────────────────────────────────────

class TestNotARepository(_TempDirCase):
    def _plain_folder(self):
        root = self.dir
        self.secret = "pw-" + _fake(14)
        _write(root, "package.json", '{"scripts": {"deploy": "bash scripts/ship.sh"}}\n')
        _write(root, "scripts/ship.sh", "#!/bin/sh\nPGPASSWORD=%s psql -h db.prod.acme.internal\n" % self.secret)
        _write(root, ".env", "DATABASE_URL=postgres://app:%s@db.prod.acme.internal/orders\nNODE_ENV=production\n" % self.secret)
        _write(root, "src/app/main.py", "print(1)\n")
        _write(root, "README.md", "# plain\n")
        for a in range(30):
            for b in range(20):
                _write(root, "node_modules/dep%02d/lib/x/y/f%02d.js" % (a, b), "x\n")
        _write(root, ".venv/pyvenv.cfg", "home = /usr\n")
        _write(root, ".venv/lib/python3/site-packages/x/__init__.py", "")
        return root

    def test_plain_folder(self):
        root = self._plain_folder()
        digest = dg.collect_digest(root)
        self.assertEqual(digest["git"], {"is_repo": False, "default_branch": None, "current_branch": None,
                                         "branches": [], "remotes": [], "tags": []})
        tree = digest["tree"]
        self.assertEqual(tree["tracked_top"], [".env", "README.md", "package.json", "scripts/", "src/"])
        self.assertEqual(tree["tracked_dirs"], ["scripts", "src", "src/app"])
        self.assertEqual(tree["tracked_count"], 5)
        # the heavy folders are named and not entered
        self.assertEqual([u["path"] for u in tree["untracked_present"]], [".venv/", "node_modules/"])
        self.assertLessEqual(tree["untracked_present"][1]["files"], dg.HEAVY_COUNT_CAP)
        self.assertEqual(sorted(f["path"] for f in digest["files"]), ["README.md", "package.json", "scripts/ship.sh"])
        self.assertEqual([(e["path"], e["tracked"]) for e in digest["env_files"]], [(".env", False)])
        self.assertEqual(digest["env_files"][0]["vars"][1], {"key": "NODE_ENV", "shape": "plain", "value": "production"})
        self.assertNotIn(self.secret, json.dumps(digest))

    @unittest.skipUnless(HAVE_GIT, "git is not installed")
    def test_git_binary_missing(self):
        _init_repo(self.dir)
        _write(self.dir, "package.json", "{}\n")
        _commit_all(self.dir)
        previous = dg.GIT_BIN
        dg.GIT_BIN = os.path.join(self.dir, "no-such-git-binary")
        try:
            digest = dg.collect_digest(self.dir)
        finally:
            dg.GIT_BIN = previous
        self.assertFalse(digest["git"]["is_repo"])
        self.assertEqual(digest["tree"]["tracked_top"], ["package.json"], "the .git folder is not part of the tree")
        self.assertEqual([f["path"] for f in digest["files"]], ["package.json"])

    def test_paths_that_are_not_directories(self):
        missing = os.path.join(self.dir, "does", "not", "exist")
        a_file = _write(self.dir, "just-a-file.txt", "x")
        # "" and None mean the current folder, so stand in one that is no repository.
        previous = os.getcwd()
        self.addCleanup(os.chdir, previous)
        os.makedirs(os.path.join(self.dir, "empty"))
        os.chdir(os.path.join(self.dir, "empty"))
        for path in [missing, a_file, "", None, "\x00bad", 12345]:
            digest = dg.collect_digest(path)
            self.assertEqual(digest["version"], 1)
            self.assertFalse(digest["git"]["is_repo"])
            self.assertEqual(digest["files"], [])
            json.dumps(digest)

    def test_empty_folder(self):
        digest = dg.collect_digest(self.dir)
        self.assertEqual(digest["tree"], {"tracked_top": [], "tracked_dirs": [], "tracked_count": 0,
                                          "untracked_present": []})
        self.assertEqual((digest["files"], digest["env_files"]), ([], []))


class TestOddInput(_TempDirCase):
    def _collect_with_watchdog(self, root, seconds=30):
        box = {}
        worker = threading.Thread(target=lambda: box.setdefault("digest", dg.collect_digest(root)), daemon=True)
        worker.start()
        worker.join(seconds)
        self.assertFalse(worker.is_alive(), "the collector blocked")
        return box["digest"]

    def test_binary_and_strange_files(self):
        root = self.dir
        _write(root, "Makefile", b"all:\n\t\x00\x01\x02binary\x00\n")                    # NUL bytes
        _write(root, "docker-compose.yml", bytes(bytearray(range(128, 256))) * 40)       # not text in any encoding
        _write(root, "justfile", "\ufeffdeploy:\n    fly deploy\r\n".encode("utf-8"))     # BOM and CRLF
        _write(root, "deploy.ps1", "fly deploy --app orders-api-prod\r\n".encode("utf-16"))
        _write(root, "fly.toml", "")
        _write(root, ".env", b"\x00\x00\x00binary env\x00")
        _write(root, ".env.local", "\ufeffA=1\r\nB=two\r\n".encode("utf-8"))
        os.makedirs(os.path.join(root, "package.json"))                                  # a directory named like a file
        os.makedirs(os.path.join(root, ".env.d"))
        digest = self._collect_with_watchdog(root)
        files = _by_path(digest["files"])
        self.assertNotIn("Makefile", files)
        self.assertNotIn("docker-compose.yml", files)
        self.assertNotIn("package.json", files)
        self.assertEqual(files["justfile"]["content"], "deploy:\n    fly deploy\n")
        self.assertEqual(files["deploy.ps1"]["content"], "fly deploy --app orders-api-prod\n")
        self.assertEqual(files["fly.toml"]["content"], "")
        env = _by_path(digest["env_files"])
        self.assertNotIn(".env", env)
        self.assertEqual(env[".env.local"]["vars"], [{"key": "A", "shape": "plain", "value": "1"},
                                                     {"key": "B", "shape": "plain", "value": "two"}])
        json.dumps(digest)

    @unittest.skipUnless(hasattr(os, "symlink") and os.name == "posix", "needs POSIX links")
    def test_links_and_pipes(self):
        root = os.path.join(self.dir, "repo")
        outside = os.path.join(self.dir, "outside")
        os.makedirs(root)
        os.makedirs(outside)
        secret = "outside-the-repository-" + _fake(12)
        _write(outside, "notes.sh", "#!/bin/sh\necho %s\n" % secret)
        _write(outside, "prod.env", "NOTE=%s\n" % secret.replace("-", ""))
        os.makedirs(os.path.join(root, "scripts"))
        os.symlink(os.path.join(outside, "notes.sh"), os.path.join(root, "scripts", "leak.sh"))
        os.symlink(os.path.join(outside, "prod.env"), os.path.join(root, ".env.production"))
        os.symlink(os.path.join(root, "scripts", "gone.sh"), os.path.join(root, "release.sh"))      # dangling
        os.symlink(root, os.path.join(root, "scripts", "loop"))                                       # a cycle
        _write(root, "scripts/real.sh", "#!/bin/sh\necho ok\n")
        os.symlink(os.path.join(root, "scripts", "real.sh"), os.path.join(root, "deploy.sh"))        # inside: fine
        if hasattr(os, "mkfifo"):
            os.mkfifo(os.path.join(root, "Makefile"))                                                # opening it would block
            os.mkfifo(os.path.join(root, ".env"))
        digest = self._collect_with_watchdog(root)
        files = _by_path(digest["files"])
        self.assertEqual(sorted(files), ["deploy.sh", "scripts/real.sh"])
        self.assertEqual(digest["env_files"], [])
        blob = json.dumps(digest)
        self.assertNotIn(secret, blob)
        self.assertNotIn(secret.replace("-", ""), blob)

    @unittest.skipUnless(HAVE_GIT and os.name == "posix", "needs git and byte file names")
    def test_file_names_that_are_not_utf8(self):
        _init_repo(self.dir)
        _write(self.dir, "package.json", "{}\n")
        try:
            with open(os.path.join(os.fsencode(self.dir), b"scripts-\xff\xfe.sh"), "wb") as f:
                f.write(b"#!/bin/sh\n")
            with open(os.path.join(os.fsencode(self.dir), b"new\nline.env"), "wb") as f:
                f.write(b"A=1\n")
        except OSError:
            self.skipTest("this file system refuses such names")
        _commit_all(self.dir)
        digest = self._collect_with_watchdog(self.dir)
        json.dumps(digest).encode("ascii")
        self.assertEqual(digest["tree"]["tracked_count"], 3)
        self.assertIn("package.json", digest["tree"]["tracked_top"])

    def test_internal_failure_still_returns_a_digest(self):
        _write(self.dir, "package.json", "{}\n")
        previous = dg._collect_files

        def boom(*args, **kwargs):
            raise RuntimeError("simulated")

        dg._collect_files = boom
        try:
            digest = dg.collect_digest(self.dir)
        finally:
            dg._collect_files = previous
        self.assertEqual(digest["files"], [])
        self.assertEqual(digest["tree"]["tracked_top"], ["package.json"])


# ── a large tree ────────────────────────────────────────────────────────────

@unittest.skipUnless(HAVE_GIT, "git is not installed")
class TestLargeTree(_TempDirCase):
    """Speed is asserted by counting work, not by a stopwatch: the number of
    directories the collector lists must not grow with what sits inside
    node_modules. The stopwatch bound is only a very loose backstop."""

    TRACKED_DIRS = 150
    FILES_PER_DIR = 40          # 6,000 tracked files
    MODULES = 400
    FILES_PER_MODULE = 12       # 4,800 files, four levels down

    def _build(self):
        root = self.dir
        _init_repo(root)
        _write(root, ".gitignore", "node_modules\n.venv\ntarget\n.next\n")
        _write(root, "package.json", '{"scripts": {"build": "tsc"}}\n')
        for d in range(self.TRACKED_DIRS):
            base = os.path.join(root, "packages", "p%03d" % d, "src")
            os.makedirs(base)
            for f in range(self.FILES_PER_DIR):
                with open(os.path.join(base, "f%02d.ts" % f), "w") as handle:
                    handle.write("export {};\n")
        _commit_all(root)
        for m in range(self.MODULES):
            base = os.path.join(root, "node_modules", "dep%03d" % m, "lib", "a", "b")
            os.makedirs(base)
            for f in range(self.FILES_PER_MODULE):
                with open(os.path.join(base, "i%02d.js" % f), "w") as handle:
                    handle.write("x\n")
        for heavy in (".venv", "target", ".next"):
            for d in range(60):
                _write(root, "%s/d%02d/e/f/g.bin" % (heavy, d), "x")
        return root

    def test_heavy_directories_are_listed_and_not_walked(self):
        root = self._build()
        listed = []
        real_scandir = os.scandir

        def counting_scandir(path="."):
            listed.append(os.path.relpath(os.fspath(path), root).replace(os.sep, "/"))
            return real_scandir(path)

        dg.os.scandir = counting_scandir
        started = time.monotonic()
        try:
            digest = dg.collect_digest(root)
        finally:
            dg.os.scandir = real_scandir
        elapsed = time.monotonic() - started

        tree = digest["tree"]
        self.assertEqual(tree["tracked_count"], self.TRACKED_DIRS * self.FILES_PER_DIR + 2)
        present = _by_path(tree["untracked_present"])
        self.assertEqual(sorted(present), [".next/", ".venv/", "node_modules/", "target/"])
        for entry in present.values():
            self.assertLessEqual(entry["files"], dg.HEAVY_COUNT_CAP)

        # Work done: a bounded number of directory listings, none of them deep,
        # and none at all for the tracked tree (git already listed it).
        self.assertLessEqual(len(listed), 4 * (dg.HEAVY_COUNT_CAP + 1))
        self.assertLess(len(listed), self.MODULES, "one listing per module would be a walk")
        for path in listed:
            self.assertTrue(path.split("/")[0] in ("node_modules", ".venv", "target", ".next"), path)
            self.assertLessEqual(path.count("/"), dg.HEAVY_WALK_DEPTH, path)

        # A loose backstop only. Locally this takes about a tenth of a second.
        self.assertLess(elapsed, 20.0)
        self.assertLess(len(json.dumps(digest)), 200 * 1024)


if __name__ == "__main__":
    unittest.main()
