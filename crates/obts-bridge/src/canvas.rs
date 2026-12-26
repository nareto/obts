//! JSON Canvas (`.canvas`) files: structural validation and the policy
//! metadata (tags and owner) stored at `metadata.frontmatter`.
//!
//! Validation matches the server's canvas merge validator so a canvas written
//! through the bridge can later be merged with device edits. Unknown keys are
//! allowed anywhere, as in the JSON Canvas format.

use std::collections::HashSet;

use serde::Serialize;
use serde_json::{Map, Value};

use crate::authorization::{add_unique_tag, owner_from_frontmatter, set_owner_metadata};
use crate::markdown::extract_frontmatter_tags;

const METADATA_KEY: &str = "metadata";
const FRONTMATTER_KEY: &str = "frontmatter";

/// Tags and owner a canvas carries for authorization.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CanvasPolicyMetadata {
    pub tags: Vec<String>,
    pub owner: Option<String>,
}

/// Parses and validates canvas content, returning the parsed document.
pub fn parse_valid_canvas(content: &str) -> Result<Value, String> {
    let document: Value = serde_json::from_str(content)
        .map_err(|error| format!("canvas content is not valid JSON: {error}"))?;
    let Some(object) = document.as_object() else {
        return Err("canvas content must be a JSON object".to_string());
    };
    let (Some(nodes), Some(edges)) = (
        object.get("nodes").and_then(Value::as_array),
        object.get("edges").and_then(Value::as_array),
    ) else {
        return Err("canvas content must contain nodes and edges arrays".to_string());
    };

    let mut node_ids = HashSet::new();
    for node in nodes {
        let Some(node) = node.as_object() else {
            return Err("canvas nodes must be objects".to_string());
        };
        let (Some(id), Some(_)) = (
            node.get("id").and_then(Value::as_str),
            node.get("type").and_then(Value::as_str),
        ) else {
            return Err("canvas nodes must contain string id and type fields".to_string());
        };
        for field in ["x", "y", "width", "height"] {
            if !node.get(field).is_some_and(Value::is_number) {
                return Err(format!("canvas nodes must contain numeric {field} fields"));
            }
        }
        if !node_ids.insert(id) {
            return Err(format!("canvas node id '{id}' is not unique"));
        }
    }

    let mut edge_ids = HashSet::new();
    for edge in edges {
        let Some(edge) = edge.as_object() else {
            return Err("canvas edges must be objects".to_string());
        };
        let Some(id) = edge.get("id").and_then(Value::as_str) else {
            return Err("canvas edges must contain a string id field".to_string());
        };
        if !edge_ids.insert(id) {
            return Err(format!("canvas edge id '{id}' is not unique"));
        }
        let endpoint = |field: &str| edge.get(field).and_then(Value::as_str);
        let (Some(from_node), Some(_), Some(to_node), Some(_)) = (
            endpoint("fromNode"),
            endpoint("fromSide"),
            endpoint("toNode"),
            endpoint("toSide"),
        ) else {
            return Err(format!(
                "canvas edge '{id}' must contain string fromNode, fromSide, toNode and toSide fields"
            ));
        };
        if !node_ids.contains(from_node) || !node_ids.contains(to_node) {
            return Err(format!("canvas edge '{id}' must reference existing nodes"));
        }
    }

    if let Some(metadata) = object.get(METADATA_KEY) {
        let Some(metadata) = metadata.as_object() else {
            return Err("canvas metadata must be an object".to_string());
        };
        if metadata
            .get(FRONTMATTER_KEY)
            .is_some_and(|frontmatter| !frontmatter.is_object())
        {
            return Err("canvas metadata.frontmatter must be an object".to_string());
        }
    }

    Ok(document)
}

/// A canvas node that references a vault file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanvasFileNode {
    pub node_id: String,
    pub file: String,
}

/// File-reference nodes of canvas content, in document order. Content that is
/// not JSON Canvas carries no nodes; reading is deliberately lenient so a link
/// is never missed because of an unrelated structural problem.
pub fn canvas_file_nodes(content: &str) -> Vec<CanvasFileNode> {
    let Ok(Value::Object(document)) = serde_json::from_str::<Value>(content) else {
        return Vec::new();
    };
    let Some(nodes) = document.get("nodes").and_then(Value::as_array) else {
        return Vec::new();
    };
    nodes
        .iter()
        .filter_map(|node| {
            let node = node.as_object()?;
            if node.get("type").and_then(Value::as_str) != Some("file") {
                return None;
            }
            Some(CanvasFileNode {
                node_id: node.get("id").and_then(Value::as_str)?.to_string(),
                file: node.get("file").and_then(Value::as_str)?.to_string(),
            })
        })
        .collect()
}

/// Policy metadata of canvas content. Content that is not a valid canvas
/// carries no tags and no owner.
pub fn canvas_policy_metadata(content: &str) -> CanvasPolicyMetadata {
    parse_valid_canvas(content)
        .map(|document| policy_metadata_of(&document))
        .unwrap_or_default()
}

/// The canvas's stable `uid`, stored where the rest of its frontmatter lives:
/// `metadata.frontmatter.uid`. Read leniently so a structurally imperfect but
/// parseable canvas still reports the uid it carries.
pub fn canvas_uid(content: &str) -> Option<String> {
    let document: Value = serde_json::from_str(content).ok()?;
    document
        .get(METADATA_KEY)?
        .get(FRONTMATTER_KEY)?
        .get("uid")?
        .as_str()
        .map(str::trim)
        .filter(|uid| !uid.is_empty())
        .map(str::to_string)
}

/// The `metadata.frontmatter` object of canvas content, which search filters
/// read as they read a note's frontmatter. Content that is not a valid canvas
/// carries none, so this always agrees with [`canvas_policy_metadata`].
pub fn canvas_frontmatter(content: &str) -> Value {
    parse_valid_canvas(content)
        .ok()
        .and_then(|document| frontmatter_of(&document).cloned())
        .unwrap_or_else(|| Value::Object(Map::new()))
}

fn frontmatter_of(document: &Value) -> Option<&Value> {
    document.get(METADATA_KEY)?.get(FRONTMATTER_KEY)
}

fn policy_metadata_of(document: &Value) -> CanvasPolicyMetadata {
    let Some(frontmatter) = frontmatter_of(document) else {
        return CanvasPolicyMetadata::default();
    };
    let mut tags = extract_frontmatter_tags(frontmatter);
    tags.sort();
    tags.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    CanvasPolicyMetadata {
        tags,
        owner: owner_from_frontmatter(frontmatter).map(str::to_string),
    }
}

/// Validates new canvas content and records creation metadata in
/// `metadata.frontmatter`: the creation timestamp, the stable uid, policy-added
/// tags and the owning principal. A caller-supplied uid is kept. The document
/// is re-serialized in Obsidian's canvas layout with object keys sorted.
pub fn apply_canvas_create_metadata(
    content: &str,
    created: String,
    uid: &str,
    add_tags: &[String],
    owner_principal: Option<&str>,
) -> Result<String, String> {
    let mut document = parse_valid_canvas(content)?;
    let frontmatter = frontmatter_mut(&mut document);
    let frontmatter_object = frontmatter
        .as_object_mut()
        .expect("canvas frontmatter is an object");
    frontmatter_object.insert("created".to_string(), Value::String(created));
    let has_uid = frontmatter_object
        .get("uid")
        .and_then(Value::as_str)
        .is_some_and(|existing| !existing.trim().is_empty());
    if !has_uid {
        frontmatter_object.insert("uid".to_string(), Value::String(uid.to_string()));
    }
    if !add_tags.is_empty() {
        let mut tags = extract_frontmatter_tags(frontmatter);
        for tag in add_tags {
            add_unique_tag(&mut tags, tag);
        }
        tags.sort();
        tags.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
        frontmatter
            .as_object_mut()
            .expect("canvas frontmatter is an object")
            .insert(
                "tags".to_string(),
                Value::Array(tags.into_iter().map(Value::String).collect()),
            );
    }
    if let Some(principal) = owner_principal {
        set_owner_metadata(frontmatter, principal);
    }
    Ok(serialize_canvas(&document))
}

fn frontmatter_mut(document: &mut Value) -> &mut Value {
    let metadata = document
        .as_object_mut()
        .expect("validated canvas is an object")
        .entry(METADATA_KEY)
        .or_insert_with(|| Value::Object(Map::new()));
    metadata
        .as_object_mut()
        .expect("validated canvas metadata is an object")
        .entry(FRONTMATTER_KEY)
        .or_insert_with(|| Value::Object(Map::new()))
}

/// Applies a tag-only change to `metadata.frontmatter.tags` without touching any
/// other byte of the document: only that one JSON value is rewritten, so key
/// order, whitespace, number formatting and node layout survive. The edit is
/// verified by comparing everything outside the replaced value.
pub fn apply_canvas_tag_update(
    content: &str,
    add: &[String],
    remove: &[String],
    preserve_tags: &[String],
) -> Result<String, String> {
    let document = parse_valid_canvas(content)?;
    let existing = policy_metadata_of(&document);
    let mut tags = existing.tags.clone();
    for tag in remove {
        let normalized = crate::authorization::normalize_tag(tag);
        if tags
            .iter()
            .any(|candidate| candidate.eq_ignore_ascii_case(&normalized))
            && preserve_tags
                .iter()
                .any(|pinned| pinned.eq_ignore_ascii_case(&normalized))
        {
            return Err(format!(
                "canvas tag '{normalized}' is protected by policy and cannot be removed"
            ));
        }
        tags.retain(|candidate| !candidate.eq_ignore_ascii_case(&normalized));
    }
    for tag in add {
        add_unique_tag(&mut tags, tag);
    }
    tags.sort();
    tags.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    let rendered = serde_json::to_string(&tags).map_err(|error| error.to_string())?;
    let updated = replace_canvas_tags_value(content, &rendered)
        .ok_or_else(|| "canvas metadata.frontmatter is not a JSON object".to_string())?;
    let candidate = policy_metadata_of(&parse_valid_canvas(&updated)?);
    validate_canvas_edit(&updated, &existing, preserve_tags)?;
    if candidate.tags != tags {
        return Err("the canvas tag update did not produce the requested tags".to_string());
    }
    Ok(updated)
}

/// Replaces, or inserts, the `metadata.frontmatter.tags` value while leaving
/// every other byte of the document untouched.
fn replace_canvas_tags_value(content: &str, rendered: &str) -> Option<String> {
    if let Some((start, end)) = json_value_span(content, &["metadata", "frontmatter", "tags"]) {
        let mut updated = String::with_capacity(content.len() + rendered.len());
        updated.push_str(&content[..start]);
        updated.push_str(rendered);
        updated.push_str(&content[end..]);
        return Some(updated);
    }
    // Insert the missing layers at the end of the shallowest object that exists.
    for (path, fragment) in [
        (
            &["metadata", "frontmatter"][..],
            format!(",\"tags\":{rendered}"),
        ),
        (
            &["metadata"][..],
            format!(",\"frontmatter\":{{\"tags\":{rendered}}}"),
        ),
        (
            &[][..],
            format!(",\"metadata\":{{\"frontmatter\":{{\"tags\":{rendered}}}}}"),
        ),
    ] {
        let Some((start, end)) = json_object_span(content, path) else {
            continue;
        };
        let close = end.checked_sub(1)?;
        let empty = content[start + 1..close].trim().is_empty();
        let fragment = if empty {
            fragment.trim_start_matches(',').to_string()
        } else {
            fragment
        };
        let mut updated = String::with_capacity(content.len() + fragment.len());
        updated.push_str(&content[..close]);
        updated.push_str(&fragment);
        updated.push_str(&content[close..]);
        return Some(updated);
    }
    None
}

fn skip_whitespace(bytes: &[u8], mut index: usize) -> usize {
    while matches!(
        bytes.get(index),
        Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r')
    ) {
        index += 1;
    }
    index
}

/// Index just past the JSON string starting at `index`.
fn skip_string(bytes: &[u8], index: usize) -> Option<usize> {
    let mut cursor = index + 1;
    while let Some(byte) = bytes.get(cursor) {
        match byte {
            b'\\' => cursor += 2,
            b'"' => return Some(cursor + 1),
            _ => cursor += 1,
        }
    }
    None
}

/// Index just past the JSON value starting at `index`.
fn skip_value(bytes: &[u8], index: usize) -> Option<usize> {
    let index = skip_whitespace(bytes, index);
    match bytes.get(index)? {
        b'"' => skip_string(bytes, index),
        b'{' => skip_container(bytes, index, b'{', b'}'),
        b'[' => skip_container(bytes, index, b'[', b']'),
        _ => {
            let mut cursor = index;
            while let Some(byte) = bytes.get(cursor) {
                if byte.is_ascii_whitespace() || matches!(byte, b',' | b'}' | b']') {
                    break;
                }
                cursor += 1;
            }
            Some(cursor)
        }
    }
}

fn skip_container(bytes: &[u8], index: usize, open: u8, close: u8) -> Option<usize> {
    let mut depth = 0usize;
    let mut cursor = index;
    while let Some(byte) = bytes.get(cursor) {
        match byte {
            b'"' => {
                cursor = skip_string(bytes, cursor)?;
                continue;
            }
            _ if *byte == open => depth += 1,
            _ if *byte == close => {
                depth -= 1;
                if depth == 0 {
                    return Some(cursor + 1);
                }
            }
            _ => {}
        }
        cursor += 1;
    }
    None
}

/// Byte span of the object reached by `path` from the document root.
fn json_object_span(content: &str, path: &[&str]) -> Option<(usize, usize)> {
    let (start, end) = json_value_span(content, path)?;
    (content.as_bytes().get(start) == Some(&b'{')).then_some((start, end))
}

/// Byte span of the value reached by `path` from the document root.
fn json_value_span(content: &str, path: &[&str]) -> Option<(usize, usize)> {
    let bytes = content.as_bytes();
    let mut start = skip_whitespace(bytes, 0);
    let mut end = skip_value(bytes, start)?;
    for key in path {
        if bytes.get(start) != Some(&b'{') {
            return None;
        }
        let mut cursor = skip_whitespace(bytes, start + 1);
        let mut found = None;
        while let Some(byte) = bytes.get(cursor) {
            if *byte != b'"' {
                break;
            }
            let key_end = skip_string(bytes, cursor)?;
            let name = &content[cursor + 1..key_end - 1];
            let colon = skip_whitespace(bytes, key_end);
            if bytes.get(colon) != Some(&b':') {
                return None;
            }
            let value_start = skip_whitespace(bytes, colon + 1);
            let value_end = skip_value(bytes, value_start)?;
            if name == *key {
                found = Some((value_start, value_end));
                if path.last().is_some_and(|last| *last == *key) {
                    return found;
                }
                break;
            }
            cursor = skip_whitespace(bytes, value_end);
            if bytes.get(cursor) != Some(&b',') {
                break;
            }
            cursor = skip_whitespace(bytes, cursor + 1);
        }
        let (next_start, next_end) = found?;
        start = next_start;
        end = next_end;
    }
    Some((start, end))
}

/// Checks a raw canvas edit against the edited file's policy metadata: the
/// owner must stay unchanged and every protected tag the file carries must
/// remain. Edits are stored verbatim, so these are rejected rather than
/// silently restored.
pub fn validate_canvas_edit(
    content: &str,
    existing: &CanvasPolicyMetadata,
    preserve_tags: &[String],
) -> Result<(), String> {
    let candidate = policy_metadata_of(&parse_valid_canvas(content)?);
    if candidate.owner != existing.owner {
        return Err(match &existing.owner {
            Some(owner) => {
                format!("canvas edits must keep metadata.frontmatter.created_by set to '{owner}'")
            }
            None => "canvas edits cannot set metadata.frontmatter.created_by".to_string(),
        });
    }
    let has_tag = |tags: &[String], tag: &str| {
        let tag = crate::authorization::normalize_tag(tag);
        tags.iter().any(|candidate| {
            crate::authorization::normalize_tag(candidate).eq_ignore_ascii_case(&tag)
        })
    };
    for tag in preserve_tags {
        if has_tag(&existing.tags, tag) && !has_tag(&candidate.tags, tag) {
            return Err(format!(
                "canvas edits must keep tag '{tag}' in metadata.frontmatter.tags"
            ));
        }
    }
    Ok(())
}

/// Obsidian's canvas layout: tab-indented objects, arrays of objects with one
/// compact element per line, other arrays and scalars inline, no trailing
/// newline.
fn serialize_canvas(document: &Value) -> String {
    let mut out = String::new();
    write_canvas_value(&mut out, document, 0);
    out
}

fn write_canvas_value(out: &mut String, value: &Value, depth: usize) {
    let newline = |out: &mut String, depth: usize| {
        out.push('\n');
        out.extend(std::iter::repeat_n('\t', depth));
    };
    match value {
        Value::Object(map) if !map.is_empty() => {
            out.push('{');
            for (index, (key, value)) in map.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                newline(out, depth + 1);
                out.push_str(&compact_json(&Value::String(key.clone())));
                out.push(':');
                write_canvas_value(out, value, depth + 1);
            }
            newline(out, depth);
            out.push('}');
        }
        Value::Array(items) if items.iter().any(|item| item.is_object() || item.is_array()) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                newline(out, depth + 1);
                out.push_str(&compact_json(item));
            }
            newline(out, depth);
            out.push(']');
        }
        other => out.push_str(&compact_json(other)),
    }
}

fn compact_json(value: &Value) -> String {
    let mut bytes = Vec::new();
    value
        .serialize(&mut serde_json::Serializer::new(&mut bytes))
        .expect("JSON values serialize");
    String::from_utf8(bytes).expect("serde_json writes UTF-8")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn canvas(extra: Value) -> String {
        let mut document = json!({
            "nodes": [
                {"id": "a1", "type": "text", "text": "A", "x": 0, "y": 0, "width": 200, "height": 60},
                {"id": "b2", "type": "text", "text": "B", "x": 300, "y": 0, "width": 200, "height": 60}
            ],
            "edges": [
                {"id": "e1", "fromNode": "a1", "fromSide": "right", "toNode": "b2", "toSide": "left"}
            ]
        });
        if let (Some(target), Some(extra)) = (document.as_object_mut(), extra.as_object()) {
            target.extend(extra.clone());
        }
        document.to_string()
    }

    #[test]
    fn accepts_canvas_with_unknown_keys() {
        assert!(parse_valid_canvas(&canvas(json!({"x_unknown": {"kept": true}}))).is_ok());
        assert!(parse_valid_canvas(r#"{"nodes":[],"edges":[]}"#).is_ok());
    }

    #[test]
    fn canvas_tag_updates_preserve_every_other_byte() {
        // Deliberately non-canonical: unsorted keys, mixed indentation, a float
        // and an escaped string, none of which a re-serialization would keep.
        let content = "{\n  \"edges\" : [],\n\t\"nodes\":[{\"y\":0.50,\"x\":0,\"id\":\"n1\",\"type\":\"text\",\"text\":\"a \\\"quoted\\\" note\",\"width\":200,\"height\":60}],\n  \"metadata\": {\"frontmatter\" : {\"created_by\":\"owner\", \"tags\" : [ \"space/old\" ] }}\n}";
        let updated = apply_canvas_tag_update(
            content,
            &["space/work".to_string()],
            &["space/old".to_string()],
            &[],
        )
        .expect("tag update");
        // Everything outside the tags value is byte-identical.
        let before = content.replace("[ \"space/old\" ]", "[\"space/work\"]");
        assert_eq!(updated, before);
        assert!(updated.contains("\"y\":0.50"));
        assert!(updated.contains("a \\\"quoted\\\" note"));
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            document["metadata"]["frontmatter"]["tags"],
            json!(["space/work"])
        );
    }

    #[test]
    fn canvas_tag_updates_insert_missing_layers() {
        let without_tags = "{\n\t\"nodes\":[],\n\t\"edges\":[],\n\t\"metadata\":{\n\t\t\"frontmatter\":{\n\t\t\t\"created_by\":\"owner\"\n\t\t}\n\t}\n}";
        let updated = apply_canvas_tag_update(without_tags, &["space/work".to_string()], &[], &[])
            .expect("insert tags");
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            document["metadata"]["frontmatter"]["tags"],
            json!(["space/work"])
        );
        assert_eq!(
            document["metadata"]["frontmatter"]["created_by"],
            json!("owner")
        );

        let without_metadata = "{\n\t\"nodes\":[],\n\t\"edges\":[]\n}";
        let updated =
            apply_canvas_tag_update(without_metadata, &["space/work".to_string()], &[], &[])
                .expect("insert metadata");
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            document["metadata"]["frontmatter"]["tags"],
            json!(["space/work"])
        );
        // The original bytes survive as a prefix of the structural insertion.
        assert!(updated.starts_with("{\n\t\"nodes\":[],\n\t\"edges\":[]"));
    }

    #[test]
    fn canvas_tag_updates_only_change_the_tags_list() {
        let content = "{\n\t\"nodes\":[],\n\t\"edges\":[],\n\t\"metadata\":{\n\t\t\"frontmatter\":{\n\t\t\t\"created_by\":\"owner\",\n\t\t\t\"tags\":[\n\t\t\t\t\"space/old\"\n\t\t\t]\n\t\t}\n\t}\n}";
        let updated = apply_canvas_tag_update(
            content,
            &["space/work".to_string()],
            &["space/old".to_string()],
            &[],
        )
        .expect("tag update");
        let document: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            document["metadata"]["frontmatter"]["tags"],
            json!(["space/work"])
        );
        assert_eq!(
            document["metadata"]["frontmatter"]["created_by"],
            json!("owner")
        );
        let pinned = content.replace("space/old", "pinned");
        assert!(
            apply_canvas_tag_update(
                &pinned,
                &[],
                &["pinned".to_string()],
                &["pinned".to_string()]
            )
            .is_err()
        );
    }

    #[test]
    fn file_nodes_report_referenced_files_in_document_order() {
        let content = json!({
            "nodes": [
                {"id": "n1", "type": "file", "file": "Notes/Inbox/Note.md", "x": 0, "y": 0, "width": 200, "height": 60},
                {"id": "n2", "type": "text", "text": "A", "x": 0, "y": 0, "width": 200, "height": 60},
                {"id": "n3", "type": "file", "file": "Assets/Image.png", "x": 0, "y": 0, "width": 200, "height": 60}
            ],
            "edges": []
        })
        .to_string();

        assert_eq!(
            canvas_file_nodes(&content),
            vec![
                CanvasFileNode {
                    node_id: "n1".to_string(),
                    file: "Notes/Inbox/Note.md".to_string(),
                },
                CanvasFileNode {
                    node_id: "n3".to_string(),
                    file: "Assets/Image.png".to_string(),
                },
            ]
        );
    }

    #[test]
    fn file_nodes_skip_nodes_without_a_file_reference() {
        let content = json!({
            "nodes": [
                {"id": "n1", "type": "file", "x": 0, "y": 0, "width": 200, "height": 60},
                {"id": "n2", "type": "file", "file": 7, "x": 0, "y": 0, "width": 200, "height": 60},
                {"type": "file", "file": "Notes/Note.md", "x": 0, "y": 0, "width": 200, "height": 60}
            ],
            "edges": []
        })
        .to_string();

        assert!(canvas_file_nodes(&content).is_empty());
    }

    #[test]
    fn file_nodes_of_content_that_is_not_a_canvas_are_empty() {
        for content in ["not json", "[]", r#"{"nodes":"none"}"#, r#"{"edges":[]}"#] {
            assert!(canvas_file_nodes(content).is_empty(), "{content}");
        }
    }

    #[test]
    fn rejects_structurally_invalid_canvas() {
        for (content, expected) in [
            ("not json", "not valid JSON"),
            ("[]", "JSON object"),
            (r#"{"nodes":[]}"#, "nodes and edges arrays"),
            (
                r#"{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":1}],"edges":[]}"#,
                "numeric height",
            ),
            (
                r#"{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":1,"height":1},{"id":"a","type":"text","x":0,"y":0,"width":1,"height":1}],"edges":[]}"#,
                "not unique",
            ),
            (
                r#"{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":1,"height":1}],"edges":[{"id":"e","fromNode":"a","toNode":"a"}]}"#,
                "fromSide",
            ),
            (
                r#"{"nodes":[{"id":"a","type":"text","x":0,"y":0,"width":1,"height":1}],"edges":[{"id":"e","fromNode":"a","fromSide":"top","toNode":"z","toSide":"top"}]}"#,
                "existing nodes",
            ),
            (
                r#"{"nodes":[],"edges":[],"metadata":{"frontmatter":[]}}"#,
                "frontmatter must be an object",
            ),
        ] {
            let error = parse_valid_canvas(content).expect_err(content);
            assert!(error.contains(expected), "{content}: {error}");
        }
    }

    #[test]
    fn create_metadata_records_tags_owner_and_keeps_canvas_content() {
        let content = canvas(json!({
            "metadata": {"version": "1.0-1.0", "frontmatter": {"tags": ["map"]}},
            "x_unknown": 1
        }));
        let created = apply_canvas_create_metadata(
            &content,
            "2026-01-02T03:04:05+00:00".to_string(),
            "01JF8Z3T9K4Q7X2V6MB1NC5RTA",
            &["ai-created".to_string()],
            Some("mcp_token:example_agent"),
        )
        .expect("valid canvas");

        assert!(created.contains("\n\t\"nodes\":[\n\t\t{\"height\":60,\"id\":\"a1\""));
        assert!(created.contains("\"tags\":[\"ai-created\",\"map\"]"));
        assert!(created.ends_with("\n}"));
        let document: Value = serde_json::from_str(&created).unwrap();
        assert_eq!(document["x_unknown"], json!(1));
        assert_eq!(document["metadata"]["version"], json!("1.0-1.0"));
        assert_eq!(document["edges"][0]["toSide"], json!("left"));
        assert_eq!(
            document["metadata"]["frontmatter"]["created"],
            json!("2026-01-02T03:04:05+00:00")
        );
        assert_eq!(
            document["metadata"]["frontmatter"]["uid"],
            json!("01JF8Z3T9K4Q7X2V6MB1NC5RTA")
        );
        assert_eq!(
            canvas_uid(&created).as_deref(),
            Some("01JF8Z3T9K4Q7X2V6MB1NC5RTA")
        );
        assert_eq!(
            canvas_policy_metadata(&created),
            CanvasPolicyMetadata {
                tags: vec!["ai-created".to_string(), "map".to_string()],
                owner: Some("mcp_token:example_agent".to_string()),
            }
        );
    }

    #[test]
    fn create_metadata_keeps_a_caller_supplied_uid() {
        let content = canvas(json!({
            "metadata": {"frontmatter": {"uid": "01JF8Z3T9K4Q7X2V6MB1NC5RTA"}}
        }));
        let created = apply_canvas_create_metadata(
            &content,
            "2026-01-02T03:04:05+00:00".to_string(),
            "01K000000000000000000000AA",
            &[],
            None,
        )
        .expect("valid canvas");
        assert_eq!(
            canvas_uid(&created).as_deref(),
            Some("01JF8Z3T9K4Q7X2V6MB1NC5RTA")
        );
        assert!(!created.contains("01K000000000000000000000AA"));
    }

    #[test]
    fn uid_of_content_without_frontmatter_or_with_an_empty_uid_is_absent() {
        assert_eq!(canvas_uid(&canvas(json!({}))), None);
        assert_eq!(canvas_uid("not json"), None);
        assert_eq!(
            canvas_uid(&canvas(json!({"metadata": {"frontmatter": {"uid": "  "}}}))),
            None
        );
    }

    #[test]
    fn frontmatter_is_the_metadata_object_of_a_valid_canvas_only() {
        let frontmatter = json!({"tags": ["map"], "status": "draft"});
        let annotated = json!({"nodes": [], "edges": [], "metadata": {"frontmatter": frontmatter}});
        assert_eq!(canvas_frontmatter(&annotated.to_string()), frontmatter);
        let without_edges = json!({"nodes": [], "metadata": {"frontmatter": frontmatter}});
        for content in [
            canvas(json!({})),
            "not json".to_string(),
            without_edges.to_string(),
        ] {
            assert_eq!(canvas_frontmatter(&content), json!({}), "{content}");
        }
    }

    #[test]
    fn policy_metadata_of_invalid_or_unannotated_canvas_is_empty() {
        assert_eq!(canvas_policy_metadata("{"), CanvasPolicyMetadata::default());
        assert_eq!(
            canvas_policy_metadata(&canvas(json!({}))),
            CanvasPolicyMetadata::default()
        );
    }

    #[test]
    fn edit_must_keep_owner_and_protected_tags() {
        let existing = CanvasPolicyMetadata {
            tags: vec!["ai-created".to_string(), "map".to_string()],
            owner: Some("mcp_token:example_agent".to_string()),
        };
        let preserve = ["ai-created".to_string()];
        let edited = |frontmatter: Value| canvas(json!({"metadata": {"frontmatter": frontmatter}}));

        validate_canvas_edit(
            &edited(json!({"tags": ["#ai-created"], "created_by": "mcp_token:example_agent"})),
            &existing,
            &preserve,
        )
        .expect("dropping an unprotected tag is allowed");

        let error = validate_canvas_edit(
            &edited(json!({"tags": ["map"], "created_by": "mcp_token:example_agent"})),
            &existing,
            &preserve,
        )
        .unwrap_err();
        assert!(error.contains("keep tag 'ai-created'"), "{error}");

        let error = validate_canvas_edit(
            &edited(json!({"tags": ["ai-created"], "created_by": "mcp_token:other"})),
            &existing,
            &preserve,
        )
        .unwrap_err();
        assert!(error.contains("created_by"), "{error}");

        let error = validate_canvas_edit(
            &edited(json!({"created_by": "mcp_token:example_agent"})),
            &CanvasPolicyMetadata::default(),
            &preserve,
        )
        .unwrap_err();
        assert!(error.contains("cannot set"), "{error}");
    }
}
