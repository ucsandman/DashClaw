# DashClaw surface inventory

The list for Phase 2 of `dashclaw-ship`. Paths are relative to the repo root.

## Derived: never edit, never commit

`release.json` lists every derived file with its source. `node scripts/release/derive.mjs --list` prints the list, and `npm run derive` builds it. When you need a fact, read it from here:

| Fact | Where to read it |
|---|---|
| Routes, SDK methods, MCP tools and resources, policy types, shields | `app/lib/derived/counts.json` |
| Route list and maturity | `docs/api-inventory.md` |
| Unit versions and what each registry has | `npm run release:plan` |

The OpenAPI file covers only the stable routes in its critical set. A new experimental route is missing from it by design.

State no count in prose. In a page, import `app/lib/derived/counts.json`. Versions reach pages through `next.config.js`.

## Authored: edit these

### Architecture and README

- `PROJECT_DETAILS.md`: the system map. Update the domain table, the UI surfaces table and the route descriptions.
- `README.md`: the feature tables and integration paths, if a major subsystem shipped or a path changed.
- `docs/README.md`: the index. Update it when you add, rename or retire a doc people read.
- `docs/documentation-governance.md` says which docs need a metadata header.

### The /docs page

- `app/docs/page.tsx`: add a `navItems` entry and a section for a new endpoint, in the shape of the existing sections. For an endpoint with no SDK method, show a raw fetch example. The MCP tool groups on this page are written by hand.

### SDK docs, when a method is added or changed

1. `app/docs/page.tsx`
2. `sdk/README.md` (the Node method catalogue, also served by "Copy as Markdown" on `/docs`)
3. `sdk-python/README.md` (note any method only one SDK has)
4. `docs/sdk-parity.md`
5. `docs/sdk-reference.md` (short lists and links)
6. `PROJECT_DETAILS.md`

### Agent facing sources

- `plugins/dashclaw/skills/dashclaw-governance/`: the governance skill. Update it when the guard, approval or recording protocol changes. The copies under `public/downloads/`, `.agents/`, `.claude/` and `.hermes/` are derived from it.
- `hooks/`: the hook scripts. The copies in `plugins/dashclaw/hooks/` are derived. `hooks.json` and `run_hook.cjs` in that folder are authored.
- `mcp-server/src/tools.ts` and `mcp-server/src/resources.ts`: written by hand. A new route adds no tool. Check that tool descriptions still match what the server does, and update `mcp-server/README.md` and `docs/integrations/mcp.md`.
- `app/guides/platform/guide-source.json`: the platform guide catalogue. Use its `{{versions.*}}` and `{{counts.*}}` placeholders instead of numbers.
- `plugins/dashclaw/PLUGIN_PARITY.md`: what each agent runtime supports.

### Marketing, every ship

Read `.impeccable.md` first. Use a direct voice, lucide icons and CSS tokens, never hex values.

- `app/page.tsx`: the landing page. Its feature lists are arrays inside the file (`LOOP_STEPS`, `WEDGE_ROWS`, `SUPPORT_SURFACES`). Grep the file for the feature name after you edit, to prove the copy is there.
- `app/landingData.js`: only the framework quickstarts. Do not add an export that no page renders.
- `app/self-host/page.tsx`: the "What you just deployed" grid. Add any major new capability.
- `app/downloads/page.tsx`: the SDK and bundle descriptions.
- `app/connect/page.tsx`: install commands and environment variables must match the code. `DASHCLAW_URL` is for the MCP server and `DASHCLAW_BASE_URL` is for the hooks.
- `app/guides/*`: check that install commands work. Do not pin the `dashclaw` package to an old version.

## Dates

- **Advance**, only on a doc you checked and edited: `last-verified` in a doc's header, and "Last updated" footers such as the one in `.impeccable.md`.
- **Never change**: `CHANGELOG.md`, dated specs, plans and release notes, "shipped on" notes, and anything under `docs/archive/` or `docs/superpowers/`.
- A fixed `new Date('...')` in app code that should mean "now" is a code bug, not a stamp.

## Boundaries that keep the docs true

- An aggregation endpoint backed by a repository function is not an SDK method. Do not list it as one.
- DashClaw governs, records and checks. It does not carry out an agent's goals for it.
- Say "blocks" without qualification only where enforcement is mechanical. `docs/architecture/enforcement-boundary.md` has the rule.
- **Major SDK version:** the root `package.json` depends on the published `dashclaw` package. Keep that range on the old major until the new one is on npm, or `npm ci` fails.
