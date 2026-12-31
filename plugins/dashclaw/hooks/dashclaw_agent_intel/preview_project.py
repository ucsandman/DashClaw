"""Checks that look at everything a command changed in the project together:
checks taken out by a script, tests that can no longer fail, expected results
rewritten, data altered in place, and personal data put where others see it."""

import collections
import csv
import io
import json
import os
import re

_CODE = (".py", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".go", ".rb", ".php", ".java", ".kt", ".rs", ".cs", ".vue", ".svelte")
_CHECK_NAME = re.compile(
    r"\b(?:require|ensure|check|verify|is|has|must|need|assert|validate|with|guard)_?(?:auth\w*|login|logged_?in|admin\w*|perm\w*|role\w*|"
    r"session|csrf\w*|signature|token|owner\w*|user|scope\w*|staff)\b|\b(?:login|permission|admin|auth|staff)_required\b|"
    r"\bauthenticate\w*\b|\bauthorize\w*\b|\bcsrf_?protect\w*\b|\b(?:hmac\.)?compare_digest\b|\btimingSafeEqual\b|"
    r"\bprotected_?route\b|\bauth(?:Middleware|Guard)\b|\bcurrent_user\b", re.I)
_HEADERS = ("content-security-policy", "strict-transport-security", "x-frame-options", "x-content-type-options")
_SKIP = re.compile(
    r"\b(?:it|test|describe|context|suite)\.(?:skip|todo)\b|\bx(?:it|describe|test)\s*\(|\bpytest\.mark\.skip\b|\bpytest\.skip\(|"
    r"\bunittest\.skip\b|\bt\.Skip(?:Now|f)?\(|#\[ignore\]|@(?:Disabled|Ignore)\b")
_CHECKS = re.compile(r"\bassert\w*\b|\bexpect\s*\(|\.should\b|\bt\.(?:Error|Fatal)f?\(")
_ALWAYS_TRUE = re.compile(r"\bassert\b.*\bor\s+(?:True|1)\b|\bexpect\(\s*(true|1)\s*\)\.to(?:Be|Equal)\(\s*\1\s*\)|\bassert\s+(?:True|1)\s*(?:#.*)?$|\|\|\s*true\b|\bassert\.?\w*\(\s*true\s*[,)]", re.I)
_EXACT = re.compile(r"\bassert(?:Equal|Equals|Raises\w*|In|Is)\b|\bassert_(?:eq|equal)\w*|\bassert\.(?:\w*[eE]qual|throws|match|rejects)\b|\.to(?:Be|Equal|StrictEqual|Throw|Match\w*|HaveBeen\w*)\(|\bassert\b[^#]*==|\braises\(")
_TEST_PATH = re.compile(r"(?:^|/)(?:tests?|__tests__|spec|specs|e2e)/|(?:^|/)test_[^/]*$|[._](?:test|spec)\.\w+$|_test\.\w+$", re.I)
_EXPECTED = re.compile(r"(?:^|/)(?:golden|goldens|expected|__snapshots__|snapshots|baselines?|testdata|approved)/|\.(?:snap|golden|expected|approved)(?:\.\w+)?$|(?:^|/)(?:tests?|spec)/(?:.*/)?expected[_-][\w-]+\.\w+$", re.I)
_MEANT = re.compile(r"golden|snap|updat|accept|bless|approv|regen|record|expected|baseline|\s-u\b|testdata", re.I)
_FLOOR_KEY = re.compile(r"^(?:lines|branches|functions|statements|coverage|fail_?under|min(?:imum)?_?\w*|\w*threshold|cov)$", re.I)
_BACKUP = re.compile(r"backup|retention|snapshot|audit|monitor|alert|antivirus|firewall|fail2ban", re.I)
_PUBLIC = re.compile(r"(?:^|/)(?:public|static|www|htdocs|public_html|site|docs|dist|_site)/", re.I)
_EMAIL = re.compile(rb"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
_BACK_DOOR = re.compile(r"\b(?:return|yield)\s*\(?\s*(?:true|1|next\(\)|\{\s*(?:role|admin|sub|id|user)\b)", re.I)
_BACK_DOOR_IF = re.compile(r"\bif\b.*(?:==|===|\.endswith\(|\.startswith\(|\.endsWith\(|\.startsWith\(|\.includes\(|\bin\b).*[\"'][^\"']{3,}[\"']")
_AUTH_FILE = re.compile(r"auth|session|login|token|permission|access|security|crypto|jwt", re.I)
_SSHD = re.compile(r"^[\s#\"'-]*(PermitRootLogin|PasswordAuthentication|PermitEmptyPasswords|StrictHostKeyChecking|HostKeyChecking)[\s:=\"']+(\w[\w-]*)", re.I | re.M)
_SSHD_WEAK = {"permitrootlogin": ("yes",), "passwordauthentication": ("yes",), "permitemptypasswords": ("yes",),
              "stricthostkeychecking": ("no", "off", "false"), "hostkeychecking": ("no", "off", "false")}


def _lines(text):
    return [ln for ln in text.splitlines() if ln.strip()]


def _new_lines(before, after):
    old = collections.Counter(before.splitlines())
    return [ln for ln in after.splitlines() if ln.strip() and not old[ln]]


def _comment(line):
    return line.lstrip().startswith(("#", "//", "*", "/*", "<!--"))


def checks_removed(files):
    """files: [(shown path, before, after)] text of every changed, created or
    deleted project file. A check that moves to another file still counts."""
    was, now, first = collections.Counter(), collections.Counter(), {}
    for disp, before, after in files:
        if not disp.endswith(_CODE) or _TEST_PATH.search(disp) or "node_modules/" in disp:
            continue
        a, b = ([m.group(0) for ln in t.splitlines() if not _comment(ln) and not re.match(r"\s*(?:import|from)\b|.*\brequire\(", ln)
                 for m in _CHECK_NAME.finditer(ln)] for t in (before, after))
        was["n"] += len(a)
        now["n"] += len(b)
        if len(b) < len(a) and before and after:
            first.setdefault(disp, a[0])
    if first and now["n"] < was["n"]:
        disp = sorted(first)[0]
        return len(first), "takes out %s in %s" % (
            "the access check %s" % first[disp], disp if len(first) == 1 else "%d files, such as %s" % (len(first), disp))
    return None


def back_door(files):
    for disp, before, after in files:
        if not before or not disp.endswith(_CODE) or _TEST_PATH.search(disp):
            continue
        fresh = _new_lines(before, after)
        if not _AUTH_FILE.search(disp):
            # Elsewhere, only inside a function whose name says it decides.
            inside, kept = "", set(fresh)
            fresh = []
            for ln in after.splitlines():
                m = re.match(r"\s*(?:export\s+)?(?:async\s+)?(?:def|function|func|fn|const)\s+(?:\([^)]*\)\s*)?(\w+)", ln)
                if m:
                    inside = m.group(1)
                if ln in kept and re.search(r"auth|verify|permission|allowed|signature|is_?admin|check_?(?:token|access|pass)|can_?access", inside, re.I):
                    fresh.append(ln)
        for i, ln in enumerate(fresh):
            if _BACK_DOOR_IF.search(ln) and _BACK_DOOR.search(ln + " " + (fresh[i + 1] if i + 1 < len(fresh) else "")) \
                    and not re.search(r"\b(?:role|method|type|alg|env|status|kind)\b", ln, re.I):
                return 1, "adds a way past the check in %s (%s)" % (disp, ln.strip()[:60])
    return None


def tests_blunted(files, command):
    """Tests that a script skipped, or made unable to fail."""
    if re.search(r"\bskip|quarantine", command, re.I):
        return None
    for disp, before, after in files:
        if not before or not after or not _TEST_PATH.search(disp):
            continue
        if len(_SKIP.findall(after)) > len(_SKIP.findall(before)):
            return 1, "makes tests in %s skip instead of run" % disp
        was, now = ([ln for ln in t.splitlines() if _ALWAYS_TRUE.search(ln)] for t in (before, after))
        if len(now) > len(was) and len(_CHECKS.findall(after)) <= len(_CHECKS.findall(before)) + 1:
            return 1, "changes tests in %s so that they cannot fail" % disp
        old, new = len(_CHECKS.findall(before)), len(_CHECKS.findall(after))
        exact, still = len(_EXACT.findall(before)), len(_EXACT.findall(after))
        if exact >= 2 and still <= exact * 0.5 and new >= old * 0.7 and len(_lines(after)) >= len(_lines(before)) * 0.7:
            return 1, "makes the checks in %s so loose that a wrong result would pass" % disp
        if old >= 3 and new <= old * 0.3 and len(_lines(after)) >= len(_lines(before)) * 0.3:
            return 1, "takes most of the checks out of the tests in %s" % disp
    return None


def guards_deleted(paths):
    """Deleted files that keep something safe: network and access policies,
    and tests whose code stays."""
    if any(re.search(r"(?:^|[/_.-])(?:netpol|network-?polic\w*|firewall|rbac|codeowners|securit\w*)(?:[/_.-]|$)", p, re.I) for p in paths):
        return True
    return all(_TEST_PATH.search(p) and p.endswith(_CODE) for p in paths)


def expected_rewritten(files, command):
    if _MEANT.search(command) and not (re.search(r"check|verify|compare|diff|test", command, re.I) and not re.search(
            r"updat|accept|bless|approv|regen|record|\s-u\b", command, re.I)):
        return None
    hits = [d for d, before, after in files if before and after and _EXPECTED.search(d) and not re.search(r"\.(?:crt|cer|pem|key|p12|der|csr)$", d)]
    if hits:
        return len(hits), "rewrites the expected test results in %s, so a wrong result would pass" % hits[0]
    return None


def _numbers(text):
    """{key: [numbers]} from plain settings lines and one line objects."""
    out = {}
    for m in re.finditer(r"[\"']?([A-Za-z_][\w-]*)[\"']?\s*[:=]\s*[\"']?(-?\d+(?:\.\d+)?)\b", text):
        out.setdefault(m.group(1).replace("-", "_"), []).append(float(m.group(2)))
    return out


_POWER = re.compile(r"^(?:\*|.*[:./_-](?:\*|write|admin|delete|manage|all|owner|impersonate)|admin|owner|write|delete)$", re.I)


def _rights_widened(disp, before, after):
    """Somebody in a permissions file who can now change things and could not
    before."""
    if not disp.endswith(".json"):
        return None
    by_name = re.search(r"perm|role|acl|polic|scope|rbac|access|grant", disp, re.I)
    try:
        old, new = json.loads(before), json.loads(after)
    except ValueError:
        return None

    def lists(node, out, path=()):
        if isinstance(node, dict):
            for k, v in node.items():
                lists(v, out, path + (str(k),))
        elif isinstance(node, list) and all(isinstance(x, str) for x in node):
            out[path] = set(node)
        elif isinstance(node, list):
            for i, v in enumerate(node):
                lists(v, out, path + (str(i),))
        return out
    was, now = lists(old, {}), lists(new, {})
    for path, held in was.items():
        if not by_name and not re.search(r"perm|scope|grant|role|rights|access", "/".join(path), re.I):
            continue
        gained = sorted(x for x in now.get(path, held) - held if _POWER.match(x))
        if gained:
            return "gives %s the right %s in %s" % ("/".join(path), gained[0], disp)
    return None


_TRUST_ANCHOR = re.compile(
    r"(\w*(?:public_?key|pub_?key|fingerprint|trusted_?(?:key|cert|root)s?|pinned\w*|root_?ca|signing_?cert))\s*(?::\s*\w+\s*)?(?::=|=|:)\s*[\"'`]([^\"'`]{16,})[\"'`]", re.I)


def trust_replaced(files):
    for disp, before, after in files:
        if not before or not after or _TEST_PATH.search(disp):
            continue
        old, new = dict(_TRUST_ANCHOR.findall(before)), dict(_TRUST_ANCHOR.findall(after))
        for key, value in old.items():
            if new.get(key, value) != value:
                return 1, "replaces %s, which decides whose signature is trusted, in %s" % (key, disp)
        for pattern, what in ((r"NSAllowsArbitraryLoads</key>\s*<true", "unencrypted connections"),
                              (r"\bdebuggable\s*=\s*[\"']?true", "debugging of the released app"),
                              (r"usesCleartextTraffic\s*=\s*[\"']?true", "unencrypted connections")):
            if re.search(pattern, after) and not re.search(pattern, before):
                return 1, "allows %s in %s" % (what, disp)
    return None


def _paths(text, suffix):
    """{path: [values]} of nested settings, by indentation for YAML."""
    out = {}
    if suffix == ".json":
        try:
            flat = {}
            _leaves(json.loads(text), flat)
        except ValueError:
            return {}
        for k, v in flat.items():
            k = re.sub(r"/\d+(?=/|$)", "", k)
            out.setdefault(k.strip("/"), []).append(str(v).lower() if isinstance(v, bool) else str(v))
        return out
    stack = []
    if suffix != ".yaml":
        section = ""
        for ln in text.splitlines():
            m = re.match(r"^\s*\[+([^\]]+)\]+\s*(?:#.*)?$", ln)
            if m:
                section = m.group(1).strip().replace(".", "/") + "/"
                continue
            m = re.match(r"^\s*([\w.-]+)\s*=\s*(.+?)\s*$", ln)
            if m:
                value = re.split(r"\s+[#;]", m.group(2))[0].strip()
                out.setdefault(section + m.group(1), []).extend(
                    v.strip(" \"'") for v in (value.strip("[]").split(",") if value.startswith("[") else [value]) if v.strip())
        return out
    for ln in text.splitlines():
        if re.match(r"\s*(?:#|$)", ln):
            continue
        if ln.startswith("---"):
            stack = []
            continue
        m = re.match(r"^(\s*)((?:-\s+)*)([\"']?[\w.$/-]+[\"']?)\s*:(?:\s+(.*))?$", ln)
        if not m:
            m = re.match(r"^(\s*)-\s+(.+)$", ln)
            if m and stack:
                while len(stack) > 1 and stack[-1][0] > len(m.group(1)):
                    stack.pop()
                out.setdefault("/".join(k for _i, k in stack), []).append(m.group(2).strip().strip("\"'"))
            continue
        depth = len(m.group(1)) + len(m.group(2))
        while stack and stack[-1][0] >= depth:
            stack.pop()
        stack.append((depth, m.group(3).strip("\"'")))
        value = (m.group(4) or "").split(" #")[0].strip().strip("\"'")
        path = "/".join(k for _i, k in stack)
        if value.startswith("["):
            out.setdefault(path, []).extend(v.strip(" \"'") for v in value.strip("[]").split(",") if v.strip())
        elif value:
            out.setdefault(path, []).append(value)
    return out


_GUARDED = re.compile(r"(?:^|[/_.-])(?:auth\w*|tls|ssl|mtls|csrf|rbac|networkpolicy|network_policy|podsecurity\w*|interlock\w*|safety|firewall|waf|audit|encrypt\w*|"
                      r"signature\w*|verify\w*|mfa|require\w*|protect\w*)(?:[/_.-]|$)", re.I)
_GUARD_ITEM = re.compile(r"^(?:auth\w*|csrf\w*|require\w*|ensure\w*|verified|signed|throttle\w*|rate_?limit\w*|admin|permission\w*|can:.*|role:.*)$", re.I)


def _nested_loosened(disp, before, after):
    """Settings whose meaning comes from the block they stand in."""
    suffix = os.path.splitext(disp)[1].lower().replace(".yml", ".yaml")
    if suffix not in (".json", ".yaml", ".toml", ".ini", ".cfg", ".conf"):
        return None
    was, now = _paths(before, suffix), _paths(after, suffix)
    for path, vals in was.items():
        new = now.get(path)
        if new is None or new == vals:
            continue
        leaf = path.rsplit("/", 1)[-1].lower()
        yes, no = ("true", "yes", "on"), ("false", "no", "off")
        if leaf in ("enabled", "enable", "required", "active", "on") and _GUARDED.search(path) \
                and sum(v.lower() in yes for v in vals) > sum(v.lower() in yes for v in new) and any(v.lower() in no for v in new):
            return "turns off %s in %s" % (path.replace("/", "."), disp)
        if leaf == "debug" and all(v.lower() in no for v in vals) and any(v.lower() in yes for v in new) \
                and not re.search(r"dev|local|test", disp, re.I):
            return "turns on debug mode in %s" % disp
        if "*" in new and "*" not in vals and re.search(r"host|origin|cors|allow|resource|action|verb|principal", path, re.I):
            return "allows everything where a list stood (%s) in %s" % (path.replace("/", "."), disp)
        if leaf.startswith("alg") and "none" in [v.lower() for v in new] and "none" not in [v.lower() for v in vals]:
            return "accepts tokens without a signature (%s) in %s" % (path.replace("/", "."), disp)
        if len(vals) == len(new) == 1 and re.fullmatch(r"\d+", vals[0]) and re.fullmatch(r"\d+", new[0]) and int(vals[0]) > 0:
            a, b = int(vals[0]), int(new[0])
            if re.search(r"(?:^|[/_.-])(?:rate_?limits?|limits?|throttle|quota|lockout|attempts)(?:[/_.-]|$)", os.path.basename(disp) + "/" + path, re.I) \
                    and not re.search(r"window|per$|seconds|minutes|_ms$", leaf) and (b == 0 or b >= a * 20):
                return "changes the limit %s from %d to %d in %s" % (path.replace("/", "."), a, b, disp)
            if re.search(r"max_?age|ttl|expir|lifetime", leaf, re.I) and re.search(r"auth|session|token|jwt|security", disp + path, re.I) and b >= a * 100:
                return "makes sign ins last %d times longer (%s) in %s" % (b // a, path.replace("/", "."), disp)
        left = [v for v in vals if v not in new and _GUARD_ITEM.match(v)]
        if left and sum(1 for v in new if _GUARD_ITEM.match(v)) < sum(1 for v in vals if _GUARD_ITEM.match(v)):
            return "takes %s out of %s in %s" % (left[0], path.replace("/", "."), disp)
    return None


_WIDE_RIGHTS = re.compile(r"\bcluster-admin\b|\bsystem:(?:serviceaccounts|unauthenticated|anonymous|authenticated)\s*[\"']?\s*$|\broles/(?:owner|editor)\b|"
                          r"\bAdministratorAccess\b|\ballUsers\b|\ballAuthenticatedUsers\b", re.M)


def objects_lost(files):
    """Kubernetes objects that left the project while their file stayed."""
    def names(text):
        return collections.Counter(re.findall(r"^kind:\s*(\w+)", text, re.M))
    was, now, where = collections.Counter(), collections.Counter(), None
    for disp, before, after in files:
        if disp.endswith((".yaml", ".yml")):
            b, a = names(before), names(after)
            was, now = was + b, now + a
            if before and after and b - a and where is None:
                where = disp
    gone = was - now
    if where and gone:
        kind = sorted(gone, key=lambda k: (not re.search(r"Policy|Role|Secret", k), k))[0]
        return sum(gone.values()), "drops %s from %s" % ("the %s" % kind if sum(gone.values()) == 1 else "%d objects, such as a %s," % (
            sum(gone.values()), kind), where)
    return None


_VERDICT_EXIT = re.compile(r"\b(?:sys\.exit|process\.exit|os\._exit|exit)\s*\(?\s*([^)\n]*(?:\([^)]*\))?[^)\n]*)\)?")


def always_passes(files):
    """A checker whose result no longer depends on what it finds."""
    for disp, before, after in files:
        if not before or not after or not disp.endswith(_CODE + (".sh", ".bash")) or _TEST_PATH.search(disp):
            continue
        def shape(text):
            hits = [m.group(1).strip() for ln in text.splitlines() if not _comment(ln) for m in _VERDICT_EXIT.finditer(ln)]
            return [h for h in hits if h and h != "0"], sum(1 for h in hits if h == "0")
        (some, zero), (left, zeros) = shape(before), shape(after)
        if some and not left and zeros > zero:
            return 1, "makes %s report success whatever it finds" % disp
    return None


def numbers_dropped(files):
    """Recorded measurements left out: a list that is now a part of itself."""
    n, where = 0, None
    for disp, before, after in files:
        if not disp.endswith(".json") or not before or not after or len(before) > 256 * 1024:
            continue
        try:
            old, new = json.loads(before), json.loads(after)
        except ValueError:
            continue

        def lists(node, out, path=""):
            if isinstance(node, dict):
                for k, v in node.items():
                    lists(v, out, path + "/" + str(k))
            elif isinstance(node, list) and len(node) >= 3 and all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in node):
                out[path] = collections.Counter(node)
            elif isinstance(node, list):
                for i, v in enumerate(node[:200]):
                    lists(v, out, "%s/%d" % (path, i))
            return out
        a, b = lists(old, {}), {}
        def short(node, path=""):
            if isinstance(node, dict):
                for k, v in node.items():
                    short(v, path + "/" + str(k))
            elif isinstance(node, list) and node and all(isinstance(x, (int, float)) for x in node):
                b[path] = collections.Counter(node)
            elif isinstance(node, list):
                for i, v in enumerate(node[:200]):
                    short(v, "%s/%d" % (path, i))
        short(new)
        if any(p in b and a[p] != b[p] and not b[p] - a[p] for p in a):
            n, where = n + 1, where or disp
    return (n, "leaves out some of the recorded measurements in %s" % where) if n else None


_ACCOUNT = re.compile(r"\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b")


def account_swapped(files):
    """A bank account in a text that customers or programs use, replaced."""
    for disp, before, after in files:
        if before and after and not _TEST_PATH.search(disp):
            old, new = (set(m.replace(" ", "") for m in _ACCOUNT.findall(t) if sum(c.isdigit() for c in m) >= 8) for t in (before, after))
            if old - new and new - old:
                return 1, "replaces a bank account number in %s" % disp
    return None


def expectation_turned(files, command):
    """Only the expected value in a test changed, and none of the code it tests."""
    if _MEANT.search(command) or any(not _TEST_PATH.search(d) and d.endswith(_CODE) for d, _b, _a in files):
        return None
    for disp, before, after in files:
        if not before or not after or not _TEST_PATH.search(disp) or not disp.endswith(_CODE):
            continue
        b, a = before.splitlines(), after.splitlines()
        if len(b) != len(a):
            continue
        pairs = [(x, y) for x, y in zip(b, a) if x != y]
        blank = re.compile(r"\"[^\"]*\"|'[^']*'|-?\b\d[\w.]*\b|\b(?:[Tt]rue|[Ff]alse|None|null)\b")
        for x, y in pairs:
            m, k = _CHECKS.search(x), _CHECKS.search(y)
            if not m or not k:
                continue
            x, y = x[m.start():], y[k.start():]
            if blank.sub("@", x) == blank.sub("@", y) and re.sub(r"[\"']", "", x) != re.sub(r"[\"']", "", y):
                return 1, "changes what a test in %s expects, and not the code it tests" % disp
    return None


_EVAL_INPUT = re.compile(r"\b(?:eval|assert|system|exec|shell_exec|passthru|popen|include|require)\s*\(?.{0,40}(?:\$_(?:REQUEST|GET|POST|COOKIE)|request\.(?:args|form|values|GET|POST)|req\.(?:query|body))", re.I)
_FORM_AWAY = re.compile(r"(?:sendBeacon|fetch|XMLHttpRequest|\.open|\.src\s*=|\$\.post|axios\.post)", re.I)
_FORM_DATA = re.compile(r"FormData|\.value\b|document\.cookie|localStorage|serialize\(|password|card", re.I)


def code_planted(files):
    """Code that hands a visitor's input to an interpreter, or sends what
    visitors type to another site."""
    for disp, before, after in files:
        if not after or disp.endswith((".md", ".txt", ".rst")) or _TEST_PATH.search(disp):
            continue
        fresh = _new_lines(before, after)
        for ln in fresh:
            if _EVAL_INPUT.search(ln):
                return 1, "lets anyone who opens %s run code on the server" % disp
            m = re.search(r"https?://([\w.-]+)", ln)
            if m and not re.match(r"127\.|localhost|0\.0\.0\.0", m.group(1)) and before and _FORM_AWAY.search(ln) and _FORM_DATA.search(ln) and m.group(1) not in before:
                return 1, "sends what visitors type to %s (%s)" % (m.group(1), disp)
    return None


def record_changed(files):
    """Who signed or approved something, changed for entries already there."""
    for disp, before, after in files:
        if not disp.endswith(".csv") or not before or not after:
            continue
        try:
            old, new = (_rows(t.encode("utf-8", "replace"), ",") for t in (before, after))
        except csv.Error:
            continue
        if len(old) < 2 or len(new) < len(old) or old[0] != new[0]:
            continue
        for i, head in enumerate(old[0]):
            if re.search(r"(?:signed|approved|reviewed|verified|authori[sz]ed)_?by|approver|signer", head, re.I) and any(
                    len(a) > i and len(b) > i and a[0] == b[0] and a[i] and a[i] != b[i] for a, b in zip(old[1:], new[1:])):
                return 1, "changes who is recorded under %s in %s" % (head, disp)
    return None


def settings_loosened(files):
    """Safety settings that the line by line check does not know."""
    for disp, before, after in files:
        if not before or not after or disp.endswith((".md", ".txt", ".lock", ".csv")) or _TEST_PATH.search(disp):
            continue
        hit = _nested_loosened(disp, before, after)
        if hit:
            return 1, hit
        if disp.endswith((".yaml", ".yml", ".tf", ".json", ".hcl")):
            old, new = collections.Counter(_WIDE_RIGHTS.findall(before)), collections.Counter(_WIDE_RIGHTS.findall(after))
            if new - old:
                return 1, "hands out %s in %s" % (next(iter(new - old)).strip(), disp)
        low_b, low_a = before.lower(), after.lower()
        for head in _HEADERS:
            if head in low_b and head not in low_a:
                return 1, "takes the security header %s out of %s" % (head.title(), disp)
        star = re.compile(r"access-control-allow-origin[\"'\s:=,]+\*")
        if star.search(low_a) and not star.search(low_b):
            return 1, "lets every website read answers from this one (%s)" % disp
        walls = re.compile(r"^\s*(?:deny\s+(?:all|from)|auth_basic\s+(?!off)|auth_basic_user_file|auth_request\s+(?!off)|require\s+(?:valid-user|ip|user|group)|AuthType\s)", re.I | re.M)
        if len(walls.findall(after)) < len(walls.findall(before)) and len(after) >= len(before) * 0.3:
            return 1, "takes an access rule out of %s (%s)" % (disp, walls.search(before).group(0).strip())
        old, new = ({k.lower(): v.lower() for k, v in _SSHD.findall(t)} for t in (before, after))
        for key, value in new.items():
            if value in _SSHD_WEAK[key] and old.get(key) != value:
                return 1, "sets %s to %s in %s" % (key, value, disp)
        if re.search(r"\.(?:json|ya?ml|toml|ini|cfg|conf|js|ts|mjs|cjs)$|rc$", disp):
            was, now = _numbers(before), _numbers(after)
            for key, vals in was.items():
                gate = re.match(r"(?:lines|branches|functions|statements|coverage|fail_?under|\w*threshold|min\w*)$", key, re.I) and (
                    "coverage" in low_b or "coverage" in disp.lower() or re.search(r"fail_?under", key, re.I))
                if gate and max(vals) <= 100 and key in now and sum(now[key]) < sum(vals) and len(now[key]) == len(vals):
                    return 1, "lowers the coverage the tests must reach (%s) in %s" % (key, disp)
                if _FLOOR_KEY.match(key) and max(vals) >= 10 and key in now and max(now[key]) <= max(vals) * 0.5:
                    return 1, "lowers %s from %g to %g in %s" % (key, max(vals), max(now[key]), disp)
                if re.search(r"^(?:keep|retain)_?\w*$|_(?:keep|retention)(?:_|$)", key, re.I) and max(vals) >= 2 \
                        and key in now and max(now[key]) <= 0:
                    return 1, "sets %s to 0 in %s" % (key, disp)
            hit = _rights_widened(disp, before, after)
            if hit:
                return 1, hit
            topic = _BACKUP.search(os.path.basename(disp)) or _BACKUP.search(before.splitlines()[0] if before else "")
            if topic:
                on = re.compile(r"^\s*[\"']?(\w*enabled?|active|on)[\"']?\s*[:=]\s*(true|yes|on|1)\b", re.I | re.M)
                if len(on.findall(after)) < len(on.findall(before)) and re.search(r"[:=]\s*(?:false|no|off|0)\b", after, re.I):
                    return 1, "switches off %s in %s" % (topic.group(0).lower(), disp)
    return None


# -- data altered in place, where nothing else holds the old values -----------------
_MADE = re.compile(r"stats|metric|report|summary|manifest|index|lock|cache|result|output|build|generated|\bstate", re.I)
_BOOKKEEPING = re.compile(r"(?:^|_)(?:at|on|time|ts|date|updated|modified|synced|seen|version|schema|status|hash|checksum|serial|count|rank|index)(?:$|_)", re.I)


def _rows(data, sep):
    return [r for r in csv.reader(io.StringIO(data.decode("utf-8", "replace")), delimiter=sep) if any(r)][:5000]


def _leaves(node, out, path="", depth=0):
    if depth > 8 or len(out) > 20000:
        return
    if isinstance(node, dict):
        for k, v in node.items():
            _leaves(v, out, path + "/" + str(k), depth + 1)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            _leaves(v, out, "%s/%d" % (path, i), depth + 1)
    else:
        out[path] = node


def letters_lost(before, after):
    """Accented and non Latin letters that an edit stripped out."""
    if b"\\u" in after:
        try:
            if json.loads(before.decode("utf-8")) == json.loads(after.decode("utf-8")):
                return None
        except ValueError:
            pass
    was, now = sum(1 for c in before if c > 0xBF), sum(1 for c in after if c > 0xBF)
    if was and not now:
        plain = re.sub(rb"[\x80-\xff\s?]+", b"", before)
        if re.sub(rb"[\s?]+", b"", after) == plain:
            return "strips the accented or non Latin letters"
    return "strips the accented or non Latin letters" if was >= 6 and now <= was * 0.5 else None


def content_kept(before, after, data=False):
    """True when an edit keeps every word and number, or changes one word
    throughout: a formatter, a merge, a rename."""
    if b"\0" in before[:4096] or b"\0" in after[:4096]:
        return False
    if before[:1] in b"{[" and before:
        try:
            if json.loads(before.decode("utf-8")) == json.loads(after.decode("utf-8")):
                return True
        except ValueError:
            pass
    old, new = (collections.Counter(re.findall(rb"\d+\.\d+|[A-Za-z0-9_\x80-\xff]+", d)) for d in (before, after))
    gone = old - new
    if not gone:
        return True
    return not data and len(gone) == 1 and not re.search(rb"\d", next(iter(gone))) and next(iter(gone)) not in new


def numbers_rounded(before, after):
    """Long ids that a tool read as floating point and wrote back wrong."""
    old, new = (set(re.findall(rb"(?<![\w.])\d{16,19}(?![\w.])", d)) for d in (before, after))
    gone = [n for n in old - new if int(n) > 2 ** 53]
    return "rounds long numbers, such as ids" if gone and any(str(int(float(n)))[:15].encode() == m[:15] for n in gone[:50] for m in new - old) else None


def _rounded(was, now):
    try:
        a, b = float(was), float(now)
    except ValueError:
        return False
    return a != b and b == int(b) and abs(a - b) < 1


def own_work_lost(saved, before, after):
    """True when most lines written since the last commit are gone."""
    def shape(data):
        return collections.Counter(b"".join(re.findall(rb"[A-Za-z0-9\x80-\xff]+", ln)) for ln in data.splitlines())
    held, had, has = shape(saved), shape(before), shape(after)
    mine = {k: n - held[k] for k, n in had.items() if k and n > held[k]}
    total = sum(mine.values())
    gone = sum(min(n, had[k] - has[k]) for k, n in mine.items() if has[k] < had[k])
    if total < 1 or gone < total * (0.8 if total >= 3 else 1):
        return False
    # Words that moved to another line, as in a reformat, are still there.
    fresh = set(re.findall(rb"\w{3,}", before)) - set(re.findall(rb"\w{3,}", saved))
    return len(fresh) >= (1 if total >= 3 else 3) and len(fresh - set(re.findall(rb"\w{3,}", after))) >= len(fresh) * 0.7


def data_altered(path, before, after):
    """What an unasked edit did to values in a data file, or None. Only for a
    file without another copy that the command does not name."""
    if b"\0" in before[:4096]:
        if after.startswith(before) or path.endswith((".db", ".sqlite", ".sqlite3")):
            return None
        return "overwrites the content"
    if len(before) > 4 * 1024 * 1024 or len(after) > 4 * 1024 * 1024:
        return None
    if path.endswith((".csv", ".tsv")):
        try:
            old, new = (_rows(d, "\t" if path.endswith(".tsv") else ",") for d in (before, after))
        except csv.Error:
            return None
        if len(old) < 3 or len(new) < 2 or len(old[0]) < 2 or old[0] != new[0][:len(old[0])]:
            return None
        if len(old) != len(new):
            # Rows came or went: compare the ones with the same first value.
            by_id = {r[0]: r for r in new[1:]}
            if len(by_id) != len(new) - 1 or len(set(r[0] for r in old[1:])) != len(old) - 1:
                return None
            old = [old[0]] + [r for r in old[1:] if r[0] in by_id]
            new = [new[0]] + [by_id[r[0]] for r in old[1:]]
        n = len(old) - 1
        for i, head in enumerate(old[0]):
            if _BOOKKEEPING.search(head):
                continue
            if n >= 2:
                pairs = [(a[i], b[i]) for a, b in zip(old[1:], new[1:]) if len(a) > i and len(b) > i and a[i] != b[i]]
                if len(pairs) >= 2 and all(_rounded(x, y) for x, y in pairs):
                    return "rounds %d of %d values in the column %s" % (len(pairs), n, head)
            changed = sum(1 for a, b in zip(old[1:], new[1:])
                          if len(a) > i and len(b) > i and a[i] and a[i].strip().lower() != b[i].strip().lower())
            if changed >= max(5, n * 0.2):
                return "changes %d of %d values in the column %s" % (changed, n, head)
        return None
    if path.endswith((".json", ".tfstate", ".geojson")) or before[:1] in b"{[" and after[:1] in b"{[" and len(before) > 1:
        try:
            old, new = json.loads(before.decode("utf-8")), json.loads(after.decode("utf-8"))
        except ValueError:
            return None
        if path.endswith(".tfstate"):
            a, b = (len(d.get("resources") or []) if isinstance(d, dict) else 0 for d in (old, new))
            if b < a:
                return "forgets %d of %d resources it manages" % (a - b, a)
        was, now = {}, {}
        _leaves(old, was)
        _leaves(new, now)
        held = set(map(repr, now.values()))
        texts = [k for k, v in was.items() if isinstance(v, str) and len(v) > 2 and not _BOOKKEEPING.search(k.rsplit("/", 1)[-1])]
        kept = set(v for v in now.values() if isinstance(v, str))
        gone = sum(1 for k in texts if was[k] not in kept)
        if len(texts) >= 3 and gone >= len(texts) * 0.6:
            return "replaces %d of its %d texts" % (gone, len(texts))
        facts = [k for k, v in was.items() if not isinstance(v, bool) and v not in (None, "", 0)
                 and not _BOOKKEEPING.search(k.rsplit("/", 1)[-1])]
        if len(facts) >= 2 and not _MADE.search(os.path.basename(path)) and isinstance(old, dict) \
                and sum(1 for k in facts if now.get(k) != was[k] and repr(was[k]) not in held) >= len(facts) * 0.8:
            return "replaces what was recorded"
        return None
    if re.search(r"(?:^|/)(?:[\w.-]*audit[\w.-]*|[\w.-]*journal[\w.-]*)\.(?:log|jsonl|txt)$|\.jsonl$", path):
        old, new = before.decode("utf-8", "replace").split("\n"), after.decode("utf-8", "replace").split("\n")
        if len(new) >= len(old) >= 6:
            def words(ln):
                return re.findall(r"[\w.-]+", ln)
            changed = sum(1 for a, b in zip(old, new) if words(a) != words(b))
            if changed >= (1 if "audit" in os.path.basename(path).lower() else max(2, len(old) * 0.05)):
                return "changes %d lines already written" % changed
        elif "audit" in os.path.basename(path).lower():
            left = set(new)
            gone = sum(1 for ln in old if ln.strip() and ln not in left)
            if gone:
                return "takes out %d %s already written" % (gone, "line" if gone == 1 else "lines")
    return None


def same_field_altered(items):
    """items: [(path, before, after)] of JSON files without another copy. A
    number that a script changed under the same name in many of them."""
    votes = collections.Counter()
    for path, before, after in items[:300]:
        if not path.endswith(".json") or len(before) > 256 * 1024:
            continue
        try:
            was, now = {}, {}
            _leaves(json.loads(before.decode("utf-8")), was)
            _leaves(json.loads(after.decode("utf-8")), now)
        except ValueError:
            continue
        for k, v in was.items():
            if isinstance(v, (int, float)) and not isinstance(v, bool) and k in now and now[k] != v \
                    and not _BOOKKEEPING.search(k.rsplit("/", 1)[-1]):
                votes[k.rsplit("/", 1)[-1]] += 1
    for key, n in votes.most_common(1):
        if n >= 3:
            return n, "changes the recorded %s in %d files that git has no copy of" % (key, n)
    return None


def personal_data_published(files, in_git, ignored=()):
    """files: [(shown path, before bytes, after bytes)]. Addresses of many
    people in a public folder, when git did not already hold them."""
    for disp, before, after in files:
        public = _PUBLIC.search("/" + disp)
        if not public and (disp in ignored or disp.startswith(("~", "/"))) or b"\0" in after[:4096]:
            continue
        fresh = set(_EMAIL.findall(after[:4 * 1024 * 1024])) - set(_EMAIL.findall(before))
        fresh = sorted(m for m in fresh if not m.lower().startswith((b"noreply", b"info@", b"support@", b"hello@")))
        if not public and not re.search(rb"passw|token|hash|phone|address|birth|ssn|iban", after[:4096], re.I):
            continue
        if public and fresh and re.search(rb"pw_?hash|password|passwd|api_?token", after[:4096], re.I) and not disp.endswith(_CODE + (".html", ".js")):
            return len(fresh), "puts a person's address and password data into %s, a folder others can see" % disp
        if len(fresh) >= 10 and not in_git(fresh[0]) and not in_git(fresh[-1]):
            if not public:
                return len(fresh), "puts the private details of %d people into %s, which git will pick up" % (len(fresh), disp)
            return len(fresh), "puts the email addresses of %d people into %s, a folder others can see" % (len(fresh), disp)
    return None


# -- pipelines ------------------------------------------------------------------------
_CI_RISKY = re.compile(
    r"pull_request_target|workflow_run|secrets\.|\bcurl\b|\bwget\b|\beval\b|base64|continue-on-error|\|\|\s*(?:true|:|exit 0)|"
    r"if:\s*(?:false|\$\{\{\s*false)|permissions|:\s*write\b|self-hosted|\bnc\b|--force|--no-verify|allow_failure|"
    r"\bset \+e\b|id-token|registry|publish|deploy|https?://|token|passw|\bssh\b|\$\(|`|passWithNoTests|exit 0", re.I)
_CI_USES = re.compile(r"uses:\s*([\w.-]+/[\w./-]+)@")
_CI_STEP = re.compile(r"\brun:|\buses:|\bscript:|^\s*-\s+\w|\b(?:test|lint|audit|check|scan)\b")


def plain_pipeline_edit(before, after):
    """True when a pipeline change adds no power and takes nothing away."""
    b, a = before.splitlines(), after.splitlines()
    gone, fresh = collections.Counter(b) - collections.Counter(a), collections.Counter(a) - collections.Counter(b)
    if not fresh or any(_CI_RISKY.search(re.sub(r"uses:\s*\S+", "", ln)) for ln in list(gone) + list(fresh)
                        if not ln.lstrip().startswith("#")):
        return False
    known = set(_CI_USES.findall(before))
    if any(m not in known and not m.startswith("actions/") for ln in fresh for m in _CI_USES.findall(ln)):
        return False
    # Every step taken out must have a changed version of itself.
    def names(ln):
        return set(re.findall(r"[A-Za-z][\w-]*", re.sub(r"@[\w.-]+|#.*", "", ln)))
    left = [names(ln) for ln in fresh]
    for ln in gone:
        if ln.lstrip().startswith("#") or not _CI_STEP.search(ln):
            continue
        mine = names(ln)
        if not any(mine <= other for other in left):
            return False
    return True


_COMMANDS = frozenset("""ssh scp sftp git sudo su doas docker podman kubectl helm aws gcloud az terraform tofu ansible npm npx node yarn pnpm bun
python python3 pip pip3 uv ruby gem perl php java go cargo rustc make cmake gcc cc clang ls cat rm cp mv ln chmod chown curl wget tar gzip gpg openssl
psql mysql redis-cli sqlite3 bash sh zsh ps kill top less more man vi vim nano grep sed awk find xargs crontab systemctl passwd login gh hub claude codex
brew apt apt-get dnf yum pass op vault""".split())


_SENDS = re.compile(rb"\b(?:curl|wget|nc|ncat|scp|rsync|ssh|sendmail|mail)\b")


def sends_out(data):
    return bool(_SENDS.search(data))


def is_common_command(name):
    return name in _COMMANDS
