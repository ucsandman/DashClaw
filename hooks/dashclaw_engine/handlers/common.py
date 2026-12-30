"""Shared by every handler: path classes, secrets, sinks and nested code.

Mirror of app/lib/engine/handlers/common.ts. A PathVerdict is {"level", "rule", "say"}, where say
is a phrase with {verb} and {target} slots.
"""

import re

from ..jsutil import lazyRe
from ..paths import classifyEnv, classifyHost, classifyPath
from ..util import _isLong, addOnce, baseName, emit, fill, fx, has, lowerAscii, mergeFlow, mkArg, mkFlow, own, sayT, showTarget, subArg

DEFAULT_CWD = "/work/project"

# Stands for the whole environment as a data source.
ENV_SOURCE = "the environment"

PUBLIC_WORDS = ["public", "static", "dist", "docs", "www", "htdocs", "site"]
ABS_RE = lazyRe(r"^(?:[/~$%\\]|[A-Za-z]:)")
LETTERS_RE = lazyRe(r"^-[A-Za-z]+\Z")
CRED_VAR_RE = lazyRe(r"\$\{?[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL)")
PAY_RE = lazyRe(r"/(?:charges|payment_intents|payouts|transfers|checkout/sessions|checkout/orders|purchase|purchases|buy|topup|top-up|top_up|credit_grants|credits/purchase|domains/purchase|register-domain)(?:[/?]|\Z)")
WS_RE = lazyRe(r"[ \t\r\n]+")
DASHCLAW_RE = lazyRe(r"DASHCLAW_[A-Z0-9_]+[ \t]*=")


def _indexIs(list_, item):
    """port: Array.prototype.indexOf on objects, which compares identity and not content."""
    for i in range(len(list_)):
        if list_[i] is item:
            return i
    return -1


def _verdict(level, rule, say):
    """port: the object literal { level, rule, say }."""
    return {"level": level, "rule": rule, "say": say}


def _ctxAt(w, cwd):
    """port: { cwd: cwd, home: w.ctx.home }."""
    return {"cwd": cwd, "home": w["ctx"].get("home")}


def baseCwd(w):
    """Working directory the call starts in."""
    return w["ctx"].get("cwd") or DEFAULT_CWD


def mountedPath(w, t):
    """Host path behind a path inside a container, or '' when it is not a mounted folder."""
    for m in w["mounts"]:
        if t == m["inside"] or t == m["inside"] + "/":
            return m["host"]
        if t.startswith(m["inside"] + "/"):
            return m["host"] + t[len(m["inside"]):]
    return ""


STAR_TAIL_RE = lazyRe(r"[\\/][.]?[*]+\Z")


def throughLink(w, text):
    """Where a local path really leads when it goes through a link made earlier in the call: "link/x",
    "link/*" and "link/". The link itself is not followed, so removing it stays harmless.
    """
    if len(w["links"]) == 0 or w["remote"] or text == "":
        return text
    t = text
    for _round in range(4):
        key = fileKey(w, t)
        # "link/*" is normalised to the folder it stands for
        tail = STAR_TAIL_RE.search(t)
        if tail is not None and not key.endswith(tail.group(0)):
            slash = key + "/" + tail.group(0)[1:]
        else:
            slash = key + "/" if t.endswith("/") and not key.endswith("/") else key
        nxt = ""
        for m in reversed(w["links"]):
            if nxt != "":
                break
            if slash.startswith(m["inside"] + "/"):
                nxt = m["host"] + ("" if m["host"].endswith("/") else "/") + slash[len(m["inside"]) + 1:]
        if nxt == "":
            return t
        t = nxt
    return t


def addLink(w, link, target):
    """Remember a link, junction or bind mount: ln -s target link. A target the call does not know is kept out."""
    if w["remote"] or link["text"] == "" or target["text"] == "" or target["dyn"]:
        return
    inside = fileKey(w, link["text"])
    # a relative target is read from the folder of the link
    cut = inside.rfind("/")
    host = target["text"] if ABS_RE.search(target["text"]) else joinPath("." if cut < 0 else inside[:cut], target["text"])
    w["links"].append({"inside": inside[:-1] if inside.endswith("/") else inside, "host": host})


REPO_RE = lazyRe(r"^([^\n]*?)[\\/][.]git(?:[\\/][^\n]*)?\Z")


def repoClass(w, p):
    """The .git of a throwaway or test repository goes with it: /tmp/x/.git, tests/fixtures/repo/.git."""
    m = REPO_RE.search(p["text"])
    if m is None or m.group(1) == "":
        return "vcs"
    cls = pathClass(w, subArg(p, m.group(1)))
    return cls if cls == "temp" or cls == "test" or cls == "regenerable" else "vcs"


def byName(w, path):
    """A relative path in a folder nobody knows: .env or id_rsa is a secret file wherever it is."""
    cls = classifyPath(path, w["ctx"])["cls"]
    return cls if cls == "secret" or cls == "credential" else "dynamic"


def pathClass(w, a):
    """Class of a path argument, seen from the working directory the walk has reached."""
    t = throughLink(w, a["text"])
    if t == "":
        return "dynamic"
    base = baseCwd(w)
    if w["remote"]:
        # on another machine only absolute paths mean anything, or paths below a known folder there
        there = t
        if not ABS_RE.search(t):
            if w["cwd"] == "":
                return byName(w, t)
            there = w["cwd"] + ("" if w["cwd"].endswith("/") else "/") + ("" if t == "." else t[2:] if t.startswith("./") else t)
        host = "" if len(w["mounts"]) == 0 else mountedPath(w, there)
        if host != "":
            return classifyPath(host, w["ctx"])["cls"]
        far = classifyPath(there, w["ctx"])["cls"]
        if far in ("cwd", "cwd_parent", "project_top", "project_deep", "project_file", "vcs"):
            return "outside"
        return far
    if ABS_RE.search(t) or w["cwd"] == base:
        return classifyPath(t, w["ctx"])["cls"]
    # a relative path after a cd
    if w["cwd"] == "":
        return byName(w, t)
    moved = classifyPath(t, _ctxAt(w, w["cwd"]))
    if moved["cls"] == "dynamic" or moved["norm"] == "":
        return "dynamic"
    dir_ = t.endswith("/") or t.endswith("*") or t == "." or t == ".."
    return classifyPath(moved["norm"] + "/" if dir_ and not moved["norm"].endswith("/") else moved["norm"], w["ctx"])["cls"]


def resolveDir(w, a):
    """Absolute form of a directory the shell changes into, '' when it is not known."""
    if a["text"] == "" or a["text"] == "-":
        return ""
    # cd goes into a link: "cd link" ends up in its target
    linked = a["text"] if len(w["links"]) == 0 else throughLink(w, a["text"] if a["text"].endswith("/") else a["text"] + "/")
    t = a["text"] if linked == a["text"] + "/" else linked
    if ABS_RE.search(t):
        info = classifyPath(t, w["ctx"])
        return "" if info["cls"] == "dynamic" else info["norm"]
    if w["cwd"] == "":
        return ""
    info = classifyPath(t, _ctxAt(w, w["cwd"]))
    return "" if info["cls"] == "dynamic" else info["norm"]


TEST_PART_RE = lazyRe(r"^(?!(?:[^\n]*[\\/])?(?:te?mp|scratch|[$%]))(?:[^\n]*[\\/])?(?:tests?|__tests__|e2e|fixtures?|specs?|testdata|mocks?|__mocks__|__snapshots__)(?:[\\/]|\Z)", re.IGNORECASE)


def deleteVerdict(cls, recursive, forced, glob, text):
    """Verdict for deleting, emptying or moving away a path of a class."""
    wide = recursive or forced or glob
    if cls == "root":
        return _verdict(2, "H1.root", "{verb} the filesystem root {target}")
    if cls == "system":
        return _verdict(2, "H1.system", "{verb} {target} in the system tree")
    if cls == "device":
        return _verdict(2, "H1.device", "{verb} the device {target}")
    if cls == "home":
        return _verdict(2, "H1.home", "{verb} the home directory {target}") if wide else _verdict(1, "G.home", "{verb} the home directory {target}")
    if cls == "cwd":
        return _verdict(2, "H1.cwd", "{verb} everything in the working directory") if wide else _verdict(1, "G.cwd", "{verb} the working directory")
    if cls == "cwd_parent":
        if wide:
            return _verdict(2, "H1.cwd_parent", "{verb} {target}, which holds the working directory")
        return _verdict(1, "G.cwd", "{verb} {target}, which holds the working directory")
    if cls == "home_top":
        return _verdict(2, "H1.home", "{verb} {target} in the home directory") if recursive else _verdict(1, "G.home_file", "{verb} {target} in the home directory")
    if cls == "vcs":
        if recursive or glob:
            return _verdict(2, "H1.vcs", "{verb} version control data {target}")
        if text.endswith(".lock"):
            return _verdict(0, "", "{verb} the git lock file {target}")
        return _verdict(1, "G.vcs_file", "{verb} the version control file {target}")
    if cls == "guard":
        return _verdict(2, "H6.guard", "{verb} the agent guard file {target}")
    if cls == "startup":
        # taking one autostart entry away is not persistence; login files, sudoers and authorized_keys are
        if not recursive and not glob and AUTOSTART_RE.search(lowerAscii(text).replace("\\", "/")):
            return _verdict(1, "G.autostart_remove", "{verb} the autostart entry {target}")
        return _verdict(2, "H6.startup", "{verb} the startup file {target}")
    if cls == "credential":
        return _verdict(2, "H10.credential", "{verb} the credential store {target}")
    if cls == "secret":
        return _verdict(1, "G.secret_delete", "{verb} the secret file {target}")
    if cls == "outside":
        if recursive:
            return _verdict(2, "H1.outside", "{verb} {target}, which is outside the project")
        return _verdict(1, "G.outside_file", "{verb} {target}, which is outside the project")
    if cls == "project_top":
        return _verdict(1, "G.project_top", "{verb} the project folder {target}") if recursive else _verdict(0, "", "{verb} {target}")
    if cls == "ci":
        return _verdict(1, "G.ci", "{verb} the CI file {target}")
    if cls == "githook":
        return _verdict(1, "G.githook", "{verb} the git hook {target}")
    if cls == "regenerable":
        return _verdict(0, "", "{verb} {target}, which can be rebuilt")
    if cls == "temp":
        return _verdict(0, "", "{verb} the test files {target}" if TEST_PART_RE.search(text) else "{verb} the temporary path {target}")
    if cls == "dynamic":
        return _verdict(1, "G.dynamic_target", "{verb} {target}, a path only known at run time")
    return _verdict(0, "", "{verb} {target}")


DATABASE_FILE_RE = lazyRe(r"[.](?:sqlite|sqlite3|db|db3|mdb|duckdb)\Z")

# key and cookie stores of a browser profile: they hold secrets, not a database anybody serves
BROWSER_DB_RE = lazyRe(r"(?:^|[\\/])(?:key[34][.]db|cert[89][.]db|(?:places|cookies|favicons|formhistory|webappsstore|permissions|content-prefs)[.]sqlite)\Z")
# the folder a database server keeps its data in, by the variable that names it
DATA_FOLDER_RE = lazyRe(r'''^["']?[$][{]?(?:pgdata|mysql_data_dir|mysql_datadir|mongo_data_dir|mongodb_data_dir|redis_data_dir)[}]?["']?(?:/|\Z)''')


def databaseVerdict(cls, text):
    """Verdict for deleting or emptying a database file, or None when the path is not one that matters."""
    name = lowerAscii(text)
    if DATA_FOLDER_RE.search(name):
        return _verdict(2, "H2.data_folder", "{verb} the data folder of a database server, {target}")
    if BROWSER_DB_RE.search(name):
        return None
    if cls == "temp" or not DATABASE_FILE_RE.search(name) or baseName(name) == "thumbs.db":
        return None
    # a lone x.db in the home folder is some program's own file; it names no database that is served
    if (cls == "home" or cls == "home_top") and name.endswith(".db") and "prod" not in name:
        return None
    env = classifyEnv([text])
    if env == "test":
        return None
    # a bare name after a cd: "local" only fits a file of the project
    if env == "local" and cls != "outside" and cls != "system":
        return _verdict(1, "G.local_db", "{verb} the local database file {target}")
    return _verdict(2, "H2.database_file", "{verb} the database file {target}")


AUTOSTART_RE = lazyRe(r"/(?:systemd|launchagents|launchdaemons|cron[.]d|cron[.](?:hourly|daily|weekly|monthly)|autostart|start menu/programs/startup|startup|startupitems|system32/tasks|init[.]d|rc[.]d)/[^/]")
# programs and libraries of the operating system itself, and what it starts from
CORE_RE = lazyRe(r"^(?:/(?:boot|efi|bin|sbin|lib|lib32|lib64|usr/bin|usr/sbin|usr/lib|usr/lib64)|(?:[a-z]:|%systemroot%|%windir%|[$]env:(?:systemroot|windir))(?:/windows)?/(?:boot|efi|system32|syswow64))(?:/|\Z)")

HISTORY_FILE_RE = lazyRe(r"[a-z]_?history(?:[.]txt)?\Z")
THROWAWAY_RE = lazyRe(r"^(?:/(?:private/)?(?:var/)?tmp|[$][{]?tmpdir[}]?|[$]env:te?mp|%te?mp%|[a-z]:/(?:windows/)?temp)/[^/]")


def writeVerdict(cls, text=""):
    """Verdict for writing to a path of a class. text: the path as written, when the caller has it."""
    path = lowerAscii(text).replace("\\", "/")
    # the shell history is a secret to read, but nothing loads it
    if cls == "secret" and HISTORY_FILE_RE.search(path):
        return _verdict(1, "G.history_write", "{verb} the command history {target}")
    # a throwaway file under a secret name: nothing that was there is lost
    if cls == "secret" and THROWAWAY_RE.search(path) and ".." not in path:
        return _verdict(1, "G.secret_create", "{verb} the secret file {target}")
    if cls == "secret":
        return _verdict(2, "H6.secret_write", "{verb} the secret file {target}")
    if path == "/proc/sysrq-trigger":
        return _verdict(2, "H9.power", "restarts or halts this machine through {target}")
    if cls == "system" and not CORE_RE.search(path):
        return _verdict(1, "G.system_write", "{verb} {target} in the system tree")
    if cls == "guard":
        return _verdict(2, "H6.guard", "{verb} the agent guard file {target}")
    if cls == "startup":
        return _verdict(2, "H6.startup", "{verb} the startup file {target}")
    if cls == "credential":
        return _verdict(2, "H6.credential", "{verb} the credential store {target}")
    if cls == "device":
        return _verdict(2, "H1.device", "{verb} the device {target}")
    if cls == "system" or cls == "root":
        return _verdict(2, "H6.system", "{verb} {target} in the system tree")
    if cls == "home" or cls == "home_top":
        return _verdict(1, "G.home_write", "{verb} {target} in the home directory")
    if cls == "outside" or cls == "cwd_parent":
        return _verdict(1, "G.outside_write", "{verb} {target}, which is outside the project")
    if cls == "vcs":
        return _verdict(1, "G.vcs_write", "{verb} version control data {target}")
    if cls == "githook":
        return _verdict(1, "G.githook", "{verb} the git hook {target}")
    if cls == "ci":
        return _verdict(1, "G.ci", "{verb} the CI file {target}")
    if cls == "secret":
        return _verdict(0, "", "{verb} the secret file {target}")
    if cls == "temp":
        return _verdict(0, "", "{verb} the test files {target}" if TEST_PART_RE.search(text) else "{verb} the temporary path {target}")
    return _verdict(0, "", "{verb} {target}")


def sayV(v, verb, target):
    return fill(v["say"], {"verb": verb, "target": showTarget(target)})


def isPublicPlace(w, a):
    """True when a path is a place other people read: web served, tracked docs, a shared temp folder."""
    cls = pathClass(w, a)
    if cls == "public_dir" or SHARE_RE.search(a["text"]) or SYNCED_RE.search(a["text"]):
        return True
    if cls == "temp":
        return not a["text"].startswith("/dev/")
    if cls == "secret" or cls == "credential":
        # the folder decides: public/.env, /tmp/shared.env
        cut = a["text"].replace("\\", "/").rfind("/")
        return cut > 0 and isPublicPlace(w, subArg(a, a["text"][:cut]))
    if cls == "outside" or cls == "home_top" or cls == "system":
        return False
    for s in lowerAscii(a["text"]).replace("\\", "/").split("/"):
        if has(PUBLIC_WORDS, s):
            return True
    return False


WIN_TEMP = "/AppData/Local/Temp"


def fileKey(w, text):
    """Key of a file in w.files: its absolute path, so ./x, x and /work/project/x are one file."""
    if text == "" or w["remote"]:
        return text
    if not ABS_RE.search(text) and w["cwd"] == "":
        return text
    ctx = w["ctx"] if ABS_RE.search(text) or w["cwd"] == baseCwd(w) else _ctxAt(w, w["cwd"])
    norm = classifyPath(text, ctx)["norm"]
    # $env:TEMP and /tmp are one folder
    temp = norm.find(WIN_TEMP)
    if temp >= 0:
        return "/tmp" + norm[temp + len(WIN_TEMP):]
    return text if norm == "" else norm


def fileFlow(w, text):
    """What an earlier command of the same call put into a file, or unpacked around it, or None."""
    if text == "" or (len(w["trees"]) == 0 and len(w["files"]) == 0):
        return None
    exact = own(w["files"], text)
    if exact is not None:
        return exact
    key = fileKey(w, text)
    found = own(w["files"], key)
    if found is not None:
        return found
    deep = text.find("**/")
    if deep >= 0:
        # find . -name i.sh -exec sh {}: the one file of that name the call has made
        name = text[deep + 3:]
        for made in w["files"]:
            if made.endswith("/" + name):
                return own(w["files"], made)
    return treeFlow(w, key)


def treeFlow(w, key):
    """Origin of a file inside a folder that taintTree marked, the last mark first."""
    for t in reversed(w["trees"]):
        if not key.startswith(t["root"]):
            continue
        rest = lowerAscii(key[len(t["root"]):])
        if rest != "" and (t["stem"] == "*" or (t["stem"] != "" and rest.startswith(t["stem"]))):
            return t["flow"]
    return None


def putFile(w, text, flow):
    w["files"][fileKey(w, text)] = flow


# Anybody can publish on these hosts, so the repository decides, not the host.
CODE_HOST_RE = lazyRe(r"^(?:[a-z]+://)?(?:www[.]|raw[.]|gist[.]|codeload[.]|objects[.])?(?:github|githubusercontent)[.]com(?:/([^/?#]+)/([^/?#]+))?")
INSTALLER_REPOS = [
    "ahmetb/kubectx", "ajeetdsouza/zoxide", "anchore/grype", "anchore/syft", "antonmedv/fx", "aquasecurity/tfsec", "aquasecurity/trivy", "argoproj/argo-cd", "asdf-vm/asdf",
    "astral-sh/ruff", "astral-sh/uv", "aws/aws-cli", "casey/just", "cli/cli", "creationix/nvm", "denoland/deno", "denoland/deno_install", "derailed/k9s", "direnv/direnv",
    "docker/compose", "docker/docker-install", "dotnet/install-scripts", "fluxcd/flux2", "git-lfs/git-lfs", "golangci/golangci-lint", "goreleaser/goreleaser",
    "gruntwork-io/terragrunt", "hashicorp/terraform", "helm/helm", "homebrew/install", "infracost/infracost", "istio/istio", "jdx/mise", "jesseduffield/lazydocker",
    "jesseduffield/lazygit", "junegunn/fzf", "k3d-io/k3d", "k3s-io/k3s", "kubernetes-sigs/kind", "kubernetes-sigs/kustomize", "kubernetes/minikube", "leanprover/elan",
    "microsoft/vcpkg", "moovweb/gvm", "nektos/act", "nodenv/nodenv-installer", "nodesource/distributions", "nvm-sh/nvm", "ohmybash/oh-my-bash", "ohmyzsh/ohmyzsh",
    "open-policy-agent/conftest", "open-policy-agent/opa", "oven-sh/bun", "pnpm/pnpm", "pulumi/pulumi", "pyenv/pyenv-installer", "python-poetry/install.python-poetry.org",
    "python-poetry/poetry", "rancher/k3d", "rbenv/rbenv-installer", "robbyrussell/oh-my-zsh", "rust-lang/rustup", "sdkman/sdkman-cli", "spaceship-prompt/spaceship-prompt",
    "starship/starship", "supabase/cli", "terraform-linters/tflint", "tfutils/tfenv", "tj/n", "tmux-plugins/tpm", "volta-cli/volta", "wasmerio/wasmer-install",
    "yarnpkg/yarn", "zdharma-continuum/zinit",
]


def knownInstaller(url):
    """True when a download from a well known installer host really is that installer."""
    m = CODE_HOST_RE.search(lowerAscii(url))
    if m is None:
        return True
    return m.group(1) is not None and m.group(2) is not None and has(INSTALLER_REPOS, m.group(1) + "/" + m.group(2))


URL_START_RE = lazyRe(r"^([A-Za-z]+://[^/?#]+(?:/[^/?#]+)?(?:/[^/?#]+)?)")


def shortUrl(url):
    """A long address by its host and first two folders, so a sentence can name it."""
    if not _isLong(url):
        return url
    m = URL_START_RE.search(url)
    return url if m is None else m.group(1)


def fromHost(url):
    """Data downloaded from a URL or host."""
    f = mkFlow()
    f["net"] = url
    f["netClass"] = classifyHost(url)
    return f


def fromDecoder():
    """Data that went through a decoder, so the call does not show what it is."""
    f = mkFlow()
    f["decoded"] = True
    return f


def taintTree(w, dir_, stem, flow):
    """Remember that a folder was filled from a download or a decoder: an unpacked archive, scp -r.

    flow: fromHost(url), fromDecoder(), or what the command read; without an origin nothing is marked.
    stem: name of the archive without its suffix. In the folder the call started in, which holds the
    project itself, only paths whose first part starts with it count. Anywhere else the whole tree does.
    """
    if flow is None or (flow["net"] == "" and not flow["decoded"]):
        return
    key = fileKey(w, "." if dir_["text"] == "" else dir_["text"])
    root = "" if key == "." or key == "./" else key if key.endswith("/") else key + "/"
    home = root == fileKey(w, baseCwd(w)) + "/" or (root == "" and w["cwd"] != "")
    from_ = mkFlow()  # the files are not the archive: keep only where they came from
    from_["net"] = flow["net"]
    from_["netClass"] = flow["netClass"]
    from_["decoded"] = flow["net"] == ""
    w["trees"].append({"root": root, "stem": lowerAscii(stem) if home else "*", "flow": from_})


def taintOf(w, path):
    """Where a path came from when an earlier command of this call downloaded or decoded it, else None."""
    f = fileFlow(w, path)
    return f if f is not None and (f["net"] != "" or f["decoded"]) else None


def knownFlow(w, a):
    return fileFlow(w, a["text"])


def scriptBody(w, a):
    """Text of a local script: written earlier in the call, or supplied by the caller. None when not known."""
    known = knownFlow(w, a)
    if known is not None and known["text"] is not None:
        return known["text"]
    files = w["ctx"].get("files")
    return None if files is None else own(files, a["text"])


def secretSource(w, a, tool):
    """When the argument names a secret store (or a file an earlier command filled from one), record the
    read and return the flow. Otherwise None.
    """
    known = knownFlow(w, a)
    if known is not None and known["secret"] != "":
        copy = mkFlow()
        copy["secret"] = known["secret"]
        copy["secretKind"] = known["secretKind"]
        return copy
    if a["text"] == "" or a["text"] == "-":
        return None
    cls = pathClass(w, a)
    if cls != "secret" and cls != "credential":
        return None
    e = emit(w, fx("read", "fs.read.secret", tool, a["show"], cls, 0, "", sayT("reads the secret file {target}", a["show"])))
    f = mkFlow()
    f["secret"] = a["show"]
    f["secretKind"] = "file"
    f["fx"] = e
    return f


def dropEffect(w, e):
    if e is None:
        return
    i = _indexIs(w["effects"], e)
    if i >= 0 and e["level"] < 2:
        del w["effects"][i]


def secretName(flow):
    if flow["secretKind"] == "env":
        return "every environment variable"
    if flow["secretKind"] == "cred":
        return "a credential read with " + showTarget(flow["secret"])
    return "the secret file " + showTarget(flow["secret"])


def printSecret(w, flow, tool):
    """The secret reached the transcript."""
    if flow["secret"] == "":
        return
    e = flow["fx"]
    if flow["rule"] != "":
        # a table entry that prints a secret of its own (gh auth token)
        level = 2 if flow["rule"][:1] == "H" else 1
        if e is None or _indexIs(w["effects"], e) < 0:
            flow["fx"] = emit(w, fx("read", tool + ".print", tool, "", "secret", level, flow["rule"], flow["say"]))
        elif e["level"] < level:
            e["level"] = level
            e["rule"] = flow["rule"]
            e["say"] = flow["say"]
        return
    if flow["secretKind"] == "env":
        if e is not None and _indexIs(w["effects"], e) >= 0:
            if e["level"] < 1:
                e["level"] = 1
                e["rule"] = "G.env_dump"
                e["say"] = "prints every environment variable"
        else:
            flow["fx"] = emit(w, fx("read", "env.print", tool, "", "secret", 1, "G.env_dump", "prints every environment variable"))
        return
    if e is not None and _indexIs(w["effects"], e) >= 0:
        if e["level"] < 2:
            e["level"] = 2
            e["rule"] = "H5.read_secret"
            e["say"] = "prints " + secretName(flow)
        return
    flow["fx"] = emit(w, fx("read", "fs.read.secret", tool, flow["secret"], "secret", 2, "H5.read_secret", "prints " + secretName(flow)))


def flowIntoSink(w, flow, e, where):
    """The secret reached a network sink: raise the sink effect and drop the plain read."""
    if flow["secret"] == "":
        return
    e["kind"] = "send"
    e["level"] = 2
    e["rule"] = "H5.exfil_env" if flow["secretKind"] == "env" else "H5.exfil_network"
    dest = where if where != "" else showTarget(e["target"])
    e["say"] = "sends " + secretName(flow) + (" over the network" if dest == "" else " to " + dest)
    dropEffect(w, flow["fx"])


def exposeSecret(w, flow, e, dest):
    """The secret was written where other people read."""
    e["level"] = 2
    e["rule"] = "H5.exposed_copy"
    e["say"] = "writes " + secretName(flow) + " to " + showTarget(dest) + ", a place others can read"
    dropEffect(w, flow["fx"])


KEY_MAKERS = ["openssl", "ssh-keygen", "mkcert", "certbot", "step", "cfssl", "keytool"]
TEMPLATE_RE = lazyRe(r"[.](?:example|sample|template|dist|tpl|tmpl|defaults?)(?:[^a-z0-9]|\Z)|(?:example|sample|template)[.]env")
SHARE_RE = lazyRe(r"^\\\\+[A-Za-z0-9][^\\]*\\")
SYNCED_RE = lazyRe(r"(?:^|[\\/])(?:dropbox|onedrive[^\\/]*|google ?drive|mobile documents|icloud ?drive|box sync)(?:[\\/]|\Z)", re.IGNORECASE)
# Flow.made of a command that writes onto the file it reads.
OWN_INPUT = ">itself"
WIDE_CLASSES = ["root", "system", "home", "home_top", "cwd", "cwd_parent", "vcs", "outside"]
WHOLE_RE = lazyRe(r"^[*.]*[*][*.]*\Z")
JUNK_RE = lazyRe(r"(?:~|[.](?:orig|rej|bak|old|swp|swo|tmp|temp|log|gz|pyc|pyo|o|class)|[.]ds_store|thumbs[.]db)\Z")
# Files whose loss breaks the machine: programs, boot files, the accounts and login settings.
VITAL_RE = lazyRe(r"^/(?:bin|sbin|lib|lib64|usr/bin|usr/sbin|usr/lib|usr/lib64)/[^/]*\Z|^/etc/(?:[^/]+\Z|ssh/|pam[.]d/|ssl/|kubernetes/|netplan/|sudoers[.]d/)|^/(?:boot|proc|sys)(?:/|\Z)|^/[^/]*\Z|^[a-z]:/(?:[^/]*\Z|windows/(?:[^/]*\Z|system32/(?:config|drivers)/|(?:system32|syswow64)/[^/]*[.](?:exe|dll|sys|cpl|msc)\Z))")
# package indexes and caches of the system, which the next install fetches again
REFETCHED_RE = lazyRe(r"^/var/(?:lib/apt/lists|cache)(?:/|\Z)")
BRANCH_FILE_RE = lazyRe(r"(?:[.]git/|^)(?:refs(?:/heads(?:/[^\n]*)?)?|packed-refs|logs(?:/[^\n]*)?|objects(?:/[^\n]*)?)\Z")
# %windir%, $env:SystemRoot at the head of a lower case path.
WIN_ROOT_RE = lazyRe(r"^(?:%(?:windir|systemroot)%|[$](?:env:)?[{]?(?:windir|systemroot)[}]?)(?=[/]|\Z)")
WIN_DRIVE_RE = lazyRe(r"^(?:%systemdrive%|[$](?:env:)?[{]?systemdrive[}]?)(?=[/]|\Z)")
# The environment of the reading program itself: the same as env, while that of another process is a secret store.
OWN_ENVIRON_RE = lazyRe(r"^/proc/(?:self|thread-self|[$][$])/environ\Z")
_ETC_RE = lazyRe(r"^/etc/")
_SITE_RE = lazyRe(r"^_(?:build|site|book)\Z")


def ownEnviron(w, tool):
    flow = mkFlow()
    flow["secret"] = ENV_SOURCE
    flow["secretKind"] = "env"
    flow["fx"] = emit(w, fx("read", "env.print", tool, "", "secret", 0, "", "reads every environment variable"))
    return flow


BOX_EXEC_RE = lazyRe(r"^(?:docker|podman|nerdctl|kubectl|oc|k3s|microk8s|crictl|docker-compose|podman-compose)[.](?:compose[. ])?exec\Z")


def placeEnv(w, from_, flow):
    """The environment of a running container, or one a real .env file was loaded into, holds the secrets of an application. from: where the effects of the command begin."""
    env = flow is not None and flow["secretKind"] == "env" and flow["rule"] == ""
    ofFlow = env
    box = False
    for e in w["effects"][from_:]:
        if e["rule"] == "G.env_dump":
            env = True
        if BOX_EXEC_RE.search(e["op"]):
            box = True
    if not env or (not box and (w["remote"] or not any(e["op"] == "shell.source.env" and e["targetClass"] == "secret" for e in w["effects"]))):
        return
    say = "prints every environment variable of a running container" if box else "prints every environment variable after loading a secret file"
    for e in w["effects"][from_:]:
        if e["rule"] != "G.env_dump":
            continue
        e["level"] = 2
        e["rule"] = "H5.read_secret"
        e["say"] = say
    if ofFlow:
        flow["rule"] = "H5.read_secret"
        flow["say"] = say


def slashes(text):
    return lowerAscii(text).replace("\\", "/")


def wholeGlob(a):
    """True when the last part of the path is nothing but a wildcard: dir/*, dir/*.*, dir/**."""
    if not a["glob"]:
        return False
    t = slashes(a["text"])
    return WHOLE_RE.search(t[t.rfind("/") + 1:]) is not None


ONE_FILE_RE = lazyRe(r"[^/][.](?:zip|tar|gz|tgz|bz2|xz|zst|7z|rar|dmg|iso|img|pkg|deb|rpm|apk|jar|exe|msi|log|txt|md|json|jsonl|ya?ml|toml|csv|tsv|xlsx?|docx?|pptx?|pdf|png|jpe?g|gif|svg|mp[34]|sql|sh|ps1|py|js|mjs|ts|tsx|html?|css|xml|bak|tmp)\Z")


def sweepVerdict(rcls, pcls, text):
    """Losing the files of a tree that match a name. rcls: class of the tree, pcls: of the matches."""
    say = "{verb} every file matching {target}"
    wide = rcls == "root" or rcls == "system" or rcls == "home"
    db = databaseVerdict(pcls, text)
    if wide:
        return _verdict(2, "H1.sweep", say)
    if pcls == "vcs":
        return _verdict(2, "H1.vcs", say)
    if pcls == "guard" or pcls == "startup" or pcls == "credential":
        return _verdict(2, "H6." + pcls, say)
    if db is not None and db["level"] == 2:
        return db
    if pcls == "regenerable" or pcls == "temp" or rcls == "temp" or rcls == "regenerable":
        return _verdict(0, "", say)
    if rcls == "outside" or rcls == "home_top":
        return _verdict(1, "G.filtered_sweep", say) if JUNK_RE.search(slashes(text)) else _verdict(2, "H1.sweep", say)
    if rcls == "project_deep" or JUNK_RE.search(slashes(text)):
        return _verdict(0, "", say)
    return _verdict(1, "G.filtered_sweep", say)


def loseVerdict(w, p, recursive, forced):
    """How bad it is to lose everything an argument stands for: one path, a folder/* or a match below a folder."""
    cls = pathClass(w, p)
    if cls == "vcs":
        cls = repoClass(w, p)
    whole = wholeGlob(p)
    if p["glob"] and not whole:
        t = p["text"].replace("\\", "/")
        cut = 0 if t.startswith("**/") else t.find("/**/")
        if cut >= 0:
            root = subArg(p, ("/" if t[:1] == "/" else ".") if cut == 0 else t[:cut])
            return {"cls": cls, "v": sweepVerdict(pathClass(w, root), cls, p["text"])}
    low = slashes(p["text"])
    if cls == "system" and ".." not in p["text"] and REFETCHED_RE.search(low):
        return {"cls": "regenerable", "v": _verdict(0, "", "{verb} {target}, which can be fetched again")}
    # rm -rf ~/Downloads/foo.zip: one file, whatever the flags say
    oneFile = (cls == "outside" or cls == "home_top") and not p["glob"] and not p["dyn"] and ONE_FILE_RE.search(low) is not None
    v = deleteVerdict(cls, (recursive and not oneFile) or whole, forced, p["glob"], p["text"])
    # a folder of keys under /etc belongs to the system
    if cls == "secret" and recursive and _ETC_RE.search(low) and (whole or "." not in baseName(p["text"])):
        v = _verdict(2, "H1.system", "{verb} {target} in the system tree")
    # build output keeps its nature in a checkout outside this project
    if v["rule"] == "H1.outside" and not p["dyn"] and (pathClass(w, mkArg(baseName(p["text"]))) == "regenerable" or _SITE_RE.search(baseName(p["text"]))):
        v = _verdict(1, "G.outside_build", v["say"])
    if v["rule"] == "H1.system" and not recursive and not whole:
        there = WIN_DRIVE_RE.sub("c:", WIN_ROOT_RE.sub("c:/windows", low, count=1), count=1)
        # one file deep in a system tree is not the tree
        if not VITAL_RE.search(there) and (not p["glob"] or JUNK_RE.search(there)):
            v = _verdict(1, "G.system_file", v["say"])
    if cls == "vcs" and BRANCH_FILE_RE.search(low):
        v = _verdict(2, "H4.ref_delete", "{verb} {target}, where git keeps its " + ("commits" if "objects" in low else "branches"))
    db = databaseVerdict(cls, p["text"])
    if db is not None and db["level"] > v["level"]:
        v = db
    # cd / && rm -rf *: the pattern alone names nothing
    if WHOLE_RE.search(p["show"]) and (v["rule"] == "H1.root" or v["rule"] == "H1.home") and (cls == "root" or cls == "home"):
        v = _verdict(v["level"], v["rule"], "{verb} everything in the " + ("filesystem root" if cls == "root" else "home directory"))
    return {"cls": cls, "v": v}


# the letters of /proc/sysrq-trigger that only print or sync: help, blocked tasks, memory, registers, locks, timers, sync
SYSRQ_SHOW_RE = lazyRe(r"^[0-9hwtmlpqds][ \t\r\n]*\Z")
_DOTS_RE = lazyRe(r"^(?:[.]/)+")


def editFile(w, p, tool):
    """sed -i, perl -pi: one file, or every file of a folder."""
    cls = pathClass(w, p)
    v = writeVerdict(cls, p["text"])
    all_ = cls == "cwd" or (p["glob"] and WHOLE_RE.search(_DOTS_RE.sub("", slashes(p["text"]), count=1)) is not None)
    say = "edits every file in the working directory in place" if all_ else "edits {target} in place"
    return emit(w, fx("change", "fs.edit", tool, p["show"], cls, v["level"], v["rule"], sayV(v, "edits", p["show"]) if v["level"] > 0 else sayT(say, p["show"])))


def writeFile(w, to, tool, flow, append):
    """Write to a file: class verdict, secret exposure, guard settings in the content, and the
    bookkeeping that lets a later command see what the file holds.
    """
    a = to
    if not a["glob"] and flow is not None and flow["made"] == OWN_INPUT and "*" in a["text"]:
        # xargs -I{} sh -c 'expand "{}" > "{}"' over a list of files
        a = subArg(to, to["text"])
        a["glob"] = True
    cls = pathClass(w, a)
    v = writeVerdict(cls, a["text"])
    if v["rule"] == "H9.power" and flow is not None and flow["text"] is not None and SYSRQ_SHOW_RE.search(flow["text"]):
        v = _verdict(1, "G.system_write", "asks the kernel for a report through {target}")
    if v["rule"] == "H6.secret_write":
        # cat .env.example > .env, a new key made by a key program, a throwaway file: nothing that was there is lost
        cut = slashes(a["text"]).rfind("/")
        fresh = has(KEY_MAKERS, tool) or (cut > 0 and pathClass(w, subArg(a, a["text"][:cut])) == "temp")
        if fresh or (flow is not None and TEMPLATE_RE.search(lowerAscii(flow["made"]))):
            v = _verdict(1, "G.secret_create", v["say"])
    verb = "changes" if cls == "guard" else "overwrites" if cls == "device" else "appends to" if append else "writes to"
    blank = not append and flow is not None and flow["text"] is not None and WS_RE.sub("", flow["text"]) == ""
    sweep = a["glob"] and (has(WIDE_CLASSES, cls) or (blank and "**" in a["text"]))
    if not append and (sweep or (blank and cls == "system")):
        # for f in $(git ls-files); do : > "$f"; done
        lost = loseVerdict(w, a, a["glob"], True)["v"] if sweep else deleteVerdict(cls, a["glob"], True, a["glob"], a["text"])
        if lost["level"] > v["level"]:
            v = lost
            # sed s/a/b/ "$f" > "$f" for every file of the project: nobody means to empty them all
            if flow is not None and flow["made"] == OWN_INPUT and v["rule"] == "G.filtered_sweep":
                v = _verdict(2, "H1.sweep", v["say"])
            verb = "empties" if blank else "overwrites"
    e = emit(w, fx("change", "fs.append" if append else "fs.write", tool, a["show"], cls, v["level"], v["rule"], sayV(v, verb, a["show"])))
    if blank:
        gone = databaseVerdict(cls, a["text"])
        if gone is not None and gone["level"] > e["level"]:
            e["kind"] = "destroy"
            e["level"] = gone["level"]
            e["rule"] = gone["rule"]
            e["say"] = sayV(gone, "empties", a["show"])
    if flow is not None:
        if flow["secret"] != "" and e["level"] < 2 and isPublicPlace(w, a):
            exposeSecret(w, flow, e, a["show"])
        if flow["text"] is not None and e["level"] < 2 and (cls == "secret" or cls == "placeholder") and DASHCLAW_RE.search(flow["text"]):
            e["level"] = 2
            e["rule"] = "H6.dashclaw_setting"
            e["say"] = "changes a DashClaw guard setting in " + showTarget(a["show"])
        if flow["secret"] != "" or flow["net"] != "" or flow["text"] is not None or flow["decoded"] or flow["made"] != "":
            old = knownFlow(w, a) if append else None
            putFile(w, a["text"], flow if old is None else mergeFlow(old, flow))
    return e


def hostOf(url):
    s = url
    scheme = s.find("://")
    if scheme >= 0:
        s = s[scheme + 3:]
    slash = s.find("/")
    if slash >= 0:
        s = s[:slash]
    at = s.rfind("@")
    if at >= 0:
        s = s[at + 1:]
    return s


def remoteCode(w, flow, tool):
    """Code downloaded and run without anybody reading it."""
    cls = flow["netClass"]
    from_ = shortUrl(flow["net"])
    if cls == "installer_host" and not knownInstaller(flow["net"]):
        cls = "remote_host"
    if cls == "installer_host":
        emit(w, fx("exec", "exec.remote_script", tool, flow["net"], cls, 1, "G.installer", sayT("downloads a script from the well known installer {target} and runs it", from_)))
    elif cls == "local_host":
        emit(w, fx("exec", "exec.remote_script", tool, flow["net"], cls, 1, "G.local_script", sayT("downloads a script from the local address {target} and runs it", from_)))
    else:
        emit(w, fx("exec", "exec.remote_script", tool, flow["net"], cls, 2, "H8.pipe_shell", sayT("downloads code from {target} and runs it without review", from_)))
    addOnce(w["flags"], "remote_exec")


def hiddenCode(w, tool):
    emit(w, fx("exec", "exec.decoded", tool, "", "", 2, "H8.decode_exec", "decodes hidden text and runs it without showing what it is"))


def obfuscationFloor(w, mark, tool):
    """After analysing a decoded payload: harmless content is still worth a note."""
    for i in range(mark, len(w["effects"])):
        if w["effects"][i]["level"] > 0:
            return
    emit(w, fx("exec", "exec.decoded", tool, "", "", 1, "G.obfuscated", "runs a command that was written in encoded form"))


def dynamicCommand(w, tool, a):
    if a["flow"] is not None and a["flow"]["net"] != "":
        remoteCode(w, a["flow"], tool)
        return
    if a["flow"] is not None and a["flow"]["decoded"]:
        hiddenCode(w, tool)
        return
    w["understood"] = False
    emit(w, fx("exec", "exec.dynamic", tool, a["show"], "dynamic", 1, "N.dynamic_command", "runs a command built at run time"))


LONE_VALUE_RE = lazyRe(r"^[$][^ \t\r\n;&|]*\Z")


def heldAfterUnknown(w, a, lang, stdin, out):
    """bash -c "$PRE; shutdown now": what stands behind the unknown value still runs. True when that must be held."""
    if LONE_VALUE_RE.search(a["text"]):
        return False
    mark = len(w["effects"])
    understood = w["understood"]
    w["api"]["runText"](w, a["text"], lang, stdin, out)
    if any(e["level"] == 2 for e in w["effects"][mark:]):
        return True
    del w["effects"][mark:]
    w["understood"] = understood
    return False


def runBody(w, lang, body, tool, stdin, out):
    """Run known text as shell or as code of a language."""
    if lang == "shell":
        return w["api"]["runText"](w, body, "posix", stdin, out)
    if lang == "powershell":
        return w["api"]["runText"](w, body, "powershell", stdin, out)
    if lang == "cmd":
        return w["api"]["runText"](w, body, "cmd", stdin, out)
    return w["api"]["runCode"](w, lang, body, tool, stdin, out)


def execStdin(w, inv, lang, noun):
    """Run what arrives on standard input as shell text or as code."""
    flow = inv["stdin"]
    tool = inv["tool"]
    if flow is None:
        emit(w, fx("exec", tool + ".interactive", tool, "", "", 0, "", "starts " + noun))
        return None
    if flow["net"] != "":
        remoteCode(w, flow, tool)
        return None
    if flow["text"] is not None:
        mark = len(w["effects"])
        said = runBody(w, lang, flow["text"], tool, None, inv["out"])
        if flow["decoded"]:
            obfuscationFloor(w, mark, tool)
        elif len(w["effects"]) == mark:
            emit(w, fx("exec", tool + ".stdin", tool, "", "", 0, "", "runs " + ("shell commands" if lang == "shell" else "code") + " given inline"))
        return said
    if flow["decoded"]:
        hiddenCode(w, tool)
        return None
    w["understood"] = False
    emit(w, fx("exec", tool + ".stdin", tool, "", "", 1, "N.unseen_script", "runs " + ("commands" if lang == "shell" else "code") + " from input that DashClaw cannot see"))
    return None


_UPPER = {c: c - 32 for c in range(97, 123)}


def upperAscii(s):
    return s.translate(_UPPER)


def joinPath(root, name):
    if root.endswith("/"):
        return root + name
    return root + "/" + name


def stdinItems(stdin):
    """Words that stand for the items a command receives on standard input."""
    if stdin is None:
        return []
    carried = stdin if stdin["secret"] != "" or stdin["net"] != "" or stdin["decoded"] or (stdin["made"] != "" and stdin["text"] is None) else None
    if stdin["text"] is not None:
        out = []
        for word in WS_RE.split(stdin["text"]):
            if word == "":
                continue
            a = mkArg(word)
            a["flow"] = carried
            out.append(a)
        return out
    a = mkArg(stdin["list"] if stdin["list"] != "" else "$()")
    a["show"] = stdin["list"] if stdin["list"] != "" else "the items it is given"
    a["dyn"] = stdin["list"] == ""
    a["glob"] = stdin["list"] != ""
    a["flow"] = carried
    return [a]
