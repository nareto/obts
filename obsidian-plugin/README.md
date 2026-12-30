# Obsidian Plugin Artifact

Copy this directory to `.obsidian/plugins/obts/` in a copied test vault and
enable `Obsidian True Sync` from Obsidian's community plugin settings.

The plugin supports desktop, Android, and iOS. It uses `isomorphic-git` with
Obsidian's cross-platform vault adapter to keep hidden local history under
`.obts/git`, completes browser-approved onboarding, uploads local
commits to the server device ref, pulls accepted server `main`, writes recovery
bundles and apply journals under `.obts/`, and applies server changes through
Obsidian's vault adapter.

Recovery bundles include affected-file snapshots, text patch artifacts for text
files, local Git refs packs, and checksum manifests. Onboarding intentionally
blocks when an existing `.obts/` directory contains partial or active device
state so the owner can recover or reset it explicitly. Authentication happens
in the server dashboard; the plugin stores neither dashboard credentials nor
connection secrets in plugin settings.

If an existing-vault merge needs dashboard conflict review, the onboarding
screen keeps the submission pending and provides **Open dashboard** followed by
**Check resolution**. Return to that screen after resolving the conflict; do not
submit the local merge again. Interrupted registered onboarding appears as
**Setup incomplete** in plugin settings and resumes from the accepted server
device ref rather than creating another proposal.

A plugin hot reload never steals an active vault-operation lease. A replacement
waits for the prior operation to finish and, if it cannot quiesce safely, asks
for a full Obsidian restart instead of allowing overlapping writes.

The desktop status-bar indicator remains visible while Obsidian is active, with
a matching mobile ribbon indicator where the status bar is unavailable. They
show healthy, active, warning, and blocked states; report determinate
upload/apply steps when available; and open the dashboard for conflict review
or plugin settings for other states. Settings identify the current operation and
its elapsed time, refresh progress while the tab remains open, keep **Sync now**
and **Unpair** visible but disabled while recovery owns the vault lease, and
distinguish slow progress from a reload that requires restart. Actionable
transitions produce one notice, while brief routine polling and catch-up do not.

Post-apply local-edit checks show file counts across both capture passes, with
separate labels while listing vault files and finishing the apply. A retry may
restart the counts. Requesting server changes has its own label rather than
leaving the previous upload phase on screen. These labels make existing work
visible; they do not shorten the checks or change local-edit preservation.

A paired device can be renamed from plugin settings. The server owns the
canonical display name, and the plugin reconciles owner-side renames made in
the dashboard during status reporting. Device renames do not affect vault
content or local filesystem paths.

Commands:

- `Set up sync`
- `Sync once`
- `Verify local vault contents`
- `Replace local with server state`
- `Rebuild from server main`
- `Add missing uids to notes and canvases`
- `Copy obts reference`
- `Update plugin`

### Canvas tags

**Edit tags…** in a canvas's file menu (the event Obsidian's file explorer, a
tab's menu and other plugins trigger) lists the tags the canvas carries at
`metadata.frontmatter.tags` and saves the edited list back there as an array.
The value may be a string or an array when the editor opens; the editor lets
the owner remove a tag and add free text. Added tags are separated by spaces or
commas, trimmed, with a leading `#` dropped, no space inside a tag, and `/`
nesting such as `space/work` kept. The saved list keeps its order and drops
duplicates.

Only the tag list changes: nodes, edges, other metadata keys and the `uid` keep
their values, and the canvas is re-serialized in the layout the plugin's uid
writes use. Saving goes through Obsidian's own vault write path
(`vault.process`), the same path the uid writes use, so an open canvas view
stays coherent with the file instead of saving an older in-memory copy over it.
A canvas whose content is not valid JSON is reported with a notice and left
untouched.

### UIDs and OBTS references

Every note and canvas carries a uid: frontmatter `uid` for a note,
`metadata.frontmatter.uid` for a canvas. The plugin assigns one to a note or
canvas as it appears in the vault and never rewrites the bytes of a file it
applied from the server. On a canvas created in this vault on this device, that
write also sets `metadata.frontmatter.created` to the local time with UTC offset,
such as `2026-12-28T12:33:29+01:00`, unless the canvas already carries one. An
older edited canvas, a file applied from the server, the bulk command and
**Copy obts reference** add only the `uid`; new Markdown notes get no `created`
date from the plugin. **Add missing uids to notes and canvases** covers
files that predate the plugin, including notes in folders or under tags that an
agent context cannot read, because it runs in the owner's plugin. It writes
every candidate in one pass and syncs once afterwards, so the whole run lands as
a single commit in history; a local proposal that is still waiting to sync
blocks it, because its writes would land in a second commit.

**Copy obts reference** puts `obsidian://obts?uid=…` on the clipboard, with
`&lines=<start>-<end>` for the selected lines of a note and `&nodes=<id>,<id>`
for the selected nodes of a canvas. It is available from the command palette,
the editor context menu and the file menu, and it assigns a uid on the spot
when the file has none. A note whose editor holds unsaved text is copied as a
path reference instead, with a notice: a uid written behind that buffer would be
lost at its next save. Clicking such a link opens the file and selects the
lines or nodes; a node the canvas no longer has is reported instead of failing
the reference. The grammar, the uid format and every error case are described in
[`docs/obts-references.md`](../docs/obts-references.md).

Troubleshooting diagnostics are optional and off by default. The **Share sanitized troubleshooting diagnostics** toggle sends failures, stalled startup checkpoints, and stale-block reconciliation snapshots only to the configured backend using fixed sanitized schemas. Reports can include plugin/platform versions, fixed error codes, coarse queue/journal/lease states, and cursor relationships without cursor values; they exclude note content, vault and file names, paths, credentials, commit IDs, Git objects, packfiles, stacks, and raw logs. Changing the backend URL or expanding the diagnostic schema turns sharing off until consent is renewed. Use **Send troubleshooting snapshot now** to report the current classifications without starting or interrupting sync.

No visible vault `.git` directory is created.
