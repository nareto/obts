# OBTS References

An OBTS reference names a note, a canvas, a line range or a set of canvas nodes with one string that
works in Obsidian and in the OBTS Bridge. The normative behaviour lives in
[`OBTS-BRG-REF-001`](../architecture/contracts/persistence.md); this page is the human-readable copy.

## Uid

Every note and canvas carries a stable `uid`: a 26-character uppercase ULID over the alphabet
`0123456789ABCDEFGHJKMNPQRSTVWXYZ` (`^[0-9A-HJKMNP-TV-Z]{26}$`), for example
`01JF8Z3T9K4Q7X2V6MB1NC5RTA`.

| File | Where the uid lives | Notes |
| --- | --- | --- |
| Markdown `.md` | `uid` in YAML frontmatter | Read and written as ordinary frontmatter |
| JSON Canvas `.canvas` | `metadata.frontmatter.uid` | Same place the canvas keeps its `tags` and `created_by` |
| Bases `.base` | — | No frontmatter, so no uid |

- The Obsidian plugin assigns a uid to new notes and canvases, and one command adds uids to every note
  and canvas that lacks one as a single history entry.
- The Bridge assigns a uid to every Markdown or canvas file it creates unless the submitted content
  already carries one, and reports the resulting uid in the create receipt.
- Reads return the uid the file carries. The file's own frontmatter is authoritative; the SQL backend
  keeps a derived `vault_files.uid` for canvases only because a canvas body is not retained there, and
  that column is rebuilt from the file.

## Link grammar

```
obsidian://obts?uid=<ulid>[&lines=<start>-<end>][&vault=<name>]
obsidian://obts?path=<percent-encoded path>[&nodes=<id1>,<id2>][&vault=<name>]
```

| Parameter | Required | Meaning |
| --- | --- | --- |
| `uid` | one of `uid`/`path` | The file's uid |
| `path` | one of `uid`/`path` | Vault-relative path, for a file that has no uid yet |
| `lines` | no | 1-based inclusive line range: `12` or `12-18` |
| `nodes` | no | Comma-separated canvas node ids, at most 500 |
| `vault` | no | Vault name, when more than one vault is known |

- Exactly one of `uid=` and `path=` is required; both together is an error.
- `lines` and `nodes` are mutually exclusive: a selection is either a line range or a set of nodes.
- Values are percent-encoded; `,` inside `nodes` may stay literal (`%2C` is accepted too).
- Unknown, repeated or malformed parameters are rejected, not guessed.
- A bare uid (26 characters, no `/` and no `.`) is accepted anywhere a file id is taken, alongside
  paths.
- Anything else that is not a link keeps its ordinary meaning: a vault-relative path, byte for byte.

## Line ranges

Line numbers are **body** lines, 1-based and inclusive: Obsidian's editor hides frontmatter, so the
plugin counts the lines the user sees. A range that extends past the end of the file is clamped to
the last line rather than rejected, and the read reports `truncated: true`.

## Reading a reference through the Bridge

`get_vault_file` (MCP) and `GET /api/v1/vault-files/{id}` (REST) accept a path, a bare uid or a link.

- Without a selection the response is the file: `id`, `path`, `uid`, `revision`, `content`,
  `content_sha256`, `file_type`, timestamps and `size_bytes`.
- With `lines` or `nodes` the response adds a `selection` block and omits `content`, unless the caller
  passes `include_content` (`?include_content=true` on REST). `revision` stays the whole-file revision.

`selection` for a line range:

```json
{"kind": "lines", "start": 12, "end": 18, "text": "…selected lines…", "truncated": false}
```

`selection` for canvas nodes:

```json
{"kind": "nodes", "nodes": [{"id": "n1", "type": "file", "file": "Attachments/Diagram.png"}],
 "edges": [], "missing_nodes": ["n9"]}
```

`edges` holds the edges whose two endpoints are both selected; node ids the canvas no longer carries
are reported in `missing_nodes` instead of failing the read, because references age.

## Error cases

| Situation | MCP | REST |
| --- | --- | --- |
| Malformed link, both `uid` and `path`, both `lines` and `nodes`, unknown parameter | `isError` | `400` |
| `lines` on a canvas, `nodes` on a note | `isError` | `400` |
| A selection on a surface that reads or writes the whole file | `isError` | `400` |
| No readable file carries the uid | not found | `404` |
| Several readable files carry the uid | ambiguity listing the readable candidates | `409` |
| The reference belongs to another vault | rejected | `400` |

Policy applies exactly as it does to a path: a reference to a file in a denied folder, or to a note
carrying a denied tag, is refused like any other access to it, and an ambiguity never lists a file the
caller cannot read.

## Images

An image attachment (`png`, `jpg`, `jpeg`, `gif`, `webp`) can be named by the same reference. Reading
it returns the bytes and their MIME type on REST, and an MCP `image` content block after the metadata
text block. `include_images` on a note or canvas read also returns the images the file displays, in
document order and capped by configuration. An image is unreadable when a note or canvas the caller's
context cannot read embeds or links it. See [`OBTS-BRG-IMG-001`](../architecture/contracts/persistence.md).
