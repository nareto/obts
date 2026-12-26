//! Attachment resolution for canvas file nodes and Markdown image embeds.
//!
//! Embed targets are written the way Obsidian writes them, so they are resolved
//! the way Obsidian resolves them: relative to the embedding file's folder,
//! then as a vault-relative path, then as the end of a longer path (shortest
//! path, then lexicographic order). Resolution only ever returns a path that the asset
//! inventory actually contains, and the caller still applies policy.

use crate::images::is_image_path;
use crate::reference::MAX_REFERENCE_NODES;

/// Longest embed target the bridge resolves. A longer target cannot name a
/// vault file.
const MAX_TARGET_CHARS: usize = 512;

/// Normalizes an embed target the way Obsidian does before resolution: no
/// angle brackets, no leading `./` or `/`, no surrounding whitespace, `\` as
/// the separator. A target that climbs out of its folder (`../a/b.png`) keeps
/// the part below the climb: that is always the end of the image's own path,
/// which is what the attachment index compares.
pub fn normalize_attachment_target(raw: &str) -> Option<String> {
    collapse_segments(&clean_target(raw)?)
}

fn clean_target(raw: &str) -> Option<String> {
    let mut target = raw.trim();
    if let Some(stripped) = target
        .strip_prefix('<')
        .and_then(|inner| inner.strip_suffix('>'))
    {
        target = stripped.trim();
    }
    if target.is_empty()
        || target.len() > MAX_TARGET_CHARS
        || target.contains("://")
        || target.starts_with("data:")
        || target.starts_with('#')
    {
        return None;
    }
    Some(target.replace('\\', "/"))
}

fn collapse_segments(path: &str) -> Option<String> {
    let mut segments: Vec<&str> = Vec::new();
    for segment in path.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        return None;
    }
    Some(segments.join("/"))
}

/// Vault paths an embed target names as written, in Obsidian's resolution
/// order: relative to the embedding file's folder, then from the vault root.
pub fn attachment_candidates(source_path: &str, target: &str) -> Vec<String> {
    let Some(target) = clean_target(target) else {
        return Vec::new();
    };
    let folder = source_path
        .rsplit_once('/')
        .map_or("", |(folder, _)| folder);
    let mut candidates = [format!("{folder}/{target}"), target]
        .iter()
        .filter_map(|path| collapse_segments(path))
        .collect::<Vec<_>>();
    candidates.dedup();
    candidates
}

/// Resolves an embed target against the vault's asset inventory.
///
/// A path that does not exist as written names the asset it is the end of, so a
/// bare file name matches any asset with that name. The shortest path wins and
/// ties are broken lexicographically, which makes resolution deterministic when
/// several attachments share a name.
pub fn resolve_attachment(source_path: &str, target: &str, assets: &[String]) -> Option<String> {
    for candidate in attachment_candidates(source_path, target) {
        if assets.contains(&candidate) {
            return Some(candidate);
        }
    }
    let suffix = format!("/{}", normalize_attachment_target(target)?);
    assets
        .iter()
        .filter(|asset| asset.ends_with(&suffix))
        .min_by_key(|asset| (asset.matches('/').count(), asset.as_str()))
        .cloned()
}

/// One image a document displays, with the canvas node that shows it when the
/// source is a canvas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageEmbed {
    pub target: String,
    pub node_id: Option<String>,
}

/// Images a vault file displays, in document order.
pub fn image_embeds(path: &str, content: &str) -> Vec<ImageEmbed> {
    if crate::store::file_type_from_path(path) == crate::new_note::NewNoteFileType::Canvas {
        return crate::canvas::canvas_file_nodes(content)
            .into_iter()
            .filter(|node| is_image_path(&node.file))
            .map(|node| ImageEmbed {
                target: node.file,
                node_id: Some(node.node_id),
            })
            .collect();
    }
    if !crate::store::file_type_from_path(path).is_markdown() {
        return Vec::new();
    }
    let (_, body) = crate::markdown::parse_frontmatter(content);
    crate::markdown::extract_image_embeds(&body)
        .into_iter()
        .map(|target| ImageEmbed {
            target,
            node_id: None,
        })
        .collect()
}

/// Attachment targets of one projected source file, for the derived
/// `note_attachments` index: normalized, deduplicated and bounded. Bases files
/// carry no attachments.
pub fn attachment_index_targets(path: &str, content: &str) -> Vec<String> {
    let file_type = crate::store::file_type_from_path(path);
    let raw_targets: Vec<String> = if file_type == crate::new_note::NewNoteFileType::Canvas {
        crate::canvas::canvas_file_nodes(content)
            .into_iter()
            .map(|node| node.file)
            .collect()
    } else if file_type.is_markdown() {
        let (_, body) = crate::markdown::parse_frontmatter(content);
        crate::markdown::extract_image_embeds(&body)
    } else {
        return Vec::new();
    };
    let mut targets: Vec<String> = Vec::new();
    for raw in raw_targets {
        let Some(normalized) = normalize_attachment_target(&raw) else {
            continue;
        };
        if !targets.contains(&normalized) {
            targets.push(normalized);
        }
        if targets.len() >= MAX_REFERENCE_NODES {
            break;
        }
    }
    targets
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assets() -> Vec<String> {
        vec![
            "Attachments/Diagram.png".to_string(),
            "Attachments/Nested/Plan.png".to_string(),
            "Areas/Project/Plan.png".to_string(),
            "Shared/Photo.jpg".to_string(),
        ]
    }

    #[test]
    fn targets_are_normalized_and_schemes_are_rejected() {
        assert_eq!(
            normalize_attachment_target(" <Attachments/Diagram.png> "),
            Some("Attachments/Diagram.png".to_string())
        );
        assert_eq!(
            normalize_attachment_target(".\\Attachments\\Diagram.png"),
            Some("Attachments/Diagram.png".to_string())
        );
        assert_eq!(
            normalize_attachment_target("/Attachments/Diagram.png"),
            Some("Attachments/Diagram.png".to_string())
        );
        // The part below a climb is the end of the image's own path.
        for climbing in ["../Shared/Photo.png", "a/../../../Shared/Photo.png"] {
            assert_eq!(
                normalize_attachment_target(climbing),
                Some("Shared/Photo.png".to_string())
            );
        }
        for rejected in [
            "",
            "..",
            "https://example.com/x.png",
            "data:image/png;base64,AAAA",
            "#heading",
        ] {
            assert_eq!(normalize_attachment_target(rejected), None, "{rejected}");
        }
    }

    #[test]
    fn candidates_follow_obsidians_resolution_order() {
        assert_eq!(
            attachment_candidates("Areas/Project/Note.md", "Plan.png"),
            vec!["Areas/Project/Plan.png".to_string(), "Plan.png".to_string(),]
        );
        assert_eq!(
            attachment_candidates("Note.md", "Attachments/Nested/Plan.png"),
            vec!["Attachments/Nested/Plan.png".to_string()]
        );
        assert_eq!(
            attachment_candidates("Areas/Project/Note.md", "../Plan.png"),
            vec!["Areas/Plan.png".to_string(), "Plan.png".to_string()]
        );
    }

    #[test]
    fn relative_root_and_basename_resolution_all_match() {
        let assets = assets();
        assert_eq!(
            resolve_attachment("Areas/Project/Note.md", "Plan.png", &assets).as_deref(),
            Some("Areas/Project/Plan.png")
        );
        assert_eq!(
            resolve_attachment("Notes/Inbox/Note.md", "Attachments/Diagram.png", &assets)
                .as_deref(),
            Some("Attachments/Diagram.png")
        );
        assert_eq!(
            resolve_attachment("Notes/Inbox/Note.md", "Photo.jpg", &assets).as_deref(),
            Some("Shared/Photo.jpg")
        );
        assert_eq!(
            resolve_attachment("Notes/Inbox/Note.md", "Missing.png", &assets),
            None
        );
    }

    #[test]
    fn a_partial_path_names_only_an_asset_it_is_the_end_of() {
        let assets = vec![
            "Photo.png".to_string(),
            "Archive/Mobile/Photo.png".to_string(),
        ];
        assert_eq!(
            resolve_attachment("Archive/Mobile/Note.md", "Mobile/Photo.png", &assets).as_deref(),
            Some("Archive/Mobile/Photo.png")
        );
        // A folder that does not match is a broken embed in Obsidian too, not
        // another image with the same name.
        assert_eq!(
            resolve_attachment("Archive/Note.md", "Gone/Photo.png", &assets),
            None
        );
    }

    #[test]
    fn basename_ties_prefer_the_shortest_path_then_lexicographic_order() {
        let assets = vec![
            "Archive/Plan.png".to_string(),
            "Plan.png".to_string(),
            "Areas/Plan.png".to_string(),
        ];
        assert_eq!(
            resolve_attachment("Notes/Note.md", "Plan.png", &assets).as_deref(),
            Some("Plan.png")
        );
        let assets = vec!["b/Plan.png".to_string(), "a/Plan.png".to_string()];
        assert_eq!(
            resolve_attachment("Notes/Note.md", "Plan.png", &assets).as_deref(),
            Some("a/Plan.png")
        );
    }

    #[test]
    fn image_embeds_of_a_note_resolve_targets_and_skip_notes() {
        let content = "# Notes\n\n![[Attachments/Diagram.png]]\n\n![[Notes/Other.md]]\n";
        assert_eq!(
            image_embeds("Notes/Inbox/Note.md", content),
            vec![ImageEmbed {
                target: "Attachments/Diagram.png".to_string(),
                node_id: None,
            }]
        );
    }

    #[test]
    fn image_embeds_of_a_canvas_keep_the_node_id_and_document_order() {
        let content = serde_json::json!({
            "nodes": [
                {"id": "img1", "type": "file", "file": "Attachments/Diagram.png", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "note1", "type": "file", "file": "Notes/Other.md", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "img2", "type": "file", "file": "Attachments/Photo.jpg", "x": 0, "y": 0, "width": 10, "height": 10}
            ],
            "edges": []
        })
        .to_string();
        assert_eq!(
            image_embeds("Areas/Board.canvas", &content),
            vec![
                ImageEmbed {
                    target: "Attachments/Diagram.png".to_string(),
                    node_id: Some("img1".to_string()),
                },
                ImageEmbed {
                    target: "Attachments/Photo.jpg".to_string(),
                    node_id: Some("img2".to_string()),
                },
            ]
        );
    }

    #[test]
    fn attachment_index_targets_are_normalized_deduplicated_and_bounded() {
        let content = "# Notes\n\n![[Attachments/Diagram.png]]\n\n![x](/Attachments/Diagram.png)\n\n![](Shared/Photo.jpg)\n";
        assert_eq!(
            attachment_index_targets("Notes/Inbox/Note.md", content),
            vec![
                "Attachments/Diagram.png".to_string(),
                "Shared/Photo.jpg".to_string(),
            ]
        );
        assert!(attachment_index_targets("Notes/Board.base", "views: []\n").is_empty());
    }
}
