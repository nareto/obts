# OBTS Bridge

OBTS Bridge is the agent-facing companion service for OBTS. It runs on a trusted host with a persistent headless vault, pairs through the normal OBTS device flow, and exposes the scoped REST and MCP capabilities used by coding agents.

## Runtime architecture

```text
Automation agents
       |
       | REST / MCP
       v
OBTS Bridge deployment
  Rust API, ACL, query and index process
       |
       | JSON-lines stdin/stdout
       v
  Node headless OBTS client
       |
       | normal device sync API
       v
OBTS server
```

The bridge image contains both runtimes from the same source revision. The Obsidian plugin and headless adapter instantiate the same mobile-safe client core; the Node adapter supplies filesystem and HTTP host ports without replacing sync or recovery behavior. Rust supervises the Node process. Node owns `.obts`, local Git, pairing, queues, pull/apply, recovery, and synchronization. Rust owns public authentication, `config.yaml` policy, SQL-first metadata/ACL/query planning, selected attested body reads and writes, input-limited parsing and leased, generation-guarded embedding workers, PostgreSQL/pgvector, REST, and MCP. Rust never mutates `.obts/**`.

## Persistent state

The headless client directory is critical device state. It can contain the only copy of a pending agent edit and must not be discarded or replaced as index recovery.

PostgreSQL contains mixed state. Parsed frontmatter, tags, aliases, links, a projection-produced normalized lowercase plaintext lexical index, optional language-neutral `tsvector` data, embeddings, block locations and hashes, per-file revisions/OIDs, policy-derived predicates, ACL-visible metadata, and the indexed-commit cursor are content-derived projection that can be rebuilt from verified headless state. Retained access/audit history is not reconstructable and must be preserved for its configured retention period. Raw Markdown, Bases content, legacy raw search-source columns and block bodies remain purged from PostgreSQL; exact bodies remain authoritative in the headless filesystem/Git. The derived lexical index intentionally retains normalized body-derived plaintext in the DB and any backups that capture it. It is not raw Markdown, must not be an exact-read/snippet source, and requires content confidentiality controls. Migration 0020 introduces the separately produced lexical representation and invalidates old complete-file markers, including same-commit upgrades, without changing the old cursor or audit records. Config.yaml/runtime auth is the sole ACL-policy authority; PostgreSQL only executes predicates derived from the current policy. PostgreSQL is not loaded as a full startup snapshot and is never the fallback body source.

Node reports an immutable `local_head` plus a metadata-only path/blob-OID manifest and add/modify/delete delta from the durable indexed commit. Clean idle generations do not enter the child or filesystem projection paths. SQL selects foreground caller-authorized metadata/candidates in pages first. While holding the shared client/filesystem lock, Rust acquires only selected bodies, verifies path identity plus expected revision/OID, parses input within the per-file limit, writes normal bounded batches or owned oversized singletons as specified below, releases body and driver/payload work, and advances the PostgreSQL cursor only after every required row through the target succeeds, except that a deterministic per-file rejection quarantines that file instead of blocking the cursor. Background projection has no requesting principal and indexes every supported synced note, including private notes. A caller denial remains 403/404 and does not dirty global projection; source-integrity or transient storage failure drains acquired leases, retains the cursor, and fails readiness closed. A deterministic per-file rejection is quarantined as described below without failing readiness. A crash replays idempotently from the old cursor, including when a later target reverts an already-partially-projected change.

The supported corpus total is not an admission limit. One supported file may be fully parsed, but the configured per-file input-byte limit remains a hard support boundary; arbitrary gigantic single-file streaming is not promised. Hard guarantees cover input bytes, finite body ownership, normal encoded-batch payload/row count and singleton concurrency. Parser trees, normalization/encoding expansion, derived singletons, response metadata and driver copies require separate costing/measurement; no numerical hard singleton-byte ceiling or RSS bound is claimed. Body drift, missing/source access failure, parse/read failure, transient database/batch failure, or an unhealthy cursor remains fail-closed with `503`, releases/drains in-flight work, retains the prior cursor and audit history, and never creates an all-text memory fallback. A deterministic per-file projection failure — a row-manifest mismatch, or a data exception (SQLSTATE class 22) or integrity violation (class 23) raised by that file's own rows; a timeout, a conflict or an unavailable database stays a transient failure and keeps the retry — quarantines only that file: its derived rows are removed, the remaining files and cursor publish, readiness returns to ok, and the file retries only when its revision changes or it is deleted. The detailed status reports each quarantined path and failure code, showing the path only to the admin context and a path hash to other callers; the redacted status surface exposes neither. Caller authorization denial is deliberately excluded from this failure path and keeps its existing 403/404 response. Repeated child process failures use bounded exponential backoff and open a restart circuit that pauses automatic restarts for a configured cooldown and then attempts supervised recovery; success clears the circuit and the failure window, and restarting the bridge resets it immediately. Status and Prometheus metrics expose fixed-cardinality child, projection-failure, and audit-freshness counters.

## Headless administration

Every client-core action needed without Obsidian is available through the JSON-lines adapter and the authenticated admin REST endpoint:

```text
POST /api/v1/admin/headless/command
X-Api-Key: <token mapped to the admin context>
Content-Type: application/json

{"command":"read-state","arguments":{}}
```

Supported commands include pairing, onboarding analysis/completion, synchronization, event polling, rename, unpair, local pairing reset, server replacement/rebuild recovery, queue inspection, state inspection, and `reset-index-projection`. The last command clears only the derived commit cursor so the next worker pass performs an explicit full projection rebuild; it never changes the vault or `.obts` state. Destructive commands remain explicit one-shot operations; they are not persistent startup configuration.

Long headless operations emit redacted startup and operation progress events. `client.request_inactivity_timeout_seconds` (default 300) bounds silence between closed-schema protocol messages rather than total command duration during startup recovery, request writes, and response reads; each valid progress event resets the inactivity window. `client.headless_startup_timeout_seconds` (optional, minimum 1; defaults to `request_inactivity_timeout_seconds`) bounds silence while waiting for the child's startup `ready` line, renewed by each valid startup progress event, so a short request window never bounds process launch and a genuinely stalled startup still fails closed. `client.foreground_write_timeout_seconds` (default 120, minimum 1) bounds how long a foreground write waits for healthy filesystem ownership. Authenticated MCP clients can call `get_status` to inspect redacted readiness, dependency state, and headless availability, including during degraded readiness; it does not require read or write capabilities. Child stdout frames are capped at 1 MiB; `read-index-delta` inventories are returned in cursor-bound pages below that cap and reassembled under the Bridge filesystem lock. State events precede their correlated response, are schema-checked, and are limited to one per request; missing or extra protocol fields fail closed. Invalid, unrelated, oversized, cancelled, or silent child traffic is quarantined and restarted through the bounded circuit, while onboarding and transfer authority remains in the Node client's durable `.obts` journals rather than Rust memory.

## Local change hints

A single-file write records one hint (`record-local-change`) and lets the maintenance supervisor capture it on its next tick. A multi-file operation records one queue entry for the whole batch with `queue-local-changes`:

```json
{"paths":["Notes/Inbox/Note.md"],"rename_pairs":[{"source_path":"Notes/Old.md","destination_path":"Notes/Inbox/Old.md"}],"directories_changed":true,"commit_trailers":[{"key":"Obts-Origin","value":"bridge batch"},{"key":"Obts-Batch","value":"0190f3c1"}]}
```

- `paths` are ordinary file hints; they are merged with whatever the queue already holds. A deleted file is an ordinary hint too: the client finds it gone and records the deletion.
- `rename_pairs` are proven source/destination pairs. The client validates lineage against the local tree and records a rename proposal, so history shows one rename rather than an unrelated delete and add. An unprovable pair degrades to ordinary delete and add obligations, exactly as a watcher-observed rename does.
- `directories_changed` reconciles folder state from disk, which is how a folder created through the bridge becomes a durable directory intent: an empty folder exists only as `.obts/directory-state.json` state until it is pushed as a directory proposal with the same upload as the file changes.
- `commit_trailers` name the operation in history. Each entry is `{key, value}`: the key is 1-64 letters, digits or dashes and the value is one trimmed line of at most 200 characters, because both become lines of a commit message. Pending trailers wait in the queue and are appended once, as a trailing block, to the local commit that captures the batch; a capture that finds nothing to commit keeps them for the retry, and a later unrelated commit never inherits them. Several batches captured together contribute one set of trailers each.

Because the hint is a queue entry rather than a synchronous sync, the guarantee is one queue entry and one commit per batch, reached within one maintenance interval (`client.scan_interval_seconds`, default 2s), never synchronously. A batch that renames or deletes files, or that exceeds the hinted-capture path limit, disables the hinted fast path and is captured by the whole-vault inventory, which still produces one commit for the batch.

The hint is one line of the JSON-lines protocol, and the client reads at most 1 MiB per line. A batch or folder operation whose hint would be longer is refused before anything is written, rather than applied and left for the next inventory to split into unrelated commits.

## Write admission and retry guidance

Foreground create and edit operations share one admission deadline across queued Bridge writer, per-file (where applicable), and headless/filesystem ownership. The default is 120 seconds, configured by `client.foreground_write_timeout_seconds`; it is separate from the child protocol inactivity timeout. Ordinary reads do not wait behind an admitted writer waiting for maintenance. A timeout or cancellation before ownership leaves bytes and the healthy child untouched; cancellation of an in-flight child protocol request still quarantines that child. Whole-file revision/CAS checks remain mandatory and reject changes that occurred while queued.

Busy admission errors suggest a one-second status poll; an unavailable/recovering child suggests two seconds; a paused restart circuit reports its remaining supervised cooldown. These are polling hints, not completion guarantees. MCP text and `structuredContent.retryAfterSeconds` agree, and REST `Retry-After` follows the same metadata. MCP `get_status` reports `readiness: ok|degraded`, safe dependency states, `headless.status`, `retryAfterSeconds`, `admissionTimeoutSeconds`, and a redacted `maintenance` classification. REST `/api/v1/status` retains its existing detailed status response shape; maintenance classification is added to MCP `get_status` only. Healthy busy synchronization alone is not degraded readiness. For a legacy catch-up marked `blocked`, copy the edited files outside the vault, restore affected paths to the post-apply bytes using local history or the retained recovery bundle, resume sync, and reapply the copied edits after catch-up completes. Keep the catch-up journal and recovery evidence until the final proposal is safely queued. This authenticated tool remains available during projection/database/recovery degradation and exposes no vault counts, paths, content, context statistics, or configuration details. `_meta.sync_status` remains read freshness, not recovery state. Client request timeouts should leave room for the configured admission budget and the ensuing bounded write.

## Read availability

Read admission uses the SQL projection guard and captures `X-OBTS-Sync` (REST) or `_meta.sync_status` (MCP) at that point. Healthy synchronization can report `pending` while reads remain available; successful Bridge writes become readable immediately after their local projection finishes. An unknown or incomplete projection, stale authorization state, or failed publication fails closed with a retryable `503`. If a selected file's bytes no longer match its attested revision, that operation retries while unrelated reads may continue. Foreground writes have bounded admission to the shared headless lock so a busy sync process does not make read traffic wait.

## Authorization contexts

Every API and MCP token names a context in `contexts:`. A context is a set of independent rule lists, one per right:

| Right | Operation | Evaluated on |
| --- | --- | --- |
| `read` | reads, listings, graph, search, export | the file |
| `create` | `create_vault_file`, including a chosen destination folder | the destination file path |
| `edit` | `edit_vault_file` | the file |
| `move` | `move_vault_file` | the source file and the destination folder |
| `rename` | `rename_vault_file` | the file |
| `delete` | `delete_vault_file` | the file |
| `tag` | `update_vault_file_tags` and batch tag items | the file plus the tag under test |
| `folders.create`, `folders.rename`, `folders.move`, `folders.delete` | the four folder operations | the folder path, and for rename and move also the destination folder |

Each right is an ordinary list of rules. A rule is either an allow rule or a deny rule and may carry conditions; a deny rule that matches wins over every allow rule, and an operation with no matching allow rule is refused. No right implies another: a context without a rule list, or with an empty one, cannot perform that operation, whatever its other rights are. `edit` does not grant `rename` and nothing grants `delete` but a `delete` rule. The tools a context cannot use are not advertised by MCP discovery.

Rule conditions available on every right:

- `path_prefix` and `path_prefixes`: vault-relative path or folder prefix.
- `path_glob`: a glob on the vault-relative path. `*` stays inside one path segment and `**` crosses segments, so `"**/Archive"` selects folders named `Archive` at any depth.
- `extensions`: the file extensions a rule applies to, lowercase and without the dot (`[md, base, canvas]`). It is valid only on the file rights `read`, `create`, `edit`, `rename` and `delete`; config validation rejects it on `move`, `tag` and `folders.*`, and it never matches a folder target, because a folder has no extension. The condition always narrows the rule, including a rule that also says `default: true`: such a rule means every path carrying one of the named extensions. This is how an automation context stays on notes while a separate deployment context writes plugin bundles. A rule that names no `extensions` covers every file its other conditions match, [images](#image-attachments) included, on every right, because the condition means the same thing for every file type and for reads: `create: [{allow: {default: true}}]` allows images, and a rule with `extensions: [md, base, canvas]` does not.
- `min_depth` and `max_depth`: bounds on the number of `/`-separated path segments. The vault root is 0, a top-level folder is 1 and `Projects/2026` is 2; a file path counts its file name, so `Projects/2026/Note.md` is 3.
- `tags_all`, `tags_any`, `tags_none`, `created_*`, `updated_*`, `owner` and `title_regex`: note state. A folder target carries only a path, so a rule with any of these conditions never matches a folder operation. The tags these conditions read are the note's frontmatter `tags` plus the inline `#tags` in its body, and an inline tag is read the way Obsidian reads it: a `#` at a line start or after whitespace, followed by Unicode letters and digits plus `_`, `-` and `/`, with at least one character that is not a number. So `#inbox`, `#v2` and `#2026-plan` are tags while `#199` is not, and a `#` inside a code span, a code block, a raw HTML block or an inline HTML tag opens no tag (`style="color: #fff"` and a fence's shell comment contribute nothing). A rule naming a purely numeric tag therefore only matches a frontmatter tag of that name.
- `tag_patterns`: tag globs for the `tag` right only, matched case-insensitively against the tag being added or removed. Config validation rejects `tag_patterns` on other rights and rejects a tag allow rule without patterns, so a note-shaped rule can never silently grant every tag. A tag *deny* rule without `tag_patterns` denies every tag write it matches by path or note state.
- `add_tags`, `set_owner` and `preserve_tags`: metadata a `create` or `edit` rule applies. Protected tags are the ones a matching rule lists in `preserve_tags`; they are re-added on edit and cannot be removed by an edit or a tag-only write. Tags that every context must add go in `new_note.add_tags` instead (see [Tags on every new note](#tags-on-every-new-note)).

The vault root is the folder path `""` at depth 0. A file move whose destination is the root is decided by the `move` rules on that folder, and a folder moved to the top level, like a top-level folder created, renamed or deleted, is decided by the `folders.*` rules on its top-level path, at depth 1. Only policy decides them, and `min_depth` is how a context is kept off them. `min_depth: 1` on `move` keeps files out of the root and `min_depth: 2` on `folders.*` keeps top-level folders as they are. A glob such as `"**/*"` matches the root too, so it cannot exclude it.

Example, locking top-level folders while allowing subfolders:

```yaml
contexts:
  example:
    move:
      - deny:
          path_prefix: Areas/Archive/
      - allow:
          min_depth: 1
    tag:
      - deny:
          tags_any: [personal]
      - allow:
          tag_patterns: ["space/*"]
    folders:
      create:
        - deny:
            path_prefix: Areas/Archive/
        - allow:
            min_depth: 2
      rename:
        - allow:
            min_depth: 2
      move:
        - allow:
            min_depth: 2
      delete:
        - allow:
            min_depth: 2
```

Unknown rule and condition keys fail closed at config load, so a typo cannot silently widen or narrow a policy.

A context may move files it can read but cannot edit: `move` is independent of `edit`, and so are `rename` and `delete`.

Example, a deployment context that may only write plugin bundles:

```yaml
contexts:
  plugin_deploy:
    read:
      - allow:
          path_prefix: ".obsidian/plugins/wingman/"
    create:
      - allow:
          path_prefix: ".obsidian/plugins/wingman/"
          extensions: [js, json, css]
    edit:
      - allow:
          path_prefix: ".obsidian/plugins/wingman/"
          extensions: [js, json, css]
    folders:
      create:
        - allow:
            path_prefix: ".obsidian/plugins/wingman"
```
 A rename or a folder operation never crosses into or out of files or folders the context cannot read, and a folder rename or move is refused, without naming them, when the folder contains a file the context cannot read.

## Write semantics

Rust validates the effective ACL, prepares the complete candidate content, and writes ordinary vault files atomically. It then wakes the headless client, which detects the change and processes it through the normal OBTS commit, queue, push, merge, conflict, and recovery path.

Every exact note/file read and successful write receipt returns an opaque whole-file `revision` (`v1:sha256:...`). Every existing-file mutation, including metadata-only and tag-only edits and deletes, must return that value unchanged as `expected_revision`. Missing preconditions return HTTP 428, stale preconditions return HTTP 412, and unknown mutation fields are rejected. The bridge compares the token against the authorized exact raw bytes before transformation and then carries the internal source revision to the atomic filesystem CAS seam; create-if-absent remains exclusive and does not take a revision. `content_sha256` remains informational and cannot authorize a write.

Bridge-generated Markdown frontmatter `created` (on creation) and `updated` (on edits) use RFC3339 with whole-second precision and the runtime's local numeric UTC offset, for example `2026-10-03T05:28:26+02:00`. Existing `created` values are preserved on edits; this does not migrate older timestamps or change API/database timestamp serialization or date-based filename generation.

New-file names are generated from the request `title` through `new_note.path_template`. `{title}` is limited by `new_note.max_title_length` (default 200 bytes) and `{slug}` by `new_note.max_title_slug_length` (default 60 bytes). A longer value is cut at a word boundary, or at a character boundary when a single overlong word leaves no usable boundary. Create receipts report the final `title` (the file name without folder or extension) and `title_truncated`, so callers can tell when a title was shortened.

Bridge writes Markdown, Bases and JSON Canvas (`file_type: canvas`) files as parsed formats. Canvas policy metadata lives in `metadata.frontmatter` (`tags`, `created_by`, `created`), so an agent can edit a canvas it created under the same owner and `ai-created` rules as a note. Created canvases are re-serialized with sorted keys and one node or edge per line; edits are stored verbatim but must stay valid JSON Canvas and keep the owner and protected tags.

`create_vault_file` also takes an optional exact `path` instead of a generated name. Its parent folder must already exist (create it with `folders.create`, possibly in the same batch), it is mutually exclusive with `folder`, and the path's own extension decides the file type, so `file_type` only applies to a generated name. A request whose `file_type` disagrees with the exact path is validated and created as the path's kind: Markdown content at a `.canvas` path is refused as invalid JSON Canvas, and canvas content at a `.md` path is created as Markdown.

### Opaque files

Every extension the bridge does not parse — `.js`, `.json`, `.css`, binaries and the rest — is an opaque file: the bytes are stored exactly as sent, with no managed frontmatter, no format validation and no projection. An opaque file has no `uid`, never appears in `vault_files`, search, queries, the graph or an export, and is read straight from disk on demand. `file_type` is `other` for it, and a read reports `encoding`:

- `encoding: text` with `content` when the bytes are valid UTF-8.
- `encoding: base64` with `content_base64` when they are not, because a JSON string cannot hold arbitrary bytes.

Writes carry the bytes the same way: `content_encoding: text` (the default) or `content_encoding: base64`. An opaque edit is a whole-content replace with `expected_revision` only — `content_patch`, `tags` and `metadata` are refused, and so is a `lines`/`nodes` selection on a read. An opaque file's `revision` is the whole-file revision of its bytes, reported by every read, so it is what a replace sends back as `expected_revision`; a path that is not there is the ordinary `404`. Image attachments are not opaque files: they have their own [read and write rules](#image-attachments). `.obts/**`, `.git`, the cache and workspace files, `.obsidian/plugins/obts/**` and any root-`.gitignore` match stay excluded.

An MCP read refuses a base64 body above 1 MiB so a large binary does not become model context; read it over `GET /api/v1/vault-files/{id}` instead.

Containers do not automatically inherit the host timezone. Configure the runtime with a named timezone and zoneinfo data (for example `TZ=Europe/Rome`), or mount the host's `/etc/localtime` read-only. Named zones supply daylight-saving transitions rather than a fixed offset. Recreate the container after changing a host timezone bind mount so it picks up the new file.

## References and uids

Every note and canvas the Bridge creates gets a stable ULID `uid` (Markdown `uid` frontmatter, canvas `metadata.frontmatter.uid`), a caller-supplied uid is kept, every note and vault-file read returns the uid the file carries, and every listing or graph row (`query_notes`, recent, Base rows, neighbors, backlinks) reports the uid of its file. Bases files carry none.

Every surface that takes a file id — the reads `get_vault_file`, `get_neighbors`, the `obts-bridge://files/{id}` resource and the REST note, neighbor, backlink, vault-file and context-seed surfaces; the writes `edit_vault_file`, `move_vault_file`, `rename_vault_file`, `delete_vault_file` and `update_vault_file_tags`; and the `move_file`, `rename_file`, `delete_file` and `update_tags` items of `apply_vault_changes` — accepts a vault-relative path, a bare 26-character uid, or an `obsidian://obts?uid=…|path=…&lines=…|nodes=…` reference. A `lines` value may be an exact character range (`12:5-12:80`) and, with one node id, a range inside that canvas node's text. Folder operations are the exception: a folder has no uid, so `create_vault_folder`, `rename_vault_folder`, `move_vault_folder`, `delete_vault_folder` and the folder batch items take vault paths. A uid resolves through the caller's policy before the normal admission path, so an unreadable target is `404` exactly like an unreadable path, and several readable targets are a `409` naming only the readable candidates. See [OBTS references](obts-references.md) for the grammar and the full error list.

A read through a reference that carries `lines` or `nodes` returns a `selection` block and omits `content` unless `include_content` is set; `revision` stays the whole-file revision. A selection cannot be edited, and every write tool refuses one. A batch item's `id` is resolved against the vault as it stands before the batch, so a uid names the file's pre-batch path, which is the path that batch's plan keys the file by. Line numbers are the file's lines, frontmatter included, exactly as Obsidian's editor numbers them and as the same read's `content` carries them, and an over-long range is clamped and reported as `truncated`.

## Link graph

A wikilink resolves where Obsidian resolves it: the path as written, the path with the `.md` the link may omit, then the file name, with the shortest path winning. Comparison folds case and Unicode normalization, the alias (`|alias`) and the heading or block reference (`#Heading`, `#^block`) name the same target, and embeds resolve like links. Resolution happens when the graph is read, not when a note is projected, so a link follows a target that is created, moved or renamed with no reindex in between, and a link whose target is not there is no edge.

`get_neighbors`, the `link_count` and `backlink_count` of a listing row, `backlinks` and its link context, the shortest path, context assembly, and the Base `file.links` column and `file.hasLink()` all read those resolved edges. A listing page resolves the links of its whole page in one batched pass, so its cost does not grow with the number of rows.

Resolution is vault-wide: a link points where Obsidian points it even when that target is a note the caller's context cannot read. Such an edge is omitted, exactly like a link whose target is not there — it is never re-pointed at another note with the same name, and no id, title or path of the unreadable target appears in a graph read, a link or backlink count, backlink context, a shortest path, or a Base `file.links` or `file.hasLink()` result. A link from a note the context cannot read is not a backlink of a note it can.

## Image attachments

`png`, `jpg`, `jpeg`, `gif` and `webp` attachments can be read, created, replaced, moved, renamed and deleted over REST and MCP. `svg` is not an image type here: an `.svg` file is an ordinary [opaque file](#opaque-files). Images are never projected or indexed. They are hashed per read in their own revision domain, distinct from a text revision, and every image read reports that revision: as the `ETag` over REST, as `revision` over MCP.

```yaml
images:
  enabled: true
  max_long_side: 1568          # px, the side a downscaled image is fitted to
  max_bytes: 1572864           # per returned image after downscaling (1.5 MiB)
  max_source_bytes: 33554432   # refuse to decode a larger original (32 MiB)
  max_write_bytes: 16777216    # largest image a write stores (16 MiB)
  max_per_call: 12             # images per read
  types: [png, jpg, jpeg, gif, webp]
```

### Reading images

Images are read through the same id surfaces as other files. REST returns the bytes with their `Content-Type` and an `ETag` (`304` on a matching `If-None-Match`); MCP returns an `image` content block after the metadata text block. `include_images` on a note or canvas read also returns the images the file displays — canvas image file nodes, and `![[image.png]]`, `![](image.png)` and image wikilinks in a note — resolved the way Obsidian resolves them. `nodes=` scopes both the selection and the images to the selected nodes; a text range inside one node scopes them to that node.

A downscaled image reports `downscaled`; a byte budget that survives the resize attempts reports `byte_cap_exceeded`; an animated GIF serves its first frame and reports `animated_truncated`. Reaching the per-call cap sets `images_truncated` and counts `images_omitted`; images the context may not read are omitted and counted in `images_denied`.

### Writing images

Images use the write operations of other files: `create_vault_file` (at an exact `path`), `edit_vault_file` (a whole-content replace), `move_vault_file`, `rename_vault_file`, `delete_vault_file`, and the `write_file`, `move_file`, `rename_file` and `delete_file` [batch](#batches) items. A folder rename or move carries the images inside the folder. Path policy, `expected_revision` and commits work as for every other file, so a replace and a delete need `expected_revision` (`428` without it, `412` when it is stale).

Moving or renaming an image rewrites the embeds, links and canvas file nodes that name it, as for a note. A moved note keeps its relative image links working. A rename keeps the image's extension.

The bridge checks the bytes and stores them exactly as sent. The file signature must be the type the extension names, and the image must decode as it does for a read (an animated GIF by its first frame), within the read limits (at most 8 × `max_long_side` pixels on a side, kept between 1568 and 16384, and 64 MiB of decode memory), so the bridge stores only images it can read back. Anything else is refused with `400` and nothing is written. `images.max_write_bytes` (default 16 MiB) bounds one stored image. When `images.max_source_bytes` or `client.projection_max_file_text_bytes` is lower, the lowest of the three applies. A larger image is refused with `413`. `images.enabled` and `images.types` bound writes as they bound reads.

A caller sends the bytes in one of two ways:

- As base64 (`content_encoding: base64`) in `create_vault_file`, `edit_vault_file` or a `write_file` item. Use this only for tiny images, because the base64 passes through the model's context and an MCP request body is limited to 2 MiB. A REST request body is limited by `writes.max_request_bytes` instead.
- Through an upload URL, which an agent uses for anything larger.

### Upload URLs

An upload URL lets a shell send the raw image file, so the bytes stay out of the model's context. The policy decision stays in the authenticated MCP session, and the shell never holds a credential.

The MCP tool `create_image_upload_url` takes `path` and, to replace an image, `expected_revision`. It checks everything but the bytes (the path, the image type, the `create` or `edit` right, the derived read check, the folder and the revision) and returns `path`, `upload_url`, `method` (`PUT`), `content_type`, `max_bytes` and `expires_in_seconds` (300). A shell then sends the file:

```sh
curl --fail-with-body -T diagram.png -H 'Content-Type: image/png' "$UPLOAD_URL"
```

The request needs no token or API key. The answer has `id`, `revision`, `status` (`created` or `updated`), `local_projection` and `operation_id`.

The URL is a capability for one write: one path, one content type, one size limit and one revision, for one request within five minutes. Whoever holds it can store an image at that path until it is used or expires, so treat it as a secret. The bridge keeps only a digest of the token, in memory, so a bridge restart invalidates the URL.

When the bytes arrive, the bridge checks the policy, the revision and the image type again under the ordinary write rules, so a policy that changed in between applies. Revoking the MCP token that requested the URL does not cancel it; the five minutes do. A request refused because of its `Content-Type` (`400`) or its `Content-Length` (`413`) leaves the URL usable. Any other outcome uses it up, and the agent asks for a new one. An unknown, used or expired URL is `404`.

The bridge builds the URL from the `Host` and `X-Forwarded-Proto` headers of the MCP request. A reverse proxy that terminates TLS, for example at `https://bridge.example`, must therefore pass both headers, and must accept request bodies up to `images.max_write_bytes`.

### Image policy

An image has no frontmatter, tags or owner: a rule with `tags_all`, `tags_any` or `owner: true` never matches it, while `tags_none` and `owner: false` hold for every image. `add_tags`, `set_owner` and `preserve_tags` do nothing for it, and a tag change on one is refused with `400`.

One derived check applies on top of the path rules: an image embedded or linked by a note or canvas this context cannot read is unreadable even when its own path is allowed. That check reads a rebuildable attachment index and fails closed. A read, replace, move, rename or delete of such an image answers the ordinary `404`. A new image whose name such a hidden file already shows is refused with `403`, whether or not an image exists at the path, because the image would appear in that file and this context could not read it back. The caller picks another name. The same `403` applies to the destination of a move or rename. A deny rule with `tags_all` or `tags_any` never matches an image, so the derived check, not the tag rule, is what protects the images of a note that the tag rule denies.

A rule that names [`extensions`](#authorization-contexts) has to name the image extensions to cover images. For example, `extensions: [md, base, canvas, png, jpg, jpeg, gif, webp]` in a `read` rule keeps notes and images readable and nothing else. To allow new images in one folder:

```yaml
contexts:
  example:
    read:
      - allow:
          path_prefix: "Attachments/"
          extensions: [png, jpg, jpeg, gif, webp]
    create:
      - allow:
          path_prefix: "Attachments/"
          extensions: [png, jpg, jpeg, gif, webp]
```

`extensions` is not valid on `move`, whose destination is a folder. To keep images out of a `move` rule, add a deny rule with `path_glob: "**/*.{png,PNG}"` and likewise for the other image extensions. `path_glob` is case-sensitive, unlike `extensions`, so list both spellings. A folder rename or move is decided by the `folders.*` rules, so a `move` deny on images does not stop a folder from carrying them.

## Batches

`apply_vault_changes` (REST `POST /api/v1/vault-changes`, MCP `apply_vault_changes`) applies many changes in one call:

```json
{"dry_run": false, "items": [
  {"op": "create_folder", "path": "Areas/Project"},
  {"op": "write_file", "path": ".obsidian/plugins/wingman/main.js", "content": "module.exports = {};\n", "expected_revision": "v1:sha256:..."},
  {"op": "move_file", "id": "Notes/Inbox/Note.md", "to_folder": "Areas/Project"},
  {"op": "rename_file", "id": "Notes/Inbox/draft.md", "name": "Inbox plan"},
  {"op": "rename_folder", "path": "Areas/Old", "name": "Archive"},
  {"op": "move_folder", "path": "Archive", "parent": "Areas"},
  {"op": "update_tags", "id": "Notes/Inbox/Other.md", "add": ["space/work"], "expected_revision": "v1:sha256:..."},
  {"op": "delete_file", "id": "Areas/Empty/Last.md", "expected_revision": "v1:sha256:..."},
  {"op": "delete_folder", "path": "Areas/Empty"}
]}
```

- Every item is the dedicated operation under the same right, and the batch grants no right of its own: `write_file` follows `create` (absent file) and `edit` (existing file), `move_file`, `rename_file` and `delete_file` follow `move`, `rename` and `delete`, folder items the `folders:` rules, tag items the `tag` right. The tool is advertised when the context has at least one of those rights.
- Items apply in a fixed order regardless of the order they are sent in: folder create, file write, file move/rename, folder rename/move, tag changes, file delete, folder delete. A folder created in the batch is therefore a valid destination for a file written or moved later in the same batch, and a folder can be deleted in the batch that moves or deletes everything it holds.
- A `delete_file` item always carries the revision of the bytes it deletes (`428` without it, `412` when stale), like a single delete. A file it deletes may not also be moved, renamed, written or retagged by another item of the batch.
- `write_file` is a create-or-replace of one whole file at an exact path and only accepts an opaque file or an [image](#image-attachments): Markdown, Bases and canvases keep `create_vault_file` and `edit_vault_file`, which preserve managed frontmatter, protected tags and the `updated` timestamp. A create needs no revision; a replace carries the revision of the bytes it replaces as `expected_revision`, because it is the same compare-and-swap as every other existing-file mutation — without it the item is refused with `428`, and a stale value takes the ordinary `412`, both outside the batch-failure path. Bytes identical to the current file are a no-op, so a redeploy of unchanged files commits nothing.
- Everything is validated before the first byte. One failing item fails the whole batch with nothing applied, and the failure names the item's index, operation and caller-known target. A missing or stale `expected_revision` keeps its own 428/412 status instead of becoming a batch failure.
- A successful batch is one filesystem batch, one local-change entry and one commit: the commit carries `Obts-Origin: bridge batch` and `Obts-Batch: <batch_id>`, and the response returns that `batch_id`. Several batches captured in one commit contribute one `Obts-Batch` trailer each.
- `dry_run: true` validates every item and applies nothing. Its summary reports how many items added each tag, how many files land in each destination folder (`""` is the vault root), the readable files whose content would change, the files a `write_file` item creates or replaces, and the files a `delete_file` item deletes (`deleted_files`).
- `writes.max_batch_items` (default 200) bounds one call; a larger batch is refused. `writes.max_request_bytes` (default 16 MiB) bounds the HTTP body, and `writes.max_opaque_file_bytes` (default 16 MiB) bounds one opaque file body; a body above either limit is a clear `413`.

`writes.max_batch_items` can be raised to a few thousand, so a large reorganization is a handful of commits rather than one per file. Its practical ceiling is the batch's local-change hint, which lists every changed path and every rename pair and must fit the 1 MiB headless protocol line (see [Local change hints](#local-change-hints)); a batch whose hint would not fit is refused before anything is applied, and a dry run reports the same refusal. With vault paths of about 60 characters, a deleted, written or retagged file costs about 65 bytes of hint and a moved or renamed file about 290, so one batch holds roughly 16,000 deletes or 3,500 moves; every file whose links a move rewrites adds its path. Cost grows with the batch too: validation reads every file the batch names, a batch that moves files reads every supported file in the vault once for its link rewrite, and the rollback journal keeps the original bytes of every file the batch changes or removes in memory until the batch is applied. A batch of about 3,000 mixed items over a vault of about 3,000 notes applies in a few seconds. Split a larger reorganization into batches of a few thousand items; each one is one commit.

Batch items compose the way the single operations do: moves and renames rewrite links across the vault in the same commit, and a tag item on a file that also moves applies to the file at its new path.

## Tags on every new note

`new_note.add_tags` lists the tags that every Markdown note and canvas created through the bridge gets, whatever the token or context. A context added later gets them too, so an automation cannot create a note that lacks the mark.

- The tags are added to the ones a matching `create` rule lists in `add_tags`.
- On a file that has one of these tags, an edit keeps it and a tag-only write cannot remove it, for every context. A file without the tag never gains it from an edit.
- Bases, images and [opaque files](#opaque-files) hold no tags, so they get none.
- The default is an empty list.

## Tag-only writes

`update_vault_file_tags` (REST `POST /api/v1/vault-files/tags`) adds and removes tags under the context's `tag` right, without `edit`:

- Every tag added or removed must match the granted `tag_patterns`; a tag outside them is refused, and a deny rule (with or without patterns) refuses the whole write.
- Only the tag list changes. For Markdown that is the frontmatter `tags` key, rewritten in place so the body, the other frontmatter keys and their order stay byte-identical; for a canvas it is `metadata.frontmatter.tags`. The `updated` timestamp is deliberately not bumped, so retagging does not reorder the vault or rewrite history for a mechanical classification.
- Inline `#tags` in a note body are read for policy and comparison but never edited; removing a tag that exists only inline is refused with a message that says so, because the bridge never rewrites note bodies for a tag change.
- A note whose leading `---` block is not YAML key/value frontmatter (a body that opens with a horizontal rule around text, for example) is refused with a message that says so: the bridge cannot tell that block from frontmatter, and it never moves body text into a frontmatter block to make the tag fit.
- `preserve_tags` of a matching `edit` or `tag` allow rule protects that tag: a tag-only write can add and remove other tags, but not one the policy pinned.
- The write requires the file's current `revision` as `expected_revision` (428 when missing, 412 when stale) and is applied with the same CAS seam as every other write, so a tag change cannot overwrite concurrent content.

## Moves, renames and folders

The bridge performs the path changes Obsidian would otherwise perform while it is running, so an agent can reorganize a vault offline. `move_vault_file` and `rename_vault_file` take notes, Bases, canvases and [images](#image-attachments), not [opaque files](#opaque-files):

| Operation | Right | Effect |
| --- | --- | --- |
| `move_vault_file` | `move` on the source file and on the destination folder | Changes the folder only; the file name is kept. `to_folder` `""` or `/` is the vault root |
| `rename_vault_file` | `rename` on the file | Changes the name only, keeps the folder; the extension is preserved and cannot change |
| `create_vault_file` with `folder` | `create` on the destination path | Creates in an existing folder instead of `new_note.base_path` |
| `create_vault_folder` | `folders.create` | Creates one empty folder |
| `rename_vault_folder` | `folders.rename` on the folder and the destination | Renames a folder; every file inside moves with it |
| `move_vault_folder` | `folders.move` on the folder and the destination | Moves a folder under another existing folder, or to the top level with `parent` `""` or `/` |
| `delete_vault_folder` | `folders.delete` | Removes one empty folder; files go first, through `delete_vault_file` or `delete_file` items in the same batch |

A move or rename is refused when the destination exists, when the destination folder is missing, when the context may not read the file at its destination, or when the folder operation would cross into or out of a folder the context cannot read. A folder rename or move is refused, without naming the file, when the folder holds a file the context cannot read. A folder that holds an opaque file cannot be renamed or moved either. Unsigned folder operations never create missing parents: a folder that will be a destination is created first, through `folders.create`, and is then usable in the same batch.

Links are rewritten exactly as the server's dashboard name repair rewrites them: wikilinks and embeds, Markdown links and embeds (relative, vault-absolute, percent-encoded, angle-bracketed), and Canvas `"file"` references, with aliases, headings and blocks preserved and code spans untouched. The rewrite is mechanical, so it also happens in files this context cannot read; those files are reported only as `rewritten_unreadable_count`, never by path. Files where content changed and that the context may read are listed in `rewritten`.

The move, the rename, the link rewrites and the folder intents are prepared before the first byte is written and applied as one batch: one filesystem guard, one local-change hint (`queue-local-changes`), one commit, and one sync wave. If any step fails, the batch is rolled back to the bytes it started from and the request fails with `batch rolled back`, so the vault never stays half-relocated.

## File deletes

`delete_vault_file` (REST `POST /api/v1/vault-files/delete`, MCP `delete_vault_file`) deletes one file under the context's `delete` right:

```json
{"id": "Notes/Inbox/Old.md", "expected_revision": "v1:sha256:..."}
```

- The file must be readable (otherwise `404`) and the `delete` rules must allow it (otherwise `403`). `expected_revision` is the whole-file revision of the latest read and is required: `428` without it, `412` when the file changed since. The removal itself is a compare-and-swap on the current bytes, so a change that lands after validation is never deleted.
- Notes, Bases, canvases, opaque files and [images](#image-attachments) can be deleted. Hard-excluded paths are not vault files, and a path the vault-root `.gitignore` ignores is never captured, so a delete there could not be recovered from history; both are refused with `400`.
- The delete is an ordinary local deletion: the headless client captures it from the local-change hint, other devices receive it as a vault delete, and the content stays in history. An edit made on another device in the meantime meets it as an ordinary delete/edit conflict in the dashboard. Links that point at the deleted file are left as they are, as Obsidian leaves them, and the file leaves the query index and graph.
- The receipt is `{id, status: "deleted", operation_id, local_projection}`.

A delete is refused with `409` rather than ordered by guesswork while the bytes it would remove are not settled history. The bridge reads the client queue under the filesystem guard:

- a path with an uncaptured local-change hint holds a bridge write the client has not committed yet. Deleting it now would let one capture record only the deletion and those bytes would never reach history, so the `409` is retryable (`Retry-After: 2`, details `reason: uncaptured_local_change`) and clears at the next capture;
- while this device's own proposal waits for conflict review (`conflict_review_required`), its queue is blocked for recovery, or a catch-up is blocked on preserved local edits (`recovery_required`), every delete is refused and not retryable, because the bridge cannot tell which files that work carries. Resolve the conflict or the recovery in the dashboard first.

A captured commit still waiting for upload is already local history and does not block a delete. In a batch, either refusal refuses the whole batch.

## Markdown export

`GET /api/v1/vault-files/export?include=markdown` returns the current policy-visible, exact-source Markdown set as a deterministic schema-2 ZIP. `manifest.json` is first, paths are bytewise sorted and safe, each entry carries its whole-file revision and SHA-256, and denied paths/counts are never disclosed. Exact bodies unavailable from the pinned projection are omitted with only an aggregate count; PostgreSQL lexical text is never reconstructed as a body fallback. Strong ETags and weak `If-None-Match` matching support 304 responses.

Exports are limited to 10,000 visible candidates and 256 MiB of uncompressed Markdown. One process-wide export may run at a time. The bridge holds the projection read lock, hydrates one leased exact body at a time in each of two passes, writes a mode-0600 disk-backed ZIP, streams that file, and removes the temporary archive while releasing the export permit on completion, disconnect, or error.

## Search

`query_notes`, `POST /api/v1/notes/query` and `GET /api/v1/notes/recent` return every readable file Obsidian shows as a document: Markdown notes, canvases and Bases. `file_type` (`md`, `canvas` or `base`) tells the rows apart, and every filter, sort and limit works the same for all three:

| | Markdown | Canvas | Base |
| --- | --- | --- | --- |
| Title (`title_exact`, sort) | file stem | file stem | file stem |
| Tags | frontmatter and inline | `metadata.frontmatter.tags` | none |
| `has_frontmatter`, `missing_frontmatter` | frontmatter | `metadata.frontmatter` | none |
| `text_query` | content and title | title, except in `semantic` mode | title, except in `semantic` mode |

A canvas or Base found by `text_query` has no `search_snippet`, because its content is not searched. `list_tags` counts the same files a tag filter returns. `GET /api/v1/search`, `query_base`, the link graph, `assemble-context` and note lookup by title cover Markdown only, so `link_count` and `backlink_count` are 0 for a canvas or Base. Open a result with `get_vault_file`: the note endpoints answer `404` for a canvas or Base.

Legacy `query_notes` arbitrary-substring matching and title-weight scoring must be preserved in SQL using a derived normalized lowercase plaintext lexical index. PostgreSQL `simple` token search/ranking alone is not equivalent (for example, `quartz` must match `uniquequartz`); the SQL implementation counts non-overlapping occurrences after Rust lowercase normalization, preserving the legacy filename title source and weight of two. The separate `/search` endpoint retains PostgreSQL FTS semantics. SQL policy/candidate work must precede hydration; no full-corpus filesystem scan or resident lexical/body mirror is permitted. Actual snippets and exact bodies still require authorized, attested FS/Git reads. Internal candidate/metadata pages do not authorize silently truncating requested graph/link/backlink results at 500. Response metadata costs are output-proportional; context candidates must page/rank before token-budget selection and must never retain all candidate bodies. Semantic note and block search uses the configured LocalAI embedding endpoint. A configured multilingual model must match the configured vector dimensions; changing model identity or dimensions invalidates existing vectors and triggers re-embedding. The request-serving path ranks existing note/block vectors and attests selected block snippets. Embedding workers use thin SQL candidates, trusted attested filesystem capture, incremental chunk sampling/aggregation and matched-generation success/failure writes in both Local and LocalAI modes. Schema reset and completion share a transactional epoch guard; reindex/backfill reuses verified bounded projection. See [implementation and synthetic stack evidence](bridge-embedding-worker-evidence.md) for measured scope and remaining live-delivery limits.

## Configuration migration

The `rename` right is no longer derived from `edit`, and `delete` is new: a context renames only what its `rename` rules name and deletes only what its `delete` rules name, and an absent or empty list denies. A config that renamed through `edit` keeps its reach by copying the `edit` allow rules it wants for renaming into `rename`, without `add_tags`, `set_owner` and `preserve_tags`, which a rename does not apply; `config.example.yaml` shows that copy.

The old `client.projection_max_text_bytes` setting described an aggregate text-admission behavior and is rejected at startup. Replace it explicitly with `client.projection_max_file_text_bytes`; the default and supported desktop boundary is 64 MiB per file. Do not silently reinterpret an old aggregate value as unlimited input.

`projection_max_inflight_bodies` (default 2) bounds simultaneously acquired bodies, `projection_batch_rows` (default 128) bounds rows per normal derived-write batch, and `projection_batch_bytes` (default 8 MiB) bounds its encoded-parameter payload bytes. These settings bound in-flight work, not the supported corpus total.

The required normal limits apply to metadata, lexical index, tags, links and blocks, not only block batches. An indivisible row above the byte budget must flush the normal batch, execute ALONE under a retained per-file body lease plus one shared singleton permit, and dispose of its payload/driver work before releasing that permit and allowing another oversized operation. It must not reject the supported file or increase normal settings. There is no defensible numeric bound on singleton encoding expansion from the current YAML/parser pipeline. Body leases must also survive MCP JSON conversion and subsequent body-bearing processing. A token-budgeted multi-note context holds one operation lease through response assembly and serialization; it reuses that slot for sequential attested reads, discards each full input before the next read, and retains only selected token-budgeted output plus explicit metadata. This avoids deadlock with one configured body slot without permitting simultaneous input parsing. Exact raw file reads remain per-file leased. A read with `include_images` retains its file lease and reuses that one operation lease for sequential attachment hydration, one attachment input at a time, so it never takes a second body slot while holding the first. Publicly limited search/query-note snippet responses likewise retain one operation lease through sequential selected-input hydration and final response processing; only selected output fragments, not an input-body collection, survive between reads.

The 0.1.3 core SQL lane uses one encoded-parameter writer for files, note metadata, lexical projection, tags, links, blocks, deletion/cleanup and completion markers. It invalidates completion before partial commits, verifies expected row counts and the target revision manifest before publishing the cursor, and drains detached per-file work after caller cancellation. Metadata query filters and runtime-policy predicates run in SQL; Rust regex evaluation remains the authority for regex rules. Base pages select only referenced properties (or explicitly requested whole properties), filter link targets by policy, and use SQL default/numeric ordering; heterogeneous or complex Base ordering retains the bounded legacy evaluator fallback. Exact graph centrality retains ID-only topology, while context scalar candidates are ranked and paged in PostgreSQL before token-budget selection. Embedding-worker ownership/reindex remains a separate lane. Configuration values must be positive and finite. Missing/invalid migration must fail closed, never select legacy full-map fixtures or reconstruct uncertain client state.

The migration preserves REST/MCP operation names and ACL behavior while intentionally strengthening mutation schemas to mandatory whole-file revisions and adding the Markdown export route. Operators must rebuild projection from verified headless state after changing projection/index settings; the rebuild must preserve retained access/audit history and must not replace `.obts` or visible files.

## Development

```sh
npm run build
npm test
cargo test -p obts_bridge
docker build -f crates/obts-bridge/Dockerfile -t obts-bridge:dev .
```

The generic application configuration is in `crates/obts-bridge/config.example.yaml`. Environment-specific deployment belongs in a separate private infrastructure repository.

### Synthetic PostgreSQL lane checks

Run the SQL checks explicitly against a disposable synthetic PostgreSQL server with pgvector available and permission to create databases:

```sh
OBTS_SYNTHETIC_POSTGRES_URL=postgresql://obts_bridge_test@127.0.0.1:32785/obts_bridge_test \
  CARGO_TARGET_DIR=/tmp/obts-bounded-memory-target \
  cargo test -p obts_bridge postgres_ -- --ignored
```

Each check owns a separate database and removes it on success. These explicit integration tests fail, rather than silently skipping, when PostgreSQL is unavailable. They cover SQL metadata/pagination/Bases/graph, existing semantic vectors and attested block snippets, exact raw/parsed reads, ACL reload and private-note indexing, CAS writes, missing/drifting sources, partial-block-write replay/revert, cursor/audit retention, body lease lifetime, a 520-file policy-visible Markdown export with weak-ETag validation, and a 72,194,048-byte distributed corpus with empty resident body maps. The ordinary `cargo test -p obts_bridge` suite lists these database-dependent tests as ignored; run both commands for this lane.

Fourteen real-PostgreSQL checks now cover the original four scenarios plus 9 MiB frontmatter and oversized lexical rows under default limits, tiny-budget fanout/omitted rows/failure/restart/revert/migration, singleton cancellation/drain, lexical/order/ACL parity, 505-node graph/count completeness, hub position ties, late-ranked context candidates, negative semantic scores, single-slot multi-note context, and paged SQL-backed Markdown export. The distributed corpus is 72,194,048 bytes (~68.85 MiB), not 72 MiB. Observed synthetic writer highwaters were 128 normal rows / 18,560 encoded bytes and a 10,000,040-byte singleton under defaults; tiny 3-row/256-byte settings reached 3 rows / 203 normal encoded bytes and a 4,345-byte singleton. These are fixture measurements, not parser/RSS ceilings. Four review regressions additionally cover cancellation before the initial incomplete-file commit with replay started while the writer remains blocked, nonempty context with one database connection, Base properties named date/today/now, and endpoint-specific backlink/BFS ordering without changing positional note references. MCP/REST ownership checks run in the ordinary unit suite. Embedding-worker and end-to-end deployment acceptance remain separate evidence.

### Disposable full-stack and RSS check

On Linux with Node 24+, Cargo, Git and `psql`, set `OBTS_SYNTHETIC_POSTGRES_URL` to a loopback, trust-authenticated disposable PostgreSQL server with pgvector and database-creation permission, then run:

```sh
CARGO_TARGET_DIR=/tmp/obts-bounded-memory-target npm run test:bridge:stack
```

The opt-in `scripts/check-bridge-stack.mjs` creates its own database, server, peer vault and Rust-supervised Node vault. It uses the real cookie/CSRF approval protocol, then checks scoped REST/MCP reads, exact hashes, mandatory/stale revision handling, unknown mutation fields, policy-aware Markdown export with weak-ETag caching, an image uploaded, replaced, moved and deleted through to the peer, peer synchronization/deletion, derived rebuild and audit retention. It also accepts an edit while its local sync server is stopped, SIGKILLs the owned Rust/Node process group, copies/restores the stopped authoritative client directory, and verifies the pending edit reaches the peer after restart. This is process/volume recovery evidence, not power-loss durability. It generates temporary credentials without printing them. PostgreSQL commands use a private empty passfile, isolated environment, noninteractive authentication and timeouts, rather than inheriting `PGHOSTADDR`, `PGSERVICE`, passwords or home-directory configuration. Node environment-proxy options, including quoted and underscore spellings, are rejected. The in-process server runs from the private temporary directory with a minimal environment and no user/system Git configuration; inherited Git object/common-directory routing is not retained. The test requires the explicitly selected server to be disposable; it does not select a real vault or deployment.

Normal exit and catchable interruption stop continuation, drain work, and confirm the owned process group has stopped before deleting or restoring its files. Cleanup is idempotent and failures are reported rather than silently treated as success. SIGKILL of the harness itself, host failure, or unconfirmed cleanup can leave owned resources; failure reports identify possible residue. Do not remove directories while an owned runtime may still be using them.

The harness compares sampled Rust and supervised Node RSS/anonymous memory at 8 MiB and 72 MiB of fixed-size notes. Embeddings are disabled by default; set `OBTS_BRIDGE_STACK_EMBEDDINGS=local` to exercise deterministic note/block workers without an external provider. That mode also waits for both profiles and post-recovery queues to complete and checks trusted private-note/block embedding. Both profiles explicitly use 4 KiB block chunks, 64 vector dimensions and a one-second worker poll; the report records these settings. Its JSON report contains steady medians, sampled maxima and valid observation counts; absent observations are null, not zero, and valid Rust/Node samples are required for both profiles. Sampled maxima can miss short spikes and are not a universal RSS ceiling. The report defaults to a unique temporary file; `OBTS_BRIDGE_STACK_REPORT` can name a new output file (the configured path is not echoed). Failures use safe operation/category identifiers, not raw responses, SQL errors or credentials. This local HTTP-driven check does not replace visual browser, live Mole/iPhone, conflict, soak, or production client-volume acceptance. The core-lane run passed all 30 checks; rerun against the final worker-inclusive binary before using that result as full redesign evidence.
