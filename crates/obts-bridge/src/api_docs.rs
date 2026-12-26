use axum::response::Html;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};

use crate::store::{MAX_GRAPH_TRAVERSAL_DEPTH, MAX_NOTE_LIST_LIMIT};

pub fn router<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    Router::new()
        .route("/api-doc/openapi.json", get(openapi_json))
        .route("/swagger-ui", get(swagger_ui))
        .route("/swagger-ui/", get(swagger_ui))
}

async fn openapi_json() -> Json<Value> {
    Json(openapi_spec())
}

async fn swagger_ui() -> Html<&'static str> {
    Html(SWAGGER_UI_HTML)
}

pub(crate) fn openapi_spec() -> Value {
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "OBTS Bridge REST API",
            "version": env!("CARGO_PKG_VERSION"),
            "description": "Self-hosted REST API for context-authorized note access, search, graph traversal, and context assembly."
        },
        "tags": [
            {
                "name": "obts_bridge",
                "description": "OBTS Bridge REST endpoints under /api/v1."
            }
        ],
        "components": {
            "securitySchemes": {
                "api_key": {
                    "type": "apiKey",
                    "in": "header",
                    "name": "X-Api-Key"
                }
            },
            "schemas": {
                "ApiErrorCategory": {
                    "type": "string",
                    "enum": ["transient", "validation", "business", "permission"]
                },
                "ApiError": {
                    "type": "object",
                    "required": ["error", "errorCategory", "isRetryable", "message", "description", "httpStatus"],
                    "properties": {
                        "error": {
                            "type": "string",
                            "description": "Backward-compatible human-readable error string."
                        },
                        "errorCategory": {"$ref": "#/components/schemas/ApiErrorCategory"},
                        "isRetryable": {
                            "type": "boolean",
                            "description": "Whether clients should retry after a short backoff."
                        },
                        "message": {
                            "type": "string",
                            "description": "Short machine-readable summary of the failure."
                        },
                        "description": {
                            "type": "string",
                            "description": "Human-readable explanation suitable for logs, clients, and agents."
                        },
                        "httpStatus": {
                            "type": "integer",
                            "minimum": 400,
                            "maximum": 599
                        },
                        "details": {
                            "description": "Optional structured context for this error."
                        },
                        "attempted": {
                            "type": "array",
                            "items": {"type": "string"}
                        },
                        "partialResult": {
                            "description": "Optional partial result when a request failed after producing usable data."
                        },
                        "retryAfterSeconds": {
                            "type": "integer",
                            "minimum": 0,
                            "description": "Suggested delay before retrying a retryable failure."
                        }
                    }
                },
                "Note": {
                    "type": "object",
                    "required": ["id", "revision", "path", "title", "content", "summary", "frontmatter", "links", "backlinks", "tags", "updated_at"],
                    "properties": {
                        "id": {
                            "type": "string",
                            "description": "Canonical vault-relative note ID. Pass this unchanged to `get_vault_file(id=...)` when exact file content is needed."
                        },
                        "revision": {
                            "type": "string",
                            "pattern": "^v1:sha256:[0-9a-f]{64}$",
                            "description": "Opaque whole-file revision required as expected_revision for an update."
                        },
                        "path": {"type": "string"},
                        "uid": {"type": "string", "description": "Stable note reference from `uid` frontmatter. Absent until the note is given one."},
                        "title": {
                            "type": "string",
                            "description": "Exact filename-derived title. Use `query_notes(title_exact=...)` for title lookup; this may differ from the first markdown H1."
                        },
                        "heading_title": {
                            "type": ["string", "null"],
                            "description": "First markdown H1 when present. Display-only metadata; do not use this as an exact title lookup key."
                        },
                        "content": {"type": "string"},
                        "summary": {"type": "string"},
                        "frontmatter": {},
                        "links": {"type": "array", "items": {"type": "string"}},
                        "backlinks": {"type": "array", "items": {"type": "string"}},
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "updated_at": {"type": "string", "format": "date-time"}
                    }
                },
                "VaultFile": {
                    "type": "object",
                    "required": ["id", "revision", "path", "file_type", "encoding", "size_bytes", "updated_at"],
                    "description": "One readable vault file. `content` and `content_sha256` are omitted only when the reference carried a `lines` or `nodes` selection without `include_content`. `file_type` is `other` for a file the bridge does not parse; such a file is returned whole, as UTF-8 text or, when the bytes are not valid UTF-8, base64 in `content_base64` with `encoding: base64`.",
                    "properties": {
                        "id": {"type": "string"},
                        "revision": {
                            "type": "string",
                            "pattern": "^v1:sha256:[0-9a-f]{64}$",
                            "description": "Opaque whole-file revision required as expected_revision for an edit."
                        },
                        "path": {"type": "string"},
                        "uid": {"type": "string", "description": "Stable file reference: Markdown frontmatter `uid` or canvas `metadata.frontmatter.uid`. Absent for Bases files and files without a uid."},
                        "file_type": {"type": "string", "enum": ["md", "base", "canvas", "other"], "description": "`other` is a file the bridge stores without parsing it: no frontmatter, no validation and no projection."},
                        "encoding": {"type": "string", "enum": ["text", "base64"], "description": "How the body is carried: `text` for valid UTF-8, `base64` for any other bytes."},
                        "content": {"type": "string", "description": "Whole raw file content including frontmatter. Never a partial body."},
                        "content_base64": {"type": "string", "description": "Whole file bytes, base64-encoded, when `encoding` is `base64`."},
                        "content_sha256": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
                        "size_bytes": {"type": "integer", "minimum": 0},
                        "created_at": {"type": ["string", "null"], "format": "date-time"},
                        "updated_at": {"type": "string", "format": "date-time"},
                        "selection": {"$ref": "#/components/schemas/VaultFileSelection"},
                        "images": {
                            "type": "array",
                            "description": "Images the file displays, in document order, when include_images is set.",
                            "items": {"$ref": "#/components/schemas/VaultImageSummary"}
                        },
                        "images_denied": {"type": "integer", "minimum": 0, "description": "Images omitted because this context may not read them."},
                        "images_omitted": {"type": "integer", "minimum": 0, "description": "Images omitted because the per-call cap was reached."},
                        "images_truncated": {"type": "boolean", "description": "True when the per-call image cap was reached."}
                    }
                },
                "VaultFileSelection": {
                    "type": "object",
                    "description": "The part of the file an `obsidian://obts` reference selected. `content` stays whole-file or is omitted. A range is clamped to the text it applies to rather than rejected, and `truncated` reports that.",
                    "required": ["kind"],
                    "properties": {
                        "kind": {"type": "string", "enum": ["lines", "node_text", "nodes"]},
                        "start": {"type": "integer", "minimum": 1, "description": "First selected line, 1-based and inclusive (lines, node_text). A line is a line of the file, frontmatter included, so line 1 is the file's first line, as in Obsidian's editor and in `content`; a node_text range counts lines of that node's text instead."},
                        "end": {"type": "integer", "minimum": 1, "description": "Last selected line, inclusive (lines, node_text), counted the same way as `start`."},
                        "start_column": {"type": "integer", "minimum": 1, "description": "First selected column of `start`, 1-based and inclusive, counted in Unicode code points (lines, node_text). Absent when the reference selected whole lines."},
                        "end_column": {"type": "integer", "minimum": 1, "description": "Last selected column of `end`, inclusive, counted in Unicode code points (lines, node_text). Absent when the reference selected whole lines."},
                        "text": {"type": "string", "description": "The exact selected text (lines, node_text)."},
                        "truncated": {"type": "boolean", "description": "The requested range extended past the end of the text or of its lines (lines, node_text)."},
                        "node_id": {"type": "string", "description": "The canvas node whose `text` was selected (node_text)."},
                        "nodes": {"type": "array", "items": {}, "description": "Selected canvas node objects in document order (nodes)."},
                        "edges": {"type": "array", "items": {}, "description": "Canvas edges whose both endpoints are selected (nodes)."},
                        "missing_nodes": {"type": "array", "items": {"type": "string"}, "description": "Requested canvas node ids the file no longer carries (nodes)."}
                    }
                },
                "VaultImageSummary": {
                    "type": "object",
                    "required": ["path", "mime_type", "revision", "width", "height", "size_bytes", "original_size_bytes", "downscaled"],
                    "properties": {
                        "path": {"type": "string"},
                        "mime_type": {"type": "string", "enum": ["image/png", "image/jpeg", "image/gif", "image/webp"]},
                        "revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"},
                        "width": {"type": "integer", "minimum": 1},
                        "height": {"type": "integer", "minimum": 1},
                        "size_bytes": {"type": "integer", "minimum": 0},
                        "original_size_bytes": {"type": "integer", "minimum": 0},
                        "downscaled": {"type": "boolean"},
                        "byte_cap_exceeded": {"type": "boolean"},
                        "animated_truncated": {"type": "boolean"}
                    }
                },
                "SearchMode": {
                    "type": "string",
                    "enum": ["semantic", "fulltext", "hybrid"]
                },
                "MatchType": {
                    "type": "string",
                    "enum": ["semantic", "fulltext", "both"]
                },
                "SearchHit": {
                    "type": "object",
                    "required": ["id", "title", "snippet", "score", "match_type"],
                    "properties": {
                        "id": {"type": "string"},
                        "title": {"type": "string"},
                        "snippet": {"type": "string"},
                        "score": {"type": "number", "format": "float"},
                        "match_type": {"$ref": "#/components/schemas/MatchType"},
                        "matched_chunk_id": {"type": ["string", "null"]},
                        "matched_heading_path": {"type": ["string", "null"]},
                        "matched_snippet": {"type": ["string", "null"]}
                    }
                },
                "SearchResponse": {
                    "type": "object",
                    "required": ["results", "total_filtered"],
                    "properties": {
                        "results": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/SearchHit"}
                        },
                        "total_filtered": {"type": "integer", "minimum": 0}
                    }
                },
                "RecentNoteSummary": {
                    "type": "object",
                    "required": ["id", "file_type", "title", "summary", "tags", "updated_at", "link_count", "backlink_count"],
                    "description": "One Markdown note, canvas or Base.",
                    "properties": {
                        "id": {
                            "type": "string",
                            "description": "Canonical vault-relative file ID. Pass this unchanged to `get_vault_file(id=...)` when exact file content is needed."
                        },
                        "file_type": {"type": "string", "enum": ["md", "base", "canvas"], "description": "The note endpoints read `md` only; open a canvas or Base through the vault-file endpoints."},
                        "uid": {"type": "string", "description": "Stable file reference: Markdown frontmatter `uid` or canvas `metadata.frontmatter.uid`, usable as an id on the next read. Absent for Bases and files without a uid."},
                        "title": {
                            "type": "string",
                            "description": "Exact filename-derived title, without the extension. Use `query_notes(title_exact=...)` for title lookup; this may differ from the first markdown H1."
                        },
                        "heading_title": {
                            "type": ["string", "null"],
                            "description": "First markdown H1 when present. Display-only metadata; do not use this as an exact title lookup key."
                        },
                        "summary": {"type": "string", "description": "Heading outline of a note. Empty for a canvas or Base."},
                        "tags": {"type": "array", "items": {"type": "string"}, "description": "A canvas carries its tags in `metadata.frontmatter.tags`; a Base has none."},
                        "updated_at": {
                            "type": "string",
                            "format": "date-time",
                            "description": "Stored note update time: frontmatter `updated` (RFC3339) if present, otherwise Livesync file mtime, otherwise ingest time"
                        },
                        "link_count": {"type": "integer", "minimum": 0, "description": "Links between notes. Always 0 for a canvas or Base, which the link graph does not cover."},
                        "backlink_count": {"type": "integer", "minimum": 0, "description": "Links between notes. Always 0 for a canvas or Base, which the link graph does not cover."},
                        "search_score": {"type": ["number", "null"], "format": "float"},
                        "search_match_type": {
                            "anyOf": [
                                {"$ref": "#/components/schemas/MatchType"},
                                {"type": "null"}
                            ]
                        },
                        "search_snippet": {"type": ["string", "null"], "description": "Matching passage of a note. Absent for a canvas or Base, which matches by name only."},
                        "matched_chunk_id": {"type": ["string", "null"]},
                        "matched_heading_path": {"type": ["string", "null"]},
                        "matched_snippet": {"type": ["string", "null"]}
                    }
                },
                "RecentNotesResponse": {
                    "type": "object",
                    "required": ["notes", "total", "total_filtered"],
                    "properties": {
                        "notes": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/RecentNoteSummary"}
                        },
                        "total": {"type": "integer", "minimum": 0},
                        "total_filtered": {"type": "integer", "minimum": 0}
                    }
                },
                "NoteSortField": {
                    "type": "string",
                    "enum": ["relevance", "updated_at", "created_at", "title"]
                },
                "SortOrder": {
                    "type": "string",
                    "enum": ["asc", "desc"]
                },
                "NoteTimeFilter": {
                    "type": "object",
                    "properties": {
                        "created_after": {"type": ["string", "null"], "format": "date-time"},
                        "created_before": {"type": ["string", "null"], "format": "date-time"},
                        "updated_after": {"type": ["string", "null"], "format": "date-time"},
                        "updated_before": {"type": ["string", "null"], "format": "date-time"}
                    }
                },
                "QueryNotesRequest": {
                    "type": "object",
                    "properties": {
                        "tags_all": {
                            "type": "array",
                            "items": {"type": "string"},
                            "default": [],
                            "description": "Require every listed exact case-sensitive tag; use this for tag browsing."
                        },
                        "tags_any": {
                            "type": "array",
                            "items": {"type": "string"},
                            "default": [],
                            "description": "Require at least one listed exact case-sensitive tag."
                        },
                        "tags_none": {"type": "array", "items": {"type": "string"}, "default": []},
                        "created_after": {"type": ["string", "null"], "format": "date-time"},
                        "created_before": {"type": ["string", "null"], "format": "date-time"},
                        "updated_after": {"type": ["string", "null"], "format": "date-time"},
                        "updated_before": {"type": ["string", "null"], "format": "date-time"},
                        "has_frontmatter": {
                            "type": "array",
                            "items": {"type": "string"},
                            "default": [],
                            "description": "Require every listed frontmatter key. A canvas keeps them in `metadata.frontmatter`; a Base has none."
                        },
                        "missing_frontmatter": {"type": "array", "items": {"type": "string"}, "default": []},
                        "path_prefix": {"type": ["string", "null"]},
                        "title_exact": {"type": ["string", "null"], "description": "File name without folder and extension, compared case-insensitively."},
                        "text_query": {
                            "type": ["string", "null"],
                            "description": "Ranks Markdown notes by content and title. Except in `semantic` mode, a canvas or Base also matches when its name contains the whole query; its content is not searched."
                        },
                        "search_mode": {
                            "anyOf": [
                                {"$ref": "#/components/schemas/SearchMode"},
                                {"type": "null"}
                            ]
                        },
                        "sort_by": {
                            "anyOf": [
                                {"$ref": "#/components/schemas/NoteSortField"},
                                {"type": "null"}
                            ]
                        },
                        "sort_order": {
                            "anyOf": [
                                {"$ref": "#/components/schemas/SortOrder"},
                                {"type": "null"}
                            ]
                        },
                        "limit": {"type": ["integer", "null"], "minimum": 0, "maximum": MAX_NOTE_LIST_LIMIT}
                    }
                },
                "QueryBaseRequest": {
                    "type": "object",
                    "required": ["base_query"],
                    "properties": {
                        "base_query": {
                            "type": "string",
                            "description": "Inline Obsidian Bases YAML. Base and view filters select rows; table view order selects returned columns."
                        },
                        "view": {
                            "type": ["string", "null"],
                            "description": "Optional exact table view name to execute. Defaults to the first table view."
                        },
                        "limit": {
                            "type": ["integer", "null"],
                            "minimum": 0,
                            "maximum": MAX_NOTE_LIST_LIMIT,
                            "description": "Optional response cap. Effective cap is min(request limit, view limit, runtime cap)."
                        }
                    }
                },
                "BaseQueryValueType": {
                    "type": "string",
                    "enum": ["empty", "string", "number", "boolean", "array", "object", "date", "mixed"]
                },
                "BaseQueryColumn": {
                    "type": "object",
                    "required": ["id", "label", "value_type"],
                    "properties": {
                        "id": {"type": "string"},
                        "label": {"type": "string"},
                        "value_type": {"$ref": "#/components/schemas/BaseQueryValueType"}
                    }
                },
                "BaseQueryRow": {
                    "type": "object",
                    "required": ["note_id", "path", "title", "cells"],
                    "properties": {
                        "note_id": {"type": "string"},
                        "uid": {"type": "string", "description": "Stable reference from `uid` frontmatter. Absent when the file has no uid."},
                        "path": {"type": "string"},
                        "title": {"type": "string"},
                        "cells": {
                            "type": "object",
                            "description": "Projected cell values keyed by column id.",
                            "additionalProperties": true
                        }
                    }
                },
                "QueryBaseResponse": {
                    "type": "object",
                    "required": ["columns", "rows", "total", "returned", "truncated"],
                    "properties": {
                        "view": {"type": ["string", "null"]},
                        "columns": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/BaseQueryColumn"}
                        },
                        "rows": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/BaseQueryRow"}
                        },
                        "total": {"type": "integer", "minimum": 0},
                        "returned": {"type": "integer", "minimum": 0},
                        "truncated": {"type": "boolean"}
                    }
                },
                "NeighborDirection": {
                    "type": "string",
                    "enum": ["outgoing", "incoming", "both"]
                },
                "NeighborNode": {
                    "type": "object",
                    "required": ["id", "title", "depth", "link_context", "is_hub", "direction"],
                    "properties": {
                        "id": {"type": "string"},
                        "uid": {"type": "string", "description": "Stable reference from `uid` frontmatter. Absent when the file has no uid."},
                        "title": {"type": "string"},
                        "depth": {"type": "integer", "minimum": 0},
                        "link_context": {"type": "string"},
                        "is_hub": {"type": "boolean"},
                        "direction": {"$ref": "#/components/schemas/NeighborDirection"}
                    }
                },
                "NeighborEdge": {
                    "type": "object",
                    "required": ["from", "to"],
                    "properties": {
                        "from": {"type": "string"},
                        "to": {"type": "string"}
                    }
                },
                "NeighborsResponse": {
                    "type": "object",
                    "required": ["center", "direction", "nodes", "edges"],
                    "properties": {
                        "center": {"type": "string"},
                        "direction": {"$ref": "#/components/schemas/NeighborDirection"},
                        "nodes": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/NeighborNode"}
                        },
                        "edges": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/NeighborEdge"}
                        }
                    }
                },
                "GetNoteRequest": {
                    "type": "object",
                    "properties": {
                        "id": {"type": ["string", "null"]},
                        "title": {"type": ["string", "null"]}
                    }
                },
                "BacklinkEntry": {
                    "type": "object",
                    "required": ["id", "title", "context"],
                    "properties": {
                        "id": {"type": "string"},
                        "uid": {"type": "string", "description": "Stable reference from `uid` frontmatter. Absent when the file has no uid."},
                        "title": {"type": "string"},
                        "context": {"type": "string"}
                    }
                },
                "BacklinksResponse": {
                    "type": "object",
                    "required": ["target", "backlinks"],
                    "properties": {
                        "target": {"type": "string"},
                        "backlinks": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/BacklinkEntry"}
                        }
                    }
                },
                "PathResponse": {
                    "type": "object",
                    "required": ["from", "to", "path", "length"],
                    "properties": {
                        "from": {"type": "string"},
                        "to": {"type": "string"},
                        "path": {
                            "type": ["array", "null"],
                            "items": {"type": "string"}
                        },
                        "length": {
                            "type": ["integer", "null"],
                            "minimum": 0
                        }
                    }
                },
                "TagCount": {
                    "type": "object",
                    "required": ["tag", "count"],
                    "properties": {
                        "tag": {"type": "string"},
                        "count": {"type": "integer", "minimum": 0}
                    }
                },
                "TagsResponse": {
                    "type": "object",
                    "required": ["tags"],
                    "properties": {
                        "tags": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/TagCount"}
                        }
                    }
                },
                "NewNoteRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["title", "content"],
                    "properties": {
                        "title": {
                            "type": "string",
                            "description": "Human-readable title for filename generation. Do not include a folder or extension. Longer titles are shortened at a word boundary to the configured limit (default 200 bytes for {title} names, 60 for {slug} names); see title_truncated in the response."
                        },
                        "content": {
                            "type": "string",
                            "description": "Complete raw file content. For Markdown, server policy may add managed frontmatter such as tags, owner, or created. For canvas, provide a JSON Canvas document; server policy records the same metadata in `metadata.frontmatter` and re-serializes the document with sorted keys. For any other file type the bytes are stored as given, base64-encoded when `content_encoding` is `base64`."
                        },
                        "template_id": {
                            "type": "string",
                            "description": "Optional exact vault-relative template path used to produce this content."
                        },
                        "file_type": {
                            "type": "string",
                            "enum": ["md", "base", "canvas"],
                            "default": "md",
                            "description": "Managed file type for a generated name. Ignored when `path` names the file, whose own extension then decides the type."
                        },
                        "folder": {
                            "type": "string",
                            "description": "Existing vault folder to create the file in instead of new_note.base_path. Mutually exclusive with `path`."
                        },
                        "path": {
                            "type": "string",
                            "description": "Exact vault-relative destination path. Its parent folder must exist and its extension decides the file type; md, base and canvas keep managed frontmatter, and every other extension is written as opaque bytes with no projection. An image extension (png, jpg, jpeg, gif, webp) takes only bytes of that image type, as base64."
                        },
                        "content_encoding": {
                            "type": "string",
                            "enum": ["text", "base64"],
                            "default": "text",
                            "description": "How `content` carries the bytes. `base64` writes bytes that are not valid UTF-8."
                        }
                    }
                },
                "NewNoteResponse": {
                    "type": "object",
                    "required": ["id", "title", "title_truncated", "revision", "status", "file_type", "indexed_as_note", "local_projection", "operation_id"],
                    "properties": {
                        "id": {"type": "string"},
                        "title": {"type": "string", "description": "Final note title: the created file name without folder or extension."},
                        "title_truncated": {"type": "boolean", "description": "True when a configured length limit shortened the title-derived part of the generated path."},
                        "revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"},
                        "status": {"type": "string", "enum": ["created", "accepted"]},
                        "file_type": {"type": "string", "enum": ["md", "base", "canvas", "other"]},
                        "indexed_as_note": {"type": "boolean"},
                        "uid": {"type": "string", "description": "Stable uid of the created file. Absent for Bases files."},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]},
                        "operation_id": {"type": "string"}
                    }
                },
                "ApplyVaultChangesRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["items"],
                    "properties": {
                        "dry_run": {"type": "boolean", "default": false, "description": "Validate every item and apply nothing."},
                        "items": {
                            "type": "array",
                            "minItems": 1,
                            "items": {"$ref": "#/components/schemas/VaultChangeItem"},
                            "description": "Items apply in a fixed order regardless of input order."
                        }
                    }
                },
                "VaultChangeItem": {
                    "oneOf": [
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "path"],
                            "properties": {
                                "op": {"type": "string", "const": "create_folder"},
                                "path": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "path", "content"],
                            "description": "Create-or-replace one whole file at an exact path. Only a file the bridge does not parse may be written this way; Markdown, Bases and canvases keep create_vault_file and edit_vault_file, which preserve managed frontmatter and protected tags.",
                            "properties": {
                                "op": {"type": "string", "const": "write_file"},
                                "path": {"type": "string", "description": "Exact vault-relative file path; its parent folder must exist or be created earlier in the same batch."},
                                "content": {"type": "string", "description": "Whole file content."},
                                "content_encoding": {"type": "string", "enum": ["text", "base64"], "default": "text", "description": "How `content` carries the bytes. `base64` writes bytes that are not valid UTF-8."},
                                "expected_revision": {"type": "string", "description": "Absent for a create. Required when `path` already exists: the revision of the bytes being replaced, 428 when absent and 412 when stale."}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "id", "to_folder"],
                            "properties": {
                                "op": {"type": "string", "const": "move_file"},
                                "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a selection, resolved against the vault as it stands before this batch."},
                                "to_folder": {"type": "string", "description": "Destination folder that exists or is created earlier in the batch; \"\" or \"/\" is the vault root."},
                                "expected_revision": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "id", "name"],
                            "properties": {
                                "op": {"type": "string", "const": "rename_file"},
                                "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a selection, resolved against the vault as it stands before this batch."},
                                "name": {"type": "string"},
                                "expected_revision": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "path", "name"],
                            "properties": {
                                "op": {"type": "string", "const": "rename_folder"},
                                "path": {"type": "string"},
                                "name": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "path", "parent"],
                            "properties": {
                                "op": {"type": "string", "const": "move_folder"},
                                "path": {"type": "string"},
                                "parent": {"type": "string", "description": "Destination parent folder; \"\" or \"/\" moves the folder to the top level."}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "id", "expected_revision"],
                            "properties": {
                                "op": {"type": "string", "const": "update_tags"},
                                "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a selection, resolved against the vault as it stands before this batch."},
                                "add": {"type": "array", "items": {"type": "string"}},
                                "remove": {"type": "array", "items": {"type": "string"}},
                                "expected_revision": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "id", "expected_revision"],
                            "description": "Delete one file under the `delete` right. The file may not also be moved, renamed, written or retagged by another item of the batch.",
                            "properties": {
                                "op": {"type": "string", "const": "delete_file"},
                                "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a selection, resolved against the vault as it stands before this batch."},
                                "expected_revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$", "description": "Whole-file revision of the bytes being deleted; 428 when absent and 412 when stale."}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "path"],
                            "properties": {
                                "op": {"type": "string", "const": "delete_folder"},
                                "path": {"type": "string", "description": "Folder that is empty once the batch's other items have moved or deleted what it holds."}
                            }
                        }
                    ]
                },
                "ApplyVaultChangesResponse": {
                    "type": "object",
                    "required": ["batch_id", "dry_run", "status", "items_applied", "summary", "rewritten", "rewritten_unreadable_count", "files_moved", "commit_trailers", "local_projection", "operation_id"],
                    "properties": {
                        "batch_id": {"type": "string", "description": "Identity of this batch, also carried in the commit's Obts-Batch trailer."},
                        "dry_run": {"type": "boolean"},
                        "status": {"type": "string", "enum": ["validated", "applied", "accepted"]},
                        "items_applied": {"type": "integer", "minimum": 0},
                        "summary": {
                            "type": "object",
                            "properties": {
                                "added_tags": {"type": "object", "additionalProperties": {"type": "integer"}},
                                "destination_folders": {"type": "object", "additionalProperties": {"type": "integer"}},
                                "readable_files": {"type": "array", "items": {"type": "string"}},
                                "written_files": {"type": "array", "items": {"type": "string"}, "description": "Files a write_file item creates or replaces."},
                                "deleted_files": {"type": "array", "items": {"type": "string"}, "description": "Files a delete_file item deletes."},
                                "rewritten_unreadable_count": {"type": "integer", "minimum": 0}
                            }
                        },
                        "rewritten": {"type": "array", "items": {"type": "string"}},
                        "rewritten_unreadable_count": {"type": "integer", "minimum": 0},
                        "files_moved": {"type": "array", "items": {"type": "string"}},
                        "commit_trailers": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": ["key", "value"],
                                "properties": {
                                    "key": {"type": "string"},
                                    "value": {"type": "string"}
                                }
                            }
                        },
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]},
                        "operation_id": {"type": "string"}
                    }
                },
                "UpdateVaultFileTagsRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "expected_revision"],
                    "properties": {
                        "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a lines or nodes selection."},
                        "add": {"type": "array", "items": {"type": "string"}, "description": "Tags to add; each must match a granted tag pattern."},
                        "remove": {"type": "array", "items": {"type": "string"}, "description": "Tags to remove; each must match a granted tag pattern."},
                        "expected_revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"}
                    }
                },
                "UpdateVaultFileTagsResponse": {
                    "type": "object",
                    "required": ["id", "revision", "tags", "status", "operation_id", "local_projection"],
                    "properties": {
                        "id": {"type": "string"},
                        "revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"},
                        "tags": {"type": "array", "items": {"type": "string"}, "description": "The frontmatter tag list as written."},
                        "status": {"type": "string", "enum": ["updated", "accepted"]},
                        "operation_id": {"type": "string"},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]}
                    }
                },
                "MoveVaultFileRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "to_folder"],
                    "properties": {
                        "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a lines or nodes selection."},
                        "to_folder": {"type": "string", "description": "Existing destination folder; \"\" or \"/\" is the vault root."},
                        "expected_revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$", "description": "Optional revision of the source bytes."}
                    }
                },
                "DeleteVaultFileRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "expected_revision"],
                    "properties": {
                        "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a lines or nodes selection."},
                        "expected_revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$", "description": "Whole-file revision from the latest exact read of the file being deleted."}
                    }
                },
                "VaultFileDeleteResponse": {
                    "type": "object",
                    "required": ["id", "status", "operation_id", "local_projection"],
                    "properties": {
                        "id": {"type": "string", "description": "Vault path of the deleted file."},
                        "status": {"type": "string", "enum": ["deleted"]},
                        "operation_id": {"type": "string"},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]}
                    }
                },
                "RenameVaultFileRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["id", "name"],
                    "properties": {
                        "id": {"type": "string", "description": "File ID: a vault-relative path, a bare 26-character uid, or an obsidian://obts reference without a lines or nodes selection."},
                        "name": {"type": "string", "description": "Literal new file name; the extension is preserved and cannot change."},
                        "expected_revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$", "description": "Optional revision of the source bytes."}
                    }
                },
                "CreateVaultFolderRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["path"],
                    "properties": {
                        "path": {"type": "string", "description": "Vault-relative folder path whose parent exists."}
                    }
                },
                "RenameVaultFolderRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["path", "name"],
                    "properties": {
                        "path": {"type": "string"},
                        "name": {"type": "string", "description": "New folder name, without a path."}
                    }
                },
                "MoveVaultFolderRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["path", "parent"],
                    "properties": {
                        "path": {"type": "string"},
                        "parent": {"type": "string", "description": "Existing destination parent folder; \"\" or \"/\" moves the folder to the top level."}
                    }
                },
                "VaultFileRelocationResponse": {
                    "type": "object",
                    "required": ["id", "revision", "status", "operation_id", "local_projection", "rewritten", "rewritten_unreadable_count"],
                    "properties": {
                        "id": {"type": "string"},
                        "revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"},
                        "status": {"type": "string", "enum": ["moved", "renamed"]},
                        "operation_id": {"type": "string"},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]},
                        "rewritten": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": "Rewritten files this context may read."
                        },
                        "rewritten_unreadable_count": {
                            "type": "integer",
                            "minimum": 0,
                            "description": "Rewritten files this context may not read; never named."
                        }
                    }
                },
                "VaultFolderResponse": {
                    "type": "object",
                    "required": ["path", "status", "local_projection", "files_moved", "files_moved_unreadable_count", "rewritten", "rewritten_unreadable_count", "operation_id"],
                    "properties": {
                        "path": {"type": "string"},
                        "status": {"type": "string", "enum": ["created", "renamed", "moved", "deleted"]},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]},
                        "files_moved": {"type": "array", "items": {"type": "string"}},
                        "files_moved_unreadable_count": {"type": "integer", "minimum": 0},
                        "rewritten": {"type": "array", "items": {"type": "string"}},
                        "rewritten_unreadable_count": {"type": "integer", "minimum": 0},
                        "operation_id": {"type": "string"}
                    }
                },
                "ContentPatchOperation": {
                    "oneOf": [
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "old", "new"],
                            "properties": {
                                "op": {"type": "string", "const": "replace"},
                                "old": {
                                    "type": "string",
                                    "description": "Existing body text to replace; must occur exactly once."
                                },
                                "new": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "old"],
                            "properties": {
                                "op": {"type": "string", "const": "delete"},
                                "old": {
                                    "type": "string",
                                    "description": "Existing body text to delete; must occur exactly once."
                                }
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "anchor", "text"],
                            "properties": {
                                "op": {"type": "string", "enum": ["insert_before", "insert_after"]},
                                "anchor": {
                                    "type": "string",
                                    "description": "Existing body text used as the insertion anchor; must occur exactly once."
                                },
                                "text": {"type": "string"}
                            }
                        },
                        {
                            "type": "object",
                            "additionalProperties": false,
                            "required": ["op", "text"],
                            "properties": {
                                "op": {"type": "string", "enum": ["append", "prepend"]},
                                "text": {"type": "string"}
                            }
                        }
                    ]
                },
                "UpdateNoteRequest": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["expected_revision"],
                    "properties": {
                        "expected_revision": {
                            "type": "string",
                            "minLength": 1,
                            "description": "Opaque whole-file revision returned by the corresponding exact read."
                        },
                        "content_encoding": {
                            "type": "string",
                            "enum": ["text", "base64"],
                            "default": "text",
                            "description": "How `content` carries the bytes. `base64` writes bytes that are not valid UTF-8."
                        },
                        "content": {
                            "type": "string",
                            "description": "Replacement markdown body. Mutually exclusive with content_patch."
                        },
                        "content_patch": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/ContentPatchOperation"},
                            "description": "Ordered exact-match body patch operations. Each operation is applied after the previous one; unmatched or ambiguous operations reject the whole update."
                        },
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "metadata": {"type": "object"}
                    }
                },
                "UpdateNoteResponse": {
                    "type": "object",
                    "required": ["id", "revision", "status", "local_projection", "operation_id"],
                    "properties": {
                        "id": {"type": "string"},
                        "revision": {"type": "string", "pattern": "^v1:sha256:[0-9a-f]{64}$"},
                        "status": {"type": "string", "enum": ["created", "updated", "accepted"], "description": "`created` only answers an image upload that stored a new image."},
                        "local_projection": {"type": "string", "enum": ["applied", "pending"]},
                        "operation_id": {"type": "string"}
                    }
                },
                "ContextFormat": {
                    "type": "string",
                    "enum": ["structured", "flat"]
                },
                "ContextRole": {
                    "type": "string",
                    "enum": ["seed", "context", "peripheral"]
                },
                "AssembleContextRequest": {
                    "type": "object",
                    "properties": {
                        "seeds": {"type": "array", "items": {"type": "string"}, "default": []},
                        "seed_query": {"type": ["string", "null"]},
                        "max_depth": {"type": ["integer", "null"], "minimum": 0},
                        "max_tokens": {"type": ["integer", "null"], "minimum": 0},
                        "include_graph_summary": {"type": ["boolean", "null"]},
                        "format": {"anyOf": [{"$ref": "#/components/schemas/ContextFormat"}, {"type": "null"}]}
                    }
                },
                "ContextNote": {
                    "type": "object",
                    "required": ["id", "title", "role"],
                    "properties": {
                        "id": {"type": "string"},
                        "title": {"type": "string"},
                        "content": {"type": ["string", "null"]},
                        "summary": {"type": ["string", "null"]},
                        "role": {"$ref": "#/components/schemas/ContextRole"},
                        "depth": {"type": ["integer", "null"], "minimum": 0},
                        "links_to": {
                            "type": ["array", "null"],
                            "items": {"type": "string"}
                        },
                        "linked_from": {
                            "type": ["array", "null"],
                            "items": {"type": "string"}
                        },
                        "is_hub": {"type": ["boolean", "null"]}
                    }
                },
                "AssembleContextResponse": {
                    "type": "object",
                    "required": ["notes", "token_estimate", "notes_included", "notes_summarized", "notes_excluded"],
                    "properties": {
                        "graph_summary": {"type": ["string", "null"]},
                        "notes": {
                            "type": "array",
                            "items": {"$ref": "#/components/schemas/ContextNote"}
                        },
                        "flat_context": {"type": ["string", "null"]},
                        "token_estimate": {"type": "integer", "minimum": 0},
                        "notes_included": {"type": "integer", "minimum": 0},
                        "notes_summarized": {"type": "integer", "minimum": 0},
                        "notes_excluded": {"type": "integer", "minimum": 0}
                    }
                },
                "IndexStats": {
                    "type": "object",
                    "required": ["total_notes", "total_links", "total_tags", "pending_embeddings", "quarantined_embeddings", "pending_chunk_embeddings", "quarantined_chunk_embeddings", "pending_chunks", "orphan_leaf_staging_count", "stale_file_aliases", "pending_sync_recoveries", "quarantined_sync_recoveries", "stale_aliases_blocked_by_unavailable_children", "missing_livesync_children", "tombstoned_livesync_children", "missing_vault_files_for_notes", "unindexed_markdown_vault_files"],
                    "properties": {
                        "total_notes": {"type": "integer", "minimum": 0},
                        "total_links": {"type": "integer", "minimum": 0},
                        "total_tags": {"type": "integer", "minimum": 0},
                        "pending_embeddings": {"type": "integer", "minimum": 0},
                        "quarantined_embeddings": {"type": "integer", "minimum": 0},
                        "pending_chunk_embeddings": {"type": "integer", "minimum": 0},
                        "quarantined_chunk_embeddings": {"type": "integer", "minimum": 0},
                        "pending_chunks": {"type": "integer", "minimum": 0},
                        "orphan_leaf_staging_count": {"type": "integer", "minimum": 0},
                        "stale_file_aliases": {"type": "integer", "minimum": 0},
                        "pending_sync_recoveries": {"type": "integer", "minimum": 0},
                        "quarantined_sync_recoveries": {"type": "integer", "minimum": 0},
                        "stale_aliases_blocked_by_unavailable_children": {"type": "integer", "minimum": 0},
                        "missing_livesync_children": {"type": "integer", "minimum": 0},
                        "tombstoned_livesync_children": {"type": "integer", "minimum": 0},
                        "missing_vault_files_for_notes": {"type": "integer", "minimum": 0},
                        "unindexed_markdown_vault_files": {"type": "integer", "minimum": 0}
                    }
                },
                "EmbeddingStatus": {
                    "type": "object",
                    "required": ["mode", "model", "dimensions", "pending_notes", "quarantined_notes", "pending_chunks", "quarantined_chunks", "backend_state"],
                    "properties": {
                        "mode": {"type": "string"},
                        "model": {"type": "string"},
                        "dimensions": {"type": "integer", "minimum": 1},
                        "endpoint": {"type": ["string", "null"]},
                        "pending_notes": {"type": "integer", "minimum": 0},
                        "quarantined_notes": {"type": "integer", "minimum": 0},
                        "pending_chunks": {"type": "integer", "minimum": 0},
                        "quarantined_chunks": {"type": "integer", "minimum": 0},
                        "last_success_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_error_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_error": {"type": ["string", "null"]},
                        "backend_state": {"type": "string", "enum": ["disabled", "unknown", "available", "degraded"]}
                    }
                },
                "SyncStats": {
                    "type": "object",
                    "required": ["last_seq", "couchdb_current_seq", "behind_by", "current_seq_source", "current_seq_observed_at", "last_sync_at"],
                    "properties": {
                        "last_seq": {"type": "string"},
                        "couchdb_current_seq": {"type": "string"},
                        "behind_by": {"type": "integer"},
                        "current_seq_source": {"type": "string", "enum": ["live", "cached"]},
                        "current_seq_observed_at": {"type": "string", "format": "date-time"},
                        "last_sync_at": {"type": "string", "format": "date-time"}
                    }
                },
                "ContextStats": {
                    "type": "object",
                    "required": ["accessible_notes", "filtered_notes"],
                    "properties": {
                        "accessible_notes": {"type": "integer", "minimum": 0},
                        "filtered_notes": {"type": "integer", "minimum": 0}
                    }
                },
                "ConfigReloadStatus": {
                    "type": "object",
                    "required": ["enabled", "generation", "sighup_enabled", "success_count", "failure_count"],
                    "properties": {
                        "enabled": {"type": "boolean"},
                        "path": {"type": ["string", "null"]},
                        "generation": {"type": "integer", "minimum": 0},
                        "poll_interval_seconds": {"type": ["integer", "null"], "minimum": 0},
                        "sighup_enabled": {"type": "boolean"},
                        "last_attempt_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_success_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_failure_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_error": {"type": ["string", "null"]},
                        "success_count": {"type": "integer", "minimum": 0},
                        "failure_count": {"type": "integer", "minimum": 0}
                    }
                },
                "DependencyStatus": {
                    "type": "object",
                    "required": ["postgres", "couchdb", "obts_client", "headless_vault"],
                    "properties": {
                        "postgres": {"type": "string", "enum": ["healthy", "unavailable", "disabled"]},
                        "couchdb": {"type": "string", "enum": ["healthy", "unavailable", "disabled"]},
                        "obts_client": {"type": "string", "enum": ["healthy", "not_paired", "unavailable", "circuit_open", "disabled"]},
                        "headless_vault": {"type": "string", "enum": ["healthy", "sync_pending", "index_catching_up", "disabled"]}
                    }
                },
                "HeadlessProcessStatus": {
                    "type": "object",
                    "required": ["up", "busy", "restart_count", "unexpected_exits", "circuit_open"],
                    "properties": {
                        "up": {"type": "boolean"},
                        "busy": {"type": "boolean", "description": "A headless/filesystem operation currently owns the shared mutex; this alone is not degraded readiness."},
                        "restart_count": {"type": "integer", "minimum": 0},
                        "unexpected_exits": {"type": "integer", "minimum": 0},
                        "circuit_open": {"type": "boolean"},
                        "recovery_attempts": {"type": "integer", "minimum": 0},
                        "retryAfterSeconds": {"type": ["integer", "null"], "minimum": 1},
                        "last_exit_code": {"type": ["integer", "null"]},
                        "last_exit_signal": {"type": ["integer", "null"]}
                    }
                },
                "FilesystemProjectionStatus": {
                    "type": "object",
                    "required": ["attempts_total", "failures_total", "consecutive_failures", "full_audits_total", "quarantined"],
                    "properties": {
                        "attempts_total": {"type": "integer", "minimum": 0},
                        "failures_total": {"type": "integer", "minimum": 0},
                        "consecutive_failures": {"type": "integer", "minimum": 0},
                        "full_audits_total": {"type": "integer", "minimum": 0},
                        "quarantined": {
                            "type": "array",
                            "description": "Files whose own deterministic projection failure removed and skipped their derived rows until their revision changes. The path is present only for the admin context and replaced by its hash for other callers.",
                            "items": {
                                "type": "object",
                                "required": ["path_hash", "failure_code"],
                                "properties": {
                                    "path_hash": {"type": "string"},
                                    "path": {"type": ["string", "null"]},
                                    "failure_code": {"type": "string"}
                                }
                            }
                        },
                        "last_success_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_failure_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_full_audit_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_failure_code": {"type": ["string", "null"]}
                    }
                },
                "WriteProjectionStatus": {
                    "type": "object",
                    "required": ["pending"],
                    "properties": {
                        "pending": {"type": "integer", "minimum": 0},
                        "last_success_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_failure_at": {"type": ["string", "null"], "format": "date-time"},
                        "last_failure_kind": {"type": ["string", "null"]}
                    }
                },
                "StatusResponse": {
                    "type": "object",
                    "required": ["status", "dependencies", "headless_process", "filesystem_projection", "write_projection", "index", "embedding", "sync", "context_stats", "config_reload"],
                    "properties": {
                        "status": {"type": "string", "enum": ["ok", "degraded"]},
                        "dependencies": {"$ref": "#/components/schemas/DependencyStatus"},
                        "headless_process": {"$ref": "#/components/schemas/HeadlessProcessStatus"},
                        "filesystem_projection": {"$ref": "#/components/schemas/FilesystemProjectionStatus"},
                        "write_projection": {"$ref": "#/components/schemas/WriteProjectionStatus"},
                        "index": {"$ref": "#/components/schemas/IndexStats"},
                        "embedding": {"$ref": "#/components/schemas/EmbeddingStatus"},
                        "sync": {"$ref": "#/components/schemas/SyncStats"},
                        "context_stats": {
                            "type": "object",
                            "additionalProperties": {"$ref": "#/components/schemas/ContextStats"}
                        },
                        "config_reload": {"$ref": "#/components/schemas/ConfigReloadStatus"}
                    }
                }
            }
        },
        "paths": {
            "/health/live": {
                "get": {
                    "tags": ["health"],
                    "summary": "Process liveness",
                    "responses": {"200": {"description": "Process is running"}}
                }
            },
            "/health/ready": {
                "get": {
                    "tags": ["health"],
                    "summary": "Dependency and projection readiness",
                    "responses": {
                        "200": {"description": "Service is ready"},
                        "503": {"description": "A dependency is unavailable or a write projection is pending"}
                    }
                }
            },
            "/api/v1/notes/{id}": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Read a note by id or path",
                    "security": [{"api_key": []}],
                    "parameters": [
                        {
                            "name": "id",
                            "in": "path",
                            "required": true,
                            "schema": {"type": "string"},
                            "description": "Note identifier or path"
                        }
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/Note", "Note found"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "404": json_response("#/components/schemas/ApiError", "Note not found or not visible to this context"),
                        "503": retryable_json_response("#/components/schemas/ApiError", "Authorized note raw content is not yet available")
                    }
                },
                "put": {
                    "tags": ["obts_bridge"],
                    "summary": "Update note content, body patch, tags, or metadata",
                    "security": [{"api_key": []}],
                    "parameters": [
                        {
                            "name": "id",
                            "in": "path",
                            "required": true,
                            "schema": {"type": "string"},
                            "description": "Note identifier or path"
                        }
                    ],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/UpdateNoteRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/UpdateNoteResponse", "Note updated and locally projected"),
                        "202": json_response("#/components/schemas/UpdateNoteResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid update request or content patch"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Edit denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "Note not found or not editable in this context"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "428": json_response("#/components/schemas/ApiError", "expected_revision is required"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/search": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Search the content of Markdown notes",
                    "security": [{"api_key": []}],
                    "parameters": [
                        query_param("q", true, json!({"type": "string"}), "Search query text"),
                        query_param("mode", false, json!({"$ref": "#/components/schemas/SearchMode"}), "Ranking mode"),
                        query_param("limit", false, json!({"type": "integer", "minimum": 1}), "Result limit; runtime clamps to 50")
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/SearchResponse", "Search results"),
                        "400": json_response("#/components/schemas/ApiError", "Missing or invalid query"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/notes/get": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Resolve a note by ID or exact title",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/GetNoteRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": read_json_response("#/components/schemas/Note", "Resolved note"),
                        "400": json_response("#/components/schemas/ApiError", "Neither id nor title was provided"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "404": json_response("#/components/schemas/ApiError", "Matching note not found or not visible to this context"),
                        "503": retryable_json_response("#/components/schemas/ApiError", "Authorized note raw content is not yet available")
                    }
                }
            },
            "/api/v1/notes/recent": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "List recently updated notes, canvases and Bases",
                    "security": [{"api_key": []}],
                    "parameters": [
                        query_param("since", false, json!({"type": "string", "format": "date-time"}), "RFC3339 lower bound for stored note update time (frontmatter `updated`, then Livesync mtime, then ingest time)"),
                        query_param("last_n_days", false, json!({"type": "integer"}), "Relative fallback window in days when since is absent; uses the same stored updated_at value"),
                        query_param("limit", false, json!({"type": "integer", "minimum": 1, "maximum": MAX_NOTE_LIST_LIMIT}), format!("Result limit; runtime clamps to {MAX_NOTE_LIST_LIMIT}"))
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/RecentNotesResponse", "Recent notes"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid since or last_n_days"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/notes/query": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Query notes, canvases and Bases by metadata, path, time, and optional ranked text search",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/QueryNotesRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": read_json_response("#/components/schemas/RecentNotesResponse", "Query results"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid query payload"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/base/query": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Run a Base-compatible structured table query",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/QueryBaseRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": read_json_response("#/components/schemas/QueryBaseResponse", "Structured table query results"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid Base query payload or unsupported expression"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/neighbors/{id}": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Traverse note neighbors",
                    "security": [{"api_key": []}],
                    "parameters": [
                        {
                            "name": "id",
                            "in": "path",
                            "required": true,
                            "schema": {"type": "string"},
                            "description": "Center note identifier or path"
                        },
                        query_param("depth", false, json!({"type": "integer", "minimum": 1, "maximum": MAX_GRAPH_TRAVERSAL_DEPTH}), format!("Traversal depth; runtime clamps to 1..={MAX_GRAPH_TRAVERSAL_DEPTH}")),
                        query_param("direction", false, json!({"$ref": "#/components/schemas/NeighborDirection"}), "Traverse outgoing links, incoming links, or both; runtime defaults to both")
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/NeighborsResponse", "Neighbor graph"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid traversal parameters"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "404": json_response("#/components/schemas/ApiError", "Center note not found or not visible to this context")
                    }
                }
            },
            "/api/v1/backlinks/{id}": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "List note backlinks",
                    "security": [{"api_key": []}],
                    "parameters": [
                        {
                            "name": "id",
                            "in": "path",
                            "required": true,
                            "schema": {"type": "string"},
                            "description": "Target note identifier or path"
                        }
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/BacklinksResponse", "Backlinks for the note"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "404": json_response("#/components/schemas/ApiError", "Target note not found or not visible to this context")
                    }
                }
            },
            "/api/v1/assemble-context": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Assemble retrieval context",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/AssembleContextRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": read_json_response("#/components/schemas/AssembleContextResponse", "Assembled context bundle"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid context assembly payload"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/graph/path": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Find shortest graph path",
                    "security": [{"api_key": []}],
                    "parameters": [
                        query_param("from", true, json!({"type": "string"}), "Source note identifier or path"),
                        query_param("to", true, json!({"type": "string"}), "Target note identifier or path")
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/PathResponse", "Shortest path result"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid graph path parameters"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/tags": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "List the tags of notes and canvases",
                    "security": [{"api_key": []}],
                    "parameters": [
                        query_param("created_after", false, json!({"type": "string", "format": "date-time"}), "Only include tags from files created on or after this RFC3339 timestamp"),
                        query_param("created_before", false, json!({"type": "string", "format": "date-time"}), "Only include tags from files created on or before this RFC3339 timestamp"),
                        query_param("updated_after", false, json!({"type": "string", "format": "date-time"}), "Only include tags from files updated on or after this RFC3339 timestamp"),
                        query_param("updated_before", false, json!({"type": "string", "format": "date-time"}), "Only include tags from files updated on or before this RFC3339 timestamp")
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/TagsResponse", "Tag counts"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid time filter"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/admin/headless/command": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Run an authenticated headless-client administration command",
                    "description": "Requires an API token mapped to the admin context. Commands cover pairing, state and queue inspection, synchronization, rename, unpair, explicit client recovery, and reset-index-projection for a derived-only index rebuild.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "required": ["command"],
                                    "properties": {
                                        "command": {"type": "string"},
                                        "arguments": {"type": "object", "default": {}}
                                    }
                                }
                            }
                        }
                    },
                    "responses": {
                        "200": {"description": "Headless command result"},
                        "400": json_response("#/components/schemas/ApiError", "Invalid or unsupported command"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Admin context required"),
                        "503": json_response("#/components/schemas/ApiError", "Headless client unavailable")
                    }
                }
            },
            "/api/v1/notes": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Create a new vault file",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/NewNoteRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/NewNoteResponse", "File created and locally projected"),
                        "202": json_response("#/components/schemas/NewNoteResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid note payload"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Write path not allowed for context"),
                        "409": json_response("#/components/schemas/ApiError", "A note with the generated path already exists"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source write unavailable")
                    }
                }
            },
            "/api/v1/vault-files": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Create a raw vault file: Markdown, Bases, canvas or opaque bytes",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/NewNoteRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/NewNoteResponse", "File created and locally projected"),
                        "202": json_response("#/components/schemas/NewNoteResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid file payload"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Create denied by context policy"),
                        "409": json_response("#/components/schemas/ApiError", "File already exists"),
                        "413": json_response("#/components/schemas/ApiError", "The request body or the file body is above the configured write limit"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source write unavailable")
                    }
                }
            },
            "/api/v1/vault-files/export": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Export policy-visible Markdown as a deterministic ZIP",
                    "security": [{"api_key": []}],
                    "parameters": [{
                        "name": "include",
                        "in": "query",
                        "required": false,
                        "schema": {"type": "string", "const": "markdown", "default": "markdown"}
                    }],
                    "responses": {
                        "200": {
                            "description": "Schema-2 Markdown ZIP with manifest.json as the first entry",
                            "headers": {
                                "ETag": {"schema": {"type": "string"}},
                                "Cache-Control": {"schema": {"type": "string"}}
                            },
                            "content": {
                                "application/zip": {
                                    "schema": {"type": "string", "format": "binary"}
                                }
                            }
                        },
                        "304": {"description": "The current export matches If-None-Match"},
                        "400": json_response("#/components/schemas/ApiError", "Invalid include query"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "413": json_response("#/components/schemas/ApiError", "Export exceeds bounded file or byte limits"),
                        "429": json_response("#/components/schemas/ApiError", "Another export is already running"),
                        "503": json_response("#/components/schemas/ApiError", "Projection is not current or exact source bodies changed")
                    }
                }
            },
            "/api/v1/vault-files/{id}": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Read a raw vault file or an image attachment",
                    "description": "`id` is a percent-encoded vault path, a bare 26-character uid, or an `obsidian://obts?uid=...|path=...&lines=...|nodes=...` reference. A `lines` value is a line number, a line range, or an exact character range such as `12:5-12:80`; with exactly one `nodes` id it addresses that canvas node's text instead of the file. Any file the bridge does not parse is readable too, as `file_type: other` with `encoding: base64` and `content_base64` when its bytes are not valid UTF-8; its `revision` is the whole-file revision a later replace sends back as `expected_revision`, and a path that is not there is the ordinary `404`. A `png`/`jpg`/`jpeg`/`gif`/`webp` attachment returns its bytes with the matching `Content-Type` and an `ETag`.",
                    "security": [{"api_key": []}],
                    "parameters": [
                        {
                            "name": "id",
                            "in": "path",
                            "required": true,
                            "schema": {"type": "string"}
                        },
                        query_param(
                            "include_images",
                            false,
                            json!({"type": "boolean", "default": false}),
                            "Also return the images the file displays, capped by the configured per-call limit.",
                        ),
                        query_param(
                            "include_content",
                            false,
                            json!({"type": "boolean", "default": false}),
                            "Return the whole file even when the reference carries a lines or nodes selection.",
                        )
                    ],
                    "responses": {
                        "200": read_json_response("#/components/schemas/VaultFile", "Raw vault file, or image bytes with their content type"),
                        "304": {"description": "The image ETag matches If-None-Match", "headers": {"ETag": {"schema": {"type": "string"}}}},
                        "400": json_response("#/components/schemas/ApiError", "Malformed reference, a selection on a surface that takes the whole file, or a canvas node a text range cannot address"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "404": json_response("#/components/schemas/ApiError", "File not found, not visible, or referenced by a file this context cannot read"),
                        "409": json_response("#/components/schemas/ApiError", "The uid is ambiguous: several readable files carry it"),
                        "503": json_response("#/components/schemas/ApiError", "Source reconciliation unavailable")
                    }
                },
                "put": {
                    "tags": ["obts_bridge"],
                    "summary": "Edit a raw vault file",
                    "security": [{"api_key": []}],
                    "parameters": [{
                        "name": "id",
                        "in": "path",
                        "required": true,
                        "schema": {"type": "string"}
                    }],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/UpdateNoteRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/UpdateNoteResponse", "File updated and locally projected"),
                        "202": json_response("#/components/schemas/UpdateNoteResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid edit, content patch, malformed reference, or a reference that carries a selection"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Edit denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "File not found or not editable"),
                        "409": json_response("#/components/schemas/ApiError", "The uid is ambiguous: several readable files carry it"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "413": json_response("#/components/schemas/ApiError", "The request body or the file body is above the configured write limit"),
                        "428": json_response("#/components/schemas/ApiError", "expected_revision is required"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-files/move": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Move a vault file into another existing folder",
                    "description": "Rewrites links to the file across the vault and queues one local change for the whole batch. The file is named by `id` in the body because a vault path contains slashes.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/MoveVaultFileRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFileRelocationResponse", "File moved and locally projected"),
                        "202": json_response("#/components/schemas/VaultFileRelocationResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid destination folder"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Move denied by context policy for the file or the destination folder"),
                        "404": json_response("#/components/schemas/ApiError", "File not found or not visible"),
                        "409": json_response("#/components/schemas/ApiError", "A file already exists at the destination"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-files/rename": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Rename a vault file in place",
                    "description": "Rename changes the file name only. The extension is preserved and links are rewritten across the vault. The file is named by `id` in the body because a vault path contains slashes.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/RenameVaultFileRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFileRelocationResponse", "File renamed and locally projected"),
                        "202": json_response("#/components/schemas/VaultFileRelocationResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid file name"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Rename denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "File not found or not visible"),
                        "409": json_response("#/components/schemas/ApiError", "A file already exists under that name"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/image-uploads/{token}": {
                "put": {
                    "tags": ["obts_bridge"],
                    "summary": "Store the raw bytes of one image",
                    "description": "The URL comes from the `create_image_upload_url` MCP tool, which checks the policy and binds the token to one path, one image type, one size limit and, for a replacement, one revision. The token is the only credential: it works for one request and expires after five minutes. The body is the image file itself. The policy, the revision and the image bytes are checked when they arrive, so a request the tool allowed can still be refused. A request refused on its headers (400 for the content type, 413 for the content length) leaves the URL usable; any other outcome uses it up.",
                    "security": [],
                    "parameters": [{
                        "name": "token",
                        "in": "path",
                        "required": true,
                        "schema": {"type": "string"}
                    }],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "image/png": {"schema": {"type": "string", "format": "binary"}},
                            "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                            "image/gif": {"schema": {"type": "string", "format": "binary"}},
                            "image/webp": {"schema": {"type": "string", "format": "binary"}}
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/UpdateNoteResponse", "Image stored; status is created or updated"),
                        "400": json_response("#/components/schemas/ApiError", "The Content-Type is not the one the URL was issued for, the bytes are not that image type, or the folder does not exist"),
                        "403": json_response("#/components/schemas/ApiError", "Write denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "The URL is unknown, used or expired, or the image to replace is not visible"),
                        "409": json_response("#/components/schemas/ApiError", "A file appeared at the path after the URL was issued"),
                        "412": json_response("#/components/schemas/ApiError", "The image to replace changed after the URL was issued"),
                        "413": json_response("#/components/schemas/ApiError", "The image is above images.max_write_bytes"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-files/delete": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Delete a vault file",
                    "description": "Deletes one file under the context's `delete` right, bound to the whole-file revision the caller read. The headless client captures it as an ordinary local deletion, so it reaches other devices as a vault delete and stays recoverable from history; links to the file are left as they are. Excluded paths and paths the vault-root .gitignore ignores cannot be deleted. The file is named by `id` in the body because a vault path contains slashes.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/DeleteVaultFileRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFileDeleteResponse", "File deleted and removed from the local projection"),
                        "202": json_response("#/components/schemas/VaultFileDeleteResponse", "File deleted; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "The path is excluded, or ignored by the vault-root .gitignore"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Delete denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "File not found or not visible"),
                        "409": json_response("#/components/schemas/ApiError", "The uid is ambiguous, or local work is unsettled: an uncaptured write to the file (retryable) or conflict review or recovery on this device"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "428": json_response("#/components/schemas/ApiError", "expected_revision is required"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-files/tags": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Add and remove tags on a vault file",
                    "description": "Tag-only write under the context's `tag` right. The body, other frontmatter keys and the `updated` timestamp are untouched; inline #tags are never edited.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/UpdateVaultFileTagsRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/UpdateVaultFileTagsResponse", "Tags updated and locally projected"),
                        "202": json_response("#/components/schemas/UpdateVaultFileTagsResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid tag update"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "A tag is outside the granted patterns or is protected"),
                        "404": json_response("#/components/schemas/ApiError", "File not found or not visible"),
                        "412": json_response("#/components/schemas/ApiError", "expected_revision does not match the current whole-file revision"),
                        "428": json_response("#/components/schemas/ApiError", "expected_revision is required"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-changes": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Apply many vault changes as one commit",
                    "description": "Every item is checked against the same rights as its single-item tool. One failing item fails the whole batch with nothing applied. Items apply in a fixed order: folder create, file write, file move/rename, folder rename/move, tag changes, file delete, folder delete, so a folder created here can receive a file and a folder emptied here can be deleted in the same call. The whole batch is one commit; a batch whose local-change hint would exceed the 1 MiB headless message limit is refused before anything is applied.",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/ApplyVaultChangesRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/ApplyVaultChangesResponse", "Batch applied, or validated when dry_run"),
                        "202": json_response("#/components/schemas/ApplyVaultChangesResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "A batch item failed validation, the batch is above writes.max_batch_items, or its local-change hint is above the headless message limit"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "An item is denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "An item names a file or folder that is not visible"),
                        "409": json_response("#/components/schemas/ApiError", "An item collides with an existing path, or a delete_file item meets unsettled local work"),
                        "412": json_response("#/components/schemas/ApiError", "An item's expected_revision is stale"),
                        "413": json_response("#/components/schemas/ApiError", "The request body or a written file body is above the configured write limit"),
                        "428": json_response("#/components/schemas/ApiError", "A write_file item replaces an existing file, or a delete_file item, without expected_revision"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-folders": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Create an empty vault folder",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/CreateVaultFolderRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFolderResponse", "Folder created"),
                        "202": json_response("#/components/schemas/VaultFolderResponse", "Local folder queued for the next capture"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid folder path"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Folder create denied by context policy"),
                        "409": json_response("#/components/schemas/ApiError", "The folder already exists")
                    }
                }
            },
            "/api/v1/vault-folders/rename": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Rename a vault folder in place",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/RenameVaultFolderRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFolderResponse", "Folder renamed"),
                        "202": json_response("#/components/schemas/VaultFolderResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid folder name"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Rename denied by policy or the folder holds an unreadable file"),
                        "404": json_response("#/components/schemas/ApiError", "Folder not found"),
                        "409": json_response("#/components/schemas/ApiError", "The destination folder already exists"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-folders/move": {
                "post": {
                    "tags": ["obts_bridge"],
                    "summary": "Move a vault folder under another existing folder",
                    "security": [{"api_key": []}],
                    "requestBody": {
                        "required": true,
                        "content": {
                            "application/json": {
                                "schema": {"$ref": "#/components/schemas/MoveVaultFolderRequest"}
                            }
                        }
                    },
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFolderResponse", "Folder moved"),
                        "202": json_response("#/components/schemas/VaultFolderResponse", "Source committed; local projection pending"),
                        "400": json_response("#/components/schemas/ApiError", "Invalid source or destination folder"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Move denied by policy or the folder holds an unreadable file"),
                        "404": json_response("#/components/schemas/ApiError", "Folder not found"),
                        "409": json_response("#/components/schemas/ApiError", "The destination folder already exists"),
                        "503": json_response("#/components/schemas/ApiError", "Dependency or source reconciliation unavailable")
                    }
                }
            },
            "/api/v1/vault-folders/{path}": {
                "delete": {
                    "tags": ["obts_bridge"],
                    "summary": "Delete an empty vault folder",
                    "security": [{"api_key": []}],
                    "parameters": [{
                        "name": "path",
                        "in": "path",
                        "required": true,
                        "schema": {"type": "string"}
                    }],
                    "responses": {
                        "200": json_response("#/components/schemas/VaultFolderResponse", "Folder deleted"),
                        "202": json_response("#/components/schemas/VaultFolderResponse", "Local folder removal queued for the next capture"),
                        "400": json_response("#/components/schemas/ApiError", "Folder is not empty"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key"),
                        "403": json_response("#/components/schemas/ApiError", "Folder delete denied by context policy"),
                        "404": json_response("#/components/schemas/ApiError", "Folder not found")
                    }
                }
            },
            "/api/v1/status": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Read vault status",
                    "security": [{"api_key": []}],
                    "responses": {
                        "200": json_response("#/components/schemas/StatusResponse", "Vault sync and index status"),
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            },
            "/api/v1/metrics": {
                "get": {
                    "tags": ["obts_bridge"],
                    "summary": "Read Prometheus metrics",
                    "description": "Accepts any configured file-backed REST API token.",
                    "security": [{"api_key": []}],
                    "responses": {
                        "200": {
                            "description": "Prometheus metrics payload",
                            "content": {
                                "text/plain": {
                                    "schema": {"type": "string"}
                                }
                            }
                        },
                        "401": json_response("#/components/schemas/ApiError", "Missing or invalid API key")
                    }
                }
            }
        }
    })
}

fn retryable_json_response(schema_ref: &str, description: &str) -> Value {
    let mut response = json_response(schema_ref, description);
    response["headers"] = json!({
        "Retry-After": {
            "description": "Suggested delay before retrying the request.",
            "schema": {"type": "integer", "minimum": 0}
        }
    });
    response
}

fn read_json_response(schema_ref: &str, description: &str) -> Value {
    let mut response = json_response(schema_ref, description);
    response["headers"] = json!({
        "X-OBTS-Sync": {
            "description": "Sync freshness captured at read admission.",
            "schema": {"type": "string", "enum": ["current", "pending"]}
        }
    });
    response
}

fn json_response(schema_ref: &str, description: &str) -> Value {
    json!({
        "description": description,
        "content": {
            "application/json": {
                "schema": {
                    "$ref": schema_ref
                }
            }
        }
    })
}

fn query_param(name: &str, required: bool, schema: Value, description: impl Into<String>) -> Value {
    json!({
        "name": name,
        "in": "query",
        "required": required,
        "schema": schema,
        "description": description.into()
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::openapi_spec;

    #[test]
    fn openapi_exposes_revision_and_export_contracts() {
        let spec = openapi_spec();
        let update = &spec["components"]["schemas"]["UpdateNoteRequest"];
        assert_eq!(update["additionalProperties"], false);
        assert_eq!(update["required"], json!(["expected_revision"]));
        assert!(update["properties"].get("expected_sha256").is_none());
        assert!(
            spec["components"]["schemas"]["Note"]["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("revision")))
        );
        assert!(
            spec["components"]["schemas"]["VaultFile"]["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("revision")))
        );
        assert!(
            spec["components"]["schemas"]["NewNoteResponse"]["required"]
                .as_array()
                .is_some_and(|required| {
                    required.contains(&json!("title"))
                        && required.contains(&json!("title_truncated"))
                })
        );
        assert!(
            spec["paths"]["/api/v1/notes/{id}"]["put"]["responses"]
                .get("412")
                .is_some()
        );
        assert!(
            spec["paths"]["/api/v1/notes/{id}"]["put"]["responses"]
                .get("428")
                .is_some()
        );
        assert!(
            spec["paths"]["/api/v1/vault-files/export"]["get"]["responses"]
                .get("200")
                .is_some()
        );
        assert!(
            spec["paths"]["/api/v1/vault-files/export"]["get"]["responses"]
                .get("304")
                .is_some()
        );
    }

    #[test]
    fn openapi_reports_the_file_type_of_every_search_row() {
        let spec = openapi_spec();
        let row = &spec["components"]["schemas"]["RecentNoteSummary"];
        assert!(
            row["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("file_type")))
        );
        assert_eq!(
            row["properties"]["file_type"]["enum"],
            json!(["md", "base", "canvas"])
        );
    }

    #[test]
    fn openapi_exposes_the_revision_bound_file_delete() {
        let spec = openapi_spec();
        let delete = &spec["paths"]["/api/v1/vault-files/delete"]["post"];
        for status in ["200", "403", "404", "409", "412", "428"] {
            assert!(delete["responses"].get(status).is_some(), "{status}");
        }
        let request = &spec["components"]["schemas"]["DeleteVaultFileRequest"];
        assert_eq!(request["additionalProperties"], false);
        assert_eq!(request["required"], json!(["id", "expected_revision"]));

        let items = spec["components"]["schemas"]["VaultChangeItem"]["oneOf"]
            .as_array()
            .unwrap();
        let delete_file = items
            .iter()
            .find(|item| item["properties"]["op"]["const"] == "delete_file")
            .expect("delete_file batch item");
        assert_eq!(
            delete_file["required"],
            json!(["op", "id", "expected_revision"])
        );
        assert!(
            spec["components"]["schemas"]["ApplyVaultChangesResponse"]["properties"]["summary"]
                ["properties"]
                .get("deleted_files")
                .is_some()
        );
        assert!(!spec.to_string().contains("never deletes files"));
    }
}

const SWAGGER_UI_HTML: &str = r#"<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>OBTS Bridge API Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
    <style>
      body { margin: 0; background: #faf7f2; }
      .topbar { display: none; }
      .fallback {
        font-family: system-ui, sans-serif;
        max-width: 760px;
        margin: 32px auto;
        padding: 0 20px;
        color: #2f241f;
      }
      .fallback code {
        background: #efe6db;
        padding: 2px 6px;
        border-radius: 4px;
      }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <noscript>
      <div class="fallback">
        <h1>OBTS Bridge API Docs</h1>
        <p>JavaScript is required to render Swagger UI.</p>
        <p>Raw OpenAPI document: <code>/api-doc/openapi.json</code></p>
      </div>
    </noscript>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js" crossorigin></script>
    <script>
      window.onload = function() {
        if (!window.SwaggerUIBundle) {
          document.body.innerHTML = '<div class="fallback"><h1>OBTS Bridge API Docs</h1><p>Swagger UI assets failed to load. Raw OpenAPI document: <code>/api-doc/openapi.json</code></p></div>';
          return;
        }
        window.ui = SwaggerUIBundle({
          url: '/api-doc/openapi.json',
          dom_id: '#swagger-ui',
          deepLinking: true,
          displayRequestDuration: true,
          persistAuthorization: true,
        });
      };
    </script>
  </body>
</html>
"#;
