#!/usr/bin/env python3
"""Replay recorded Claude Code tool calls through the live PreToolUse builders.

Turns every tool call recorded in a Claude Code transcript into the exact guard
request body `dashclaw_pretool.py` would have sent for it, with no network call
and no state written. The server (or the offline harness) then evaluates those
bodies against a candidate policy pack, which is how a generated pack is proven
on a repository's own history before the owner is asked to accept it.

The builders are imported, never copied: classify_tool, _enrich_tool and
_build_guard_context are the same functions the live hook runs, so a replayed
verdict cannot drift from a live one.

Usage:
  python3 dashclaw_replay.py --project-dir <repo>            # that repo's sessions
  python3 dashclaw_replay.py --transcripts a.jsonl b.jsonl   # explicit files
  python3 dashclaw_replay.py --calls calls.jsonl             # bare tool calls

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
    _pretool._attach_autoscan_content(body, tool_name, tool_input)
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
            governed, body, reason = False, None, "builder_error: %s" % exc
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
    args = parser.parse_args(argv)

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

    out = sys.stdout
    for record in replay_calls(calls(), matcher=args.matcher, workspace=args.workspace):
        out.write(json.dumps(record, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
