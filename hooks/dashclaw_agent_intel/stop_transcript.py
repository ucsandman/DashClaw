"""Pure transcript logic for the Stop hook (dashclaw_stop.py).

Everything here is side-effect-free (the only I/O is load_entries reading the
transcript file): parsing Claude Code transcript JSONL, locating the current
turn, summing token usage, collecting tool_use blocks, extracting stated
assumptions, and the token-distribution / PATCH-body math. Extracted verbatim
from dashclaw_stop.py in the health pass so the logic is unit-testable; the
hook re-imports these under its original underscore names.
"""

import json
import os
import re


def parse_entry_line(line):
    """Parse one transcript line into a dict, or None to skip it."""
    line = line.strip()
    if not line:
        return None
    try:
        return json.loads(line)
    except Exception:
        return None


def load_entries(transcript_path):
    if not transcript_path or not os.path.exists(transcript_path):
        return []
    out = []
    try:
        with open(transcript_path, encoding="utf-8") as f:
            for line in f:
                entry = parse_entry_line(line)
                if entry is not None:
                    out.append(entry)
    except Exception:
        return []
    return out


def index_after_last_user_prompt(entries):
    """Return the index of the first entry after the most recent real user
    prompt — i.e. the start of the current assistant turn.

    A "real" user prompt is a user entry whose content is a string, or whose
    content list has no tool_result blocks. Tool results are modeled as user
    messages but are not prompts."""
    for i in range(len(entries) - 1, -1, -1):
        e = entries[i]
        if e.get("type") != "user":
            continue
        msg = e.get("message") or {}
        content = msg.get("content")
        if isinstance(content, str):
            return i + 1
        if isinstance(content, list):
            has_tool_result = any(
                isinstance(c, dict) and c.get("type") == "tool_result"
                for c in content
            )
            if not has_tool_result:
                return i + 1
    return 0


def resolve_turn_start(entries, last_uuid):
    """Index of the first entry to attribute to this turn.

    Starts just after `last_uuid` if found; otherwise falls back to the first
    entry after the most recent real user prompt."""
    if last_uuid:
        for i, e in enumerate(entries):
            if e.get("uuid") == last_uuid:
                return i + 1
    return index_after_last_user_prompt(entries)


def usage_input_tokens(usage):
    """Effective input-token count used for cost from one usage block:
      - regular input tokens        full price
      - cache_creation_input_tokens full price (~1.25x is close to 1x for 5m cache)
      - cache_read_input_tokens     10% price — apply the discount here so
                                    downstream cost derivation matches real billing"""
    total = int(usage.get("input_tokens") or 0)
    total += int(usage.get("cache_creation_input_tokens") or 0)
    cache_read = int(usage.get("cache_read_input_tokens") or 0)
    # Half-away-from-zero to match JS Math.round() in packages/openclaw-plugin/src/index.ts
    # so the same transcript produces the same token totals across both paths.
    # Python's built-in round() uses banker's rounding, which diverges on .5 boundaries.
    total += int(cache_read * 0.1 + 0.5)
    return total


def entry_uuid(entry):
    return entry.get("uuid") or ""


def assistant_entry_usage(entry):
    """Return (tokens_in, tokens_out, model) for an assistant entry."""
    if entry.get("type") != "assistant":
        return 0, 0, ""
    msg = entry.get("message") or {}
    usage = msg.get("usage") or {}
    return (
        usage_input_tokens(usage),
        int(usage.get("output_tokens") or 0),
        msg.get("model") or "",
    )


def collect_turn_usage(entries, last_uuid):
    """Sum token usage and pick a model from assistant entries since last_uuid.

    Returns (tokens_in, tokens_out, model, new_cursor_uuid).
    If last_uuid is missing or not found, starts from the last user prompt."""
    start = resolve_turn_start(entries, last_uuid)

    tokens_in = 0
    tokens_out = 0
    model = ""
    new_cursor = last_uuid
    for e in entries[start:]:
        new_cursor = entry_uuid(e) or new_cursor
        in_delta, out_delta, entry_model = assistant_entry_usage(e)
        tokens_in += in_delta
        tokens_out += out_delta
        model = model or entry_model

    return tokens_in, tokens_out, model, new_cursor


# ---------------------------------------------------------------------------
# Governed tool_use collection (coverage truth)
# ---------------------------------------------------------------------------

# The governed matcher mirrors the PreToolUse harness matcher in
# hooks/settings.json ("Agent|Task|Workflow|Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Skill|
# mcp__.*") exactly, including how MCP tool names appear in the transcript
# (mcp__<server>__<method>).
GOVERNED_TOOL_RE = re.compile(r"^(?:Agent|Task|Workflow|Bash|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Skill|mcp__.*)$")


def is_governed_tool_name(name):
    return bool(name) and bool(GOVERNED_TOOL_RE.match(name))


def collect_turn_tool_uses(entries, start):
    """(tool_use_id, tool_name) pairs from tool_use blocks in entries[start:].

    Walks assistant message content one block at a time — same slice, same
    block shape the coverage counter relies on."""
    out = []
    for e in entries[start:]:
        msg = e.get("message") if isinstance(e, dict) else None
        if not isinstance(msg, dict):
            continue
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        for block in content:
            if not isinstance(block, dict) or block.get("type") != "tool_use":
                continue
            tool_use_id = block.get("id")
            name = block.get("name")
            if tool_use_id and name:
                out.append((tool_use_id, name))
    return out


# ---------------------------------------------------------------------------
# Assumption extraction
# ---------------------------------------------------------------------------

ASSUMPTIONS_PER_TURN_CAP = 5
_ASSUMPTIONS_HEADER_RE = re.compile(r"^\s*ASSUMPTIONS I'M MAKING:\s*$", re.MULTILINE)
_ASSUMPTION_ITEM_RE = re.compile(r"^\s*\d+\.\s+(.+?)\s*$")


def turn_assistant_text(entries, start):
    """Concatenated text blocks from the turn's assistant entries."""
    parts = []
    for e in entries[start:]:
        if e.get("type") != "assistant":
            continue
        content = (e.get("message") or {}).get("content")
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for c in content:
                if isinstance(c, dict) and c.get("type") == "text" and c.get("text"):
                    parts.append(c["text"])
    return "\n".join(parts)


def extract_assumptions(text):
    """Numbered items from "ASSUMPTIONS I'M MAKING:" blocks, in order.

    Items run until the first non-item line (e.g. the "→ Correct me now"
    tail). Leading blank lines after the header are tolerated; blanks after
    the first item end the block. Deduplicated, capped per turn."""
    out = []
    if not text:
        return out
    for m in _ASSUMPTIONS_HEADER_RE.finditer(text):
        seen_item = False
        for line in text[m.end():].splitlines():
            if not line.strip():
                if seen_item:
                    break
                continue
            item = _ASSUMPTION_ITEM_RE.match(line)
            if not item:
                break
            seen_item = True
            val = item.group(1).strip()
            if val and val not in out:
                out.append(val)
            if len(out) >= ASSUMPTIONS_PER_TURN_CAP:
                return out
    return out


# ---------------------------------------------------------------------------
# Deviation extraction (DEVIATIONS FROM PLAN blocks)
# ---------------------------------------------------------------------------

DEVIATIONS_PER_TURN_CAP = 5
_DEVIATIONS_HEADER_RE = re.compile(r"^\s*DEVIATIONS FROM PLAN:\s*$", re.MULTILINE)
_DEVIATION_ITEM_RE = re.compile(r"^\s*(?:[-*]|\d+\.)\s+(.+?)\s*$")
# The held-plan placeholder ("- none", "- None. The plan held.") records
# nothing; tolerate leading quote/bracket/emphasis characters before the word.
_DEVIATION_NONE_RE = re.compile(r'^[\[\("\'`*_]*none\b', re.IGNORECASE)


def extract_deviations(text):
    """Bulleted or numbered items from "DEVIATIONS FROM PLAN:" blocks, in order.

    Same block-walk rules as extract_assumptions (leading blanks after the
    header are tolerated, blanks after the first item end the block), plus a
    "none" filter so a held plan records nothing. Deduplicated, capped per
    turn."""
    out = []
    if not text:
        return out
    for m in _DEVIATIONS_HEADER_RE.finditer(text):
        seen_item = False
        for line in text[m.end():].splitlines():
            if not line.strip():
                if seen_item:
                    break
                continue
            item = _DEVIATION_ITEM_RE.match(line)
            if not item:
                break
            seen_item = True
            val = item.group(1).strip()
            if val and not _DEVIATION_NONE_RE.match(val) and val not in out:
                out.append(val)
            if len(out) >= DEVIATIONS_PER_TURN_CAP:
                return out
    return out


# ---------------------------------------------------------------------------
# Distribution + PATCH-body math
# ---------------------------------------------------------------------------

def distribute(total, n):
    """Split `total` into `n` non-negative integers that sum to `total`.

    Early buckets get one extra when the split isn't even. n must be > 0."""
    base = total // n
    remainder = total - base * n
    return [base + (1 if i < remainder else 0) for i in range(n)]


_EXIT_CODE_RE = re.compile(r"\s*Exit code (\d+)[ \t]*(?:\r?\n|$)")


def reported_exit_code(text):
    """The exit code in Claude Code's own first line for a failed shell command
    ("Exit code 3"), or None. A command that was started but never ran to an
    exit, or that did not start, has no such line."""
    m = _EXIT_CODE_RE.match(text or "")
    return int(m.group(1)) if m else None


def _block_text(content):
    """Text of a tool_result's content, which is a string or a list of blocks."""
    if isinstance(content, list):
        return "\n".join(
            b["text"] for b in content if isinstance(b, dict) and isinstance(b.get("text"), str)
        )
    return content if isinstance(content, str) else ""


def _result_outcome(block):
    """(status, summary) that one tool_result block proves. status is None when
    it proves neither: Claude Code answers a call that the user interrupted or
    declined with an error text that says nothing about how the command ended."""
    if not block.get("is_error"):
        return "completed", None
    text = _block_text(block.get("content"))
    if "[Request interrupted by user" in text:
        return None, None
    if reported_exit_code(text) is not None or text.lstrip().startswith("<tool_use_error>"):
        return "failed", text
    return None, None


def collect_tool_outcomes(entries, tool_use_ids):
    """Map tool_use_id -> (status, summary) for the calls in *tool_use_ids*
    whose tool_result is in the transcript. Reads every entry, not only this
    turn's: an interrupted turn has no Stop event, so its calls are closed by
    the Stop of a later turn."""
    wanted = set(tool_use_ids)
    found = {}
    for entry in entries if wanted else ():
        content = (entry.get("message") or {}).get("content") if entry.get("type") == "user" else None
        for block in content if isinstance(content, list) else ():
            if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("tool_use_id") in wanted:
                detail = entry.get("toolUseResult")
                background = isinstance(detail, dict) and detail.get("backgroundTaskId")
                found[block["tool_use_id"]] = (None, None) if background else _result_outcome(block)
    return found


def patch_body_for(in_part, out_part, model, has_tokens, ts_end, outcome=None):
    """Build the conditional-close PATCH body for one action_id.

    *outcome* is the (status, summary) pair from collect_tool_outcomes. Without
    one the close is marked `unconfirmed`, which the server stores as an unknown
    outcome. `status` stays "completed" on the wire because a server from before
    that flag ignores it and accepts no other word for this."""
    status, summary = outcome or (None, None)
    body = {
        "close_if_running": True,
        "status": status or "completed",
        "output_summary": summary or "Auto-closed by Stop hook",
        "timestamp_end": ts_end,
    }
    if not status:
        body["unconfirmed"] = True
        body["output_summary"] = "Auto-closed by Stop hook. How this call ended was not reported."
    if has_tokens:
        body["tokens_in"] = in_part
        body["tokens_out"] = out_part
        if model:
            body["model"] = model
    return body


def datetime_now_iso():
    """ISO-8601 UTC timestamp with trailing Z — matches posttool convention."""
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
