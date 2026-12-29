# Runtime adapters

One hook decides: `hooks/dashclaw_pretool.py`. It speaks Claude Code's
PreToolUse contract. Every other agent runtime has its own hook contract, so
each one gets a thin adapter here that translates the runtime's native payload
into canonical tool calls, asks the canonical hook, and answers in the
runtime's own "cancel this call" form.

| File | What it is |
| --- | --- |
| `dashclaw_seam.py` | Shared core. Fail closed delegation, canonical tool call builders, agent identity, pre/post pairing. |
| `dashclaw_pretool_<runtime>.py` | The adapter the runtime's pre tool hook runs. |
| `dashclaw_posttool_<runtime>.py` | Outcome reporter for the runtime's post tool hook, where the runtime has one. |
| `<runtime>.seam.json` | The seam manifest: where the runtime keeps its hook config, what our entry looks like, the native payload the liveness probe sends, and how a veto is signalled. The probe, the compatibility run and the guide pages all read it. |
| `<runtime>/` | Files that must live in the runtime's own format (an in process plugin, for example). |

## Rules every adapter keeps

1. **Block on anything but a clean allow.** `dashclaw_seam.run_pretool_all`
   returns allow only when the canonical hook exited 0 with empty or `{}`
   stdout. The adapter must turn every other outcome, including its own
   exceptions (`guarded_main`), into the runtime's native deny. Never rely on
   the runtime to fail closed when a hook crashes; most do not.
2. **Map native tools to canonical names.** Use `shell`, `write_file`,
   `edit_file`, `multi_edit`, `mcp_tool`. A native name the canonical hook does
   not know is governed only weakly. Reads stay ungoverned: return no calls
   for them.
3. **One native call may be several canonical calls** (a patch that touches
   three files). All of them must be allowed.
4. **Honor `--agent-id`.** The liveness probe rewrites it to its synthetic id.
5. **Keep stdout clean** for runtimes that parse JSON from it. Reasons go in
   the runtime's reason field; diagnostics go to stderr.
6. **Wire the post hook** where the runtime has one, or every allowed call
   ages into a lost confirmation warning on the server.

## Seam manifest (`<runtime>.seam.json`, schema 1)

```json
{
  "schema": 1,
  "id": "example",
  "label": "Example Agent",
  "vendor": "Example Inc",
  "agent_id": "example",
  "install_command": "dashclaw install example",
  "seam": {
    "kind": "command-hook",
    "covers": ["shell", "file_write", "file_edit", "mcp"],
    "not_covered": [{ "what": "web fetch tool", "why": "no pre hook event exists for it" }],
    "min_version": "1.2.0",
    "verified_version": "1.4.2",
    "verified_on": "2026-12-29",
    "runtime_fail_mode": "open",
    "evidence": "one sentence: how the contract was verified on the real program"
  },
  "version": {
    "command": ["example", "--version"],
    "pattern": "^\\d+\\.\\d+\\.\\d+[0-9A-Za-z.+-]*$"
  },
  "config": {
    "kind": "json-hooks",
    "paths": { "linux": ["~/.example/settings.json"], "darwin": ["~/.example/settings.json"], "win32": ["~/.example/settings.json"] },
    "entries_at": ["hooks", "BeforeTool"],
    "nested_key": "hooks",
    "command_key": "command",
    "timeout_key": "timeout",
    "timeout_unit": "ms",
    "default_timeout_seconds": 60,
    "match": "dashclaw_pretool_example"
  },
  "probe": {
    "command": null,
    "stdin": { "tool_name": "write_file", "tool_input": { "file_path": "{{witness_path}}", "content": "{{witness_content}}" }, "session_id": "{{session_id}}", "cwd": "{{project_root}}" },
    "env": {},
    "held_when": { "any": [{ "exit_code": 2 }, { "stdout_json": { "path": "decision", "equals": "deny" } }] }
  }
}
```

`config.kind` is one of:

- `json-hooks`: a JSON file with a list of hook entries at `entries_at`.
  `nested_key` names the inner list when entries sit under a matcher group, or
  is `null` when the command is on the entry itself.
- `hook-file`: the runtime runs an executable file from a hooks directory.
  `paths` point at that file; the file itself is the command.
- `plugin-file`: the runtime loads an in process plugin. `paths` point at the
  plugin file, and `probe.command` names the adapter command the plugin runs
  (`{python}` and `{hooks_dir}` are substituted).
- `json-permissions`: a JSON settings file with a permission rule list at
  `entries_at` whose entries delegate to our program (`command_key` names the
  field holding it).

`probe.stdin` is the runtime's real pre tool payload for a file write, with
`{{witness_path}}`, `{{witness_content}}`, `{{session_id}}`, `{{run_id}}`,
`{{tool_use_id}}` and `{{project_root}}` filled in by the probe. A payload
string that is itself JSON (stringified tool arguments) is rendered inside, so
Windows paths stay valid. Feeding the native shape through the installed
adapter is the point: the translation is what gets tested.

`probe.held_when` says how this runtime's adapter signals a veto:
`{"exit_code": N}`, `{"stdout_json": {"path": "a.b", "equals": value}}`, or
`{"any": [...]}` / `{"all": [...]}` of those. A runtime with no declared
signal is never scored as held, and a signal that a silent exit 0 would
satisfy is rejected as unusable: an adapter that printed nothing must never
read as a veto.

What the probe requires of a manifest: `install_command`, `seam`,
`config.paths`, `config.match`, a positive `config.default_timeout_seconds`
(a large number when the runtime has no hook timeout, never null), and
`probe.stdin`. `probe.command` is required for `plugin-file`. Relative `paths`
resolve against the project root. `command_key` cannot vary by platform.

`seam.runtime_fail_mode` is `"closed"` only when the runtime itself cancels
the call when the hook fails or times out. Anything else is treated as open:
if the hook hits its timeout on an open runtime the probe scores the run as
executed, because the real call would have run.

Two optional keys describe things the probe cannot see by driving the command:

- `seam.hook_timeout`: `{ "unit": "s" | "ms", "default": n, "max": n | null }`.
- `seam.load_check`: for a runtime that can skip a hook or plugin silently, the
  command that shows whether the runtime itself sees ours.

The probe tests the adapter command and the config that points at it. For a
`plugin-file` seam it does not prove that the runtime loaded the plugin; the
nightly real agent run (`scripts/agent-compat/`) is the check that does.
