use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;

use crate::new_note::{ContentEncoding, NewNoteFileType};

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(transparent)]
pub struct NoteId(String);

impl NoteId {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for NoteId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl From<&str> for NoteId {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl From<String> for NoteId {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

pub struct UnscopedNote {
    pub id: NoteId,
    pub revision: String,
    pub path: String,
    pub title: String,
    pub heading_title: Option<String>,
    pub content: String,
    pub summary: String,
    pub frontmatter: serde_json::Value,
    pub links: Vec<NoteId>,
    pub backlinks: Vec<NoteId>,
    pub tags: Vec<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Note {
    #[serde(skip)]
    pub(crate) _body_lease: Option<std::sync::Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub id: NoteId,
    pub revision: String,
    pub path: String,
    /// Stable note reference from `uid` frontmatter. Absent until the note is
    /// given one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub heading_title: Option<String>,
    pub content: String,
    pub summary: String,
    pub frontmatter: serde_json::Value,
    pub links: Vec<NoteId>,
    pub backlinks: Vec<NoteId>,
    pub tags: Vec<String>,
    pub updated_at: DateTime<Utc>,
}

/// A raw readable vault file: a parsed Markdown, Bases or canvas file, or a file
/// the bridge keeps as opaque bytes.
///
/// `content` is the exact file content including YAML frontmatter for .md,
/// raw YAML for .base and raw JSON Canvas for .canvas. Parsed note semantics (frontmatter, tags, links, etc.)
/// are available through the existing note-index APIs for .md files. When
/// `encoding` is `base64` the bytes are not valid UTF-8 and `content` carries
/// their base64 instead.
#[derive(Debug, Clone, Serialize)]
pub struct VaultFile {
    #[serde(skip)]
    pub(crate) _body_lease: Option<std::sync::Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub id: NoteId,
    pub revision: String,
    pub path: String,
    /// Stable file reference: Markdown `uid` frontmatter or canvas
    /// `metadata.frontmatter.uid`. Bases and opaque files carry none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub file_type: NewNoteFileType,
    /// How `content` carries the bytes.
    pub encoding: ContentEncoding,
    pub content: String,
    pub content_sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub size_bytes: usize,
}

/// The result of reading one vault file through a reference or a path.
///
/// `content` is the whole file and is omitted only when the caller asked for a
/// selection without `include_content`, or when the bytes are not valid UTF-8:
/// a whole-file revision next to a partial body would invite a destructive
/// whole-file replace, and a base64 body is only ever the whole file.
#[derive(Debug, Clone, Serialize)]
pub struct VaultFileRead {
    #[serde(skip)]
    pub(crate) _body_lease: Option<std::sync::Arc<tokio::sync::OwnedSemaphorePermit>>,
    pub id: NoteId,
    pub revision: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    pub file_type: NewNoteFileType,
    /// How `content` or `content_base64` carries the bytes.
    pub encoding: ContentEncoding,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// Whole file bytes, base64-encoded, when `encoding` is `base64`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub size_bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<SelectionResult>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<VaultImageSummary>,
    #[serde(skip_serializing_if = "is_zero")]
    pub images_denied: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub images_omitted: usize,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub images_truncated: bool,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

impl VaultFileRead {
    pub fn from_file(file: VaultFile) -> Self {
        let (content, content_base64) = match file.encoding {
            ContentEncoding::Text => (Some(file.content), None),
            ContentEncoding::Base64 => (None, Some(file.content)),
        };
        Self {
            _body_lease: file._body_lease,
            id: file.id,
            revision: file.revision,
            path: file.path,
            uid: file.uid,
            file_type: file.file_type,
            encoding: file.encoding,
            content,
            content_base64,
            content_sha256: Some(file.content_sha256),
            created_at: file.created_at,
            updated_at: file.updated_at,
            size_bytes: file.size_bytes,
            selection: None,
            images: Vec::new(),
            images_denied: 0,
            images_omitted: 0,
            images_truncated: false,
        }
    }
}

/// The part of a file a reference selected.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SelectionResult {
    /// A 1-based inclusive range of a Markdown or Bases file: whole lines, or an
    /// exact character range when the reference carried columns. `truncated`
    /// reports that the range was clamped to the file.
    Lines {
        start: usize,
        end: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        start_column: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        end_column: Option<usize>,
        text: String,
        truncated: bool,
    },
    /// Selected canvas nodes, the edges whose endpoints are both selected, and
    /// the requested node ids the canvas no longer carries.
    Nodes {
        nodes: Vec<Value>,
        edges: Vec<Value>,
        missing_nodes: Vec<String>,
    },
    /// A 1-based inclusive range inside one canvas text node's `text`, in the
    /// same terms as [`SelectionResult::Lines`] and clamped the same way.
    NodeText {
        node_id: String,
        start: usize,
        end: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        start_column: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        end_column: Option<usize>,
        text: String,
        truncated: bool,
    },
}

/// One image returned with a file read.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct VaultImageSummary {
    pub path: String,
    pub mime_type: String,
    pub revision: String,
    pub width: u32,
    pub height: u32,
    pub size_bytes: usize,
    pub original_size_bytes: usize,
    pub downscaled: bool,
    pub byte_cap_exceeded: bool,
    pub animated_truncated: bool,
}

impl UnscopedNote {
    pub fn into_note(self) -> Note {
        let uid = self
            .frontmatter
            .get("uid")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|uid| !uid.is_empty())
            .map(str::to_string);
        Note {
            _body_lease: None,
            id: self.id.clone(),
            revision: self.revision,
            path: self.path,
            uid,
            title: self.title,
            heading_title: self.heading_title,
            content: self.content,
            summary: self.summary,
            frontmatter: self.frontmatter,
            links: self.links,
            backlinks: self.backlinks,
            tags: self.tags,
            updated_at: self.updated_at,
        }
    }
}
