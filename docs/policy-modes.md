# Policy Modes

Policy Modes let you pick a **named operating contract** for an agent — "Claude Code Mode", "SOC 2 Mode", and so on — instead of hand-authoring individual guard policy types (`risk_threshold`, `require_approval`, `protected_path`, `rate_limit`, `x402_spend_limit`, …). Each mode **compiles to a pack of ordinary guard policies** and is applied through the normal policy storage path. Modes are additive: raw YAML import and every existing policy flow keep working unchanged.

## How it works

1. **Catalog** — the built-in modes live in code at `app/lib/policy-modes/catalog.ts` (human-facing metadata) and `app/lib/policy-modes/compile.ts` (the compiler). This is the source of truth.
2. **Compile** — `compileMode(modeId)` turns a mode into an array of guard policies in exactly the shape `validatePolicy` accepts and `insertPolicy` stores. Every compiled policy:
   - uses one of the 20 live `policy_type` values (nothing is fabricated),
   - carries a `_mode: <id>` tag **inside its rules JSON** — mirroring the existing `_shield` tag, so mode-generated policies are recognizable **without a schema migration**,
   - is named `[<Mode Name>] <title>` and applied **active**.
3. **Preview** — `POST /api/policies/modes/preview { mode_id }` returns the generated policy list, a decision summary, and a **best-effort friction simulation** (replays the mode's deterministic policies against recent action history). It writes nothing.
4. **Apply (import)** — `POST /api/policies/modes/import { mode_id }` (admin only) compiles the mode and inserts each policy via the normal repository. Applying a mode is **idempotent**: a policy whose name already exists is **reactivated and refreshed** to the mode's current compiled definition (so re-applying a mode whose policies were toggled off turns them back on), not silently skipped. Every applied policy starts in Watch: it records what it would have held or blocked, and interrupts only after you move it to the Short List. The response reports `imported` (new) and `reactivated` (pre-existing) counts.

### API

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/api/policies/modes` | `GET` | org member | List the mode catalog; each entry includes `policy_count`. |
| `/api/policies/modes/preview` | `POST` | org member | `{ mode_id }` → `{ mode, policies, summary, friction }`. No writes. Unknown `mode_id` → `400`. |
| `/api/policies/modes/import` | `POST` | **admin** | `{ mode_id }` → compiles + inserts (active, `_mode`-tagged); existing-by-name policies are reactivated + refreshed (idempotent apply). `201`. Unknown `mode_id` → `400`; non-admin → `403`. |

### UI

`/policies` → **Modes** tab (the default). Mode cards show purpose + interruption level; selecting one opens a detail panel with the allow / warn / require-approval / block breakdown, a legend (**warn = record/surface · require approval = pause · block = deny**), the generated policy list, the friction preview (or an honest empty state when there's no history), and an admin-gated **Apply this mode**.

## What DashClaw can and cannot see

DashClaw governs only the actions an agent **reports** through the SDK or hooks. Routine work that is never reported is neither recorded nor gated. When the agent attaches the call itself (`tool_call` or `act`), the effect engine works out what the call does and grades that. Without it, only the declared goal and the `reversible` flag are left to score. There is no dedicated "destructive" action type, so routine `cleanup` / `build` / `test` action types stay un-gated. Each mode's card lists its own visibility caveats.

## Built-in modes

| Mode | Interruption | Promise | Enforced (compiled policies) | Advisory only (surfaced, not enforced) |
|---|---|---|---|---|
| **Claude Code** | Low | Won't interrupt normal coding. | block ≥100 risk; warn ≥85; approval on every harmful effect the engine finds; x402 ≥$5.00 approval / >$25.00 block; **warn** (record only) on external comms/sync/api — no interrupts; approval on deploy/migrate/workflow and explicit destructive types; protected governance/auth/secrets paths; rate-limit warn 250/30m + approval 650/60m | — |
| **OpenClaw** | Medium | Can help broadly, pauses before touching your life. | approval on messaging (telegram/discord/email/calendar), config writes + gateway, destructive types; any paid spend ≥$0.01; protected secrets/config paths; warn ≥85, block ≥100 | "personal data exposure" approximated by protected paths |
| **Custom Agent** | High | Unknown agents start boxed in. | approval on writes/network/elevation/memory-writes, external comms, destructive types; any paid spend; protected secrets/auth/config; warn ≥60, block ≥90; tight burst limit | "long-running autonomy" approximated by a rate limit |
| **Enterprise Strict** | High | Everything sensitive is reviewed and auditable. | approval on deploy/migrate, external APIs/sync/comms; protected auth/billing/customer-data/secrets; warn ≥70, block ≥90; paid-spend gate | "production/customer data" gated by paths + risk, not content classification |
| **SOC 2** | High | Actions produce evidence auditors can review. | approval on access/permission changes, exports, policy edits, deploy/migrate; protected secrets/auth/policy/customer-data; warn ≥80; non-fabrication gate on outputs vs a reported source of truth | **does not by itself make you SOC 2 compliant; makes no certification claim.** Source links / actor identity / before-after records are captured only when the agent reports them |
| **Research** | Low | Explore freely within a spend/privacy budget. | budget gate (approval above $5 paid spend); approval on external writes/posts/messages; protected secrets/personal-data; warn ≥85 | login walls and "scraping sensitive data" cannot be detected — surfaced as cautions |
| **Autonomous Overnight** | Medium | Can work while you sleep, but cannot run away. | runaway limits (warn 300/30m, approval 800/60m); paid-spend gate; approval on external actions + production changes; protected production/deploy/secrets; warn ≥80, block ≥95 | "scope drift" and "periodic summaries" are not natively enforceable — surfaced as cautions |
| **Deploy** | High | Shipping is deliberate. | **block** deploys from stale/diverged branches (branch-freshness) and below merge-ready test level (green-contract); approval on deploy/migrate/env-change; protected `.env`/migration paths; warn ≥80, block ≥90 | branch-freshness + green gates require the agent to report branch/test intel; "dirty branch", "backup", "explicit goal" are partly advisory |

## Policy packs (import-and-go)

Packs are plain YAML bundles of ordinary guard policies you import from `/policies` (or that are seeded for you). Unlike modes, a pack does not compile, and you edit or delete its policies individually. A policy marked `short_list: true` stops the agent from the moment it is installed. Every other pack policy lands in Watch, where it records and never interrupts, until you move it to the Short List.

Browse the full catalog at **`/policies/packs`** (the Pack Gallery): every pack with its audience, strictness, and rules, a **"preview against my history"** dry run (what the pack would have blocked / held / warned on over your last 30 days), and one-click install. Packs are additive and stackable — installing two packs imports both rule sets, same-name rules are skipped, and the guard resolves overlaps at evaluation time (most severe outcome wins).

The two baselines:

- **Catastrophe Only** — the **self-hosted default**, seeded automatically for every new org at its first migrate. Five catastrophe-only policies: **hold** mass-destructive operations (a filesystem root, a drive, a home folder, a system tree or a raw device, in any shell or language), **hold** real-money spend (a registrar, card, checkout or credit top-up write, or a purchase CLI; ungrantable, so every purchase is its own exact-amount approval), **hold** writing a secret file, from any tool, for one-click approval (`.env`, `*.pem`, `*.key`, `secrets/**` and credential files such as `~/.ssh/id_rsa`; a shell line, an inline script or a download onto the file counts, and so does a harmless line such as `PORT=3000`), **hold** force-pushes over protected branches (`main`, `master`, `trunk`, `production`, `release/*`), and a **warn-only** rate limit (200 actions / 10 min) that nets runaways without interrupting. Nothing is refused outright. Everything else runs, and that includes `rm -rf .` in a project, `DROP TABLE` and sending a secret to a website. Those are recorded as harmful and explained in the ledger, not held. Install **Hold every harmful effect** to hold them. The pack holds writes to secret files, not reading, deleting or sending one, and `cp .env.example .env` runs. Import it at `/policies` to retrofit an org that predates the seed. An org that already has the secret file line keeps it as it is, because an import skips rules of the same name: to hold shell writes there too, open that rule at `/policies` and tick **Writing a secret file, from any tool**.
- **Claude Code Starter** — the opt-in broader baseline: mass-destructive operations and every other harmful effect held, plus lines for network calls, package installs and runaways. Only the harmful effects line stops the agent when you install the pack. The other four land in Watch, where they record, until you move them to the Short List. Stack `layered-intelligence` on top once the baseline is in place.

One step up from the default:

- **Hold every harmful effect** (`harmful-effects`) — one opt-in policy that holds every action the effect engine reads as harmful. It covers ten classes: deleted folders, dropped tables, cloud teardown, rewritten git history, leaked secrets, changed startup files, real money, unreviewed code, service disruption and exposure. Gray calls such as `git reset --hard` or `rm -rf src` run and are recorded. It is never installed for you, and it stops the agent as soon as you install it. Until then, the page of each past decision says when this pack would have held it.

The gallery adds audience-specific packs on top of these: **Spend Lockdown** (every real-money action held for approval of the exact amount), **Outbound Comms Guard** (external sends held + non-fabrication verification), **Night Shift** (the unattended-run posture — everything external pauses in the approval queue while you sleep), **Prod Infra Shield** (deploys/migrations/DNS held; no deploy without green verification or from a stale branch), **Data Protection** (secret paths blocked, exports held), **Fleet Control** (subagent authority depth-capped and attenuated), **Support Agent** (refunds/credits held, replies verified against the record), **CI Release Bot** (fast lane for build/test, hard gate at the release edge), **Evidence First** (self-declared intent warned, high-stakes classes escalate), **Read-Only Analyst** (a never-writes role you scope to research agents), and **Browser Operator Guard** (form submits, logins, and purchases held for browser-driving agents).

Packs are starting points, not certified controls — every rule stays editable in the ledger after install, and no pack claims a compliance framework.

## Notes

- **Honest language.** Compliance-oriented modes (SOC 2, Enterprise) describe what they *help enforce*; they never claim certification or guarantees.
- **No fabricated numbers.** The friction preview only simulates deterministic policy types and shows an empty state when there's no action history; it never invents counts.
- **Recognizing mode policies.** Filter on the `_mode` tag inside a policy's rules JSON to find policies a mode created. A first-class `source` column (for one-click "switch / remove mode") is a possible future enhancement.
