import { headers } from 'next/headers';
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';

import PublicNavbar from '../../components/PublicNavbar';
import PublicFooter from '../../components/PublicFooter';
import GuideClient from '../GuideClient';
import MarkdownBody from '../../components/MarkdownBody';
import { getGuideBaseUrl } from '../../lib/guideContent';
import type { Metadata } from 'next';
import { marketingPageMetadata } from '../../lib/marketingSeo';
import JsonLd from '../../components/JsonLd';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = marketingPageMetadata({
  title: 'Hermes Agent Integration Guide - DashClaw',
  description: 'Govern Hermes Agent with DashClaw: per-turn context injection, secret redaction, subagent ROI, and liveness verification.',
  path: '/guides/hermes',
});

export default async function HermesGuidePage() {
  const headerStore = await headers();
  const host = headerStore.get('host') || 'localhost:3000';
  const baseUrl = getGuideBaseUrl(host);

  const hermesConfigYamlBlock = `# >>> dashclaw hooks (auto-installed) >>>
# Run the installer again to update this block.

hooks:
  pre_tool_call:
    - matcher: "^(?!(?:read_file|read_terminal|read_window_below|search_files|session_search|skill_view|skills_list|vision_analyze|video_analyze|web_extract|web_search|tool_search|tool_describe|clarify|todo_list|kanban_list|kanban_show|kanban_attachments|show_tip|gui_tour|setup_beat|focus_pane|set_theme)$).+$"
      command: "python -E -s \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_pretool_hermes.py"
      timeout: 300
      fail_closed: true

  post_tool_call:
    - matcher: "^(?!(?:read_file|read_terminal|read_window_below|search_files|session_search|skill_view|skills_list|vision_analyze|video_analyze|web_extract|web_search|tool_search|tool_describe|clarify|todo_list|kanban_list|kanban_show|kanban_attachments|show_tip|gui_tour|setup_beat|focus_pane|set_theme)$).+$"
      command: "python \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_posttool_hermes.py"
      timeout: 30

  pre_llm_call:
    - command: "python \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_pre_llm_hermes.py"
      timeout: 5

  on_session_start:
    - command: "python \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_on_session_start_hermes.py"
      timeout: 10
    - command: "python \${DASHCLAW_REPO}/hooks/enforcement_liveness_probe.py --source session-start --runtime hermes"
      timeout: 10

  transform_tool_result:
    - command: "python \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_transform_tool_result_hermes.py"
      timeout: 5

  subagent_stop:
    - command: "python \${DASHCLAW_REPO}/.hermes/hooks/dashclaw_subagent_stop_hermes.py"
      timeout: 10

hooks_auto_accept: false
# <<< dashclaw hooks (auto-installed) <<<`;

  const guardrailsYaml = `version: 1
project: my-hermes-project
description: >
  Governance policy for Hermes Agent tool calls.
  Blocks destructive shell commands. Warns on deployment.

policies:
  - id: block_destructive_shell
    description: Block rm -rf and database drops
    applies_to:
      tools:
        - Bash
    rule:
      block: true
    when:
      command_contains:
        - "rm -rf"
        - "drop table"

  - id: warn_on_deploy
    description: Require approval for deployment commands
    applies_to:
      tools:
        - Bash
    rule:
      require: approval
    when:
      command_contains:
        - "git push"
        - "vercel deploy"`;

  const discordEnvBlock = `DISCORD_BOT_TOKEN=<token>
DISCORD_PUBLIC_KEY=<64-char-hex>
DISCORD_APPROVER_USER_ID=<numeric-user-id>
DISCORD_APPROVER_ORG_ID=<your-org-id>
# Your DashClaw user id, to answer safe requests in Discord
DISCORD_APPROVER_DASHCLAW_USER_ID=<your-user-id>
# Kill switch — leave unset or set to true to enable DMs
# DASHCLAW_ALERTS_DISCORD=false`;

  const steps = [
    {
      number: 1,
      title: 'Deploy DashClaw',
      summary: 'Get a running instance. Click the Vercel deploy button or run locally.',
      note: 'Already have an instance? Skip to Step 2.',
    },
    {
      number: 2,
      title: 'Install the Hermes plugin',
      summary:
        'One script links the plugin into ~/.hermes/, writes the DashClaw hooks block to ~/.hermes/config.yaml, raises the 30 second limit Hermes puts on every hook so an approval can be waited for, and prints an env-var checklist. Run it again after every git pull. On macOS, Linux and Windows it updates an older block in place, and that matters: older blocks never checked the tools Hermes writes files with. If config.yaml already has hooks of your own, the script stops and tells you what to add by hand.',
      codeTitle: 'Terminal',
      codeBody: `# macOS / Linux
bash scripts/install-hermes-plugin.sh

# Windows
powershell -File scripts/install-hermes-plugin.ps1

# Turn the plugin on
hermes plugins enable dashclaw`,
      note: 'The hooks do nothing until you accept them in Step 4.',
    },
    {
      number: 3,
      title: 'Set environment variables',
      summary:
        'Set these in the shell or in ~/.hermes/.env. Settings under plugins.dashclaw.env in config.yaml do not reach the hooks. DASHCLAW_GUARD_UNAVAILABLE_POLICY defaults to block (fail closed). Set it to warn for development if you want calls to run while the guard is down. DASHCLAW_APPROVAL_TIMEOUT is how many seconds a call waits for your decision before it is refused. It defaults to 30, and Hermes cannot wait longer than 240.',
      codeTitle: '~/.hermes/.env',
      codeBody: `DASHCLAW_BASE_URL=${baseUrl}
DASHCLAW_API_KEY=oc_live_...
DASHCLAW_HERMES_AGENT_ID=hermes
DASHCLAW_HOOK_MODE=enforce
DASHCLAW_GUARD_UNAVAILABLE_POLICY=block
DASHCLAW_GUARD_TIMEOUT=5
DASHCLAW_APPROVAL_TIMEOUT=240
# Set after your server advertises execution-claim protocol 1:
DASHCLAW_REQUIRE_EXECUTION_CLAIMS=1`,
    },
    {
      number: 4,
      title: 'Accept the hooks',
      summary:
        'Until you accept a hook, Hermes skips it, notes that only in its log, and runs every tool call unchecked. A session in a terminal asks you once per hook. A gateway, a cron job or any other session without a terminal never asks, so accept the hooks in a terminal first. Then run the doctor: it reports a hook that is not accepted, a matcher that misses the tools Hermes writes with, and limits that are too short.',
      codeTitle: 'In Hermes',
      codeBody: `# Asks about each hook once
hermes

# Every line under "Enforcement" has to say ok
hermes dashclaw doctor

# On a machine without a terminal, set this in ~/.hermes/config.yaml instead.
# It accepts every hook in the file, not only these.
hooks_auto_accept: true`,
      note: 'One-time per hook. The acceptance is keyed on the command string, so re-running install with the same DASHCLAW_REPO path keeps the hooks accepted.',
    },
    {
      number: 5,
      title: 'Verify the managed block',
      summary:
        'Skim the managed block the install script wrote to ~/.hermes/config.yaml. Your other settings are kept. The previous version of the file is saved next to it as config.yaml.dashclaw-backup.',
      codeTitle: '~/.hermes/config.yaml',
      codeBody: hermesConfigYamlBlock,
    },
    {
      number: 6,
      title: 'Connect Discord (2 minutes)',
      summary:
        'A Discord bot tells you on your phone when a tool call is waiting. The message is a short summary with a link to the full review in DashClaw. A linked DashClaw admin can approve or deny safe, read only requests in the message itself, and an admin can let Discord answer any request on the Integrations page. Same setup as the Claude Code and Codex paths.',
      codeTitle: '.env.local (or Vercel env vars)',
      codeBody: discordEnvBlock,
      note: 'Step-by-step Discord Developer Portal walkthrough is printed below.',
    },
    {
      number: 7,
      title: 'Run Hermes and trigger a tool call',
      summary:
        'Ask Hermes to write a file or run a command. The pre_tool_call hook evaluates current policy, records one action, waits when approval is required, then claims the exact action and principal before releasing the host tool. Approval is consumed at the claim.',
      codeTitle: 'Example prompt',
      codeBody: 'Create a file called hello.txt with the contents "Hello from a governed agent"',
      note: 'Watch the terminal: you should see [DashClaw] messages as each hook evaluates the action. During a server-first upgrade, an absent claim advertisement keeps the legacy flow; a partial or invalid advertisement blocks. The strict flag rejects servers that omit protocol 1. The pre_llm_call hook also injects pending approvals and active policies into every turn.',
    },
    {
      number: 8,
      title: 'See the result in DashClaw',
      summary: 'Open your DashClaw dashboard to confirm the action was recorded under the hermes agent id.',
      note: "Go to /decisions: you should see your tool call with agent_id 'hermes'.",
    },
  ];

  const discordPortalWalkthrough = `## Discord Developer Portal walkthrough

### Create the bot
- Open https://discord.com/developers/applications -> New Application
- Name the app; skip the Installation tab
- Open the "Bot" tab -> Reset Token -> copy as DISCORD_BOT_TOKEN
- Open "General Information" -> copy the Public Key as DISCORD_PUBLIC_KEY
- Under "Privileged Gateway Intents" leave ALL off (button-only bot)

### Invite the bot to a mutual server (so DMs work)
- Open "OAuth2" -> URL Generator -> scopes: "bot" -> permissions: "Send Messages"
- Paste the URL in a browser, invite the bot to a personal test server
- In Discord client, enable Developer Mode (Settings -> Advanced)
- Right-click your own user in the member list -> Copy User ID
- Paste as DISCORD_APPROVER_USER_ID

### Register the interactions endpoint
- In "General Information" set:
  Interactions Endpoint URL: https://<your-deployment>/api/discord/interactions
- Discord sends a PING; DashClaw responds {type:1} and the URL saves.

### Verify
- Trigger a Hermes tool call that hits an approval-required policy
- Discord on your phone shows a direct message; tap Review in DashClaw and decide there
- To answer safe requests in Discord, set DISCORD_APPROVER_DASHCLAW_USER_ID to Your user ID from Settings
- The message changes to say it was approved or denied in DashClaw`;

  const hermesNotesBlock = `## Hermes-specific notes

### Which tools are checked
The pre_tool_call hook runs for every tool except a short list that only reads
or draws on the screen. MCP tools, delegate_task and tools a later Hermes adds
are checked too. fail_closed makes Hermes cancel the call when the hook cannot
start, crashes or times out.

DashClaw knows Hermes's own tools under the names it uses for every agent. A
policy that lists tools can use these names or Hermes's own:

- write_file is Write
- patch is Edit, or apply_patch when Hermes sends a whole patch, which can
  cover several files
- terminal and execute_code are Bash
- every other tool keeps its Hermes name

### What the hook cannot see
- Files that Python code writes from inside execute_code. The code itself is
  scored and shown to whoever approves it, but its paths are not matched
  against protected paths.
- Where a relative path ends up after a cd in an earlier terminal call. Hermes
  reports the directory the session started in.
- Any path in the arguments of a tool DashClaw does not know. Such a call is
  recorded and scored as an unknown tool.

### Hook surface (6 events)
Hermes exposes a richer lifecycle than Claude Code or Codex. Beyond
pre/post_tool_call, DashClaw also wires:

- pre_llm_call: every turn injects active policies + pending approvals
                  + today's action count via Hermes's context-injection
                  contract (5-minute cached)
- on_session_start: pre-fetches policy state; the liveness probe verifies
                  the pre_tool_call seam without delaying session start
- transform_tool_result: redacts 10 secret-pattern families (Anthropic /
                  OpenAI / AWS / GitHub / Slack / Stripe / JWT / PEM /
                  DashClaw keys) before the model sees tool output
- subagent_stop: records every delegate_task child exit as a DashClaw
                  action with action_type=subagent for the subagent-ROI
                  dashboard

### Secret redaction
transform_tool_result runs every tool output through the same redaction
patterns DashClaw uses in incident reports: Anthropic / OpenAI / AWS /
GitHub / Slack / Stripe API keys, JWTs, PEM private-key blocks, and
DashClaw keys themselves. Never blocks; just substitutes. CodeQL flags
the sys.stdout.write here as clear-text logging because it does not model
the redactor as a sanitizer; confirmed false positive.

### Backing out
In ~/.hermes/config.yaml, delete everything from the line
"# >>> dashclaw hooks" through the hooks_auto_accept line. Stop there: Hermes
can place your own settings below it, above the closing marker. Then run
hermes plugins disable dashclaw.`;

  const proofMoment =
    "Go to /decisions: you should see your Hermes tool call with agent_id 'hermes'.";

  return (
    <div className="min-h-screen text-white">
      <JsonLd
        data={{
          '@context': 'https://schema.org',
          '@type': 'TechArticle',
          headline: 'Hermes Agent Integration Guide - DashClaw',
          description: 'Govern Hermes Agent with DashClaw: per-turn context injection, secret redaction, subagent ROI, and liveness verification.',
          url: 'https://www.dashclaw.io/guides/hermes',
        }}
      />
      <PublicNavbar />

      <main className="px-6 pb-20 pt-28">
        <div className="mx-auto max-w-5xl">
          <div className="mb-8 flex items-center gap-2 text-sm text-tertiary">
            <Link href="/" className="transition-colors hover:text-secondary">
              Home
            </Link>
            <ChevronRight size={14} />
            <Link href="/connect" className="transition-colors hover:text-secondary">
              Connect
            </Link>
            <ChevronRight size={14} />
            <span className="text-secondary">Hermes</span>
          </div>

          <GuideClient
            frameworkName="Hermes"
            frameworkIcon="H"
            steps={steps}
            proofMoment={proofMoment}
            guardrailsYaml={guardrailsYaml}
            baseUrl={baseUrl}
          />

          <section className="mt-6 rounded-xl border border-border-hover bg-surface-secondary p-6 sm:p-8">
            <p className="text-xs uppercase tracking-[0.32em] text-tertiary">
              Hermes-specific notes
            </p>
            <MarkdownBody content={hermesNotesBlock} className="mt-4" />
          </section>

          <section className="mt-6 rounded-xl border border-border-hover bg-surface-secondary p-6 sm:p-8">
            <p className="text-xs uppercase tracking-[0.32em] text-tertiary">
              Discord setup
            </p>
            <MarkdownBody content={discordPortalWalkthrough} className="mt-4" />

            <p className="mt-6 text-sm text-secondary leading-relaxed">
              Discord is one choice. Approvals can also reach you in Slack, Microsoft Teams, email, SMS, PagerDuty, or Telegram. Each channel answers safe requests only until an admin lets it answer any request. See{' '}
              <a href="https://github.com/ucsandman/DashClaw/blob/main/docs/approval-channels.md" className="text-brand hover:text-brand-hover">
                the approval channels guide
              </a>
              .
            </p>
          </section>
        </div>
      </main>

      <PublicFooter />
    </div>
  );
}
