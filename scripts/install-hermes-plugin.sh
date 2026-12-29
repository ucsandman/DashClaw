#!/usr/bin/env bash
#
# Install the DashClaw plugin into a local Hermes Agent installation.
#
# Usage:
#   ./scripts/install-hermes-plugin.sh
#   ./scripts/install-hermes-plugin.sh --endpoint <url> --key <oc_live_...>
#   ./scripts/install-hermes-plugin.sh --force        # overwrite existing
#   ./scripts/install-hermes-plugin.sh --copy         # copy instead of symlink
#
# Mirrors install-hermes-plugin.ps1 for macOS / Linux. Idempotent: re-runs
# detect the existing files and keep them unless --force is passed.
# Needs Python 3.9+ and a DashClaw URL and key (flags, or DASHCLAW_BASE_URL and
# DASHCLAW_API_KEY).

set -euo pipefail

FORCE=0
MODE="symlink"
ENDPOINT=""
KEY=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force) FORCE=1; shift ;;
    --copy)  MODE="copy"; shift ;;
    --endpoint) ENDPOINT="${2:-}"; shift 2 ;;
    --key)      KEY="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '2,18p' "$0"
      exit 0
      ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
PLUGIN_SRC="$REPO_ROOT/plugins/dashclaw/.hermes-plugin"
SKILLS_SRC="$REPO_ROOT/plugins/dashclaw/skills"

if [[ ! -d "$PLUGIN_SRC" ]]; then
  echo "Plugin source not found at $PLUGIN_SRC. Run this from inside the DashClaw checkout." >&2
  exit 1
fi

PYTHON=""
for candidate in python3 python; do
  if "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)' >/dev/null 2>&1; then
    PYTHON="$candidate"
    break
  fi
done
if [[ -z "$PYTHON" ]]; then
  echo "Error: Python 3.9 or newer was not found (tried python3 and python). The DashClaw hooks are" >&2
  echo "Python scripts, so nothing was installed. Install Python 3 and run this again." >&2
  exit 1
fi

CONFIG_ARGS=(--repo "$REPO_ROOT" --hermes-home "$HERMES_HOME" --python "$PYTHON"
             --endpoint "$ENDPOINT")
# Through the environment, so the key does not show in the process list.
if [[ -n "$KEY" ]]; then export DASHCLAW_API_KEY="$KEY"; fi
# Fail before writing anything when the hooks could not govern.
"$PYTHON" "$REPO_ROOT/scripts/hermes_install_config.py" check "${CONFIG_ARGS[@]}"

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
# A copy cannot find its way back to the hooks and skills in this checkout.
if [[ ! -L "$HERMES_HOME/plugins/dashclaw" ]]; then
  printf '%s\n' "$REPO_ROOT" > "$HERMES_HOME/plugins/dashclaw/repo-root.txt"
fi

echo
echo "Step 2: place skills (auto-discovery path)"
place_item "$SKILLS_SRC" "$HERMES_HOME/skills/dashclaw"

echo
echo "Step 3: credentials, hooks and hook consent"
"$PYTHON" "$REPO_ROOT/scripts/hermes_install_config.py" configure "${CONFIG_ARGS[@]}"

if ! command -v hermes >/dev/null 2>&1; then
  echo "  ! hermes is not on PATH yet. It reads the files above once installed."
fi

cat <<EOF

Next steps:
  hermes plugins enable dashclaw
  hermes hooks list    # every dashclaw hook should read as allowed
  hermes               # starts a session; the dashclaw hooks are active
EOF
