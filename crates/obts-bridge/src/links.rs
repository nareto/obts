//! Obsidian link rewriting over one immutable path set.
//!
//! This is the same semantic as the server's dashboard name repair
//! (`src/server/nameRepair.ts`, normative in `architecture/contracts/dashboard.md`)
//! applied to a Bridge move or rename: wikilinks and embeds, Markdown links and
//! embeds, and Canvas `"file"` references are rewritten, everything else is
//! preserved byte for byte, and code spans and code fences are never touched.
//! `tests/fixtures/link-rewrite/cases.json` is the shared corpus both
//! implementations run.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use once_cell::sync::Lazy;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

/// Link syntax that determines how a destination is rewritten.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkStyle {
    Wiki,
    Markdown,
}

/// The form a link used, so a rewrite can keep that form.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkForm {
    Absolute,
    Relative,
    Suffix,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedLink {
    pub path: String,
    pub form: LinkForm,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewrittenText {
    pub text: String,
    pub count: usize,
}

/// Path-to-path renames applied by one move or rename batch.
pub type RenameMap = BTreeMap<String, String>;

/// Case-folded key for path and tag comparison, matching the shared
/// `foldPathCase` helper.
pub fn fold_path_case(path: &str) -> String {
    path.nfc().collect::<String>().to_lowercase()
}

/// Approximates Obsidian link resolution over one immutable path set.
#[derive(Debug, Clone, Default)]
pub struct VaultLinkIndex {
    exact: HashSet<String>,
    by_key: HashMap<String, Vec<String>>,
    by_basename_key: HashMap<String, Vec<String>>,
    ordered: Vec<String>,
}

impl VaultLinkIndex {
    pub fn new(paths: impl IntoIterator<Item = String>) -> Self {
        let mut index = Self::default();
        for path in paths {
            if !index.exact.insert(path.clone()) {
                continue;
            }
            index
                .by_key
                .entry(fold_path_case(&path))
                .or_default()
                .push(path.clone());
            let base = fold_path_case(base_name(&path));
            index
                .by_basename_key
                .entry(base)
                .or_default()
                .push(path.clone());
            index.ordered.push(path);
        }
        index
    }

    pub fn contains(&self, path: &str) -> bool {
        self.exact.contains(path)
    }

    /// Every indexed path in sorted order.
    pub fn paths(&self) -> &[String] {
        &self.ordered
    }

    fn lookup(&self, path: &str) -> Option<String> {
        for candidate in [path.to_string(), format!("{path}.md")] {
            if self.exact.contains(&candidate) {
                return Some(candidate);
            }
        }
        for candidate in [path.to_string(), format!("{path}.md")] {
            if let Some(matches) = self.by_key.get(&fold_path_case(&candidate))
                && matches.len() == 1
            {
                return Some(matches[0].clone());
            }
        }
        None
    }

    fn suffix_match(&self, linkpath: &str, source_directory: &str) -> Option<String> {
        let options = [linkpath.to_string(), format!("{linkpath}.md")].map(|option| {
            let folded = fold_path_case(&option);
            (base_name(&folded).to_string(), folded)
        });
        let mut matches = BTreeSet::new();
        for (base, folded) in options {
            for path in self
                .by_basename_key
                .get(&base)
                .map(Vec::as_slice)
                .unwrap_or(&[])
            {
                let key = fold_path_case(path);
                if key == folded || key.ends_with(&format!("/{folded}")) {
                    matches.insert(path.clone());
                }
            }
        }
        matches.into_iter().min_by(|left, right| {
            let left_local = usize::from(dir_name(left) != source_directory);
            let right_local = usize::from(dir_name(right) != source_directory);
            left_local
                .cmp(&right_local)
                .then(segment_count(left).cmp(&segment_count(right)))
                .then(left.cmp(right))
        })
    }

    pub fn resolve(
        &self,
        linkpath: &str,
        source_path: &str,
        style: LinkStyle,
    ) -> Option<ResolvedLink> {
        if linkpath.is_empty() {
            return None;
        }
        let source_directory = dir_name(source_path);
        let source_directory = if source_directory == "." {
            ""
        } else {
            source_directory
        };
        let explicit_relative = linkpath.starts_with("./") || linkpath.starts_with("../");
        let relative = normalize_join(source_directory, linkpath);
        let relative_valid = !relative.starts_with("../") && relative != ".." && relative != ".";
        let absolute = linkpath.trim_start_matches('/');
        if explicit_relative || style == LinkStyle::Markdown {
            let found = if relative_valid {
                self.lookup(&relative)
            } else {
                None
            };
            if let Some(path) = found {
                return Some(ResolvedLink {
                    path,
                    form: LinkForm::Relative,
                });
            }
            if explicit_relative {
                return None;
            }
        }
        if let Some(path) = self.lookup(absolute) {
            return Some(ResolvedLink {
                path,
                form: LinkForm::Absolute,
            });
        }
        self.suffix_match(absolute, source_directory)
            .map(|path| ResolvedLink {
                path,
                form: LinkForm::Suffix,
            })
    }
}

/// The part of a wikilink's inner text that names a file: the display alias
/// (`|alias`, or `\|alias` inside a table) and the heading or block reference
/// (`#Heading`, `#^block`) are dropped, as Obsidian does before resolving.
pub fn wikilink_path(inner: &str) -> &str {
    let left = match inner.find('|') {
        Some(pipe) => inner[..pipe].strip_suffix('\\').unwrap_or(&inner[..pipe]),
        None => inner,
    };
    let path = match left.find('#') {
        Some(hash) => &left[..hash],
        None => left,
    };
    path.trim()
}

/// Case-folded file name of a vault path. A wikilink can only resolve to a note
/// whose `basename_key` equals the link's [`wikilink_basename_key`] or that key
/// plus `.md`, so this key selects every note a resolution needs to see.
pub fn basename_key(path: &str) -> String {
    fold_path_case(base_name(path))
}

/// `basename_key` of the path [`VaultLinkIndex::resolve`] looks up for a
/// wikilink written in `source_path`: the joined path for an explicit `./` or
/// `../` link, the vault path otherwise.
pub fn wikilink_basename_key(linkpath: &str, source_path: &str) -> String {
    if linkpath.starts_with("./") || linkpath.starts_with("../") {
        let source_directory = match dir_name(source_path) {
            "." => "",
            directory => directory,
        };
        basename_key(&normalize_join(source_directory, linkpath))
    } else {
        basename_key(linkpath.trim_start_matches('/'))
    }
}

/// `basename_key`s of the notes a wikilink with `link_key` may resolve to.
pub fn note_keys_for_wikilink_key(link_key: &str) -> [String; 2] {
    [link_key.to_string(), format!("{link_key}.md")]
}

/// Wikilink keys that may resolve to the note at `path`: its file name with
/// and without the `.md` Obsidian lets a link omit.
pub fn wikilink_keys_for_note(path: &str) -> Vec<String> {
    let key = basename_key(path);
    let mut keys = vec![key.clone()];
    if let Some(stem) = key.strip_suffix(".md") {
        keys.push(stem.to_string());
    }
    keys
}

/// One link rewriting pass: `renamed` maps old paths to their new path, and
/// both indices answer what a link text means before and after the batch.
#[derive(Clone, Copy)]
pub struct LinkRewriteContext<'a> {
    pub source_old: &'a str,
    pub source_new: &'a str,
    pub old_index: &'a VaultLinkIndex,
    pub new_index: &'a VaultLinkIndex,
    pub renamed: &'a RenameMap,
}

impl LinkRewriteContext<'_> {
    fn map(&self, path: &str) -> String {
        self.renamed
            .get(path)
            .cloned()
            .unwrap_or_else(|| path.to_string())
    }
}

/// Rewrites wikilinks, embeds, and Markdown links and embeds outside code.
/// Returns `None` when nothing changes.
pub fn rewrite_markdown_links(
    text: &str,
    context: &LinkRewriteContext<'_>,
) -> Option<RewrittenText> {
    let excluded = code_ranges(text);
    let in_code = |index: usize| {
        excluded
            .iter()
            .any(|(from, to)| index >= *from && index < *to)
    };
    let mut edits: Vec<(usize, usize, String)> = Vec::new();

    for wikilink in wikilinks(text) {
        if in_code(wikilink.match_index) {
            continue;
        }
        let inner = &text[wikilink.inner_start..wikilink.inner_end];
        let pipe = inner.find('|');
        let separator_start = match pipe {
            Some(pipe) => {
                if pipe > 0 && inner.as_bytes()[pipe - 1] == b'\\' {
                    pipe - 1
                } else {
                    pipe
                }
            }
            None => 0,
        };
        let (left, rest) = match pipe {
            Some(_) => (&inner[..separator_start], &inner[separator_start..]),
            None => (inner, ""),
        };
        let hash = left.find('#');
        let (linkpath, subpath) = match hash {
            Some(hash) => (&left[..hash], &left[hash..]),
            None => (left, ""),
        };
        let Some(replacement) = rewrite_target(linkpath.trim(), LinkStyle::Wiki, context) else {
            continue;
        };
        edits.push((
            wikilink.inner_start,
            wikilink.inner_end,
            format!("{replacement}{subpath}{rest}"),
        ));
    }

    for link in markdown_links(text) {
        if in_code(link.match_index) {
            continue;
        }
        let raw = if link.angled {
            &text[link.destination_start + 1..link.destination_end - 1]
        } else {
            &text[link.destination_start..link.destination_end]
        };
        if raw.is_empty() || has_scheme(raw) || raw.starts_with('#') {
            continue;
        }
        let hash = raw.find('#');
        let (encoded_path, fragment) = match hash {
            Some(hash) => (&raw[..hash], &raw[hash..]),
            None => (raw, ""),
        };
        let linkpath = if link.angled {
            encoded_path.to_string()
        } else {
            match safe_decode(encoded_path) {
                Some(decoded) => decoded,
                None => continue,
            }
        };
        if linkpath.is_empty() {
            continue;
        }
        let Some(replacement) = rewrite_target(&linkpath, LinkStyle::Markdown, context) else {
            continue;
        };
        let value = if link.angled {
            format!("<{replacement}{fragment}>")
        } else {
            format!("{}{fragment}", encode_markdown_destination(&replacement))
        };
        edits.push((link.destination_start, link.destination_end, value));
    }

    if edits.is_empty() {
        return None;
    }
    edits.sort_by_key(|(start, _, _)| *start);
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    let mut count = 0;
    for (start, end, value) in edits {
        if start < cursor {
            continue;
        }
        output.push_str(&text[cursor..start]);
        output.push_str(&value);
        cursor = end;
        count += 1;
    }
    output.push_str(&text[cursor..]);
    if output == text || count == 0 {
        return None;
    }
    Some(RewrittenText {
        text: output,
        count,
    })
}

static CANVAS_FILE_REFERENCE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#""file"\s*:\s*("(?:[^"\\\n]|\\.)*")"#).expect("canvas file reference regex")
});

/// Rewrites Canvas `"file"` references byte-preservingly: only the string
/// literal is replaced, so no other byte of the document is re-serialized.
pub fn rewrite_canvas_links(
    text: &str,
    renamed: &BTreeMap<String, String>,
) -> Option<RewrittenText> {
    let mut count = 0;
    let mut output = String::with_capacity(text.len());
    let mut cursor = 0;
    for capture in CANVAS_FILE_REFERENCE.captures_iter(text) {
        let literal = capture.get(1).expect("file literal");
        let Ok(value) = serde_json::from_str::<String>(literal.as_str()) else {
            continue;
        };
        let Some(target) = renamed.get(&value) else {
            continue;
        };
        if target == &value {
            continue;
        }
        output.push_str(&text[cursor..literal.start()]);
        output.push_str(&serde_json::to_string(target).expect("json string"));
        cursor = literal.end();
        count += 1;
    }
    if count == 0 {
        return None;
    }
    output.push_str(&text[cursor..]);
    Some(RewrittenText {
        text: output,
        count,
    })
}

fn rewrite_target(
    linkpath: &str,
    style: LinkStyle,
    context: &LinkRewriteContext<'_>,
) -> Option<String> {
    let resolved = context
        .old_index
        .resolve(linkpath, context.source_old, style)?;
    let intended = context.map(&resolved.path);
    let current = context
        .new_index
        .resolve(linkpath, context.source_new, style)
        .map(|current| current.path);
    if current.as_deref() == Some(intended.as_str()) {
        return None;
    }
    let link_base = base_name(linkpath);
    let keep_extension = has_extension(link_base)
        && linkpath
            .to_lowercase()
            .ends_with(&ext_name(&resolved.path).to_lowercase());
    let leading_slash = if linkpath.starts_with('/') { "/" } else { "" };
    let source_directory = dir_name(context.source_new);
    let source_directory = if source_directory == "." {
        ""
    } else {
        source_directory
    };
    let mut candidates: Vec<String> = Vec::new();
    match resolved.form {
        LinkForm::Relative => {
            let relative = relative_link(source_directory, &intended);
            let relative = if linkpath.starts_with("./") && !relative.starts_with('.') {
                format!("./{relative}")
            } else {
                relative
            };
            candidates.push(strip_markdown_extension(&relative, keep_extension));
        }
        LinkForm::Suffix => {
            let segments = segments(&intended);
            for count in 1..=segments.len() {
                let suffix = segments[segments.len() - count..].join("/");
                candidates.push(strip_markdown_extension(&suffix, keep_extension));
            }
        }
        LinkForm::Absolute => {}
    }
    candidates.push(format!(
        "{leading_slash}{}",
        strip_markdown_extension(&intended, keep_extension)
    ));
    for candidate in candidates {
        let resolved_candidate = context
            .new_index
            .resolve(&candidate, context.source_new, style)
            .map(|found| found.path);
        if resolved_candidate.as_deref() == Some(intended.as_str()) {
            return Some(candidate);
        }
    }
    Some(format!("{leading_slash}{intended}"))
}

#[derive(Debug)]
struct Wikisource {
    match_index: usize,
    inner_start: usize,
    inner_end: usize,
}

fn wikilinks(text: &str) -> Vec<Wikisource> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut cursor = 0;
    while let Some(offset) = text[cursor..].find("[[") {
        let start = cursor + offset;
        let mut end = start + 2;
        let mut matched = false;
        while end < bytes.len() {
            match bytes[end] {
                b']' => {
                    if bytes.get(end + 1) == Some(&b']') {
                        matched = true;
                    }
                    break;
                }
                b'[' | b'\n' => break,
                _ => end += 1,
            }
        }
        if matched {
            let bang = usize::from(start > 0 && bytes[start - 1] == b'!');
            found.push(Wikisource {
                match_index: start - bang,
                inner_start: start + 2,
                inner_end: end,
            });
            cursor = end + 2;
        } else {
            cursor = start + 1;
        }
    }
    found
}

#[derive(Debug)]
struct MarkdownLink {
    match_index: usize,
    destination_start: usize,
    destination_end: usize,
    angled: bool,
}

fn markdown_links(text: &str) -> Vec<MarkdownLink> {
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut cursor = 0;
    while cursor < bytes.len() {
        if bytes[cursor] != b'[' {
            cursor += 1;
            continue;
        }
        let Some((label_end, after_label)) = scan_label(text, cursor) else {
            cursor += 1;
            continue;
        };
        let _ = label_end;
        if bytes.get(after_label) != Some(&b'(') {
            cursor += 1;
            continue;
        }
        let Some((destination_start, destination_end, angled, next)) =
            scan_destination(text, after_label + 1)
        else {
            cursor += 1;
            continue;
        };
        let bang = usize::from(cursor > 0 && bytes[cursor - 1] == b'!');
        found.push(MarkdownLink {
            match_index: cursor - bang,
            destination_start,
            destination_end,
            angled,
        });
        cursor = next;
    }
    found
}

/// Scans a Markdown link label starting at `[` and returns the index of the
/// closing `]` and the index just after it.
fn scan_label(text: &str, start: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut index = start + 1;
    while index < bytes.len() {
        match bytes[index] {
            b']' => return Some((index, index + 1)),
            b'[' => {
                let mut inner = index + 1;
                loop {
                    match bytes.get(inner) {
                        Some(b']') => break,
                        Some(b'[') | Some(b'\n') | None => return None,
                        _ => inner += 1,
                    }
                }
                index = inner + 1;
            }
            b'\n' => return None,
            _ => index += 1,
        }
    }
    None
}

/// Scans a link destination after `(` and returns its span, whether it was
/// angle-bracketed, and the index just past the closing `)`.
fn scan_destination(text: &str, start: usize) -> Option<(usize, usize, bool, usize)> {
    let bytes = text.as_bytes();
    let mut index = start;
    while matches!(bytes.get(index), Some(b' ') | Some(b'\t')) {
        index += 1;
    }
    if bytes.get(index) == Some(&b'<') {
        let mut end = index + 1;
        loop {
            match bytes.get(end) {
                Some(b'>') => break,
                Some(b'<') | Some(b'\n') | None => return None,
                _ => end += 1,
            }
        }
        let after = end + 1;
        let next = scan_title_and_close(text, after)?;
        return Some((index, after, true, next));
    }
    let destination_start = index;
    while let Some(byte) = bytes.get(index) {
        if byte.is_ascii_whitespace() || matches!(byte, b'(' | b')' | b'<' | b'>') {
            break;
        }
        index += 1;
    }
    if index == destination_start {
        return None;
    }
    loop {
        if bytes.get(index) != Some(&b'(') {
            break;
        }
        let mut inner = index + 1;
        loop {
            match bytes.get(inner) {
                Some(b')') => break,
                Some(byte) if byte.is_ascii_whitespace() || matches!(byte, b'(' | b'<' | b'>') => {
                    return None;
                }
                None => return None,
                _ => inner += 1,
            }
        }
        index = inner + 1;
        while let Some(byte) = bytes.get(index) {
            if byte.is_ascii_whitespace() || matches!(byte, b'(' | b')' | b'<' | b'>') {
                break;
            }
            index += 1;
        }
    }
    let destination_end = index;
    let next = scan_title_and_close(text, index)?;
    Some((destination_start, destination_end, false, next))
}

/// Accepts the optional title and the closing `)` of a Markdown link.
fn scan_title_and_close(text: &str, start: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut index = start;
    let mut saw_whitespace = false;
    while matches!(bytes.get(index), Some(b' ') | Some(b'\t')) {
        saw_whitespace = true;
        index += 1;
    }
    if saw_whitespace {
        if let Some(b'"') | Some(b'\'') | Some(b'(') = bytes.get(index) {
            let closer = match bytes[index] {
                b'(' => b')',
                other => other,
            };
            index += 1;
            loop {
                match bytes.get(index) {
                    Some(byte) if *byte == closer => {
                        index += 1;
                        break;
                    }
                    Some(b'\n') | None => return None,
                    _ => index += 1,
                }
            }
            while matches!(bytes.get(index), Some(b' ') | Some(b'\t')) {
                index += 1;
            }
        }
    }
    if bytes.get(index) == Some(&b')') {
        Some(index + 1)
    } else {
        None
    }
}

/// Byte ranges covered by fenced code blocks and inline code spans.
fn code_ranges(text: &str) -> Vec<(usize, usize)> {
    let mut ranges = Vec::new();
    let mut open: Option<(usize, u8, usize)> = None;
    let mut line_start = 0;
    for line in text.split_inclusive('\n') {
        let content = line.strip_suffix('\n').unwrap_or(line);
        if let Some((marker_start, marker_byte, marker_length)) = fence_marker(content) {
            if let Some((start, open_byte, open_length)) = open {
                if marker_byte == open_byte
                    && marker_length >= open_length
                    && content.trim() == content[marker_start..].trim_end_matches(' ')
                    && content[marker_start..]
                        .chars()
                        .all(|c| c == open_byte as char)
                {
                    ranges.push((start, line_start + line.len()));
                    open = None;
                }
            } else {
                open = Some((line_start, marker_byte, marker_length));
            }
        }
        line_start += line.len();
    }
    if let Some((start, _, _)) = open {
        ranges.push((start, text.len()));
    }

    for (start, end) in inline_code_ranges(text) {
        if !ranges
            .iter()
            .any(|(from, to)| start >= *from && start < *to)
        {
            ranges.push((start, end));
        }
    }
    ranges
}

/// Recognizes a fence line and returns its marker position, byte and length.
fn fence_marker(line: &str) -> Option<(usize, u8, usize)> {
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < 3 && bytes.get(index) == Some(&b' ') {
        index += 1;
    }
    let byte = *bytes.get(index)?;
    if byte != b'`' && byte != b'~' {
        return None;
    }
    let start = index;
    while bytes.get(index) == Some(&byte) {
        index += 1;
    }
    let length = index - start;
    (length >= 3).then_some((start, byte, length))
}

/// Inline code spans: a maximal backtick run closed by an equally long run,
/// with no blank line between them.
fn inline_code_ranges(text: &str) -> Vec<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut ranges = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'`' {
            index += 1;
            continue;
        }
        let start = index;
        while bytes.get(index) == Some(&b'`') {
            index += 1;
        }
        let run = index - start;
        let mut search = index;
        let mut closed = None;
        while search < bytes.len() {
            if bytes[search] == b'\n' && is_blank_line_after(bytes, search) {
                break;
            }
            if bytes[search] != b'`' {
                search += 1;
                continue;
            }
            let closer_start = search;
            while bytes.get(search) == Some(&b'`') {
                search += 1;
            }
            if search - closer_start == run {
                closed = Some(search);
                break;
            }
        }
        match closed {
            Some(end) => {
                ranges.push((start, end));
                index = end;
            }
            None => {}
        }
    }
    ranges
}

fn is_blank_line_after(bytes: &[u8], newline: usize) -> bool {
    let mut index = newline + 1;
    while matches!(bytes.get(index), Some(b' ') | Some(b'\t')) {
        index += 1;
    }
    bytes.get(index) == Some(&b'\n')
}

fn strip_markdown_extension(path: &str, keep_extension: bool) -> String {
    if !keep_extension {
        if let Some(stem) = path.strip_suffix(".md") {
            return stem.to_string();
        }
    }
    path.to_string()
}

fn relative_link(from_directory: &str, target: &str) -> String {
    let relative = relative_path(from_directory, target);
    if relative.is_empty() {
        base_name(target).to_string()
    } else {
        relative
    }
}

fn has_scheme(raw: &str) -> bool {
    let mut chars = raw.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    let mut saw_colon = false;
    for character in chars {
        if character == ':' {
            saw_colon = true;
            break;
        }
        if !(character.is_ascii_alphanumeric() || matches!(character, '+' | '.' | '-')) {
            return false;
        }
    }
    saw_colon
}

fn safe_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut output: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = value.get(index + 1..index + 3)?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            output.push(byte);
            index += 3;
        } else {
            output.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(output).ok()
}

/// Percent-encoded Markdown destination form of a vault path.
pub fn encode_markdown_destination(path: &str) -> String {
    let mut encoded = String::with_capacity(path.len());
    for byte in path.as_bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_'
                    | b'.'
                    | b'!'
                    | b'~'
                    | b'*'
                    | b'\''
                    | b';'
                    | b'/'
                    | b':'
                    | b'@'
                    | b'&'
                    | b'='
                    | b'+'
                    | b'$'
                    | b','
            );
        if keep {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

/// `posix.dirname`.
fn dir_name(path: &str) -> &str {
    match path.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(index) => &path[..index],
    }
}

/// `posix.basename`.
fn base_name(path: &str) -> &str {
    match path.rfind('/') {
        None => path,
        Some(index) => &path[index + 1..],
    }
}

/// `posix.extname`.
fn ext_name(path: &str) -> String {
    let base = base_name(path);
    match base.rfind('.') {
        Some(0) | None => String::new(),
        Some(index) => base[index..].to_string(),
    }
}

/// Whether a basename has an extension (`\.[^/.]+$`).
fn has_extension(base: &str) -> bool {
    match base.rfind('.') {
        Some(0) | None => false,
        Some(index) => index + 1 < base.len(),
    }
}

fn segments(path: &str) -> Vec<&str> {
    path.split('/')
        .filter(|segment| !segment.is_empty())
        .collect()
}

fn segment_count(path: &str) -> usize {
    segments(path).len()
}

/// `posix.join(directory, path)` followed by `posix.normalize`.
fn normalize_join(directory: &str, path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let joined = if path.starts_with('/') {
        path.to_string()
    } else if directory.is_empty() {
        path.to_string()
    } else {
        format!("{directory}/{path}")
    };
    let absolute = joined.starts_with('/');
    for segment in joined.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                if matches!(parts.last(), Some(last) if *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let body = parts.join("/");
    if absolute {
        format!("/{body}")
    } else if body.is_empty() {
        ".".to_string()
    } else {
        body
    }
}

/// `posix.relative(from, to)` for vault-relative paths.
fn relative_path(from_directory: &str, target: &str) -> String {
    let from = segments(from_directory);
    let to = segments(target);
    let common = from
        .iter()
        .zip(to.iter())
        .take_while(|(left, right)| left == right)
        .count();
    let mut parts: Vec<&str> = Vec::new();
    for _ in common..from.len() {
        parts.push("..");
    }
    for segment in &to[common..] {
        parts.push(segment);
    }
    parts.join("/")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context<'a>(
        files: &[&str],
        renames: &'a RenameMap,
        source_old: &'a str,
        source_new: &'a str,
        old_index: &'a VaultLinkIndex,
        new_index: &'a VaultLinkIndex,
    ) -> LinkRewriteContext<'a> {
        let _ = files;
        LinkRewriteContext {
            source_old,
            source_new,
            old_index,
            new_index,
            renamed: renames,
        }
    }

    fn rename(from: &str, to: &str) -> RenameMap {
        RenameMap::from([(from.to_string(), to.to_string())])
    }

    #[test]
    fn rewriting_preserves_aliases_headings_and_code() {
        let files = ["Q: what?.md", "img?1.png", "index.md"];
        let renamed = RenameMap::from([
            ("Q: what?.md".to_string(), "Q - what.md".to_string()),
            ("img?1.png".to_string(), "img1.png".to_string()),
        ]);
        let old_index = VaultLinkIndex::new(files.iter().map(|path| path.to_string()));
        let new_index = VaultLinkIndex::new(files.iter().map(|path| {
            renamed
                .get(*path)
                .cloned()
                .unwrap_or_else(|| path.to_string())
        }));
        let context = context(
            files.as_slice(),
            &renamed,
            "index.md",
            "index.md",
            &old_index,
            &new_index,
        );
        let text = [
            "See [[Q: what?]] and [[Q: what?#Heading|alias]] and ![[img?1.png]].",
            "`[[Q: what?]]` stays",
            "```",
            "[[Q: what?]]",
            "```",
            "| table [[Q: what?\\|alias]] |",
        ]
        .join("\n");
        let result = rewrite_markdown_links(&text, &context).expect("rewritten");
        assert_eq!(
            result.text,
            [
                "See [[Q - what]] and [[Q - what#Heading|alias]] and ![[img1.png]].",
                "`[[Q: what?]]` stays",
                "```",
                "[[Q: what?]]",
                "```",
                "| table [[Q - what\\|alias]] |",
            ]
            .join("\n")
        );
        assert_eq!(result.count, 4);
    }

    #[test]
    fn rewriting_keeps_markdown_destination_forms() {
        let files = ["dir/Q: what?.md", "dir/index.md", "other.md"];
        let renamed = rename("dir/Q: what?.md", "dir/Q - what.md");
        let old_index = VaultLinkIndex::new(files.iter().map(|path| path.to_string()));
        let new_index = VaultLinkIndex::new(files.iter().map(|path| {
            renamed
                .get(*path)
                .cloned()
                .unwrap_or_else(|| path.to_string())
        }));
        let context = context(
            files.as_slice(),
            &renamed,
            "dir/index.md",
            "dir/index.md",
            &old_index,
            &new_index,
        );
        let text = [
            "[a](Q%3A%20what%3F.md)",
            "[b](</dir/Q: what?.md#Top>)",
            "[c](https://example.com/Q:what?)",
            "[d](../other.md)",
        ]
        .join("\n");
        assert_eq!(
            rewrite_markdown_links(&text, &context)
                .expect("rewritten")
                .text,
            [
                "[a](Q%20-%20what.md)",
                "[b](</dir/Q - what.md#Top>)",
                "[c](https://example.com/Q:what?)",
                "[d](../other.md)",
            ]
            .join("\n")
        );
    }

    #[test]
    fn rewriting_keeps_short_wikilinks_short() {
        let files = ["a/Note?.md", "b/Note.md", "index.md"];
        let renamed = rename("a/Note?.md", "a/Note.md");
        let old_index = VaultLinkIndex::new(files.iter().map(|path| path.to_string()));
        let new_index = VaultLinkIndex::new(files.iter().map(|path| {
            renamed
                .get(*path)
                .cloned()
                .unwrap_or_else(|| path.to_string())
        }));
        let context = context(
            files.as_slice(),
            &renamed,
            "index.md",
            "index.md",
            &old_index,
            &new_index,
        );
        assert_eq!(
            rewrite_markdown_links("[[a/Note?]]", &context)
                .expect("rewritten")
                .text,
            "[[a/Note]]"
        );
    }

    #[test]
    fn rewriting_returns_none_when_no_link_changes() {
        let files = ["a.md", "index.md"];
        let renamed = RenameMap::new();
        let old_index = VaultLinkIndex::new(files.iter().map(|path| path.to_string()));
        let new_index = old_index.clone();
        let context = context(
            files.as_slice(),
            &renamed,
            "index.md",
            "index.md",
            &old_index,
            &new_index,
        );
        assert!(rewrite_markdown_links("[[a]] and [x](a.md)", &context).is_none());
    }

    #[test]
    fn canvas_rewriting_replaces_only_the_string_literal() {
        let text = "{\n  \"nodes\": [\n    { \"id\": \"1\", \"type\": \"file\", \"file\": \"Q: what?.md\" },\n    { \"id\": \"2\", \"file\": \"keep.md\" }\n  ]\n}\n";
        let renamed = rename("Q: what?.md", "Q - what.md");
        let result = rewrite_canvas_links(text, &renamed).expect("rewritten");
        assert_eq!(
            result.text,
            text.replace("\"Q: what?.md\"", "\"Q - what.md\"")
        );
        assert_eq!(result.count, 1);
    }

    #[test]
    fn path_helpers_match_posix_semantics() {
        assert_eq!(dir_name("a.md"), ".");
        assert_eq!(dir_name("a/b.md"), "a");
        assert_eq!(base_name("a/b.md"), "b.md");
        assert_eq!(ext_name("a/b.md"), ".md");
        assert_eq!(ext_name("a/.hidden"), "");
        assert_eq!(normalize_join("", "../x"), "../x");
        assert_eq!(normalize_join("a/b", "../c.md"), "a/c.md");
        assert_eq!(relative_path("a/b", "a/c/d.md"), "../c/d.md");
        assert_eq!(relative_path("", "a/b.md"), "a/b.md");
        assert_eq!(
            encode_markdown_destination("Q - what .md"),
            "Q%20-%20what%20.md"
        );
        assert_eq!(
            safe_decode("Q%3A%20what%3F.md").as_deref(),
            Some("Q: what?.md")
        );
        assert!(safe_decode("bad%zz").is_none());
    }

    #[test]
    fn fold_path_case_folds_and_normalizes() {
        assert_eq!(fold_path_case("Notes/Inbox.MD"), "notes/inbox.md");
    }

    #[test]
    fn wikilink_path_drops_alias_heading_and_block_reference() {
        assert_eq!(wikilink_path("Target note"), "Target note");
        assert_eq!(wikilink_path("Target note#Heading"), "Target note");
        assert_eq!(wikilink_path("Target note#^block1"), "Target note");
        assert_eq!(wikilink_path("Target note|Shown"), "Target note");
        assert_eq!(wikilink_path("Target note\\|Shown"), "Target note");
        assert_eq!(
            wikilink_path(" Folder/Target note.md#Heading|Shown "),
            "Folder/Target note.md"
        );
        assert_eq!(wikilink_path("#Heading in this note"), "");
    }

    #[test]
    fn basename_keys_select_every_note_a_wikilink_can_resolve_to() {
        let vault = [
            "Areas/Target note.md",
            "Archive/Old/Target note.md",
            "Areas/Plan.md",
            "Inbox/Daily.md",
            "Inbox/Local.md",
            "Local.md",
            "Top.md",
            "Areas/Sub/Leaf.md",
            "Areas/Über.md",
        ];
        let source = "Inbox/Daily.md";
        let whole = VaultLinkIndex::new(vault.iter().map(|path| path.to_string()));
        let resolve_by_key = |link: &str| {
            let keys = note_keys_for_wikilink_key(&wikilink_basename_key(link, source));
            VaultLinkIndex::new(
                vault
                    .iter()
                    .filter(|path| keys.contains(&basename_key(path)))
                    .map(|path| path.to_string()),
            )
            .resolve(link, source, LinkStyle::Wiki)
            .map(|resolved| resolved.path)
        };
        let expected = [
            ("Target note", Some("Areas/Target note.md")),
            ("target NOTE", Some("Areas/Target note.md")),
            ("Old/Target note", Some("Archive/Old/Target note.md")),
            ("Areas/Target note.md", Some("Areas/Target note.md")),
            ("Local", Some("Local.md")),
            ("./Local", Some("Inbox/Local.md")),
            ("../Areas/Plan", Some("Areas/Plan.md")),
            ("./Plan", None),
            ("/Top", Some("Top.md")),
            ("Sub/Leaf", Some("Areas/Sub/Leaf.md")),
            ("über", Some("Areas/Über.md")),
            ("Missing", None),
        ];
        for (link, target) in expected {
            let full = whole
                .resolve(link, source, LinkStyle::Wiki)
                .map(|resolved| resolved.path);
            assert_eq!(full.as_deref(), target, "{link}");
            assert_eq!(resolve_by_key(link), full, "{link}");
            if let Some(target) = target {
                assert!(
                    wikilink_keys_for_note(target).contains(&wikilink_basename_key(link, source)),
                    "{link}"
                );
            }
        }
    }
}
