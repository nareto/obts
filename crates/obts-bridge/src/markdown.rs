mod stream;
pub use stream::semantic_blocks;

use std::ops::Range;

use comrak::{
    Arena, Options,
    nodes::{NodeValue, Sourcepos},
    parse_document,
};
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;

static WIKILINK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"\[\[([^\]|]+)(?:\|[^\]]+)?\]\]").expect("valid wikilink regex"));

/// `![[target]]` or `![[target|alias]]`, capturing the target before any
/// alias, heading or block reference.
static WIKI_EMBED_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"!\[\[([^\]|#\n]+)").expect("valid wikilink embed regex"));

/// `![](target)` or `![alt](target "title")`. The whole destination is captured
/// up to the closing parenthesis, because an unescaped space is a legal path
/// character in Obsidian and truncating at it would silently lose the embed.
static MARKDOWN_EMBED_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"!\[[^\]\n]*\]\(\s*(<[^>\n]*>|(?:[^()\n]|\([^()\n]*\))*)\s*\)")
        .expect("valid markdown embed regex")
});

/// A markdown image title: a quoted string or a parenthesised group after the
/// destination. CommonMark lets a parenthesised group be a title, so a trailing
/// one is not part of the path.
static MARKDOWN_TITLE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\))\s*$"#).expect("valid title regex")
});

static TAG_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?m)(?:^|\s)#([\p{L}\p{N}_\-/]+)").expect("valid tag regex"));
/// A frontmatter block at the start of a file: an optional BOM, `---`, the YAML
/// lines and a closing `---` line. The YAML group is absent for an empty block,
/// which is still frontmatter and still where a `tags` key belongs.
static FRONTMATTER_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?s)\A(?P<bom>\u{feff}?)---\r?\n(?:(?P<yaml>.*?)\r?\n)??(?P<close>---(?:\r?\n|$))")
        .expect("valid frontmatter regex")
});

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedLink {
    /// The link path as written ([`crate::links::wikilink_path`]); it names a
    /// note only once resolved against the vault.
    pub target: String,
    pub context: String,
    pub byte_offset: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    pub level: u8,
    pub text: String,
}

#[derive(Debug, Clone)]
pub struct ParsedMarkdown {
    pub frontmatter: serde_json::Value,
    pub body: String,
    pub headings: Vec<Heading>,
    pub title: Option<String>,
    pub links: Vec<ExtractedLink>,
    pub tags: Vec<String>,
}

pub fn parse_markdown(content: &str, context_window: usize) -> ParsedMarkdown {
    let (frontmatter, body) = parse_frontmatter(content);
    let headings = extract_headings(&body);
    let title = headings
        .iter()
        .find(|h| h.level == 1)
        .map(|h| h.text.clone());
    let links = extract_wikilinks(&body, context_window);
    let mut tags = extract_tags(&body);
    tags.extend(extract_frontmatter_tags(&frontmatter));
    tags.sort();
    tags.dedup();

    ParsedMarkdown {
        frontmatter,
        body,
        headings,
        title,
        links,
        tags,
    }
}

pub fn first_h1_title(content: &str) -> Option<String> {
    extract_headings(content)
        .into_iter()
        .find(|heading| heading.level == 1)
        .map(|heading| heading.text)
}

/// Deterministic markdown-to-plain-text extraction for FTS/search indexing.
///
/// This keeps user-facing note content in markdown while stripping markdown
/// syntax for ranking/indexing paths.
pub fn markdown_plain_text(content: &str) -> String {
    let arena = Arena::new();
    let root = parse_document(&arena, content, &Options::default());
    let mut lines = Vec::new();

    for node in root.children() {
        let line = normalize_whitespace(&collect_text(node));
        if !line.is_empty() {
            lines.push(line);
        }
    }

    lines.join("\n")
}

pub fn parse_frontmatter(content: &str) -> (serde_json::Value, String) {
    let Some(block) = split_frontmatter(content) else {
        return (serde_json::json!({}), content.to_string());
    };
    // An empty block carries no keys; YAML would read it as `null`, while every
    // reader of this value expects the metadata object.
    let frontmatter = if block.yaml.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_yaml::from_str::<serde_yaml::Value>(block.yaml)
            .ok()
            .and_then(|value| serde_json::to_value(value).ok())
            .unwrap_or_else(|| serde_json::json!({}))
    };
    let body = block.body.trim_start_matches(['\r', '\n']).to_string();

    (frontmatter, body)
}

/// A file's frontmatter block, split at the byte offsets it occupies so a caller
/// can keep every other byte of the file as it was written.
struct FrontmatterBlock<'a> {
    /// A UTF-8 BOM before the opening fence: it marks the file's encoding and so
    /// belongs to the file, never to the body.
    bom: &'a str,
    /// The opening fence's line ending, which the file's frontmatter follows.
    ending: &'a str,
    /// The YAML between the fences, with neither fence line.
    yaml: &'a str,
    /// The closing fence and everything after it, byte for byte.
    fence_and_body: &'a str,
    /// Everything after the closing fence's line ending: the body.
    body: &'a str,
}

fn split_frontmatter(content: &str) -> Option<FrontmatterBlock<'_>> {
    let captures = FRONTMATTER_RE.captures(content)?;
    let close = captures.name("close")?;
    let ending = if content[..close.start()].ends_with("\r\n") {
        "\r\n"
    } else {
        "\n"
    };

    Some(FrontmatterBlock {
        bom: captures.name("bom").map_or("", |capture| capture.as_str()),
        ending,
        yaml: captures.name("yaml").map_or("", |capture| capture.as_str()),
        fence_and_body: &content[close.start()..],
        body: &content[close.end()..],
    })
}

/// The body of a note exactly as written: everything after a leading BOM and
/// after the frontmatter block. [`parse_frontmatter`] trims the body it reports
/// for indexing, so a caller that must not disturb a byte of it reads it here.
fn body_bytes(content: &str) -> &str {
    match split_frontmatter(content) {
        Some(block) => block.body,
        None => content.strip_prefix('\u{feff}').unwrap_or(content),
    }
}

pub fn extract_wikilinks(content: &str, context_window: usize) -> Vec<ExtractedLink> {
    let code_ranges = find_code_ranges(content);

    WIKILINK_RE
        .captures_iter(content)
        .filter_map(|cap| {
            let m = cap.get(0)?;
            if code_ranges.iter().any(|range| range.contains(&m.start())) {
                return None;
            }
            let inner = m.as_str().strip_prefix("[[")?.strip_suffix("]]")?;
            let target = crate::links::wikilink_path(inner).to_string();
            if target.is_empty() {
                // `[[#Heading]]` points into the linking note itself.
                return None;
            }
            let context = extract_context_window(content, m.start(), m.end(), context_window);

            Some(ExtractedLink {
                target,
                context,
                byte_offset: m.start(),
            })
        })
        .collect()
}

/// Image attachment targets a Markdown body displays, in document order and
/// without duplicates: `![[image.png]]`, `![alt](image.png)` and an image
/// wikilink such as `[[image.png]]` (Obsidian renders a link to a media file
/// as the media itself). Targets inside code are ignored, targets that name
/// another note or a remote resource are skipped, and every target keeps the
/// spelling the note used so the caller can resolve it Obsidian-style.
pub fn extract_image_embeds(content: &str) -> Vec<String> {
    let code_ranges = find_code_ranges(content);
    let mut matches: Vec<(usize, String)> = Vec::new();

    for captures in WIKI_EMBED_RE.captures_iter(content) {
        if let (Some(full), Some(target)) = (captures.get(0), captures.get(1)) {
            consider_embed_target(full, target, &code_ranges, &mut matches);
        }
    }
    for captures in MARKDOWN_EMBED_RE.captures_iter(content) {
        if let (Some(full), Some(target)) = (captures.get(0), captures.get(1)) {
            consider_markdown_destination(full, target, &code_ranges, &mut matches);
        }
    }
    for captures in WIKILINK_RE.captures_iter(content) {
        let (Some(full), Some(target)) = (captures.get(0), captures.get(1)) else {
            continue;
        };
        if full.as_str().starts_with('!') || !crate::images::is_image_path(target.as_str().trim()) {
            continue;
        }
        consider_embed_target(full, target, &code_ranges, &mut matches);
    }

    matches.sort_by_key(|(offset, _)| *offset);
    let mut targets: Vec<String> = Vec::new();
    for (_, target) in matches {
        if !targets.contains(&target) {
            targets.push(target);
        }
    }
    targets
}

/// Records a wikilink-shaped embed target unless it sits inside code.
fn consider_embed_target(
    full: regex::Match<'_>,
    target: regex::Match<'_>,
    code_ranges: &[Range<usize>],
    matches: &mut Vec<(usize, String)>,
) {
    if code_ranges
        .iter()
        .any(|range| range.contains(&full.start()))
    {
        return;
    }
    if let Some(target) = keep_embed_target(target.as_str()) {
        matches.push((full.start(), target));
    }
}

/// Records a markdown image destination unless it sits inside code: strips the
/// `<>` wrapper and a trailing quoted title, then percent-decodes it, because a
/// markdown destination is a URL where a wikilink target is literal text.
fn consider_markdown_destination(
    full: regex::Match<'_>,
    target: regex::Match<'_>,
    code_ranges: &[Range<usize>],
    matches: &mut Vec<(usize, String)>,
) {
    if code_ranges
        .iter()
        .any(|range| range.contains(&full.start()))
    {
        return;
    }
    let raw_destination = target.as_str().trim();
    let without_title = if raw_destination.starts_with('<') {
        // The angle-bracket form ends at '>'; anything after it is a title.
        let inner = raw_destination.trim_start_matches('<');
        inner
            .find('>')
            .map(|end| inner[..end].trim())
            .unwrap_or(raw_destination)
    } else {
        raw_destination
    };
    let stripped = MARKDOWN_TITLE_RE.replace(without_title, "");
    let destination = stripped.trim();
    let decoded = urlencoding::decode(destination)
        .map(|decoded| decoded.into_owned())
        .unwrap_or_else(|_| destination.to_string());
    if let Some(target) = keep_embed_target(&decoded) {
        matches.push((full.start(), target));
    }
}

/// Keeps a target that may name an image attachment. A target with a known
/// text extension names a note, and a URL or data URI is not a vault file.
fn keep_embed_target(raw: &str) -> Option<String> {
    let mut target = raw.trim();
    if let Some(stripped) = target
        .strip_prefix('<')
        .and_then(|inner| inner.strip_suffix('>'))
    {
        target = stripped.trim();
    }
    if target.is_empty()
        || target.contains("://")
        || target.starts_with("data:")
        || target.starts_with('#')
    {
        return None;
    }
    if let Some((_, extension)) = target.rsplit_once('.')
        && crate::new_note::NewNoteFileType::from_path(target)
            .is_some_and(|file_type| extension.eq_ignore_ascii_case(file_type.extension()))
    {
        return None;
    }
    Some(target.to_string())
}

pub fn extract_context_window(content: &str, start: usize, end: usize, window: usize) -> String {
    let left_boundary = content[..start]
        .rfind(['.', '!', '?', '\n'])
        .map_or(start.saturating_sub(window), |i| i + 1);

    let right_boundary = content[end..]
        .find(['.', '!', '?', '\n'])
        .map_or((end + window).min(content.len()), |i| end + i + 1);

    let safe_left = floor_char_boundary(content, left_boundary);
    let safe_right = ceil_char_boundary(content, right_boundary);

    content[safe_left..safe_right].trim().replace("\n", " ")
}

/// Inline `#tags` in `content`: letters, digits, underscore, hyphen and slash
/// after a line start or whitespace, minus the segments that are code or raw
/// HTML and minus the tags that are all numeric, which is what Obsidian
/// accepts.
pub fn extract_tags(content: &str) -> Vec<String> {
    let excluded = find_tag_excluded_ranges(content);
    let mut tags = TAG_RE
        .captures_iter(content)
        .filter_map(|cap| {
            let m = cap.get(0)?;
            if excluded.iter().any(|range| range.contains(&m.start())) {
                return None;
            }
            let tag = cap.get(1)?.as_str();
            // An issue number such as `#199` is not a tag; a tag needs at least
            // one character that is not a number.
            tag.chars()
                .any(|c| !c.is_numeric())
                .then(|| tag.to_string())
        })
        .collect::<Vec<_>>();

    tags.sort();
    tags.dedup();
    tags
}

pub fn extract_frontmatter_tags(frontmatter: &Value) -> Vec<String> {
    let mut tags = Vec::new();

    match frontmatter.get("tags") {
        Some(Value::Array(items)) => {
            for item in items {
                if let Some(tag) = item.as_str() {
                    push_tag(&mut tags, tag);
                }
            }
        }
        Some(Value::String(raw)) => {
            for tag in raw.split([',', ' ']) {
                push_tag(&mut tags, tag);
            }
        }
        _ => {}
    }

    tags.sort();
    tags.dedup();
    tags
}

/// Replaces the frontmatter `tags` key in place, leaving every other byte of
/// the file untouched. The body, the other frontmatter keys, their order and the
/// original line endings are preserved; the tag list itself is written as a
/// block sequence (or `tags: []` when empty). A file without frontmatter gets one
/// written in front of its unchanged content.
///
/// A file whose leading `---` block is not YAML key/value frontmatter is refused
/// instead of rewritten — that block may be a horizontal rule at the top of the
/// body — and so is frontmatter the line-based writer cannot splice a `tags` key
/// into.
pub fn set_frontmatter_tags(content: &str, tags: &[String]) -> Result<String, String> {
    let mut sorted = tags.to_vec();
    sorted.sort();
    sorted.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    let updated = match split_frontmatter(content) {
        Some(block) => {
            if !is_key_value_frontmatter(block.yaml) {
                return Err(FRONTMATTER_NOT_KEY_VALUE.to_string());
            }
            let rendered = render_tag_list(&sorted, block.ending);
            let yaml = replace_yaml_key(block.yaml, "tags", &rendered, block.ending);
            let (bom, ending, tail) = (block.bom, block.ending, block.fence_and_body);
            format!("{bom}---{ending}{yaml}{ending}{tail}")
        }
        None => {
            let (bom, body) = match content.strip_prefix('\u{feff}') {
                Some(rest) => ("\u{feff}", rest),
                None => ("", content),
            };
            let ending = line_ending(body);
            let rendered = render_tag_list(&sorted, ending);
            format!("{bom}---{ending}{rendered}{ending}---{ending}{body}")
        }
    };
    if !only_tags_changed(content, &updated) {
        return Err(FRONTMATTER_NOT_IN_PLACE.to_string());
    }
    Ok(updated)
}

/// Why a note whose leading `---` block is not YAML key/value frontmatter cannot
/// take a tag update.
const FRONTMATTER_NOT_KEY_VALUE: &str = "the note starts with a `---` block that is not YAML key/value frontmatter, so a tag update cannot tell its frontmatter from a horizontal rule in the body; fix or remove that block first";

/// Why frontmatter the line-based writer cannot splice a `tags` key into is
/// refused rather than rewritten.
const FRONTMATTER_NOT_IN_PLACE: &str = "the note's YAML frontmatter is not a block mapping, so its tag list cannot be rewritten in place without changing other keys";

/// Whether a `tags` key can be written into this frontmatter block: an empty
/// block, or YAML that parses to a mapping. A scalar, a list or broken YAML at
/// the top of a file is a body that only looks like frontmatter.
fn is_key_value_frontmatter(yaml: &str) -> bool {
    yaml.trim().is_empty()
        || matches!(
            serde_yaml::from_str::<serde_yaml::Value>(yaml),
            Ok(serde_yaml::Value::Mapping(_))
        )
}

/// The `tags` block for `sorted`, with the file's own line ending.
fn render_tag_list(sorted: &[String], ending: &str) -> String {
    if sorted.is_empty() {
        return "tags: []".to_string();
    }
    let mut block = String::from("tags:");
    for tag in sorted {
        block.push_str(ending);
        block.push_str("  - ");
        block.push_str(&yaml_scalar(tag));
    }
    block
}

/// The first line ending in `text`, which is the file's own convention, or `\n`
/// when the text has no line at all.
fn line_ending(text: &str) -> &'static str {
    match text.find('\n') {
        Some(index) if text[..index].ends_with('\r') => "\r\n",
        _ => "\n",
    }
}

/// Whether `after` differs from `before` only in the frontmatter `tags` list:
/// the body is byte-identical and every other frontmatter key is unchanged.
pub fn only_tags_changed(before: &str, after: &str) -> bool {
    if body_bytes(before) != body_bytes(after) {
        return false;
    }
    let (mut before_frontmatter, _) = parse_frontmatter(before);
    let (mut after_frontmatter, _) = parse_frontmatter(after);
    if let Some(object) = before_frontmatter.as_object_mut() {
        object.remove("tags");
    }
    if let Some(object) = after_frontmatter.as_object_mut() {
        object.remove("tags");
    }
    before_frontmatter == after_frontmatter
}

/// Replaces one top-level YAML key (and its indented continuation lines) with
/// `rendered`, or appends it when the key is absent, in the file's line ending.
fn replace_yaml_key(yaml: &str, key: &str, rendered: &str, ending: &str) -> String {
    let mut lines: Vec<&str> = yaml.lines().collect();
    let key_prefix = format!("{key}:");
    let mut replaced = false;
    if let Some(start) = lines.iter().position(|line| line.starts_with(&key_prefix)) {
        let mut end = start + 1;
        while end < lines.len() {
            let line = lines[end];
            let indented =
                line.starts_with(' ') || line.starts_with('\t') || line.starts_with("- ");
            if line.trim().is_empty() || !indented {
                break;
            }
            end += 1;
        }
        lines.splice(start..end, rendered.lines());
        replaced = true;
    }
    if !replaced {
        lines.push(rendered);
    }
    lines.join(ending)
}

/// YAML-safe single-line scalar for a tag.
fn yaml_scalar(value: &str) -> String {
    let plain = !value.is_empty()
        && value.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '/' | '_' | '-' | '.')
        });
    if plain {
        value.to_string()
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

pub fn extract_headings(content: &str) -> Vec<Heading> {
    let arena = Arena::new();
    let root = parse_document(&arena, content, &Options::default());

    root.descendants()
        .filter_map(|node| {
            let data = node.data.borrow();
            if let NodeValue::Heading(heading) = &data.value {
                let text = collect_text(node);
                Some(Heading {
                    level: heading.level,
                    text: text.trim().to_string(),
                })
            } else {
                None
            }
        })
        .collect()
}

fn collect_text<'a>(node: &'a comrak::nodes::AstNode<'a>) -> String {
    fn walk<'a>(node: &'a comrak::nodes::AstNode<'a>, out: &mut String) {
        let data = node.data.borrow();
        match &data.value {
            NodeValue::Text(text) => out.push_str(text),
            NodeValue::Code(code) => out.push_str(&code.literal),
            NodeValue::LineBreak | NodeValue::SoftBreak => out.push(' '),
            _ => {
                drop(data);
                for child in node.children() {
                    walk(child, out);
                }
            }
        }
    }

    let mut out = String::new();
    for child in node.children() {
        walk(child, &mut out);
    }
    out
}

fn push_tag(tags: &mut Vec<String>, raw: &str) {
    let normalized = raw.trim().trim_start_matches('#');
    if !normalized.is_empty() {
        tags.push(normalized.to_string());
    }
}

/// AST-driven code range detection for fenced/inline code segments.
fn find_code_ranges(content: &str) -> Vec<Range<usize>> {
    find_node_ranges(content, |value| {
        matches!(value, NodeValue::CodeBlock(_) | NodeValue::Code(_))
    })
}

/// Segments where a `#` does not open an inline tag: code, and raw HTML blocks
/// and inline HTML, so a `style="color: #fff"` or a tag-like word inside a raw
/// `<div>` block is not indexed.
fn find_tag_excluded_ranges(content: &str) -> Vec<Range<usize>> {
    find_node_ranges(content, |value| {
        matches!(
            value,
            NodeValue::CodeBlock(_)
                | NodeValue::Code(_)
                | NodeValue::HtmlBlock(_)
                | NodeValue::HtmlInline(_)
        )
    })
}

fn find_node_ranges(content: &str, include: impl Fn(&NodeValue) -> bool) -> Vec<Range<usize>> {
    if content.is_empty() {
        return Vec::new();
    }

    let arena = Arena::new();
    let root = parse_document(&arena, content, &Options::default());
    let line_starts = line_start_offsets(content);

    let mut ranges = Vec::new();

    for node in root.descendants() {
        let data = node.data.borrow();
        if !include(&data.value) {
            continue;
        }
        if let Some(range) = sourcepos_to_byte_range(content, &line_starts, data.sourcepos) {
            ranges.push(range);
        }
    }

    if ranges.len() <= 1 {
        return ranges;
    }

    ranges.sort_by(|a, b| a.start.cmp(&b.start).then_with(|| a.end.cmp(&b.end)));
    let mut merged: Vec<Range<usize>> = Vec::with_capacity(ranges.len());
    for range in ranges {
        if let Some(last) = merged.last_mut()
            && range.start <= last.end
        {
            last.end = last.end.max(range.end);
            continue;
        }
        merged.push(range);
    }

    merged
}

fn sourcepos_to_byte_range(
    content: &str,
    line_starts: &[usize],
    sourcepos: Sourcepos,
) -> Option<Range<usize>> {
    if sourcepos.start.line == 0 || sourcepos.end.line == 0 {
        return None;
    }

    let start = line_column_to_offset(
        content,
        line_starts,
        sourcepos.start.line,
        sourcepos.start.column,
    );
    let end_char_start = line_column_to_offset(
        content,
        line_starts,
        sourcepos.end.line,
        sourcepos.end.column,
    );
    let end = char_end_offset(content, end_char_start);

    if start >= end { None } else { Some(start..end) }
}

fn line_start_offsets(content: &str) -> Vec<usize> {
    let mut starts = vec![0usize];
    for (idx, ch) in content.char_indices() {
        if ch == '\n' {
            starts.push(idx + ch.len_utf8());
        }
    }
    starts
}

fn line_column_to_offset(
    content: &str,
    line_starts: &[usize],
    line: usize,
    column: usize,
) -> usize {
    if line == 0 {
        return 0;
    }
    let line_index = line.saturating_sub(1);
    if line_index >= line_starts.len() {
        return content.len();
    }

    let line_start = line_starts[line_index];
    let line_end = line_starts
        .get(line_index + 1)
        .copied()
        .unwrap_or(content.len());
    if column <= 1 {
        return line_start;
    }

    for (char_count, (byte_index, _)) in
        (1usize..).zip(content[line_start..line_end].char_indices())
    {
        if char_count == column {
            return line_start + byte_index;
        }
    }

    line_end
}

fn char_end_offset(content: &str, start: usize) -> usize {
    if start >= content.len() {
        return content.len();
    }

    let safe_start = floor_char_boundary(content, start);
    let Some(ch) = content[safe_start..].chars().next() else {
        return content.len();
    };
    safe_start + ch.len_utf8()
}

fn normalize_whitespace(content: &str) -> String {
    content.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn floor_char_boundary(text: &str, index: usize) -> usize {
    let mut idx = index.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(text: &str, index: usize) -> usize {
    let mut idx = index.min(text.len());
    while idx < text.len() && !text.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

// ---------------------------------------------------------------------------
// Heading-based block chunking
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkdownBlock {
    pub heading_path: Vec<Heading>,
    pub content: String,
    pub block_index: usize,
}

/// Split a markdown body (frontmatter already stripped) into heading-delimited
/// blocks.  Blocks shorter than `min_chars` are merged into the previous block.
/// Notes with no headings produce a single block covering the entire body.
pub fn split_into_blocks(body: &str, min_chars: usize) -> Vec<MarkdownBlock> {
    if body.is_empty() {
        return Vec::new();
    }

    let arena = Arena::new();
    let root = parse_document(&arena, body, &Options::default());

    // Collect (byte_start, heading_level, heading_text) for each heading node.
    let line_starts = line_start_offsets(body);
    let mut heading_positions: Vec<(usize, u8, String)> = Vec::new();

    for node in root.children() {
        let data = node.data.borrow();
        if let NodeValue::Heading(h) = &data.value {
            let text = collect_text(node).trim().to_string();
            let byte_start = sourcepos_to_byte_range(body, &line_starts, data.sourcepos)
                .map(|r| r.start)
                .unwrap_or(0);
            heading_positions.push((byte_start, h.level, text));
        }
    }

    // No headings → single block with the entire body.
    if heading_positions.is_empty() {
        return vec![MarkdownBlock {
            heading_path: Vec::new(),
            content: body.to_string(),
            block_index: 0,
        }];
    }

    // Build raw blocks by splitting body at heading boundaries.
    struct RawBlock {
        heading_path: Vec<Heading>,
        content: String,
    }

    let mut raw_blocks: Vec<RawBlock> = Vec::new();
    let mut heading_stack: Vec<Heading> = Vec::new();

    // Preamble: text before first heading.
    let first_heading_start = heading_positions[0].0;
    if first_heading_start > 0 {
        let preamble = body[..first_heading_start].trim();
        if !preamble.is_empty() {
            raw_blocks.push(RawBlock {
                heading_path: Vec::new(),
                content: preamble.to_string(),
            });
        }
    }

    for (i, (byte_start, level, text)) in heading_positions.iter().enumerate() {
        // Update heading stack: pop headings >= current level, push new one.
        heading_stack.retain(|h| h.level < *level);
        heading_stack.push(Heading {
            level: *level,
            text: text.clone(),
        });

        let block_end = heading_positions
            .get(i + 1)
            .map(|(start, _, _)| *start)
            .unwrap_or(body.len());

        let block_content = body[*byte_start..block_end].trim();
        if !block_content.is_empty() {
            raw_blocks.push(RawBlock {
                heading_path: heading_stack.clone(),
                content: block_content.to_string(),
            });
        }
    }

    // Merge short blocks into their predecessor.
    let mut merged: Vec<RawBlock> = Vec::new();
    for block in raw_blocks {
        if block.content.len() < min_chars
            && let Some(prev) = merged.last_mut()
        {
            prev.content.push('\n');
            prev.content.push_str(&block.content);
            continue;
        }
        merged.push(block);
    }

    merged
        .into_iter()
        .enumerate()
        .map(|(i, b)| MarkdownBlock {
            heading_path: b.heading_path,
            content: b.content,
            block_index: i,
        })
        .collect()
}

/// Split a markdown body into heading-aware semantic chunks.
///
/// Heading paths are preserved as metadata, but large heading sections are split
/// within the section so retrieval and embedding operate on bounded chunks.
pub fn split_into_semantic_blocks(
    body: &str,
    min_chars: usize,
    max_bytes: usize,
    overlap_sentences: usize,
) -> Vec<MarkdownBlock> {
    let max_bytes = max_bytes.max(32);
    let mut out = Vec::new();

    for block in split_into_blocks(body, min_chars) {
        if block.content.len() <= max_bytes {
            out.push(MarkdownBlock {
                block_index: out.len(),
                ..block
            });
            continue;
        }

        for chunk in split_semantic_content(&block.content, max_bytes, overlap_sentences) {
            if chunk.trim().is_empty() {
                continue;
            }
            out.push(MarkdownBlock {
                heading_path: block.heading_path.clone(),
                content: chunk,
                block_index: out.len(),
            });
        }
    }

    out
}

fn split_semantic_content(
    content: &str,
    max_bytes: usize,
    overlap_sentences: usize,
) -> Vec<String> {
    let units = paragraph_units(content)
        .into_iter()
        .flat_map(|paragraph| {
            if paragraph.len() <= max_bytes {
                vec![paragraph]
            } else {
                split_oversized_paragraph(&paragraph, max_bytes)
            }
        })
        .collect::<Vec<_>>();

    let mut chunks = Vec::new();
    let mut current = String::new();
    for unit in units {
        let candidate_len = if current.is_empty() {
            unit.len()
        } else {
            current.len() + 2 + unit.len()
        };
        if !current.is_empty() && candidate_len > max_bytes {
            chunks.push(current);
            current = unit;
        } else if current.is_empty() {
            current = unit;
        } else {
            current.push_str("\n\n");
            current.push_str(&unit);
        }
    }
    if !current.is_empty() {
        chunks.push(current);
    }

    apply_sentence_overlap(chunks, max_bytes, overlap_sentences)
}

fn paragraph_units(content: &str) -> Vec<String> {
    let mut units = Vec::new();
    let mut current = Vec::new();

    for line in content.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                units.push(current.join("\n").trim().to_string());
                current.clear();
            }
        } else {
            current.push(line);
        }
    }

    if !current.is_empty() {
        units.push(current.join("\n").trim().to_string());
    }

    if units.is_empty() && !content.trim().is_empty() {
        units.push(content.trim().to_string());
    }

    units
}

fn split_oversized_paragraph(paragraph: &str, max_bytes: usize) -> Vec<String> {
    let sentences = sentence_units(paragraph);
    if sentences.len() <= 1 && sentences.first().is_some_and(|s| s.len() > max_bytes) {
        return hard_split_text(paragraph, max_bytes);
    }

    let mut chunks = Vec::new();
    let mut current = String::new();
    for sentence in sentences {
        if sentence.len() > max_bytes {
            if !current.is_empty() {
                chunks.push(current);
                current = String::new();
            }
            chunks.extend(hard_split_text(&sentence, max_bytes));
            continue;
        }

        let candidate_len = if current.is_empty() {
            sentence.len()
        } else {
            current.len() + 1 + sentence.len()
        };
        if !current.is_empty() && candidate_len > max_bytes {
            chunks.push(current);
            current = sentence;
        } else if current.is_empty() {
            current = sentence;
        } else {
            current.push(' ');
            current.push_str(&sentence);
        }
    }

    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

fn sentence_units(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut chars = text.char_indices().peekable();
    while let Some((idx, ch)) = chars.next() {
        if !matches!(ch, '.' | '!' | '?') {
            continue;
        }
        let end = idx + ch.len_utf8();
        let boundary = chars
            .peek()
            .map(|(_, next)| next.is_whitespace())
            .unwrap_or(true);
        if boundary {
            let sentence = text[start..end].trim();
            if !sentence.is_empty() {
                out.push(sentence.to_string());
            }
            start = end;
            while start < text.len()
                && text[start..]
                    .chars()
                    .next()
                    .is_some_and(|next| next.is_whitespace())
            {
                start = ceil_char_boundary(text, start + 1);
            }
        }
    }

    let tail = text[start..].trim();
    if !tail.is_empty() {
        out.push(tail.to_string());
    }
    out
}

fn hard_split_text(text: &str, max_bytes: usize) -> Vec<String> {
    let mut chunks = Vec::new();
    let mut remaining = text.trim();
    while !remaining.is_empty() {
        if remaining.len() <= max_bytes {
            chunks.push(remaining.to_string());
            break;
        }
        let mut end = floor_char_boundary(remaining, max_bytes);
        if end == 0 {
            end = ceil_char_boundary(remaining, 1);
        }
        let chunk = remaining[..end].trim();
        if !chunk.is_empty() {
            chunks.push(chunk.to_string());
        }
        remaining = remaining[end..].trim_start();
    }
    chunks
}

fn apply_sentence_overlap(
    chunks: Vec<String>,
    max_bytes: usize,
    overlap_sentences: usize,
) -> Vec<String> {
    if overlap_sentences == 0 || chunks.len() < 2 {
        return chunks;
    }

    let mut out: Vec<String> = Vec::with_capacity(chunks.len());
    for chunk in chunks {
        if let Some(previous) = out.last() {
            let overlap = trailing_sentences(previous, overlap_sentences);
            if !overlap.is_empty() && overlap.len() + 2 + chunk.len() <= max_bytes {
                out.push(format!("{overlap}\n\n{chunk}"));
                continue;
            }
        }
        out.push(chunk);
    }
    out
}

fn trailing_sentences(text: &str, count: usize) -> String {
    let sentences = sentence_units(text);
    let start = sentences.len().saturating_sub(count);
    sentences[start..].join(" ")
}

/// Build a breadcrumb prefix for embedding.
///
/// Format: `folder > note title > H2 text > H3 text`
pub fn breadcrumb_prefix(note_path: &str, note_title: &str, heading_path: &[Heading]) -> String {
    let mut parts: Vec<&str> = Vec::new();

    // Folder portion: strip .md, take directory part.
    let stripped = note_path.strip_suffix(".md").unwrap_or(note_path);
    if let Some(pos) = stripped.rfind('/') {
        let folder = &stripped[..pos];
        if !folder.is_empty() {
            parts.push(folder);
        }
    }

    if !note_title.is_empty() {
        parts.push(note_title);
    }

    let heading_texts: Vec<String> = heading_path.iter().map(|h| h.text.clone()).collect();
    for text in &heading_texts {
        parts.push(text);
    }

    parts.join(" > ")
}

#[cfg(test)]
mod tests {
    use super::{
        body_bytes, extract_frontmatter_tags, extract_image_embeds, extract_tags,
        extract_wikilinks, only_tags_changed, parse_frontmatter, set_frontmatter_tags,
    };

    #[test]
    fn inline_tags_need_a_character_that_is_not_a_number_and_keep_unicode() {
        let body = concat!(
            "Issues #199 and #42, releases #v2 and #2026-plan,\n",
            "#snake_case #deep/nested #perché #über #日本語 #\u{fb01}x\n",
        );
        let mut expected = vec![
            "2026-plan",
            "v2",
            "snake_case",
            "deep/nested",
            "perché",
            "über",
            "日本語",
            "\u{fb01}x",
        ];
        expected.sort();
        assert_eq!(extract_tags(body), expected);
    }

    #[test]
    fn inline_tags_ignore_code_and_raw_html() {
        let body = concat!(
            "<div style=\"background: #abc\">\n",
            "Inside a raw block #alsoHidden\n",
            "</div>\n\n",
            "Prose with <span style=\"color: #fff\">colour</span> keeps #shown.\n\n",
            "`#inlineCode` and\n\n```\n#fencedCode\n```\n",
        );
        assert_eq!(extract_tags(body), ["shown"]);
    }

    #[test]
    fn wikilink_targets_are_link_paths_without_alias_heading_or_block() {
        let body = concat!(
            "[[Target note]] [[Target note#Heading]] [[Target note#^block1]]\n",
            "[[Folder/Other|Shown]] [[#Heading in this note]]\n\n",
            "| [[Table target\\|Shown]] |\n",
        );
        let targets = extract_wikilinks(body, 0)
            .into_iter()
            .map(|link| link.target)
            .collect::<Vec<_>>();
        assert_eq!(
            targets,
            [
                "Target note",
                "Target note",
                "Target note",
                "Folder/Other",
                "Table target"
            ]
        );
    }

    #[test]
    fn set_frontmatter_tags_preserves_every_other_byte() {
        let content = "---\ncreated: 2026-01-01T00:00:00+00:00\ntags:\n  - space/old\n  - keep\nupdated: 2026-01-02T00:00:00+00:00\n---\n\n# Note\n\nBody #inline.\n";
        let updated =
            set_frontmatter_tags(content, &["space/work".to_string(), "keep".to_string()]).unwrap();
        assert!(updated.contains("created: 2026-01-01T00:00:00+00:00"));
        assert!(updated.contains("updated: 2026-01-02T00:00:00+00:00"));
        assert!(updated.ends_with("\n\n# Note\n\nBody #inline.\n"));
        assert!(!updated.contains("space/old"));
        assert!(only_tags_changed(content, &updated));

        let (frontmatter, _) = parse_frontmatter(&updated);
        assert_eq!(
            extract_frontmatter_tags(&frontmatter),
            vec!["keep".to_string(), "space/work".to_string()]
        );
    }

    #[test]
    fn set_frontmatter_tags_replaces_flow_lists_and_inserts_missing_keys() {
        let flow = "---\ntags: [a, b]\ntitle: T\n---\n\nBody\n";
        let updated = set_frontmatter_tags(flow, &["c".to_string()]).unwrap();
        assert!(only_tags_changed(flow, &updated));
        let (frontmatter, body) = parse_frontmatter(&updated);
        assert_eq!(
            extract_frontmatter_tags(&frontmatter),
            vec!["c".to_string()]
        );
        assert_eq!(frontmatter["title"], serde_json::json!("T"));
        assert_eq!(body, "Body\n");

        let missing = "---\ntitle: T\n---\n\nBody\n";
        let updated = set_frontmatter_tags(missing, &["a".to_string()]).unwrap();
        assert!(only_tags_changed(missing, &updated));
        assert!(updated.contains("tags:\n  - a"));

        let empty = "---\ntitle: T\n---\n\nBody\n";
        assert!(
            set_frontmatter_tags(empty, &[])
                .unwrap()
                .contains("tags: []")
        );
    }

    #[test]
    fn set_frontmatter_tags_creates_frontmatter_without_touching_the_body() {
        let content = "Plain body\n";
        let updated = set_frontmatter_tags(content, &["space/work".to_string()]).unwrap();
        assert!(updated.ends_with(content));
        let (frontmatter, body) = parse_frontmatter(&updated);
        assert_eq!(
            extract_frontmatter_tags(&frontmatter),
            vec!["space/work".to_string()]
        );
        assert_eq!(body, "Plain body\n");
    }

    /// A note without frontmatter keeps every byte of its body, including the
    /// blank lines it starts with and a body it ends without a line ending.
    #[test]
    fn set_frontmatter_tags_keeps_leading_blank_lines_of_a_body_without_frontmatter() {
        let body = "#alpha #beta\n\nProse with a [[Target]] link.\n\n- one\n- two";
        for content in [format!("\n{body}"), format!("\n\n\n{body}")] {
            let updated = set_frontmatter_tags(&content, &["space/work".to_string()]).unwrap();
            assert!(updated.ends_with(&content), "{updated:?}");
            assert!(only_tags_changed(&content, &updated));
            let (frontmatter, frontmatterless_body) = parse_frontmatter(&updated);
            assert_eq!(
                extract_frontmatter_tags(&frontmatter),
                vec!["space/work".to_string()]
            );
            assert_eq!(frontmatterless_body, body);
        }
    }

    #[test]
    fn set_frontmatter_tags_keeps_a_crlf_body_and_the_files_line_endings() {
        for bom in ["", "\u{feff}"] {
            let content = format!(
                "{bom}---\r\ncreated: 2026-01-01T00:00:00+00:00\r\ntags:\r\n  - space/old\r\n---\r\n\r\nBody line.\r\n"
            );
            let updated = set_frontmatter_tags(&content, &["space/work".to_string()]).unwrap();
            assert!(only_tags_changed(&content, &updated));
            // The old tag's last byte must not survive the rewrite, and the
            // whole file keeps one line ending behind its byte order mark.
            let without_bom = updated.strip_prefix('\u{feff}').unwrap_or(&updated);
            assert!(
                !without_bom.replace("\r\n", "").contains('\n'),
                "{updated:?}"
            );
            assert!(
                updated.ends_with("\r\n---\r\n\r\nBody line.\r\n"),
                "{updated:?}"
            );
            let (frontmatter, body) = parse_frontmatter(&updated);
            assert_eq!(
                extract_frontmatter_tags(&frontmatter),
                vec!["space/work".to_string()]
            );
            assert_eq!(
                frontmatter["created"],
                serde_json::json!("2026-01-01T00:00:00+00:00")
            );
            assert_eq!(body, "Body line.\r\n");
        }
    }

    #[test]
    fn set_frontmatter_tags_keeps_a_byte_order_mark_out_of_the_body() {
        let content = "\u{feff}Plain body\n";
        let updated = set_frontmatter_tags(content, &["space/work".to_string()]).unwrap();
        assert!(updated.starts_with("\u{feff}---\n"), "{updated:?}");
        assert!(updated.ends_with("Plain body\n"), "{updated:?}");
        assert!(only_tags_changed(content, &updated));
        let (frontmatter, body) = parse_frontmatter(&updated);
        assert_eq!(
            extract_frontmatter_tags(&frontmatter),
            vec!["space/work".to_string()]
        );
        assert_eq!(body, "Plain body\n");
    }

    #[test]
    fn set_frontmatter_tags_writes_into_an_empty_frontmatter_block() {
        for content in ["---\n---\n\nBody\n", "---\r\n---\r\n\r\nBody\r\n"] {
            let updated = set_frontmatter_tags(content, &["space/work".to_string()]).unwrap();
            assert!(only_tags_changed(content, &updated));
            // The empty block takes the tag list; a second block is not written.
            assert_eq!(updated.matches("---").count(), 2, "{updated:?}");
            let (frontmatter, body) = parse_frontmatter(&updated);
            assert_eq!(
                extract_frontmatter_tags(&frontmatter),
                vec!["space/work".to_string()]
            );
            assert!(body.starts_with("Body"), "{body:?}");
        }
    }

    #[test]
    fn set_frontmatter_tags_writes_frontmatter_in_front_of_an_empty_file() {
        let updated = set_frontmatter_tags("", &["space/work".to_string()]).unwrap();
        assert_eq!(updated, "---\ntags:\n  - space/work\n---\n");
        assert!(only_tags_changed("", &updated));
    }

    #[test]
    fn set_frontmatter_tags_keeps_a_body_that_starts_with_a_horizontal_rule() {
        let content = "---\n\nProse after a horizontal rule.\n";
        let updated = set_frontmatter_tags(content, &["space/work".to_string()]).unwrap();
        assert_eq!(
            updated,
            format!("---\ntags:\n  - space/work\n---\n{content}")
        );
        assert!(only_tags_changed(content, &updated));
        assert_eq!(body_bytes(&updated), content);
    }

    #[test]
    fn set_frontmatter_tags_refuses_a_block_that_only_looks_like_frontmatter() {
        // A note whose body opens with `---` lines the bridge cannot read as
        // key/value frontmatter: a tag update cannot tell it from a horizontal
        // rule around body text, so it says so instead of rewriting the note.
        for content in [
            "---\nProse between two rules.\n---\n\nMore prose.\n",
            "---\n- one\n- two\n---\n\nBody\n",
            "---\ntitle: [unclosed\n---\n\nBody\n",
        ] {
            let error = set_frontmatter_tags(content, &["space/work".to_string()])
                .expect_err("the block is not key/value frontmatter");
            assert!(error.contains("not YAML key/value frontmatter"), "{error}");
        }
    }

    #[test]
    fn set_frontmatter_tags_refuses_frontmatter_it_cannot_rewrite_in_place() {
        let content = "---\n{created: 2026-01-01T00:00:00+00:00}\n---\n\nBody\n";
        let error = set_frontmatter_tags(content, &["space/work".to_string()])
            .expect_err("a flow mapping cannot take another line");
        assert!(error.contains("not a block mapping"), "{error}");
    }

    #[test]
    fn only_tags_changed_rejects_body_and_key_changes() {
        let before = "---\ntags:\n  - a\nupdated: 1\n---\n\nBody\n";
        let tags_only = "---\ntags:\n  - b\nupdated: 1\n---\n\nBody\n";
        let timestamp_moved = "---\ntags:\n  - b\nupdated: 2\n---\n\nBody\n";
        let body_changed = "---\ntags:\n  - b\nupdated: 1\n---\n\nOther\n";
        let body_gained_a_blank_line = "---\ntags:\n  - b\nupdated: 1\n---\n\n\nBody\n";
        let frontmatter_gained_a_key = "---\ntags:\n  - b\nupdated: 1\ncreated: 2\n---\n\nBody\n";

        assert!(only_tags_changed(before, tags_only));
        assert!(!only_tags_changed(before, timestamp_moved));
        assert!(!only_tags_changed(before, body_changed));
        assert!(!only_tags_changed(before, body_gained_a_blank_line));
        assert!(!only_tags_changed(before, frontmatter_gained_a_key));
    }

    /// The body is compared as written: a blank line the update adds or drops is
    /// a body change, and so is a leading blank line of a note without
    /// frontmatter.
    #[test]
    fn only_tags_changed_compares_body_bytes_including_blank_lines() {
        assert!(!only_tags_changed("\nBody\n", "Body\n"));
        assert!(!only_tags_changed("Body\n", "\nBody\n"));
        assert!(!only_tags_changed("\n\nBody\n", "\nBody\n"));
        assert!(only_tags_changed("\nBody\n", "\nBody\n"));
        assert!(only_tags_changed(
            "\nBody\n",
            "---\ntags:\n  - a\n---\n\nBody\n"
        ));
        assert!(!only_tags_changed(
            "\nBody\n",
            "---\ntags:\n  - a\n---\nBody\n"
        ));
    }

    #[test]
    fn embeds_wikilinks_and_markdown_images_are_collected_in_document_order() {
        let body = concat!(
            "![Alt text](Attachments/Diagram.png)\n\n",
            "![[Attachments/Plan.jpg|thumb]]\n\n",
            "[[Attachments/Photo.webp]]\n\n",
            "![[Notes/Inbox/Other.md]]\n\n",
            "[a normal link](Attachments/Ignored.png)\n\n",
            "![remote](https://example.com/x.png)\n",
        );
        assert_eq!(
            extract_image_embeds(body),
            vec![
                "Attachments/Diagram.png".to_string(),
                "Attachments/Plan.jpg".to_string(),
                "Attachments/Photo.webp".to_string(),
            ]
        );
    }

    #[test]
    fn code_fences_and_duplicates_are_not_collected_twice() {
        let body = concat!(
            "```\n![fenced](Attachments/Fenced.png)\n![[Attachments/Fenced.png]]\n```\n\n",
            "`![inline](Attachments/Inline.png)`\n\n",
            "![[Attachments/Once.png]]\n\n![again](Attachments/Once.png)\n",
        );
        assert_eq!(
            extract_image_embeds(body),
            vec!["Attachments/Once.png".to_string()]
        );
    }

    #[test]
    fn titles_angles_and_block_references_are_stripped_to_the_target() {
        let body = concat!(
            "![a](<Attachments/Spaced name.png> \"A title\")\n\n",
            "![[Attachments/Headed.png#Section]]\n\n",
            "![](Attachments/Bare.png)\n",
        );
        assert_eq!(
            extract_image_embeds(body),
            vec![
                "Attachments/Spaced name.png".to_string(),
                "Attachments/Headed.png".to_string(),
                "Attachments/Bare.png".to_string(),
            ]
        );
    }

    #[test]
    fn a_markdown_destination_keeps_spaces_titles_and_encoding() {
        let body = concat!(
            "![](Attachments/Spaced name.png)\n\n",
            "![alt](Attachments/Title name.png \"A title\")\n\n",
            "![](Attachments/Percent%20name.png)\n\n",
            "![alt](<Attachments/Angled name.png> 'A title')\n\n",
            "![](Attachments/Parenthesised.png (A title))\n",
        );
        assert_eq!(
            extract_image_embeds(body),
            vec![
                "Attachments/Spaced name.png".to_string(),
                "Attachments/Title name.png".to_string(),
                "Attachments/Percent name.png".to_string(),
                "Attachments/Angled name.png".to_string(),
                "Attachments/Parenthesised.png".to_string(),
            ]
        );
    }

    #[test]
    fn an_unterminated_or_text_destination_is_ignored() {
        let body = concat!(
            "![](Attachments/unterminated.png\n\n",
            "![](Attachments/Note.md)\n",
        );
        assert!(extract_image_embeds(body).is_empty());
    }

    #[test]
    fn a_body_without_embeds_collects_nothing() {
        assert!(extract_image_embeds("").is_empty());
        assert!(extract_image_embeds("# Notes\n\n[[Notes/Other]]\n").is_empty());
    }
}
