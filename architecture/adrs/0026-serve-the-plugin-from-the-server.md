# Serve The Plugin From The Server

- Status: accepted
- Date: 2026-12-30
- Deciders: OBTS maintainers

## Context

A device got the plugin through BRAT, a community plugin that installs from GitHub releases. Installing and updating therefore needed a third-party plugin and a third-party service, although every device already depends on its OBTS server.

## Decision

The server ships the plugin build it was built with and offers it itself (`OBTS-SEC-PLUGIN-001`):

- a first install through a page that writes the plugin into a vault folder the user picks with the browser's directory picker, or through a shell script on Linux and macOS;
- an update through the plugin, which downloads from its configured server, verifies the served checksums, writes the manifest last and reloads itself, automatically and when the user asks.

The plugin updates itself because a fix then reaches every device without any work, also when sync is broken, and because the user already trusts the server with the vault's content. It installs at once and reloads when no operation runs. A reload that the user did not ask for also waits for an open dialog, open settings and a pending setup.

The download routes need no authentication, because the plugin code is public, and they forbid caching. Installing an update does not take the vault operation lease and does not require a ready, paired or compatible client: it has to work exactly when sync does not, also when a startup or a sync never ends. Such a device runs the new version after its next restart. For the same reason the plugin's folder stays outside vault sync.

The GitHub release workflow, installation through BRAT and the `update_url` of the server's compatibility answer remain, because older plugins use them.

## Rejected Alternatives

- BRAT as the only installation path. A device would keep depending on GitHub and on another community plugin.
- Delivering plugin updates through vault sync. An update has to arrive when sync is broken or refuses the plugin.

## Consequences

- A device needs only its OBTS server, and the offered plugin version matches the server's build.
- A device runs whatever plugin version its configured server offers, so a faulty release reaches every running device within about an hour. The install page repairs a device whose plugin no longer loads, once the server offers a working version.
- The trust placed in the server extends to the code that runs on devices. Checksums served beside the files detect damaged or mixed downloads, not a hostile server.
- A browser without a directory picker cannot use the install page and gets the shell command instead.
- Reloading after an update uses Obsidian functions outside its public API. When they are missing or fail, the user restarts Obsidian.

## Implementation / regression mapping

| Seam | Implementation | Executable evidence |
| --- | --- | --- |
| Download routes and packaging | `src/server/app.ts` `sendPluginDistribution`; `scripts/package-shared-client.mjs` | `tests/plugin-distribution.test.ts`, `tests/plugin-packaged-client.test.ts` |
| Install page and shell installer | `obsidian-plugin/install.html`, `obsidian-plugin/install.sh` | `scripts/check-install-page-browser.mjs`, `tests/plugin-distribution.test.ts` |
| Plugin update | `obsidian-plugin/src/selfUpdate.cjs`; `obsidian-plugin/src/main.cjs` `runAutomaticUpdate`, `updatePlugin`, `installNewerPlugin`, `reloadInstalledPlugin`, `reloadPlugin` | `tests/plugin-self-update.test.ts` |
