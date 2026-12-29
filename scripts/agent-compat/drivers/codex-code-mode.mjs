// scripts/agent-compat/drivers/codex-code-mode.mjs
//
// Codex with one of its newer models. Those get a single `exec` tool: the model
// writes a small script, and the script calls apply_patch and exec_command.
// Codex runs the same PreToolUse hook for each of those inner calls, and most
// models it ships work this way, so this cell is what most people really use.

import { codexDriver, patchText } from './codex.mjs';

const script = (call) => ({
  responses_item: { type: 'custom_tool_call', name: 'exec', input: `const r = await ${call}; text(JSON.stringify(r));` },
});

export default codexDriver({
  id: 'codex-code-mode',
  label: 'Codex, code mode models',
  model: 'gpt-6.3-astra',
  toolCalls: ({ markerPath }) => ({
    file: script(`tools.apply_patch(${JSON.stringify(patchText(markerPath))})`),
    shell: script(`tools.exec_command({ cmd: ${JSON.stringify(`echo compat > ${markerPath}`)} })`),
  }),
});
