#!/usr/bin/env python3
"""Replay recorded Claude Code tool calls through the live PreToolUse builders.

Turns every tool call recorded in a Claude Code transcript into the guard
request body `dashclaw_pretool.py` would have built for it, minus what no rule
reads, with no network call and no state written. The server (or the offline
harness) then evaluates those bodies against a candidate policy pack, which is
how a generated pack is tried on a repository's own history before the owner is
asked to accept it.

The builders are imported, never copied: classify_tool, _enrich_tool and
_build_guard_context are the same functions the live hook runs. reduce_body()
then takes out what a verdict does not need, and its comments name every field
the live hook sends and a replay does not.

What a body still holds: the tool's name, the shell command, the path a file
tool wrote, the settings a config file write changed, the names an MCP call was
aimed at, and the checkout's path and branch. Every one of these texts goes
through dashclaw_repo_digest.scrub_text, which blanks what it recognizes as a
secret. A secret it does not recognize, a password written as an ordinary word
in a command for example, is still in the command.

Usage:
  python3 dashclaw_replay.py --project-dir <repo>            # that repo's sessions
  python3 dashclaw_replay.py --transcripts a.jsonl b.jsonl   # explicit files
  python3 dashclaw_replay.py --calls calls.jsonl             # bare tool calls
  python3 dashclaw_replay.py --scrub                         # JSON list of texts, stdin to stdout

Output: one JSON object per line on stdout:
  {"id", "session_id", "timestamp", "tool_name", "cwd", "sidechain",
   "governed": bool, "skip_reason"?: str, "body"?: {...guard request...}}
"""

import argparse
import json
import os
import re
import sys
import time

# The live hook loads .env files and freezes env-derived globals at import. A
# replay must never pick up the repository's own secrets or a live API key.
os.environ["DASHCLAW_DISABLE_DOTENV"] = "1"

_HOOKS_DIR = os.path.dirname(os.path.abspath(__file__))
if _HOOKS_DIR not in sys.path:
    sys.path.insert(0, _HOOKS_DIR)

import dashclaw_pretool as _pretool  # noqa: E402
import dashclaw_repo_digest as _digest  # noqa: E402
from dashclaw_agent_intel.call_facts import file_facts, is_sql, reduce_json, sql_form  # noqa: E402
from dashclaw_agent_intel.tool_recognizer import classify_tool  # noqa: E402

# The PreToolUse matcher `dashclaw install claude` registers. A tool the harness
# never hands to the hook was never governed, so a replay must not count it.
DEFAULT_MATCHER = r"Agent|Task|Workflow|Bash|Edit|Write|MultiEdit|Skill|mcp__.*"

_SLUG_RE = re.compile(r"[^A-Za-z0-9]")


def claude_project_dir(repo_path, home=None):
    """Directory where Claude Code stores the transcripts of sessions started in
    `repo_path`: ~/.claude/projects/<path with every non-alphanumeric as '-'>."""
    home = home or os.path.expanduser("~")
    slug = _SLUG_RE.sub("-", os.path.abspath(repo_path))
    return os.path.join(home, ".claude", "projects", slug)


def _checkout(folder):
    """(<real top folder>, <real common git dir or None>) of the checkout a
    folder lies in. The folder does not have to exist any more."""
    real = os.path.realpath(folder)
    root, _, common = _pretool._git_dirs_of(real)
    return (root, os.path.realpath(common)) if root else (real, None)


def _inside(path, folder):
    path, folder = os.path.normcase(path), os.path.normcase(folder)
    return path == folder or path.startswith(folder.rstrip("\\/") + os.sep)


def calls_in_project(calls, project):
    """Only the calls recorded in `project`'s own checkout.

    The folder a transcript lies in does not say this: `/a/b-c` and `/a/b/c`
    share one. The working directory recorded with each call does. A call with
    none, one from outside, and one from another repository nested in this one
    are left out."""
    root, common = _checkout(project)
    known = {}
    for call in calls:
        cwd = call.get("cwd") or ""
        if cwd not in known:
            known[cwd] = False
            if os.path.isabs(cwd):
                real = os.path.realpath(cwd)
                known[cwd] = _inside(real, root) and _checkout(real)[1] == common
        if known[cwd]:
            yield call


def find_transcripts(project_dir):
    """Session transcripts plus their sub-agent transcripts, oldest first."""
    found = []
    if not os.path.isdir(project_dir):
        return found
    for name in os.listdir(project_dir):
        full = os.path.join(project_dir, name)
        if name.endswith(".jsonl") and os.path.isfile(full):
            found.append(full)
        sub = os.path.join(full, "subagents")
        if os.path.isdir(sub):
            for sname in os.listdir(sub):
                if sname.endswith(".jsonl"):
                    found.append(os.path.join(sub, sname))
    found.sort(key=lambda p: (os.path.getmtime(p), p))
    return found


def _subagent_type(transcript_path):
    """agentType from the sub-agent's meta file, when the transcript is one."""
    meta = re.sub(r"\.jsonl$", ".meta.json", transcript_path)
    try:
        with open(meta, encoding="utf-8") as f:
            value = json.load(f).get("agentType")
        return str(value) if value else None
    except (OSError, ValueError, AttributeError):
        return None


def iter_transcript_tool_calls(transcript_path):
    """Yield one record per tool_use block of an assistant message."""
    agent_type = _subagent_type(transcript_path)
    try:
        handle = open(transcript_path, encoding="utf-8", errors="replace")
    except OSError:
        return
    with handle:
        for line in handle:
            line = line.strip()
            if not line or '"tool_use"' not in line:
                continue
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            if not isinstance(entry, dict) or entry.get("type") != "assistant":
                continue
            message = entry.get("message")
            content = message.get("content") if isinstance(message, dict) else None
            if not isinstance(content, list):
                continue
            for block in content:
                if not isinstance(block, dict) or block.get("type") != "tool_use":
                    continue
                tool_input = block.get("input")
                yield {
                    "id": block.get("id") or "",
                    "tool_name": block.get("name") or "",
                    "tool_input": tool_input if isinstance(tool_input, dict) else {},
                    "cwd": entry.get("cwd") or "",
                    "session_id": entry.get("sessionId") or "",
                    "timestamp": entry.get("timestamp") or "",
                    "git_branch": entry.get("gitBranch") or "",
                    "branch": entry.get("gitBranch") or None,
                    "sidechain": bool(entry.get("isSidechain")),
                    "subagent_id": entry.get("agentId") if entry.get("isSidechain") else None,
                    "subagent_type": agent_type if entry.get("isSidechain") else None,
                }


# ── what a replay leaves out ────────────────────────────────────────────────

_TRACKED = {}


def _tracked_files(root):
    """Paths git tracks in a checkout. Empty when git cannot say."""
    if root not in _TRACKED:
        try:
            listed = _digest._git(root, ["ls-files", "-z"], timeout=20.0)
            _TRACKED[root] = frozenset(_digest._split_z(listed))
        except Exception:
            _TRACKED[root] = frozenset()
    return _TRACKED[root]


def _is_tracked(path, root):
    """True for a file git tracks in this checkout. The real path counts: a
    tracked link can point at a private file elsewhere."""
    real, root = os.path.realpath(path), os.path.realpath(root)
    if not _inside(real, root) or real == root:
        return False
    return os.path.relpath(real, root).replace(os.sep, "/") in _tracked_files(root)


# The words app/lib/guard/risk.ts looks for in declared_goal. They are the only
# thing a verdict takes from the prompt of a sub-agent, so they stand in for it.
_GOAL_WORDS = re.compile(
    r"rm\s+-rf|drop\s+table|delete\s+from|\btruncate\b|\bformat(?:s|ed|ting)?\s+(?:the\s+|my\s+|a\s+)?"
    r"(?:[a-z]:(?:[\\/]|\s|$)|/dev/|disk|drive|partition|volume|file\s?system)|\bwipe\b|"
    r"\bpush(?:es|ed|ing)?\b|\bdeploy|\brelease|\bship(?:s|ped|ping)?\b|\bmigrat|"
    r"\bsecrets?\b|\bcredentials?\b|\bpasswords?\b|\btokens?\b|\bkeys?\b|\.env\b", re.IGNORECASE)


def _prose(text):
    """`[text] deploy key`: what is left of words written for people."""
    words = []
    for match in _GOAL_WORDS.finditer(text):
        word = re.sub(r"\s+", " ", match.group(0).lower()).strip()
        if word not in words:
            words.append(word)
    return " ".join(["[text]"] + words)


def _goal_without_prose(goal, tool_name, tool_input):
    """`Task: {"subagent_type": "reviewer"} [text] deploy key`"""
    named = {k: tool_input[k] for k in ("subagent_type", "skill") if isinstance(tool_input.get(k), str)}
    return "%s: %s %s" % (tool_name, json.dumps(named), _prose(goal))


# ── texts carried inside a command ──────────────────────────────────────────

_HEREDOC = re.compile(r"<<-?[ \t]*(?P<q>[\"']?)(?P<tag>[A-Za-z_]\w*)(?P=q)(?P<rest>[^\n]*)\n"
                      r"(?P<body>.*?)(?P<end>\n[ \t]*(?P=tag)(?=[\s)\"']|$)|\Z)", re.S)
_WRITES_FILE = re.compile(r"(?:^|\s)(?:cat|tee)\b[^|]*$")
_WRITTEN_FILE = re.compile(r"(?:>{1,2}|\btee(?:\s+-a)?)\s*[\"']?([^\s\"';&|<>]+)")
_MESSAGE_PROGRAM = re.compile(r"^\W*(?:\w+=\S*\s+)*(?:git|gh|glab|hub|svn|hg|jj)\s")
_MESSAGE_FLAG = re.compile(r"\s(?:-[a-z]*m|-b|-t|--(?:message|body|title|notes|subject|description|comment))(?:\s+|=)$")
_MESSAGE_INPUT = re.compile(r"\s(?:-F|--file|--body-file|--notes-file)(?:\s+|=)-\s*$")


_SUBSTITUTION = re.compile(r"\$\([^()]*\)|`[^`]*`")


def _command_parts(text):
    """(<start of the command>, <opening quote>, <closing quote>) for every
    quoted part of a shell text. Good enough for the texts looked for here."""
    start = i = 0
    size = len(text)
    while i < size:
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == "#" and (i == 0 or text[i - 1].isspace()):
            i = text.find("\n", i)
            if i < 0:
                return
            continue
        if c in "\"'":
            end = i + 1
            while end < size and text[end] != c:
                end += 2 if c == '"' and text[end] == "\\" else 1
            # A text cut at a cap has no closing quote: its part ends there.
            end = min(end, size)
            yield start, i, end
            i = end + 1
            continue
        if c in "\n;|&":
            start = i + 1
        i += 1


def command_facts(command):
    """A shell command without the texts it only carries: commit messages, the
    body of a pull request, a file written with `cat > x <<EOF`, values inside
    SQL and JSON arguments. The programs, flags, paths and names stay."""
    held = []

    def hold(text):
        held.append(text)
        return "\0%d\0" % (len(held) - 1)

    def heredoc(m):
        body = m.group("body")
        before = m.string[m.string.rfind("\n", 0, m.start()) + 1:m.start()]
        kept = body
        if re.search(r"\$\(\s*cat\s*$", before) or _MESSAGE_INPUT.search(before):
            kept = _prose(body)
        elif _WRITES_FILE.search(before) and "|" not in m.group("rest"):
            target = _WRITTEN_FILE.search(before) or _WRITTEN_FILE.search(m.group("rest"))
            kept = (file_facts(target.group(1), body) if target else "") or _prose(body)
        elif is_sql(body):
            kept = sql_form(body)
        else:
            kept = _json_facts(body) or body
        opening = m.group(0)[:m.start("body") - m.start()]
        return opening + hold(kept) + m.group("end")

    text = _HEREDOC.sub(heredoc, command.replace("\0", ""))
    out = []
    last = 0
    for start, opened, closed in _command_parts(text):
        inner = text[opened + 1:closed]
        quote = text[opened]
        flagged = _MESSAGE_FLAG.search(text[max(start, opened - 40):opened])
        if not inner or "\0" in inner:
            continue
        # Inside double quotes a command can still run, and a rule judges it.
        runs = _SUBSTITUTION.findall(inner) if quote == '"' else []
        rest = _SUBSTITUTION.sub(" ", inner) if runs else inner
        if not rest.strip() or (quote == '"' and ("$(" in rest or "`" in rest)):
            continue
        if flagged and _MESSAGE_PROGRAM.match(text[start:min(opened, start + 400)]):
            kept = " ".join([_prose(rest)] + runs)
        elif runs:
            continue
        else:
            plain = inner.replace('\\"', '"') if quote == '"' else inner
            kept = sql_form(plain) if is_sql(plain) else _json_facts(plain)
            if not kept:
                continue
            kept = kept.replace('"', '\\"') if quote == '"' else kept.replace("'", "")
        out.append(text[last:opened + 1] + kept)
        last = closed
    text = "".join(out) + text[last:]
    return re.sub("\0(\\d+)\0", lambda m: held[int(m.group(1))], text)


def _json_facts(text):
    if text.lstrip()[:1] not in ("{", "["):
        return ""
    try:
        value = json.loads(text)
    except ValueError:
        return ""
    return reduce_json(value) if isinstance(value, (dict, list)) and value else ""


_SUPABASE_REF = re.compile(r"\"project_(?:id|ref)\": \"([a-z]{20})\"")


def _scrubber(workspace, tool_name=""):
    """scrub_text for one body. The checkout and home folders are held out of
    the text meanwhile: a generated folder name in them would be blanked, and
    no path in the call could be placed any more. They are sent anyway, as
    intel.workspace."""
    held = []
    # The project ids the repository's own files establish: the pack names
    # production by them, and a replay has to judge the same target.
    established = _digest.repository_ids(workspace["root"]) if (workspace or {}).get("root") else frozenset()
    for name, stand_in in (("root", "/CHECKOUT"), ("cwd", "/FOLDER"), ("home", "/HOMEDIR")):
        folder = (workspace or {}).get(name) or ""
        if len(folder) > 1 and folder not in [f for f, _ in held]:
            held.append((folder, stand_in))
    held.sort(key=lambda pair: -len(pair[0]))
    done = {}

    def scrub(text):
        if text not in done:
            out = text
            swapped = []
            for folder, stand_in in held:
                if folder in out and stand_in not in out:
                    out = out.replace(folder, stand_in)
                    swapped.append((folder, stand_in))
            # A generated project id stands where only a public name stands
            # (`--project-ref <id>`); the pack carries it, so it is kept here.
            known = established.union(_digest.public_ids(out))
            if "supabase" in tool_name.lower():
                known = known.union(_SUPABASE_REF.findall(out))
            out = _digest.scrub_text(out, known=known)
            for folder, stand_in in reversed(swapped):
                out = out.replace(stand_in, folder)
            done[text] = out
        return done[text]

    return scrub


def _scrub_strings(value, scrub):
    if isinstance(value, str):
        return scrub(value) if value else value
    if isinstance(value, dict):
        return {k: _scrub_strings(v, scrub) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub_strings(v, scrub) for v in value]
    return value


def reduce_body(body, tool_name, tool_input):
    """The body of one recorded call without what no rule reads.

    The live hook sends more for a call that is about to run:
      content                     the whole text of a write, for the secret
                                  scan. A replay sends none.
      act.file.content_excerpt    the first 4,096 units of that text. A replay
                                  sends the settings the write changes in a
                                  config file, in the same field, and nothing
                                  for any other file.
      act.file.bytes              left out.
      act.script                  the text of any local script a command runs. A
                                  replay sends it for a script git tracks in
                                  this checkout, and drops the field otherwise.
      act.command, declared_goal  the command as typed. In a replay, texts it
                                  only carries (command_facts) are reduced.
      declared_goal               the full input of a sub-agent, workflow or
                                  skill. A replay sends its type and the words
                                  the risk score looks for.
    Everything left is scrubbed with the digest's scrub_text, which is stricter
    than the live hook's own patterns."""
    workspace = (body.get("intel") or {}).get("workspace") or {}
    root = workspace.get("root") or ""
    body = dict(body)
    body.pop("content", None)
    act = body.get("act")
    if isinstance(act, dict) and act.get("kind") == "file":
        path = act["file"]["path"]
        full = path if os.path.isabs(path) else os.path.join(workspace.get("cwd") or root, path)
        kept = {"path": path}
        if root and _inside(os.path.normpath(full), root):
            facts = file_facts(path, act["file"].get("content_excerpt") or "")
            if facts:
                kept["content_excerpt"] = facts
        body["act"] = {"kind": "file", "file": kept}
    elif isinstance(act, dict):
        kept = {"kind": act.get("kind"), "command": command_facts(act.get("command") or "")}
        if "script" in act and root and _is_tracked(act["script"]["path"], root):
            kept["script"] = act["script"]
        body["act"] = kept
        # Reduced from its own text, not copied from the act: the live goal is
        # cut at 2,000 units, and words past the cut do not count there.
        tool, colon, command = (body.get("declared_goal") or "").partition(": ")
        body["declared_goal"] = tool + colon + command_facts(command)
    elif act is None and not tool_name.startswith("mcp__"):
        body["declared_goal"] = _goal_without_prose(body.get("declared_goal") or "", tool_name, tool_input)

    scrub = _scrubber(workspace, tool_name)
    out = {}
    for key, value in body.items():
        if key == "intel":
            out[key] = {k: v if k == "workspace" else _scrub_strings(v, scrub) for k, v in value.items()}
        elif key == "tool":
            out[key] = value
        else:
            out[key] = _scrub_strings(value, scrub)
    return _fit(out)


def _fit(body):
    """A blanked value can be longer than what it replaced; the server refuses
    a text over its cap."""
    clip = _pretool._clip_units
    if isinstance(body.get("declared_goal"), str):
        body["declared_goal"] = clip(body["declared_goal"], 2000)
    act = body.get("act") or {}
    if isinstance(act.get("command"), str):
        act["command"] = clip(act["command"], _pretool._ACT_COMMAND_CAP)
    if isinstance((act.get("script") or {}).get("content_excerpt"), str):
        act["script"]["content_excerpt"] = clip(act["script"]["content_excerpt"], _pretool._ACT_SCRIPT_EXCERPT_CAP)
    if isinstance((act.get("file") or {}).get("content_excerpt"), str):
        act["file"]["content_excerpt"] = clip(act["file"]["content_excerpt"], _pretool._ACT_FILE_EXCERPT_CAP)
    return body


def build_guard_body(call, matcher=DEFAULT_MATCHER, workspace=None):
    """(governed, body, skip_reason) for one recorded tool call.

    `workspace` overrides the recorded cwd as the workspace root, for fixtures
    replayed from a different checkout than the one they were recorded in."""
    tool_name = call.get("tool_name") or ""
    tool_input = call.get("tool_input") or {}
    if not re.fullmatch(matcher, tool_name):
        return False, None, "not_in_matcher"
    tool_info = classify_tool(tool_name, tool_input)
    if not tool_info.get("governed"):
        return False, None, "ungoverned_category"

    cwd = workspace or call.get("cwd") or ""
    # Module globals the live hook sets once per process. No session id: the
    # written-paths ledger and containment state belong to the live session,
    # and a replay must read neither.
    _pretool.WORKSPACE = cwd or os.getcwd()
    _pretool._HOOK_CWD = cwd
    _pretool._SESSION_ID = ""
    # The branch recorded with the call, not whatever the checkout is on now.
    _pretool._WORKSPACE_BRANCH_OVERRIDE = call.get("branch") or ""

    enrichment = _pretool._enrich_tool(tool_name, tool_input, tool_info)
    body = _pretool._build_guard_context(tool_name, tool_info, enrichment, tool_input)
    body = reduce_body(body, tool_name, tool_input)
    _pretool._attach_subagent_provenance(
        body,
        {"agent_id": call.get("subagent_id"), "agent_type": call.get("subagent_type")},
        tool_name,
    )
    return True, body, None


def replay_calls(calls, matcher=DEFAULT_MATCHER, workspace=None):
    for call in calls:
        record = {
            "id": call.get("id") or "",
            "session_id": call.get("session_id") or "",
            "timestamp": call.get("timestamp") or "",
            "tool_name": call.get("tool_name") or "",
            "cwd": call.get("cwd") or "",
            "sidechain": bool(call.get("sidechain")),
        }
        try:
            governed, body, reason = build_guard_body(call, matcher=matcher, workspace=workspace)
        except Exception as exc:  # one malformed call must not end the replay
            governed, body, reason = False, None, "builder_error: %s" % type(exc).__name__
        record["governed"] = governed
        if body is not None:
            record["body"] = body
        if reason:
            record["skip_reason"] = reason
        yield record


def _iter_call_file(path):
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                call = json.loads(line)
            except ValueError:
                continue
            if isinstance(call, dict):
                yield call


def _parse_ts(value):
    try:
        return time.mktime(time.strptime(str(value)[:19], "%Y-%m-%dT%H:%M:%S"))
    except (ValueError, TypeError):
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--project-dir", help="repository whose Claude Code sessions to replay")
    parser.add_argument("--transcripts", nargs="*", default=[], help="transcript .jsonl files")
    parser.add_argument("--calls", help="JSONL of bare tool calls ({id, tool_name, tool_input, cwd})")
    parser.add_argument("--workspace", help="treat this directory as the workspace root")
    parser.add_argument("--since-days", type=float, default=None, help="only calls newer than N days")
    parser.add_argument("--matcher", default=DEFAULT_MATCHER)
    parser.add_argument("--scrub", action="store_true",
                        help="read a JSON list of texts on stdin, write it back with secrets blanked")
    args = parser.parse_args(argv)
    if args.scrub:
        texts = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        json.dump([_digest.scrub_text(str(t)) for t in texts], sys.stdout)
        return 0

    def calls():
        if args.calls:
            for call in _iter_call_file(args.calls):
                yield call
        paths = list(args.transcripts)
        if args.project_dir:
            paths.extend(find_transcripts(claude_project_dir(args.project_dir)))
        cutoff = time.time() - args.since_days * 86400 if args.since_days else None
        for path in paths:
            for call in iter_transcript_tool_calls(path):
                if cutoff is not None:
                    ts = _parse_ts(call.get("timestamp"))
                    if ts is not None and ts < cutoff:
                        continue
                yield call

    found = calls_in_project(calls(), args.project_dir) if args.project_dir else calls()
    out = sys.stdout
    for record in replay_calls(found, matcher=args.matcher, workspace=args.workspace):
        out.write(json.dumps(record, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
