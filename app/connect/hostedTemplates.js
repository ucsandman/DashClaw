// Pure template functions for rendering per-stack integration snippets.
// Given a provisioning result (endpoint, apiKey, workspaceId), returns
// { language, code, note } the UI renders as a copy-paste block plus one line
// of plain advice.
//
// Every snippet must work as printed on a machine that has never seen DashClaw:
// no repo checkout, no globally installed CLI, only packages published today.

export const STACK_OPTIONS = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    description: 'One command in your terminal. Risky commands stop and wait for your approval.',
  },
  {
    id: 'mcp',
    label: 'Cursor / MCP host',
    description: 'Config for any MCP client that takes a URL and a header. The agent asks first, but nothing stops it if it does not.',
  },
  {
    id: 'openclaw',
    label: 'OpenClaw',
    description: 'Plugin install + config for the OpenClaw runtime.',
  },
  {
    id: 'langchain',
    label: 'LangChain',
    description: 'Python wrapper for the work your tools do. It waits when a person has to approve.',
  },
];

function claudeCode({ endpoint, apiKey }) {
  return `npx -y @dashclaw/cli install claude --endpoint ${endpoint} --key ${apiKey}`;
}

function mcp({ endpoint, apiKey }) {
  return `{
  "mcpServers": {
    "dashclaw": {
      "type": "http",
      "url": "${endpoint}/api/mcp",
      "headers": {
        "x-api-key": "${apiKey}"
      }
    }
  }
}`;
}

function openclaw({ endpoint, apiKey }) {
  return `# 1) Install the plugin:
openclaw plugins install npm:@dashclaw/openclaw-plugin

# 2) Add the env vars before the gateway starts (e.g. in your OpenClaw env file):
export DASHCLAW_URL="${endpoint}"
export DASHCLAW_API_KEY="${apiKey}"

# 3) Enable "dashclaw-governance" in your openclaw.json plugin entries
#    (see the package README for config options). Restart the gateway to pick it up.`;
}

function langchain({ endpoint, apiKey }) {
  return `# pip install dashclaw
import uuid
from dashclaw import DashClaw

client = DashClaw(
    base_url="${endpoint}",
    api_key="${apiKey}",
    agent_id="my-langchain-agent",
)

def push():
    print("replace this with what your tool really does")

# DashClaw checks the command first. push() runs only after you approve it.
client.run_governed(
    {"kind": "shell", "command": "git push --force origin main"},
    {
        "action_type": "deploy",
        "declared_goal": "Force push over main",
        # A new id for each call. Without it a repeat counts as the same action.
        "idempotency_key": str(uuid.uuid4()),
    },
    push,
)`;
}

const RENDERERS = {
  'claude-code': {
    language: 'bash',
    fn: claudeCode,
    note: () => 'Paste this into a terminal. It needs Node.js. Then restart Claude Code.',
  },
  mcp: {
    language: 'json',
    fn: mcp,
    note: ({ endpoint }) => `Claude Desktop does not read this config. Claim your workspace first, then open Settings, Connectors, Add custom connector in Claude and paste ${endpoint}/api/mcp.`,
  },
  openclaw: { language: 'bash', fn: openclaw },
  langchain: {
    language: 'python',
    fn: langchain,
    note: () => 'Run it as it is to see your first held action. It waits up to five minutes for your approval.',
  },
};

export function renderTemplate(stackId, { endpoint, apiKey, workspaceId }) {
  const entry = RENDERERS[stackId];
  if (!entry) throw new Error(`unknown stack: ${stackId}`);
  return {
    language: entry.language,
    code: entry.fn({ endpoint, apiKey, workspaceId }),
    note: entry.note ? entry.note({ endpoint }) : null,
  };
}
