# OBTS references

An OBTS reference is one string that names a note, a canvas, a line range, an exact character range or a set
of canvas nodes. It works as a clickable `obsidian://` link in Obsidian and is accepted by the OBTS Bridge
wherever a tool takes a file id, alongside a vault path or a bare uid.

The normative behaviour lives in [`OBTS-BRG-REF-001`](../architecture/contracts/persistence.md) for the
reference and read semantics and in [`OBTS-BRG-IMG-001`](../architecture/contracts/persistence.md) for
the images a reference can return. This page is the human-readable form of both, written so that the
plugin, the bridge and agent code can be built against one description.

## Uids

A uid is a [ULID](https://github.com/ulid/spec): 26 characters of Crockford base32, uppercase, with a
48-bit millisecond timestamp first and 80 random bits after it. It has no `I`, `L`, `O` or `U`:

```
^[0-9A-HJKMNP-TV-Z]{26}$
```

Example: `01JF8Z3T9K4Q7X2V6MB1NC5RTA`.

| File | Where the uid lives | Notes |
| --- | --- | --- |
| Markdown note (`.md`) | YAML frontmatter key `uid` | Read and written as ordinary frontmatter |
| JSON Canvas (`.canvas`) | `metadata.frontmatter.uid` | Same place the canvas keeps its `tags`, `created_by` and `created` |
| Bases (`.base`) and every other file | none | No frontmatter, so no uid. A file the Bridge does not parse is still readable by path, and never by uid |

A note or canvas gains its uid in one of four ways:

- the Bridge assigns one when it creates the file, unless the submitted content already carries one
  (a template may carry its own), and reports the resulting uid in the create receipt;
- the plugin assigns one to a new note or canvas as soon as it appears in the vault, and never rewrites
  a file it applied from the server. When it gives a uid to a canvas created in this vault on this
  device, the same write also records `metadata.frontmatter.created` in the bridge's format
  (`2026-12-28T12:33:29+01:00`, local time with offset and whole seconds), unless the canvas already
  carries a `created` value. An older canvas that is only edited, a file applied from the server,
  **Add missing uids to notes and canvases** and **Copy obts reference** add no `created` date; new
  Markdown notes keep their existing frontmatter;
- the owner runs **Add missing uids to notes and canvases**, which covers files that predate the plugin,
  including files in folders or under tags that an agent context cannot read, and lands as one commit;
- **Copy obts reference** assigns one on the spot when the file it copies a reference for has none,
  because a `path` reference dies at the next rename. It does not do that when an editor holds unsaved
  text for the file: a uid written behind that buffer would be lost at the editor's next save, so the
  reference names the path instead and says so.

Reads return the uid the file carries: every Markdown and vault-file read, and every row of a listing
or graph read (`query_notes`, recents, Base rows, neighbors and backlinks), so a listed note can be
named by its uid on the next call. The file's own frontmatter is authoritative; PostgreSQL keeps a
derived `vault_files.uid` for non-Markdown files only because a canvas body is not retained there, and
that column is rebuilt from the file.

Uids are not enforced to be unique. A copied note keeps the uid of the original, and the owner resolves
that at any time with the bulk command: the file with the earliest `created` frontmatter keeps the uid
(falling back to modification time, then path order) and the others are re-assigned. Until then a
reference to a shared uid is ambiguous, and the Bridge answers it with the readable candidate paths
instead of picking one.

## Grammar

```
obsidian://obts?uid=<ULID>[&lines=<range>][&vault=<name>]
obsidian://obts?path=<percent-encoded vault path>[&nodes=<id1>,<id2>][&vault=<name>]
obsidian://obts?path=<percent-encoded vault path>&nodes=<id>&lines=<range>
```

| Parameter | Required | Meaning |
| --- | --- | --- |
| `uid` | one of `uid`/`path` | The file's uid |
| `path` | one of `uid`/`path` | Vault-relative path, for a file that has no uid yet and for tools that must not write to the vault |
| `lines` | no | A 1-based inclusive range in a Markdown note or Bases file (`18`, `12-18`) or an exact character range (`12:5-12:80`); with one canvas node id, the same range inside that node's text |
| `nodes` | no | Comma-separated canvas node ids, each `[A-Za-z0-9_-]{1,128}`, at most 500 |
| `vault` | no | Vault name, when more than one vault is known |

- Exactly one of `uid=` and `path=` is required; both together is an error.
- `lines` and `nodes` are mutually exclusive except in one case: `lines` with exactly one node id selects
  that canvas node's `text` (see [text inside a canvas node](#text-inside-a-canvas-node)). `lines` with
  several node ids is an error.
- Percent-encoding applies to every value, `uid`, `path` and `vault` included. Each node id is encoded
  separately and the ids are joined with `,`; a parser accepts `%2C` as the separator too, so a link
  written by another tool still parses. `%3A` is accepted wherever a `lines` range carries a `:`.
- A `lines` range must start at 1 or above and must not end before it starts: a column range compares its
  columns too, so `12:80-12:5` is invalid.
- Either both endpoints of a range carry a column or neither does: `12:5-14` and `12-14:2` are invalid.
- Unknown, repeated or malformed parameters are rejected rather than guessed, so a typo cannot silently
  drop a selection.
- A bare uid — 26 characters, no `/` and no `.` — is accepted anywhere a file id is taken. Anything
  else that is not a link keeps its ordinary meaning: a vault-relative path, byte for byte.
- A `path` is vault-relative and carries no leading slash. The Bridge tolerates one and strips it.

Examples:

```
obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA
obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&lines=12-18
obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&lines=12:5-12:80
obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&nodes=8f2a1c,b71e40
obsidian://obts?path=Areas%2FProject%2Fbrief.md&lines=4
obsidian://obts?path=Areas%2FBoard.canvas&nodes=8f2a1c&lines=2:1-2:9
obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&vault=Notes
```

### Line ranges

Line numbers are **file** lines, 1-based and inclusive: line 1 is the file's first line, frontmatter
included, which is the first line Obsidian's editor shows and the first line of the `content` the same
read returns. A reference therefore counts the same lines as the editor it was copied from, even when a
note carries frontmatter. A range that runs past the end of the file is clamped to the last line rather
than rejected, and a read reports `truncated: true`.

A character range such as `12:5-12:80` names characters 5 through 80 of line 12, both inclusive: one
sentence instead of its whole paragraph. Columns are 1-based and counted in **Unicode code points**, not
bytes and not UTF-16 units, so `é` is one column and an emoji is one column although it is two UTF-16
units. A multi-line range runs from `L1:C1` through `L2:C2` inclusive and keeps the newlines between its
ends; `12:5-12:5` is a single character. A column past the end of its line clamps to the line's end, a
line past the end of the text clamps to its last line, and either clamp sets `truncated: true`. A start
column past the end of its line selects nothing from that line rather than its last character.

### Text inside a canvas node

`nodes=<id>&lines=<range>` addresses the `text` of one text node, with the same range forms and the same
code-point columns. Lines count from 1 within that node's text, which has no frontmatter concept. Only a
`type: text` node has text to select: a text range on a file, link or group node, or on a node id the
canvas no longer carries, is a `400`.

## Obsidian

The `obsidian://obts` handler opens the file the reference names and then selects the text range or the
canvas nodes.

- A `vault` that is not the open vault is refused with a notice naming both vaults, instead of opening a
  same-named file from another vault.
- A character range is selected in the editor as that exact range, code points converted to the editor's
  own offsets. A node text range opens the canvas, selects the node, puts it in editing mode and selects
  the range inside the node's embedded editor. Obsidian has no public API for that, so the handler reads
  the internal canvas objects defensively: `canvas.nodes` is a map of node objects, `canvas.selection`
  holds those same objects (not ids), selection goes through `canvas.selectOnly(node)` and
  `canvas.deselectAll()`/`canvas.select(node)`, `node.startEditing()` sets `node.isEditing`, and the
  node's editor is at `node.child.editMode.editor`. When that shape is not what it expects, or the node
  is not a text node, it selects the node alone and says so in a notice.
- Node ids the canvas no longer carries are reported (`3 of 5 selected nodes are not on this canvas`)
  instead of failing the whole reference, because a reference ages.
- Only notes and canvases are opened, which is what a uid reference can point at; a `path` reference is
  resolved literally, matching the Bridge, rather than through Obsidian's link resolution.

**Copy obts reference** is a command, an editor context menu item (carrying the selected lines) and a
file context menu item. It copies the `uid` form with `&lines=`, a character range when the selection does
not cover whole lines, `nodes=<id>&lines=` when the selection is inside a canvas text node, and `&nodes=`
for selected canvas nodes. It falls back to the `path` form — with a notice — when the note has an editor
holding unsaved text, because assigning a uid there would be dropped by that editor's next save. The
canvas selection and the edited node are read from the internal `view.canvas` objects, which Obsidian
exposes no public API for; when that shape is unavailable the command degrades to a file reference (or a
whole-node selection) plus a notice.

The plugin omits `vault` from the links it builds, because Obsidian exposes no list of open vaults and a
link built there cannot know whether it is ambiguous. The parameter is accepted and honoured by the
handler and by the Bridge, which is what other producers (an agent, for example) use it for.

## Bridge reads

`get_vault_file` (MCP) and `GET /api/v1/vault-files/{id}` (REST) accept a path, a bare uid or a link;
so do `get_neighbors`, `edit_vault_file`, the `obts-bridge://files/{id}` resource, and the REST note,
notes/get, neighbor, backlink, vault-file, context-seed and create-template surfaces.

- A reference is resolved before the existing admission, policy and write code and changes none of it: a
  uid resolves to the single file the caller's context may read, so a file in a denied folder or with a
  denied tag is refused exactly as it is by path. No readable target is a `404` for a read and the
  ordinary policy denial for a write. Several readable targets are a `409` that lists only the readable
  candidate paths, so a duplicate uid can neither silently select a file nor disclose an unreadable one.
- A `vault` value the Bridge cannot confirm as its own is refused rather than resolved against the wrong
  vault.
- Without a selection the response is the file: `id`, `path`, `uid`, `revision`, `content`,
  `content_sha256`, `file_type`, timestamps and `size_bytes`.
- With `lines` or `nodes` the response adds a `selection` block and **omits** `content`, unless the
  caller passes `include_content` (`?include_content=true` on REST). `revision` and `content_sha256`
  stay whole-file: a partial body beside a whole-file revision would invite a destructive whole-file
  replace.
- A write tool refuses a reference that carries a selection, and a line selection on a canvas, a node
  selection on a note, a text range on a node that is not a text node or that the canvas no longer
  carries, or any selection on a surface that takes or writes the whole file is a `400`.
  A file the Bridge does not parse (`.js`, `.json`, `.css`, binaries…) has no parsed body to select
  from, so any selection on it is a `400`; read it whole and address it by path.

`selection` for a line range:

```json
{"kind": "lines", "start": 12, "end": 18, "text": "…selected lines…", "truncated": false}
```

`selection` for a character range inside a note adds the columns, which are 1-based, inclusive and
counted in Unicode code points:

```json
{"kind": "lines", "start": 12, "end": 12, "start_column": 5, "end_column": 80,
 "text": "…characters 5 to 80 of line 12…", "truncated": false}
```

`selection` for a range inside one canvas text node names the node and carries the same fields:

```json
{"kind": "node_text", "node_id": "8f2a1c", "start": 2, "end": 2, "start_column": 1,
 "end_column": 9, "text": "…the node's first line, characters 1 to 9…", "truncated": false}
```

`selection` for canvas nodes:

```json
{"kind": "nodes", "nodes": [{"id": "n1", "type": "file", "file": "Attachments/Diagram.png"}],
 "edges": [], "missing_nodes": ["n9"]}
```

`edges` holds the edges whose two endpoints are both selected; node ids the canvas no longer carries are
reported in `missing_nodes` instead of failing the read, because references age.

## Bridge writes

The tools that change a file rather than read it take the same file id: `move_vault_file`,
`rename_vault_file`, `delete_vault_file` and `update_vault_file_tags` (REST
`POST /api/v1/vault-files/move`, `…/rename`, `…/delete`, `…/tags`; MCP tools of the same names), and
the `move_file`, `rename_file`, `delete_file` and `update_tags` items of `apply_vault_changes` (REST
`POST /api/v1/vault-changes`).

- A selection is refused: a reference must carry neither `lines` nor `nodes`, because these tools read
  and write the whole file.
- A uid resolves to the one readable file that carries it, exactly as on a read, before the write's own
  right and policy checks run; nothing readable is a `404` and several readable targets a `409`.
- In a batch, each item's `id` is resolved against the vault as it stands before the batch, so a uid
  names the file's pre-batch path — exactly the path the batch plan keys that file by. An item that
  names a path an earlier item renamed is mapped back to its source the same way, so a batch may move,
  rename or retag a file it names by uid. A `delete_file` item names a file no other item of the batch
  touches.
- Folder operations (`create_vault_folder`, `rename_vault_folder`, `move_vault_folder`,
  `delete_vault_folder` and the folder batch items) take vault paths, not references: a folder has no
  uid.

## Images

An image attachment (`png`, `jpg`, `jpeg`, `gif`, `webp`; `svg` is not an image type here) can be named
by the same reference. Reading it returns the bytes and their MIME type on REST, with an `ETag` and a
conditional `304`, and an MCP `image` content block after the metadata text block — never base64 inside
`structuredContent`. `include_images` on a note or canvas read also returns the images the file displays,
in document order: canvas image file nodes, and `![[image.png]]`, `![](image.png)` and image wikilinks
in a note, resolved the way Obsidian resolves them. `nodes=` scopes both the selection and the images to
the selected nodes, and a text range inside one node scopes them to that node.

Images are never projected or indexed, and are hashed per read in their own
revision domain, so an image revision can never be accepted as a text revision. Their policy is path
policy — no frontmatter, no tags — plus one derived check: an image embedded or linked by a note or
canvas the caller's context cannot read is unreadable even when its own path is allowed. That check
reads a rebuildable attachment index and fails closed, and its denial is the ordinary non-disclosing
`404`. The per-call count, the downscaled long side, the per-image byte budget and the maximum decoded
source size are configuration (`images:`); a hit cap is reported as `images_truncated` and
`images_omitted`, a resize as `downscaled`, a budget that survives the resize attempts as
`byte_cap_exceeded`, and an animated GIF's first frame as `animated_truncated`.

## Error cases

The plugin names each of these to the user; the Bridge answers with its own status and message.

| Situation | Plugin | Bridge |
| --- | --- | --- |
| Not an `obsidian://obts` link, or another host | `not_obts_reference` | `400` |
| Neither `uid` nor `path` | `missing_target` | `400` |
| Both `uid` and `path` | `ambiguous_target` | `400` |
| A `uid` that is not a ULID | `invalid_uid` | `400` |
| `lines` that is not a line number, a line range or a character range, starts below 1, or ends before it starts | `invalid_lines` | `400` |
| A range that carries a column on one end only | `invalid_lines` | `400` |
| `lines` and `nodes` together with several node ids | `conflicting_selection` | `400` |
| A node id outside `[A-Za-z0-9_-]{1,128}`, or more than 500 of them | `invalid_nodes` | `400` |
| A parameter the grammar does not define | `unknown_parameter` | `400` |
| The same parameter twice | `duplicate_parameter` | `400` |
| An empty `vault` | `invalid_vault` | `400` |
| A percent-encoded value that does not decode | `invalid_encoding` | `400` |
| A selection on a surface that reads or writes the whole file | — | `400` |
| A text range on a node that is not a text node | selects the node instead, with a notice | `400` |
| A text range on a node the canvas no longer carries | selects the node instead, with a notice | `400` |
| No readable file carries the uid | not found | `404` |
| Several readable files carry the uid | ambiguity listing the readable candidates | `409` |
| A `vault` that is not the reader's vault | refused, naming both vaults | `400` |
| A line or column past the end of the text | clamped | clamped, `truncated: true` |
| Canvas node ids the canvas no longer has | reported to the user | `missing_nodes` |

An ambiguity never lists a file the caller cannot read, and a denial is never distinguishable from a
missing file.

## Where the two implementations differ

Both sides implement this grammar; three cosmetic differences remain and are not contract:

- the Bridge de-duplicates repeated node ids in `nodes=`, the plugin keeps the repeats (they select the
  same nodes);
- the Bridge strips a leading `/` from `path=` and the plugin resolves the path literally, so the
  documented no-leading-slash form is the one that works in both;
- an empty `vault=` is refused by the Bridge with its generic missing-target message and by the plugin
  as `invalid_vault`; both refuse it.
