<div align="center">

# Obsidian True Sync

**Git-backed Obsidian sync with durable conflicts, recoverable local applies, and a history you can inspect.**

Self-hosted server · Desktop and mobile plugin · Browser dashboard

</div>

> [!IMPORTANT]
> Obsidian True Sync is under active development and should be tested with copied vaults before it is trusted with primary data. Mobile sync runs while Obsidian is in the foreground; iOS and Android do not guarantee background execution.

## Why Obsidian True Sync?

Most sync tools answer one question: "What is the latest copy?" Obsidian True Sync also keeps the history needed to answer how it got there, what changed concurrently, and how to recover safely.

Each vault has a canonical Git history on the server. Devices submit their own commits, the server validates and merges them, and clients apply accepted changes through Obsidian's vault API. Git stays behind the scenes: no visible `.git` directory is created in your vault.

- **Full-vault sync** for notes, attachments, Canvas files, Bases, themes, snippets, and community plugin data, with explicit safety exclusions.
- **Durable conflict handling** instead of last-writer-wins replacement.
- **Browser-based review** with a PR-style Files Changed workspace, full-path navigation, line and word diffs, per-file and per-line decisions, device status, note history, and restores.
- **Rename-aware history** with source and rendered Markdown diffs.
- **Safe restoration** that creates a new commit rather than rewriting existing history.
- **Recovery before replacement** through local snapshots, patches, ref packs, checksums, and replayable apply journals.
- **Empty-folder synchronization** using causal directory proposals outside Git, with automatic merges and dashboard-only directory conflict resolution.
- **Integrity-first operations** with readiness checks, redacted diagnostics, and non-destructive Git maintenance.
- **Multi-user isolation** where each vault has exactly one owner.
- **Editable display names** for vaults in the dashboard and devices from either the dashboard or the paired plugin, without renaming local vault folders.

## How It Works

```mermaid
flowchart LR
    A[Obsidian plugin] -->|device commits and events| B[Obsidian True Sync server]
    C[Obsidian plugin] -->|device commits and events| B
    B --> D[(Canonical Git history)]
    B --> E[(Accounts, devices, conflicts)]
    F[Browser dashboard] -->|review, resolve, restore| B
    B -->|accepted server main| A
    B -->|accepted server main| C
```

The server owns canonical `main`. Each paired device has a protected device ref and cannot advance `main` directly. Concurrent work is either merged safely or recorded as a conflict for review. Pulls use recovery bundles and apply journals before changing local files.

## Security Model

The server is trusted and can read vault content while syncing, merging, rendering conflicts, and serving history. This is **not** an end-to-end encrypted or zero-knowledge system.

A production deployment should provide:

- HTTPS at the public endpoint;
- a long, randomly generated `OBTS_SESSION_SECRET`;
- restrictive ownership and permissions for persistent state;
- encrypted disks, volumes, snapshots, or backups where required;
- point-in-time-consistent backups of metadata and Git stores;
- protected operator access to local recovery commands.

See [Persistent State and Backup](docs/persistent-state.md) for the complete backup and restore contract.

## Quick Start With Docker

Requirements: Docker and an installation of Obsidian on desktop, Android, or iOS.

```sh
git clone https://github.com/nareto/obts.git
cd obts

docker build -t obts .
docker volume create obts-data

docker run -d --name obts \
  -p 3000:3000 \
  -e OBTS_PUBLIC_BASE_URL=http://127.0.0.1:3000 \
  -e OBTS_SESSION_SECRET=replace-with-a-long-random-value \
  -e OBTS_DIAGNOSTIC_INGEST_ENABLED=false \
  -v obts-data:/var/lib/obts \
  obts
```

Open `http://127.0.0.1:3000` and complete the initial account setup. Vaults can be created from the dashboard or directly from the plugin onboarding flow.

Check readiness at any time:

```sh
docker exec obts node dist/src/cli.js health ready --json
```

For anything beyond local evaluation, place the service behind HTTPS and replace every example credential before starting it.

## Install The Obsidian Plugin

The server offers its own copy of the plugin, so a device needs only the server. Open it under its HTTPS address (or on `localhost`), shown here as `https://obts.example.com`. The vault folder must not also be synced by another tool, such as iCloud Drive, Syncthing, or Dropbox.

**Install page.** Open `https://obts.example.com/install` in Chrome, press **Choose vault folder and install**, and pick an existing vault or an empty folder for a new one. The folder must be in normal device storage (on Android for example a folder inside Documents), because the browser cannot reach Obsidian's private app storage or the Download folder itself.

**Shell script** (Linux and macOS). Give it an existing folder:

```sh
curl -fsSL https://obts.example.com/install.sh | bash -s -- /path/to/vault
```

The script downloads from `OBTS_PUBLIC_BASE_URL`, so set that to the address devices use.

**[BRAT](https://github.com/TfTHacker/obsidian42-brat)** is the alternative, for example on a device whose browser has no folder picker and that has no shell: install BRAT from Obsidian's community plugin browser, run **BRAT: Add a beta plugin for testing**, enter `nareto/obts`, and track the latest release. For manual installation, copy `main.js`, `manifest.json`, and `styles.css` from a GitHub release into `<vault>/.obsidian/plugins/obts/`.

Then connect the vault:

1. Open the folder as a vault in Obsidian, allow community plugins, and make sure **Obsidian True Sync** is enabled.
2. Check the server URL (the install page and script fill it in for a new install) and enter a device name. Optionally enable **Share error diagnostics with this obts server**, then run **Set up sync**.
3. Authenticate in the browser, approve a new or existing vault, and return to Obsidian.
4. If local and server content differ, explicitly choose **Use the server vault** or **Merge local content** after reviewing the recovery/conflict warning.
5. If merge submission creates a conflict, open the dashboard from the plugin, resolve the conflict, return to the same plugin screen, and choose **Check resolution**. Do not submit the merge again.
6. Connect a second copied vault and complete the [manual smoke test](docs/phase3-smoke-test.md) before using primary data.

**Updates install themselves.** The plugin checks its server shortly after Obsidian starts, then once an hour, and when the server reports a newer version. It downloads that version over HTTPS (plain HTTP only on `localhost`), verifies it, installs it and reloads itself. The reload waits while a sync runs, a setup is unfinished, or the settings or a dialog are open. If a sync or the startup is stuck, restart Obsidian: it then starts the installed version. The plugin never downgrades. To update at once, use the **Update** button in the **Plugin version** row of the obts settings or the **Update plugin** command.

A device therefore runs whatever plugin version its server offers: a faulty release reaches every running device within about an hour. The install page or script repairs a device whose plugin no longer loads, once the server offers a working version.

The server reports minimum and recommended plugin versions. Compatible older clients continue syncing while they update; clients below the minimum are blocked until they are updated, and show a notice with an **Update** button.

Plugin commands include:

- `Set up sync`
- `Sync once`
- `Verify local vault contents`
- `Replace local with server state`
- `Rebuild from server main`
- `Update plugin`

Local runtime state and hidden client history live under `.obts/`, which is never synchronized as vault content. Rename a vault from the dashboard Overview; this changes server display metadata only. Rename a paired device from the dashboard Devices table or plugin settings. The plugin reconciles dashboard-side device renames during status reports.

Error diagnostics are separate from sync status and are off by default. When enabled, the plugin sends failures and startup checkpoints that remain stalled for 30 seconds only to the configured obts backend using a closed, sanitized schema; it never sends note content, vault or file names, paths, credentials, Git objects, packfiles, stacks, or raw logs. Changing the backend URL disables consent. Owners can inspect and delete retained reports from the dashboard Settings page.

## Develop From Source

Requirements:

- Node.js 24 or newer
- native `git`
- npm

```sh
npm ci
npm run test:fast
npm run build

export OBTS_DATA_DIR="$PWD/.obts-server"
export OBTS_PUBLIC_BASE_URL=http://127.0.0.1:3000
export OBTS_SESSION_SECRET=replace-with-a-long-random-value
node dist/src/cli.js serve
```

Useful commands:

```sh
npm run check                 # TypeScript and dashboard build checks
npm run test:fast              # Build-free, bounded-parallel low-risk regression group
npm run test:integration       # Build prerequisites, then the complementary serial tests
npm test                       # Build once, then every executable Vitest test; no implicit TLC
npm run test:all               # Build, all executable tests, and the full formal matrix
npm run test:formal:metadata   # Cheap formal manifest/trace validation; does not run TLC
npm run test:formal:sync       # Focused complete formal family (also bridge-body, workers, deletion, bridge-protocol, onboarding, diagnostics, client-state)
npm run test:plugin-focused    # Build plus fast and plugin/mobile safety regressions
npm run test:dashboard-focused # Build plus fast and dashboard/deletion/conflict regressions
npm run build                  # Dashboard, plugin, and server build
just plugin-version patch      # Select and build the next plugin release
just arch                      # Render and serve the Structurizr architecture model
```

Run `node dist/src/cli.js help` for setup, vault, device, conflict, health, integrity, and local admin-recovery commands. Password-bearing automation should use `--password-env` rather than command-line values.

The CI selector compares committed base/head revisions only; uncommitted, staged, and untracked local changes are not included. Commit changes before using a selected plan as evidence for them.

Plugin releases use `obsidian-plugin/manifest.json` as their canonical version. Run `just setup-hooks` once per checkout; the pre-push hook prevents plugin changes without a version increase. After `just plugin-version patch` (or an explicit version) reaches GitHub `main`, the coordinating validation workflow selects tests from the commit after the latest successfully published plugin release, builds once, and publishes only the exact same-run artifact for the tested SHA after every selected executable, checker, formal-family, and Rust gate succeeds. A missing/unavailable/non-ancestor release baseline forces full validation and blocks release until the plugin-version policy can be verified against a trusted release. Pull requests and non-main pushes never publish; scheduled and manual full runs validate comprehensively. Publication is serialized and rechecks the latest release's ancestry and version; an existing version succeeds only when its downloaded plugin assets match the tested bytes. Vitest timing JSON is retained as a workflow artifact. The separate N-1 persisted-state compatibility and architecture-sync workflows remain visible checks and are not claimed as prerequisites awaited by plugin publication. Selection is conservative: policy/tooling/core/shared code, test changes, model shared dependencies, and unknown paths fall back to broad validation; isolated formal inputs select their complete family. PostgreSQL/container and real-device/manual evidence remains operator-assisted and is not implied by ordinary Rust tests.

## What Gets Synchronized?

Obsidian True Sync synchronizes the full vault after hard safety exclusions.

Included examples:

- Markdown, Canvas, and Bases files;
- attachments and `.trash/` content;
- themes, snippets, and most `.obsidian/` configuration;
- community plugin files other than this plugin's own installation directory.

Always excluded:

- `.obts/**`;
- Obsidian cache and workspace files;
- `.obsidian/plugins/obts/**`.

A visible `.git` path is not silently excluded: it blocks synchronization with an explicit safety error. Community plugin history is metadata-only by default in the dashboard; the current implementation requires recent password authentication to reveal a selected body, while architecture revision 1 replaces that UX with explicit target confirmation under Forgejo issue 18.

## Operations And Documentation

- [Phase 1 operations](docs/phase1-operations.md) — configuration, CLI, container, and recovery basics
- [Phase 2 operations](docs/phase2-operations.md) — dashboard conflict resolution
- [Phase 3 operations](docs/phase3-operations.md) — history, restore, diagnostics, integrity, and maintenance
- [Persistent state and backup](docs/persistent-state.md) — authoritative state and consistency requirements
- [OBTS Bridge](docs/obts-bridge.md) — headless client, scoped REST/MCP, indexing, and agent access
- [OBTS references](docs/obts-references.md) — uids and the `obsidian://obts` link grammar shared by the plugin and the Bridge
- [Architecture authority](architecture/README.md) — source-of-truth map for behavior, safety, structure, and decisions
- [Architecture overview](architecture/docs/01-overview.md) — current system boundaries, state ownership, and Git model
- [OpenAPI contract](openapi/openapi.yaml) — executable HTTP shape, schema, and error contract

## Current Boundaries

Obsidian True Sync deliberately does not provide guaranteed background mobile sync, shared vault membership, real-time collaborative editing, zero-knowledge storage, or destructive history compaction. These boundaries keep recovery behavior explicit and Git history authoritative while the core sync model matures.
