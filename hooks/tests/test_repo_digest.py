"""Tests for dashclaw_repo_digest.py -- the collector that turns a repository
into the RepoDigest the pack generator is written from
(app/lib/repo-pack/types.ts, docs/superpowers/specs/2026-12-29-repo-pack-generator.md).

Stdlib only. The git-backed tests build a real repository in a tempdir with
the git binary and are skipped when there is none. Every secret here is made
up at run time from a seeded generator or assembled from pieces, so nothing
in this file has the shape of a real provider key.
"""

import contextlib
import io
import json
import os
import random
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
            "APP_NAME": "Orders API",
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
            "SUPPORT_EMAIL": "ops@acme.example",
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
            ("SALT_DATABASE", "salts"),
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
            ("PRIVATE_HOST", "10.0.0.1"), ("API_TOKEN_URL", "not a url"), ("SECRET_KEY_BASE_ENV", "prod"),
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
                     "internationalization", "123456789012"]:
            self.assertFalse(dg._run_is_random(word), word)
        for word in ["9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c", "a1b2c3d4", "x7Kp2mQ9", "p4ssw0rd", "1234567890123456",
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
        self.assertEqual((dg._ACT_SCRUB_KV.pattern, dg._ACT_SCRUB_KV.flags),
                         (pretool._ACT_SCRUB_KV.pattern, pretool._ACT_SCRUB_KV.flags))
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
        for text in ["supabase link --project-ref %s", 'project_id = "%s"', "SUPABASE_PROJECT_REF=%s",
                     '{"projectId": "%s"}', "https://%s.supabase.co/rest/v1", "aws s3 --distribution-id %s"]:
            self.assertEqual(self.scrub(text % self.REF), text % self.REF)
        self.assertEqual(dg.env_fact("SUPABASE_PROJECT_REF", self.REF),
                         {"key": "SUPABASE_PROJECT_REF", "shape": "plain", "value": self.REF})

    def test_an_id_known_from_one_file_is_kept_in_the_next(self):
        ids = dg.public_ids("supabase link --project-ref " + self.REF)
        row = "| Customers | `%s` | live |" % self.REF
        self.assertEqual(dg.scrub_text(row, known=ids), row)
        self.assertNotIn(self.REF, dg.scrub_text(row))

    def test_blanked_under_every_other_name(self):
        for text in ["token: %s", "curl -H 'x-api: %s'", "SECRET_PROJECT_ID=%s", "client_secret = \"%s\"",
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
        self.assertIn("username: orders", secret)
        self.assertNotIn(word, json.dumps(digest))
        self.assertNotIn(blob, json.dumps(digest))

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
