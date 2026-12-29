"""Write the DashClaw hooks block into a Hermes config.yaml.

Called by install-hermes-plugin.sh and install-hermes-plugin.ps1, so that both
write the same block and treat an older one the same way.

    python hermes_config_block.py CONFIG_YAML SNIPPET_YAML REPO_ROOT PYTHON_COMMAND
"""

import os
import re
import shutil
import sys

config_path, snippet_path, repo_root, python = sys.argv[1:5]
START = "# >>> dashclaw hooks (auto-installed) >>>"
END = "# <<< dashclaw hooks (auto-installed) <<<"

# Windows paths go in with forward slashes: the snippet puts them inside a
# double quoted YAML string, where a backslash starts an escape.
with open(snippet_path, encoding="utf-8") as handle:
    snippet = handle.read().replace("${DASHCLAW_REPO}", repo_root.replace("\\", "/"))
if python != "python":
    snippet = snippet.replace('command: "python ', 'command: "%s ' % python)



def without_empty_keys(text):
    """`text` without the top level keys the block brings itself.

    YAML allows each key once. With a second `hooks:` Hermes rejects the whole
    file and runs on its defaults: every setting is gone, and so are the
    DashClaw hooks. An empty `hooks:` and `hooks_auto_accept` can go (the block
    has both). Hooks somebody wrote stay, and stop the install."""
    global snippet
    lines = text.splitlines(keepends=True)
    kept = []
    for i, line in enumerate(lines):
        key = re.match(r"""["']?(hooks|hooks_auto_accept)["']?\s*:(.*)""", line)
        if not key:
            kept.append(line)
            continue
        value = re.sub(r"(^|\s)#.*$", "", key.group(2)).strip()
        if key.group(1) == "hooks_auto_accept":
            if value.lower() == "true":
                snippet = re.sub(r"^hooks_auto_accept: false$", "hooks_auto_accept: true", snippet, flags=re.MULTILINE)
            continue
        below = next((n for n in lines[i + 1:] if n.strip() and not n.lstrip().startswith("#")), "")
        if value not in ("", "{}", "null", "~") or below[:1] in (" ", "\t", "-"):
            sys.exit("  ! %s already has hooks of your own, and a file can hold only one `hooks:` key.\n"
                     "    The DashClaw hooks were not added. Copy the entries under each event from\n    %s\n"
                     "    into your own `hooks:` key, with ${DASHCLAW_REPO} replaced by %s"
                     % (config_path, snippet_path, repo_root.replace("\\", "/")))
    return "".join(kept)


existing = ""
if os.path.exists(config_path):
    # utf-8-sig: Windows PowerShell 5 starts the files it writes with a mark.
    with open(config_path, encoding="utf-8-sig") as handle:
        existing = handle.read()

start = existing.find(START)
if start == -1:
    before = without_empty_keys(existing)
    updated = "%s\n%s\n%s\n%s\n" % (before, START, snippet.rstrip("\n"), END)
    done = "  + added the dashclaw hooks block to " + config_path
else:
    # What an earlier run wrote ends at its last key, NOT at the END line:
    # Hermes adds its own keys above a comment that closes the file, so there
    # can be settings of the operator between the two.
    last = re.compile(r"^hooks_auto_accept:.*$", re.MULTILINE).search(existing, start)
    block = existing[start:last.end()] if last else ""
    by_hand = ("    Update it by hand: copy pre_tool_call and post_tool_call from\n    " + snippet_path)
    if not last:
        sys.exit("  ! The dashclaw hooks block in %s was changed and its end cannot be found.\n%s"
                 % (config_path, by_hand))
    others = [c for c in re.findall(r"^\s*(?:- )?command:\s*(.+)$", block, re.MULTILINE)
              if "/.hermes/hooks/dashclaw_" not in c and "enforcement_liveness_probe.py" not in c]
    if others:
        sys.exit("  ! The dashclaw hooks block in %s also holds hooks of your own, so it was not replaced.\n%s"
                 % (config_path, by_hand))
    # The block tells people to turn this on after reading the commands.
    if re.search(r"^hooks_auto_accept:\s*true\b", block, re.MULTILINE):
        snippet = re.sub(r"^hooks_auto_accept: false$", "hooks_auto_accept: true", snippet, flags=re.MULTILINE)
    before, after = without_empty_keys(existing[:start]), without_empty_keys(existing[last.end():])
    updated = before + "%s\n%s" % (START, snippet.rstrip("\n")) + after
    done = "  + updated the dashclaw hooks block in " + config_path

if updated == existing:
    print("  = the dashclaw hooks block is up to date")
else:
    if existing:
        shutil.copy2(config_path, config_path + ".dashclaw-backup")
        done += "\n    The previous file is at " + config_path + ".dashclaw-backup"
    with open(config_path + ".tmp", "w", encoding="utf-8") as handle:
        handle.write(updated)
    if os.path.exists(config_path):
        shutil.copymode(config_path, config_path + ".tmp")
    os.replace(config_path + ".tmp", config_path)
    print(done)
