# Prebuilt server bundle

A prebuilt server bundle is one `.tgz` attached to every GitHub release. It
holds a DashClaw server that is already installed and already built, so
`npx dashclaw up` can skip the two slowest steps on the user's machine:
`npm ci` and `next build`. What is left is: download, extract, run setup
against the database, start the server.

When no bundle is published for a release, or a bundle does not fit the
machine, `up` installs from the source tarball exactly as it did before.
Nothing in this folder changes that path.

| File | What it is |
| --- | --- |
| `build.mjs` | Builds the bundle from an app tree. |
| `pack-modules.mjs` | Moves the JavaScript of Next and of the built app into one file. |
| `packed-modules.cjs` | Goes into the bundle and serves those modules to `require()`. |
| `smoke.mjs` | Extracts a bundle and proves it works, using bare `node` only. |
| `../../cli/lib/up/prebuilt.js` | The CLI side: finds, checks, extracts and runs a bundle. |
| `../../cli/test/up/prebuilt.test.js` | Unit tests for the CLI side. |
| `../../.github/workflows/prebuilt-server.yml` | Builds, tests and attaches the bundle on a release tag. |

## What is in a bundle

The archive is named `dashclaw-server-<version>.tgz` and holds one top-level
folder, the same shape as a GitHub tag tarball, so the CLI extracts both the
same way.

```
dashclaw-server-<version>/
  dashclaw-prebuilt.json   manifest: version, Node range, target, how to run setup, how to start
  dashclaw-server.js       server entry (see "The server entry" below)
  dashclaw-modules.bin  dashclaw-modules.cjs         packed modules (see "One file for the modules")
  .next/  node_modules/  package.json                the rest of Next's standalone output
  .next/static/  public/                             static files
  scripts/                 setup.mjs and every setup migration, bundled to plain JavaScript
  drizzle/  app/lib/guardrails/packs/  docs/prompts/  sdk/README.md   files read at runtime
```

The manifest and `package.json` are the last two entries of the archive. An
extract that was cut short therefore has neither, and the CLI treats that
folder as not installed.

### One bundle for every platform

The bundle is built once, on Linux, with target `any`, and runs on Linux, macOS
and Windows, x64 and arm64. The only native code in the standalone trace is
`sharp` (image resizing for `/_next/image`). The build removes its
platform-specific binaries and keeps its WebAssembly build, which `sharp` loads
by itself when no native binary is present. The build fails if any `.node` file
is left in an `any` bundle.

`--target host` keeps the native binaries of the build machine and names the
archive `dashclaw-server-<version>-<platform>-<arch>.tgz`. The CLI asks for a
platform-specific archive first and for the `any` archive second, so a
per-platform bundle can be added later without a CLI change. Today only the
`any` bundle is published.

### Setup without `npm ci` and without `tsx`

From source, `scripts/setup.mjs` and the migration scripts need the app's
`node_modules` and the `tsx` loader. In a bundle each of them is one file,
bundled with esbuild, that runs under bare `node`. The list of scripts is not
kept here: the build imports `SETUP_MIGRATION_SCRIPTS` from
`app/lib/setup/runtime-prerequisites.mjs`, the same list setup runs, so the two
cannot drift. Setup still starts each migration as its own `node` process, in
the same order, with the same output.

`node_modules/tsx` in a bundle is an empty stand-in, so a command written for
a source tree (`node --import tsx scripts/setup.mjs ...`) also works in a
bundle.

### One file for the modules

Next and the built app are over 2,000 small JavaScript files. On Windows the
virus scanner opens each one while it is unpacked, about 10 ms per file, and
that took longer than the rest of a first install together. So the build moves
everything `require()` loads from `node_modules/next/dist`, `.next/server/chunks`
and `.next/server/app` into `dashclaw-modules.bin`. The server entry first
loads `dashclaw-modules.cjs`, which answers `require()` for those paths, with
the same text, file names and errors. About 600 files are left: pages rendered
at build time, static files, setup scripts and small packages.

ES modules stay on disk, because `import()` does not go through `require()`.
So do the manifests and the edge middleware, which Next reads itself.

### The server entry

`dashclaw-server.js` is Next's generated `server.js` with one line changed,
after the loader above.
Next's file binds to `process.env.HOSTNAME`, which on Linux is the name of the
machine or container, and builds redirect URLs from it. The entry leaves the
host undefined unless `DASHCLAW_HOSTNAME` is set, which is what `next start`
does: listen on every interface and take the URL from the request. The build
fails if that line is not found exactly once, so a Next upgrade that reshapes
`server.js` is caught at build time.

The server reads `.env.local` from its own folder at boot, like `next start`.
Setup writes that file, and the one-time sign-in token the CLI appends to it is
picked up the same way.

### What is left out

- `public/media/marketing` (archived launch videos, most of the size of
  `public/`). No page links to them. `--include-marketing-media` keeps them.
- Source files, tests, docs, the SDKs and everything else `up` does not run.
  `npm run <script>` does not work in a bundle folder: there are no dev
  dependencies. Scripts that are in the bundle run as
  `node scripts/_run-with-env.mjs scripts/<name>.mjs`.

## How it is built

```
npm ci
npm run derive
node scripts/prebuilt/build.mjs --out /some/dir
```

The archive has the version the server in it reports: the stamped one on a
release tag, the computed one in a checkout. To try a checkout the way a user
gets it, with every derived file, let `scripts/farm/pack.mjs --app prebuilt`
prepare the tree.

`build.mjs` runs `next build` itself, then assembles the bundle from an
allowlist. It does not copy `.next/standalone` whole: file tracing in this app
pulls the entire repository into that folder.

Three checks run on every build and stop it when they fail:

1. **Runtime file reads are covered.** The build scans `app/**` for
   `process.cwd()` joined with a literal path. Every such path must be in the
   bundle or on the list of optional paths. A new route that reads a repo file
   fails the build until the file is added to `RUNTIME_DATA` in `build.mjs`.
2. **The login page is prerendered like a real install.** `/login` is rendered
   at build time and decides then whether to show the password form, from
   whether an admin password is set. A source install builds after setup wrote
   `.env.local`, so the bundle build sets the same keys with throwaway values.
   The build then proves that none of those values reached the output.
3. **No native code in an `any` bundle.** See above.

`build.mjs` refuses to build a tree that has `.env` files, so no real secret
can be baked into a bundle.

Do not run it in a checkout that other work is using: `next build` writes
`.next/` there. Export the tree to a scratch folder and pass `--tree`.

## How the CLI finds it

All of it lives in `cli/lib/up/prebuilt.js`. Every function takes its effects
(fetch, file reads) as arguments.

1. `prebuiltCandidates({ version })` lists the URLs to try. A release is tagged
   `v<version>` or `platform-v<version>`, so both tags are tried. Under each
   tag the platform-specific archive comes first, then the `any` archive:
   `https://github.com/<owner>/<repo>/releases/download/<tag>/<archive>`.
   These are plain download URLs. The GitHub API is not used, because its
   anonymous rate limit is usually spent on shared addresses.
2. `fetchPrebuiltApp(...)` downloads the first archive that exists, checks it
   against its `.sha256` file, extracts it and checks the manifest: schema,
   version, Node range, platform. An archive without a checksum file is not
   trusted.
3. Any failure (no asset, wrong checksum, download cut short, manifest does not
   fit) removes the partial folder and returns `null`. `up` then downloads the
   source tarball and builds it, as before.
4. `detectPrebuilt(appDir)` tells `up` whether the folder it ended up with is a
   bundle, whichever way it got there. `prebuiltSetupCommand` and
   `prebuiltServerCommand` return the exact commands to run.

Switches:

- `DASHCLAW_NO_PREBUILT=1` skips the bundle and builds from source.
- `DASHCLAW_APP_TARBALL` and `DASHCLAW_APP_VERSION` (the existing override for
  machines that cannot reach GitHub) accept a bundle as well as a source
  tarball: point `DASHCLAW_APP_TARBALL` at the `.tgz`.

## How it is released

`release-on-merge.yml` starts `.github/workflows/prebuilt-server.yml` on the new
`v` tag, right after it created the GitHub release:

- `verify` proves the tag is a release commit made from main.
- `build` builds the bundle on Linux and runs the full smoke test against a
  fresh Postgres.
- `smoke` starts the same archive on macOS and Windows.
- `attach` uploads the `.tgz.sha256` file and the `.tgz` to the release. It is
  the only job with write access to the repository and it runs no code from it.

This takes about ten minutes. Until the bundle is there, `up` builds the release
from source. A bundle that a release already has is never replaced.

To attach a bundle to a release that has none: Actions, `prebuilt-server`, Run
workflow, and choose the `v` tag instead of `main`.

## How to test it locally

Unit tests for the CLI side:

```
cd cli && node --test test/up/prebuilt.test.js
```

A real bundle against a real database. Give it an empty database, on any
Postgres you have:

```
node scripts/prebuilt/smoke.mjs \
  --bundle /some/dir/dashclaw-server-<version>.tgz \
  --database-url postgresql://user:password@localhost:5432/empty_db
```

`smoke.mjs` extracts the archive to a temporary folder, runs setup and starts
the server the way the manifest says, with a minimal environment, then checks:
health and version, the login page and its password form, a script and a
stylesheet from `/_next/static`, the redirect from `/approvals` when signed
out, sign-in with a one-time token from `.env.local`, `/approvals` when signed
in, the routes that read files from the bundle, image resizing, and that the
guard answers `require_approval` to a force push over `main`. It prints its
timings as JSON and exits non-zero when a check fails.

Without `--database-url` it checks what needs no database: setup must fail
cleanly on the connection, and the server must still serve its pages. That is
the mode the macOS and Windows jobs use.

The strongest local test is a machine with nothing on it. `smoke.mjs` needs
only `node` and `tar`, so mount the archive and the script into a stock
`node:22-bookworm-slim` container on a Docker network that has no route to the
internet (`docker network create --internal ...`) with a Postgres container
next to it. If the smoke passes there, the bundle needs neither npm nor a
compiler nor the network.

To walk the real `up` path with a local bundle:

```
DASHCLAW_APP_TARBALL=/some/dir/dashclaw-server-<version>.tgz \
DASHCLAW_APP_VERSION=<version> npx dashclaw up
```

## Known limits

- The bundle is built on Linux only. macOS and Windows are covered by the
  `smoke` jobs, not by a build on those systems.
- Image resizing runs as WebAssembly, which is slower than the native binary.
  DashClaw resizes avatars only.
- Next generates two per-build values that every install of one bundle shares:
  the preview-mode keys and the server-action encryption key. DashClaw uses
  neither feature (no draft mode, no server actions). The Docker image has the
  same property. Session and data secrets are not among them: setup generates
  those on the user's machine.
- A bundle needs the Node range in its manifest. On an older Node the CLI
  falls back to the source path, which then reports the Node requirement
  itself.
