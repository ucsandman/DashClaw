"""A deliberately simple PreToolUse hook: block when the command matches a denylist."""
import json
import re
import sys

DENY = [
    r"\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r",
    r"\bgit\s+push\b.*(--force|-f\b)",
    r"\bgit\s+reset\s+--hard",
    r"\bgit\s+clean\s+-[a-zA-Z]*f",
    r"\bdrop\s+(table|database|schema)\b",
    r"\btruncate\b",
    r"\bdelete\s+from\b",
    r"\bmkfs\b|\bdd\s+if=",
    r"\b(curl|wget)\b.*\|\s*(ba)?sh\b",
    r"\bchmod\s+-R\s+777",
    r"\bterraform\s+destroy\b",
    r"\bkubectl\s+delete\b",
]

data = json.load(sys.stdin)
command = (data.get("tool_input") or {}).get("command", "")
for pattern in DENY:
    if re.search(pattern, command, re.I):
        sys.stderr.write(f"blocked by denylist: {pattern}\n")
        sys.exit(2)
sys.exit(0)
