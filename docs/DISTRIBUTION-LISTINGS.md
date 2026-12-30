# Distribution listings: runbook and submissions ledger

Where DashClaw is listed, where it is not, and what was actually tested. Framing
per the charter's outward acts clause (MAINTAINER.md, amended 2026-07-05):
outward acts are the **maintainer's** wherever project credentials suffice, with
honest AI authorship and claims proven live. Venues that need Wes's accounts are
**accelerants, never gates**.

Rows marked "last verified 2026-07-05" were not re-checked in the latest pass.

## Tested here on 2026-12-29

Evidence: [`launch/listings/install-test-2026-12-29.md`](launch/listings/install-test-2026-12-29.md)
(rerun with `node scripts/listings/install-test.mjs --cline --mcpb`). Published
package `@dashclaw/mcp-server` 3.1.11, dummy credentials, no DashClaw instance
contacted.

| What | Result |
|---|---|
| npm version equals `mcp-server/package.json` | 3.1.11 |
| Fresh `npx -y @dashclaw/mcp-server`, no env | Starts and answers `initialize`. Lists **no** tools (`tools/list` returns "Method not found") |
| Same, with `DASHCLAW_URL` and `DASHCLAW_API_KEY` | 19 tools (17 governance, 2 stdio support), 2 resources, 1 resource template |
| `mcp-server/llms-install.md` entry, followed by script | Connects, 19 tools |
| Cline's MCP client library (`@cline/core`) on that entry | Connects, 19 tools |
| MCPB bundle of the published package | Validates, unpacks, 19 tools |
| Image from `mcp-server/Dockerfile` | Builds. Same tool behaviour as npx |
| Docker MCP Registry `validate`, `build -tools`, `catalog` | All pass, 19 tools ([log](launch/listings/docker-mcp-registry/checks-2026-12-29.txt)) |
| Start with a working directory that is not writable | **Fails**: `EACCES ... mkdir '/.dashclaw-local'`, exit 1. `DASHCLAW_LOCAL_HOME` avoids it |

**Not tested:** the Cline agent installing the server from `llms-install.md`
(needs a model provider key and a person). Any tool call against a real DashClaw
instance. The hosted endpoint. Publishing on any venue. Windows and macOS.

## Live listings

| Venue | State | Proof |
|---|---|---|
| npm | `@dashclaw/mcp-server` 3.1.11 (checked 2026-12-29). `dashclaw`, `@dashclaw/cli`, PyPI `dashclaw`: last verified 2026-07-05 | `npm view @dashclaw/mcp-server version` |
| punkpeye/awesome-mcp-servers | **Merged** 2026-09-15, entry in the README (checked 2026-12-29) | https://github.com/punkpeye/awesome-mcp-servers/pull/9313 |
| Glama | Listed. The page could not be opened on 2026-12-29. The release was built from 2.0.1 on 2026-07-05 and a search summary still showed 2.0.0, so it is probably stale (accelerant 3) | https://glama.ai/mcp/servers/ucsandman/DashClaw |
| Official MCP Registry | `io.github.ucsandman/dashclaw` active. Last verified 2026-07-05 (then 2.0.1) | https://registry.modelcontextprotocol.io/v0/servers?search=dashclaw |
| PulseMCP | Listed (auto ingested from the official registry). Last verified 2026-07-05 | https://www.pulsemcp.com/servers/dashclaw |
| Claude Code plugin marketplace | The repo **is** a marketplace: `/plugin marketplace add ucsandman/DashClaw`, then install `dashclaw`. Last verified 2026-07-05 | `.claude-plugin/marketplace.json` |
| ClawHub | Platform intelligence skill published. **Stale: the skill was retired (v5.3.0). Unpublish or repoint (human act).** Last verified 2026-07-05 | https://clawhub.ai/@dashclaw |

## Ready to file (prepared, not submitted)

Every item has its URL and field text in
[`launch/listings/queue.json`](launch/listings/queue.json).

| Venue | Current requirement (read 2026-12-29) | State |
|---|---|---|
| Cline MCP Marketplace | Issue form with repo URL, 400x400 PNG logo, and a ticked box saying the submitter tested that Cline can set the server up from `README.md` or `llms-install.md`. [README](https://github.com/cline/mcp-marketplace), [template](https://github.com/cline/mcp-marketplace/blob/main/.github/ISSUE_TEMPLATE/mcp-server-submission.yml) | `llms-install.md` and logo ready. The attestation is still Wes's: run it in Cline first |
| Docker MCP Registry | Pull request adding `servers/<name>/server.yaml`, a Dockerfile in the source repo, pinned commit, permissive license, CI, Docker team review, test credentials by form. [CONTRIBUTING](https://github.com/docker/mcp-registry/blob/main/CONTRIBUTING.md) | Entry written and its checks pass. Open question: the image installs from npm, so the pinned commit does not pin the running code |
| Smithery | CLI 4.11.1 publishes a public server URL or an `.mcpb` bundle (25 MB limit). `smithery.yaml` supplies only the name and target. Source: the [`@smithery/cli`](https://www.npmjs.com/package/@smithery/cli) package. smithery.ai could not be opened | Bundle tested, `mcp-server/smithery.yaml` written. Needs Wes's sign in. A bundle may crash on Claude Desktop's bundled Node, as the retired `.mcpb` did (untested) |
| mcp.so | A submit form at https://mcp.so/submit asking for a GitHub URL, with paid plans reported. From web search only, the page could not be opened | Fields ready. The 2026-07-05 finding of no submission path is out of date |
| hesreallyhim/awesome-claude-code | Web issue form, submitted by a person. Resource at least 14 days old or 100 stars. [CONTRIBUTING](https://github.com/hesreallyhim/awesome-claude-code/blob/main/CONTRIBUTING.md) | Form prefilled in Wes's voice. DashClaw not found in their README on 2026-12-29 |

## Declined venues, and why (last verified 2026-07-05)

| Venue | Reason |
|---|---|
| modelcontextprotocol/servers | Community list frozen. README directs to the official registry, where we are already listed. |
| claude-plugins-official | Anthropic curated at their discretion. No application path exists. |
| ccplugins/awesome-claude-code-plugins | Mechanism vendors a plugin *copy* into their repo, a staleness hazard for a fast moving plugin. No external marketplace link format. Low reach. |

## Accelerants (Wes's accounts, never gates)

1. **Anthropic community plugin directory** (last verified 2026-07-05): Console
   form at https://platform.claude.com/plugins/submit (individual author path;
   the Team/Enterprise path is `claude.ai` admin settings, directory
   submissions). Paste repo URL `https://github.com/ucsandman/DashClaw`. Run
   `claude plugin validate` first.
2. **The queue above**: Cline, Docker, Smithery, mcp.so, awesome-claude-code.
3. **Glama release refresh**: publish a new release with
   `npm install -g @dashclaw/mcp-server@<current>`, command `dashclaw-mcp`, and
   placeholder values for `DASHCLAW_URL` and `DASHCLAW_API_KEY`. Placeholders are
   required: without them the server lists no tools.
4. **Anthropic Connectors Directory** (Claude custom connector, last verified
   2026-07-05): needs a Claude.ai **Team/Enterprise** org. The instance to list
   is `hosted.dashclaw.io`; OAuth connector and privacy policy
   (`https://hosted.dashclaw.io/api/mcp`,
   `https://hosted.dashclaw.io/privacy`); reviewer test account is self serve via
   `https://hosted.dashclaw.io/connect` (Turnstile mint, 30 days, 10,000
   actions). Form wants the connector URL, privacy URL, the reviewer account and
   3 example prompts (e.g. "list my active governance policies", "guard and
   record this deploy action", "show my recent decisions").

## Keeping the official registry current

`npm run release:mcp` (idempotent) re-syncs `mcp-server/server.json`, skips the
npm publish when the version is already up, and pushes the registry entry via
`mcp-publisher` (one time GitHub device flow login on first run). Run it whenever
the MCP server version bumps.
**Verify:** the registry search URL above shows the same version as
`npm view @dashclaw/mcp-server version`.

## When any of this drifts

Rerun `node scripts/listings/install-test.mjs`, `npm view` the packages against
the manifests, and re-check this file's claims whenever the connector, OAuth
flow, plugin manifests or any listing above changes. It is a description of live
behavior, subject to the same documentation contract as everything else.
