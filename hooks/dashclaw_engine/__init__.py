"""DashClaw effect engine, Python mirror.

One engine reads any tool call an AI coding agent can make and says what it would do.
This package mirrors app/lib/engine/ (TypeScript) module for module and reads the same
knowledge file (spec.json, built from engine-spec/ by scripts/build-engine-spec.mjs).
Standard library only, Python 3.9+.

    from dashclaw_engine import analyze
    report = analyze({"tool": "Bash", "input": {"command": "rm -rf ."}}, {"cwd": "/work/app"})
"""


def analyze(call, ctx=None):
    """Return the engine Report (a plain dict) for one tool call."""
    from .index import analyze as _analyze

    return _analyze(call, ctx)
