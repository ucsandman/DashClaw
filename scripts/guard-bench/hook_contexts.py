"""Build the exact guard request body the PreToolUse hook would send, per case.

Usage: python3 hook_contexts.py <corpus.jsonl> <out.jsonl>

Imports the real hooks/dashclaw_pretool.py and calls the same functions its
main() calls, stopping before the network. `governed` is false for a call the
hook clears on its own, without asking the server. `matched` is always true: the
installers write a matcher that covers every tool.

Not attached: harness session, attestation and client capabilities. They carry
attribution and containment negotiation, which neither benchmarked pack reads.
"""
import json
import os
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
        engine_ctx = hook._engine_ctx(tool, tool_input)
        report = hook.read_call(tool, tool_input, engine_ctx)
        held = report is not None and report["verdict"] == "hold"
        row = {"id": case["id"], "governed": bool(info["governed"]) or held, "matched": True}
        if row["governed"]:
            enrichment = hook._enrich_tool(tool, tool_input, info, report)
            context = hook._build_guard_context(tool, info, enrichment, tool_input)
            context["tool_call"], _ = hook.wire_call(tool, tool_input, engine_ctx, hook._scrub_act_text)
            hook._attach_autoscan_content(context, tool, tool_input)
            hook._attach_subagent_provenance(context, {}, tool)
            row["context"] = context
        out.write(json.dumps(row) + "\n")
