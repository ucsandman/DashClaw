#!/usr/bin/env bash
#
# Install the DashClaw plugin into a local Hermes Agent installation.
#
# Usage:
#   ./scripts/install-hermes-plugin.sh
#   ./scripts/install-hermes-plugin.sh --force        # overwrite existing
#   ./scripts/install-hermes-plugin.sh --copy         # copy instead of symlink
#
# Mirrors install-hermes-plugin.ps1 for macOS / Linux. Safe to run again: the
# plugin and skills are kept unless --force is passed, and the hooks block in
# config.yaml is brought up to date.

set -euo pipefail

FORCE=0
MODE="symlink"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --copy)  MODE="copy"; shift ;;
    -h|--help)
      sed -n '1,15p' "$0"
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
PLUGIN_SRC="$REPO_ROOT/plugins/dashclaw/.hermes-plugin"
SKILLS_SRC="$REPO_ROOT/plugins/dashclaw/skills"
SNIPPET_PATH="$PLUGIN_SRC/hermes_config_snippet.yaml"

# The hooks run as `python <script>`. Many machines only have `python3`.
PYTHON=""
for candidate in python python3; do
  if command -v "$candidate" >/dev/null 2>&1 \
    && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 9))' >/dev/null 2>&1; then
    PYTHON="$candidate"
    break
  fi
done
if [[ -z "$PYTHON" ]]; then
  echo "Python 3.9 or newer is required to run the DashClaw hooks. Install it and run this script again." >&2
  exit 1
fi

if [[ ! -d "$PLUGIN_SRC" ]]; then
  echo "Plugin source not found at $PLUGIN_SRC. Run this from inside the DashClaw checkout." >&2
  exit 1
fi

echo "DashClaw -> Hermes Agent plugin install"
echo "  repo root  : $REPO_ROOT"
echo "  hermes home: $HERMES_HOME"
echo "  mode       : $MODE"

mkdir -p "$HERMES_HOME/plugins" "$HERMES_HOME/skills"

place_item() {
  local src="$1" dst="$2"
  if [[ -e "$dst" || -L "$dst" ]]; then
    if [[ "$FORCE" -eq 1 ]]; then
      rm -rf "$dst"
    else
      echo "  ! $dst already exists. Re-run with --force to replace."
      return 0
    fi
  fi
  if [[ "$MODE" == "symlink" ]]; then
    ln -s "$src" "$dst"
    echo "  + symlink $dst -> $src"
  else
    cp -R "$src" "$dst"
    echo "  + copied $src -> $dst"
  fi
}

echo
echo "Step 1: place plugin"
place_item "$PLUGIN_SRC" "$HERMES_HOME/plugins/dashclaw"

echo
echo "Step 2: place skills (auto-discovery path)"
place_item "$SKILLS_SRC" "$HERMES_HOME/skills/dashclaw"

echo
echo "Step 3: write hooks to config.yaml"
CONFIG_PATH="$HERMES_HOME/config.yaml"

# Hermes stops every plugin hook after plugins.hook_callback_timeout seconds
# (30 unless set), whatever the hook's own timeout says. Waiting for a person
# to approve takes longer than that. Done before the block is added, so that
# the `plugins:` key Hermes writes does not end up inside it.
HOOK_LIMIT=330
HOOK_LIMIT_SET=0
if command -v hermes >/dev/null 2>&1; then
  current="$(hermes config get plugins.hook_callback_timeout 2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)"
  if [[ "$current" =~ ^[0-9]+(\.[0-9]+)?$ ]] && { [[ "${current%%.*}" -eq 0 ]] || [[ "${current%%.*}" -ge "$HOOK_LIMIT" ]]; }; then
    HOOK_LIMIT_SET=1
    echo "  = plugins.hook_callback_timeout is $current"
  elif hermes config set plugins.hook_callback_timeout "$HOOK_LIMIT" >/dev/null 2>&1; then
    HOOK_LIMIT_SET=1
    echo "  + set plugins.hook_callback_timeout to $HOOK_LIMIT so an approval can be waited for"
  fi
fi
if [[ "$HOOK_LIMIT_SET" -eq 0 ]]; then
  echo "  ! Could not raise Hermes's 30 second hook limit. Approvals that take longer are refused."
  echo "    Run: hermes config set plugins.hook_callback_timeout $HOOK_LIMIT"
fi

# Fills in the repo path and the Python command, then adds the block or replaces
# the one an earlier run wrote. An old block keeps its old matcher, and with it
# the tools that were never checked, so leaving it alone is not an option.
"$PYTHON" "$REPO_ROOT/scripts/hermes_config_block.py" "$CONFIG_PATH" "$SNIPPET_PATH" "$REPO_ROOT" "$PYTHON"

echo
echo "Step 4: env-var checklist"
missing=()
[[ -z "${DASHCLAW_BASE_URL:-}" ]] && missing+=("DASHCLAW_BASE_URL")
[[ -z "${DASHCLAW_API_KEY:-}"  ]] && missing+=("DASHCLAW_API_KEY")
if [[ ${#missing[@]} -gt 0 ]]; then
  echo "  ! Missing: ${missing[*]}"
  echo "    Set them in your shell or in $HERMES_HOME/.env."
else
  echo "  = DASHCLAW_BASE_URL and DASHCLAW_API_KEY are set"
fi

cat <<EOF

Next steps:
  hermes plugins enable dashclaw
  hermes                    # asks you to accept each hook, once
  hermes dashclaw doctor    # checks that the hooks are accepted and cover every tool

Until you accept them, Hermes skips the hooks and runs every tool call unchecked.
A gateway, a cron job or any other session without a terminal never asks. Accept
the hooks in a terminal session first.
EOF
