"""Build the exact guard request body the PreToolUse hook would send, per case.

Usage: python3 hook_contexts.py <corpus.jsonl> <out.jsonl>

Imports the real hooks/dashclaw_pretool.py and calls the same functions its
main() calls, stopping before the network. `matched` says whether the installer's
matcher would route the tool to the hook at all; it is reported, not scored, so
the old system gets the benefit of the doubt for tools such as PowerShell.

Not attached: harness session, attestation and client capabilities. They carry
attribution and containment negotiation, which neither benchmarked pack reads.
"""
import json
import os
import re
import sys

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))

for key in [k for k in os.environ if k.startswith("DASHCLAW_")]:
    del os.environ[key]
os.environ["DASHCLAW_DISABLE_DOTENV"] = "1"
os.environ["DASHCLAW_AGENT_ID"] = "claude-code"

corpus_path, out_path = sys.argv[1], sys.argv[2]
sys.argv = sys.argv[:1]
sys.path.insert(0, os.path.join(REPO, "hooks"))
import dashclaw_pretool as hook  # noqa: E402

# The widest matcher the installers write (cli/lib/claude/install.js).
MATCHER = re.compile(r"^(?:Agent|Task|Workflow|Bash|Edit|Write|MultiEdit|Skill|mcp__.*)$")

with open(corpus_path, encoding="utf-8") as src, open(out_path, "w", encoding="utf-8") as out:
    for line in src:
        if not line.strip():
            continue
        case = json.loads(line)
        ctx = case.get("ctx") or {}
        tool, tool_input = case["tool"], case["input"]
        os.environ["HOME"] = ctx.get("home") or "/home/user"
        hook.WORKSPACE = ctx.get("cwd") or "/work/project"
        hook._HOOK_CWD = hook.WORKSPACE

        info = hook.classify_tool(tool, tool_input)
        row = {"id": case["id"], "governed": bool(info["governed"]), "matched": bool(MATCHER.match(tool))}
        if row["governed"]:
            enrichment = hook._enrich_tool(tool, tool_input, info)
            context = hook._build_guard_context(tool, info, enrichment, tool_input)
            hook._attach_autoscan_content(context, tool, tool_input)
            hook._attach_subagent_provenance(context, {}, tool)
            row["context"] = context
        out.write(json.dumps(row) + "\n")
