//! `obsidian://obts` references and bare UIDs.
//!
//! Every bridge surface that takes a file id accepts three spellings of one
//! file: a vault-relative path (the original behaviour), a bare ULID, or an
//! `obsidian://obts?...` link carrying `uid=` or `path=` plus an optional
//! `lines=`/`nodes=` selection and an optional `vault=`. A `lines=` selection is
//! whole lines, an exact character range, or — with exactly one `nodes=` id — a
//! range inside that canvas node's text. Parsing is pure; the caller resolves the
//! parsed reference against the current policy.

use std::fmt;

use once_cell::sync::Lazy;
use regex::Regex;

/// ULID: 48-bit millisecond timestamp plus 80 random bits in Crockford base32,
/// uppercase. `I`, `L`, `O` and `U` are not part of the alphabet.
static UID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[0-9A-HJKMNP-TV-Z]{26}$").expect("valid uid regex"));

static LINE_RANGE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"^(\d{1,7})(?::(\d{1,7}))?(?:-(\d{1,7})(?::(\d{1,7}))?)?$")
        .expect("valid line range regex")
});

static NODE_ID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^[A-Za-z0-9_-]{1,128}$").expect("valid canvas node id regex"));

const REFERENCE_SCHEME: &str = "obsidian://";
const REFERENCE_HOST: &str = "obts";
/// Maximum number of canvas node ids a reference may select.
pub const MAX_REFERENCE_NODES: usize = 500;

/// A 1-based inclusive range in a text: whole lines, or, when the reference
/// carries columns, an exact character range inside those lines. Columns count
/// Unicode code points, 1-based and inclusive at both ends, and both endpoints
/// carry one or neither does. A range is clamped to the text it is applied to,
/// never rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineRange {
    pub start: usize,
    pub end: usize,
    pub start_column: Option<usize>,
    pub end_column: Option<usize>,
}

impl LineRange {
    /// Whole lines, `start` through `end` inclusive.
    pub const fn lines(start: usize, end: usize) -> Self {
        Self {
            start,
            end,
            start_column: None,
            end_column: None,
        }
    }

    /// The characters from `start`:`start_column` through `end`:`end_column`,
    /// both inclusive.
    pub const fn characters(
        start: usize,
        start_column: usize,
        end: usize,
        end_column: usize,
    ) -> Self {
        Self {
            start,
            end,
            start_column: Some(start_column),
            end_column: Some(end_column),
        }
    }

    /// The columns this range carries: present on both ends or neither.
    pub fn columns(self) -> Option<(usize, usize)> {
        match (self.start_column, self.end_column) {
            (Some(start_column), Some(end_column)) => Some((start_column, end_column)),
            _ => None,
        }
    }

    pub fn from_offsets(first: usize, second: usize) -> Self {
        let (start, end) = if first <= second {
            (first, second)
        } else {
            (second, first)
        };
        Self::lines(start.max(1), end.max(1).max(start.max(1)))
    }
}

/// What a reference names: a stable uid or a vault-relative path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReferenceTarget {
    Uid(String),
    Path(String),
}

/// A parsed `obsidian://obts` reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileReference {
    pub target: ReferenceTarget,
    pub lines: Option<LineRange>,
    pub nodes: Option<Vec<String>>,
    pub vault: Option<String>,
}

impl FileReference {
    /// Whether the reference selects part of the file instead of the whole
    /// file. A selection cannot be edited.
    pub fn has_selection(&self) -> bool {
        self.lines.is_some() || self.nodes.is_some()
    }
}

/// An input file id: either today's literal vault path or an `obsidian://obts`
/// reference.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedFileReference {
    Path(String),
    Reference(FileReference),
}

impl ParsedFileReference {
    pub fn reference(&self) -> Option<&FileReference> {
        match self {
            Self::Path(_) => None,
            Self::Reference(reference) => Some(reference),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReferenceError {
    InvalidScheme,
    InvalidHost,
    MissingTarget,
    ConflictingTargets,
    InvalidUid(String),
    InvalidLineRange(String),
    InvalidNodes(String),
    UnknownParameter(String),
    ConflictingSelection,
    DuplicateParameter(String),
    InvalidPercentEncoding,
}

impl fmt::Display for ReferenceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidScheme => write!(
                f,
                "reference must start with 'obsidian://' or be a bare 26-character uppercase uid"
            ),
            Self::InvalidHost => {
                write!(
                    f,
                    "reference host must be 'obts', as in obsidian://obts?..."
                )
            }
            Self::MissingTarget => write!(
                f,
                "reference must carry exactly one of uid=<ulid> or path=<vault-relative path>"
            ),
            Self::ConflictingTargets => {
                write!(f, "reference must not carry both uid= and path=")
            }
            Self::InvalidUid(value) => write!(
                f,
                "uid '{}' is not a 26-character uppercase Crockford base32 ULID",
                truncate(value)
            ),
            Self::InvalidLineRange(value) => write!(
                f,
                "lines '{}' must be a 1-based line number, an inclusive start-end line range such as 12-18, or an inclusive start:column-end:column character range such as 12:5-12:80",
                truncate(value)
            ),
            Self::InvalidNodes(value) => write!(
                f,
                "nodes '{}' must be up to {} comma-separated canvas node ids of 1-128 letters, digits, '-' or '_'",
                truncate(value),
                MAX_REFERENCE_NODES
            ),
            Self::UnknownParameter(name) => write!(
                f,
                "reference parameter '{}' is not supported; use uid, path, lines, nodes or vault",
                truncate(name)
            ),
            Self::ConflictingSelection => write!(
                f,
                "reference must not carry both lines= and nodes= unless it names exactly one canvas node, whose text the lines then address"
            ),
            Self::DuplicateParameter(name) => {
                write!(f, "reference parameter '{}' is repeated", truncate(name))
            }
            Self::InvalidPercentEncoding => {
                write!(f, "reference contains invalid percent-encoding")
            }
        }
    }
}

impl std::error::Error for ReferenceError {}

fn truncate(value: &str) -> String {
    value.chars().take(64).collect()
}

/// Whether `value` is a bare ULID.
pub fn is_uid(value: &str) -> bool {
    UID_RE.is_match(value)
}

/// Parses a file id as supplied by a caller.
///
/// Anything that is not an `obsidian://` link and not a bare ULID is the
/// vault-relative path it always was, byte for byte.
pub fn parse_file_reference(input: &str) -> Result<ParsedFileReference, ReferenceError> {
    let trimmed = input.trim();
    if trimmed
        .get(..REFERENCE_SCHEME.len())
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case(REFERENCE_SCHEME))
    {
        return parse_link(trimmed).map(ParsedFileReference::Reference);
    }
    if looks_like_bare_uid(trimmed) {
        if !is_uid(trimmed) {
            return Err(ReferenceError::InvalidUid(trimmed.to_string()));
        }
        return Ok(ParsedFileReference::Reference(FileReference {
            target: ReferenceTarget::Uid(trimmed.to_string()),
            lines: None,
            nodes: None,
            vault: None,
        }));
    }
    Ok(ParsedFileReference::Path(input.to_string()))
}

/// A 26-character run without a path separator or extension can only be meant
/// as a uid, so it is validated instead of being treated as a path.
fn looks_like_bare_uid(value: &str) -> bool {
    value.len() == 26
        && !value.contains('/')
        && !value.contains('.')
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
}

fn parse_link(input: &str) -> Result<FileReference, ReferenceError> {
    let rest = &input[REFERENCE_SCHEME.len()..];
    let (host, query) = match rest.split_once('?') {
        Some((host, query)) => (host, query),
        None => (rest, ""),
    };
    let host = host.trim_end_matches('/');
    if !host.eq_ignore_ascii_case(REFERENCE_HOST) {
        return Err(ReferenceError::InvalidHost);
    }

    let mut uid: Option<String> = None;
    let mut path: Option<String> = None;
    let mut lines: Option<LineRange> = None;
    let mut nodes: Option<Vec<String>> = None;
    let mut vault: Option<String> = None;

    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (raw_name, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
        let name = percent_decode(raw_name)?.to_ascii_lowercase();
        let value = percent_decode(raw_value)?;
        match name.as_str() {
            "uid" => {
                if uid.replace(value.clone()).is_some() {
                    return Err(ReferenceError::DuplicateParameter(name));
                }
            }
            "path" => {
                if path.replace(value.clone()).is_some() {
                    return Err(ReferenceError::DuplicateParameter(name));
                }
            }
            "lines" => {
                if lines.replace(parse_line_range(&value)?).is_some() {
                    return Err(ReferenceError::DuplicateParameter(name));
                }
            }
            "nodes" => {
                if nodes.replace(parse_nodes(&value)?).is_some() {
                    return Err(ReferenceError::DuplicateParameter(name));
                }
            }
            "vault" => {
                if vault.replace(value.clone()).is_some() {
                    return Err(ReferenceError::DuplicateParameter(name));
                }
            }
            _ => return Err(ReferenceError::UnknownParameter(name)),
        }
    }

    let target = match (uid, path) {
        (Some(uid), None) => {
            let uid = uid.trim().to_string();
            if !is_uid(&uid) {
                return Err(ReferenceError::InvalidUid(uid));
            }
            ReferenceTarget::Uid(uid)
        }
        (None, Some(path)) => {
            let path = path.trim().trim_start_matches('/').to_string();
            if path.is_empty() {
                return Err(ReferenceError::MissingTarget);
            }
            ReferenceTarget::Path(path)
        }
        (None, None) => return Err(ReferenceError::MissingTarget),
        (Some(_), Some(_)) => return Err(ReferenceError::ConflictingTargets),
    };

    if let (Some(_), Some(nodes)) = (&lines, &nodes)
        && nodes.len() != 1
    {
        return Err(ReferenceError::ConflictingSelection);
    }
    if let Some(vault) = &vault
        && vault.trim().is_empty()
    {
        return Err(ReferenceError::MissingTarget);
    }

    Ok(FileReference {
        target,
        lines,
        nodes,
        vault: vault.map(|value| value.trim().to_string()),
    })
}

/// Parses a `lines=` value: `12`, `12-18`, or the exact character range
/// `12:5-12:80`. Either both endpoints carry a column or neither does.
fn parse_line_range(value: &str) -> Result<LineRange, ReferenceError> {
    let trimmed = value.trim();
    let invalid = || ReferenceError::InvalidLineRange(trimmed.to_string());
    let captures = LINE_RANGE_RE.captures(trimmed).ok_or_else(invalid)?;
    let parse = |index: usize| -> Result<Option<usize>, ReferenceError> {
        match captures.get(index) {
            Some(capture) => capture
                .as_str()
                .parse::<usize>()
                .map(Some)
                .map_err(|_| invalid()),
            None => Ok(None),
        }
    };
    let start = parse(1)?.ok_or_else(invalid)?;
    let start_column = parse(2)?;
    let end = match parse(3)? {
        Some(end) => end,
        None => start,
    };
    let end_column = parse(4)?;
    match (start_column, end_column) {
        (Some(start_column), Some(end_column)) => {
            if start == 0
                || start_column == 0
                || end < start
                || (end == start && end_column < start_column)
            {
                return Err(invalid());
            }
            Ok(LineRange::characters(start, start_column, end, end_column))
        }
        (None, None) => {
            if start == 0 || end < start {
                return Err(invalid());
            }
            Ok(LineRange::lines(start, end))
        }
        // A range that carries a column on one end only has no meaning.
        _ => Err(invalid()),
    }
}

fn parse_nodes(value: &str) -> Result<Vec<String>, ReferenceError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ReferenceError::InvalidNodes(trimmed.to_string()));
    }
    let ids = trimmed
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect::<Vec<_>>();
    if ids.is_empty() || ids.len() > MAX_REFERENCE_NODES {
        return Err(ReferenceError::InvalidNodes(trimmed.to_string()));
    }
    let mut unique = Vec::with_capacity(ids.len());
    for id in ids {
        if !NODE_ID_RE.is_match(&id) {
            return Err(ReferenceError::InvalidNodes(id));
        }
        if !unique.contains(&id) {
            unique.push(id);
        }
    }
    Ok(unique)
}

fn percent_decode(value: &str) -> Result<String, ReferenceError> {
    urlencoding::decode(value)
        .map(|decoded| decoded.into_owned())
        .map_err(|_| ReferenceError::InvalidPercentEncoding)
}

/// Builds the canonical `obsidian://obts` link for a reference. `nodes` keeps
/// its commas readable; every other value is percent-encoded.
pub fn build_reference(reference: &FileReference) -> String {
    let mut link = format!("{REFERENCE_SCHEME}{REFERENCE_HOST}?");
    match &reference.target {
        ReferenceTarget::Uid(uid) => {
            link.push_str("uid=");
            link.push_str(&urlencoding::encode(uid));
        }
        ReferenceTarget::Path(path) => {
            link.push_str("path=");
            link.push_str(&urlencoding::encode(path));
        }
    }
    if let Some(lines) = reference.lines {
        link.push_str(&format!("&lines={}", LineRange::format(lines)));
    }
    if let Some(nodes) = &reference.nodes {
        let encoded = nodes
            .iter()
            .map(|id| urlencoding::encode(id).into_owned())
            .collect::<Vec<_>>()
            .join(",");
        link.push_str("&nodes=");
        link.push_str(&encoded);
    }
    if let Some(vault) = &reference.vault {
        link.push_str("&vault=");
        link.push_str(&urlencoding::encode(vault));
    }
    link
}

impl LineRange {
    pub fn format(self) -> String {
        match self.columns() {
            Some((start_column, end_column)) => {
                format!(
                    "{}:{}-{}:{}",
                    self.start, start_column, self.end, end_column
                )
            }
            None if self.start == self.end => self.start.to_string(),
            None => format!("{}-{}", self.start, self.end),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed_reference(input: &str) -> FileReference {
        parse_file_reference(input)
            .unwrap_or_else(|error| panic!("{input}: {error}"))
            .reference()
            .cloned()
            .unwrap_or_else(|| panic!("{input} is not a reference"))
    }

    #[test]
    fn plain_paths_keep_todays_behaviour_byte_for_byte() {
        for path in [
            "Notes/Inbox/Plan.md",
            " Notes/Inbox/Plan.md ",
            "11New/dashboard.base",
            "a/b.canvas",
            "no-extension",
            "../escape.md",
            "",
        ] {
            let parsed = parse_file_reference(path).expect("path");
            assert_eq!(
                parsed,
                ParsedFileReference::Path(path.to_string()),
                "{path}"
            );
        }
    }

    #[test]
    fn bare_uid_is_a_reference_and_a_26_character_path_is_not_silent() {
        let uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTA";
        assert_eq!(
            parsed_reference(uid),
            FileReference {
                target: ReferenceTarget::Uid(uid.to_string()),
                lines: None,
                nodes: None,
                vault: None,
            }
        );
        let error = parse_file_reference("01JF8Z3T9K4Q7X2V6MB1NC5RTU").unwrap_err();
        assert!(matches!(error, ReferenceError::InvalidUid(_)), "{error}");
    }

    #[test]
    fn uid_link_parses_uid_lines_and_vault() {
        let parsed = parsed_reference(
            "obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&lines=12-18&vault=Work%20Vault",
        );
        assert_eq!(
            parsed,
            FileReference {
                target: ReferenceTarget::Uid("01JF8Z3T9K4Q7X2V6MB1NC5RTA".to_string()),
                lines: Some(LineRange::lines(12, 18)),
                nodes: None,
                vault: Some("Work Vault".to_string()),
            }
        );
    }

    #[test]
    fn path_link_parses_percent_encoded_path_and_nodes() {
        let parsed = parsed_reference(
            "obsidian://obts?path=Areas%2FProject%2FPlan.md&nodes=n1,n2%2Cn3&vault=main",
        );
        assert_eq!(
            parsed,
            FileReference {
                target: ReferenceTarget::Path("Areas/Project/Plan.md".to_string()),
                lines: None,
                nodes: Some(vec!["n1".to_string(), "n2".to_string(), "n3".to_string()]),
                vault: Some("main".to_string()),
            }
        );
    }

    #[test]
    fn selection_ranges_require_a_forward_non_zero_range() {
        assert_eq!(
            parsed_reference("obsidian://obts?path=a.md&lines=7").lines,
            Some(LineRange::lines(7, 7))
        );
        assert_eq!(
            parsed_reference("obsidian://obts?path=a.md&lines=12-18").lines,
            Some(LineRange::lines(12, 18))
        );
        for value in [
            "0",
            "0-4",
            "9-4",
            "abc",
            "1-",
            "-2",
            // A column range needs its columns on both ends.
            "12:5-14",
            "12-14:2",
            "12:5",
            "12:0-12:4",
            "12:5-12:0",
            // A character range cannot end before it starts.
            "12:80-12:5",
            "14:2-12:5",
        ] {
            let error = parse_file_reference(&format!("obsidian://obts?path=a.md&lines={value}"))
                .unwrap_err();
            assert!(
                matches!(error, ReferenceError::InvalidLineRange(_)),
                "{value}: {error}"
            );
        }
    }

    #[test]
    fn a_character_range_is_one_line_or_several() {
        for (value, expected) in [
            ("12:5-12:80", LineRange::characters(12, 5, 12, 80)),
            ("12:5-12:5", LineRange::characters(12, 5, 12, 5)),
            ("12:5-14:2", LineRange::characters(12, 5, 14, 2)),
            ("1:1-1:1", LineRange::characters(1, 1, 1, 1)),
        ] {
            assert_eq!(
                parsed_reference(&format!("obsidian://obts?path=a.md&lines={value}")).lines,
                Some(expected),
                "{value}"
            );
        }
        // `:` is accepted raw and percent-encoded, like every other value.
        assert_eq!(
            parsed_reference("obsidian://obts?path=a.md&lines=12%3A5-12%3A80").lines,
            Some(LineRange::characters(12, 5, 12, 80))
        );
    }

    #[test]
    fn a_single_node_with_lines_addresses_that_nodes_text() {
        let parsed = parsed_reference("obsidian://obts?path=a.canvas&nodes=n1&lines=3:2-3:9");
        assert_eq!(parsed.nodes, Some(vec!["n1".to_string()]));
        assert_eq!(parsed.lines, Some(LineRange::characters(3, 2, 3, 9)));
        assert!(parsed.has_selection());

        // A repeated id names the same node, so the value still addresses one
        // node's text; two different ids never do.
        assert_eq!(
            parsed_reference("obsidian://obts?path=a.canvas&nodes=n1,n1&lines=3").lines,
            Some(LineRange::lines(3, 3))
        );
        for value in [
            "obsidian://obts?path=a.canvas&nodes=n1,n2&lines=3",
            "obsidian://obts?path=a.canvas&nodes=n1,n2&lines=3-4",
        ] {
            let error = parse_file_reference(value).unwrap_err();
            assert!(
                matches!(error, ReferenceError::ConflictingSelection),
                "{value}: {error}"
            );
        }
    }

    #[test]
    fn malformed_links_are_rejected_with_a_reason() {
        for (input, expected) in [
            (
                "obsidian://other?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA",
                "obsidian://obts",
            ),
            ("obsidian://obts", "exactly one of uid="),
            ("obsidian://obts?lines=1-2", "exactly one of uid="),
            (
                "obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&path=a.md",
                "must not carry both",
            ),
            (
                "obsidian://obts?uid=lowercaseuid0000000000000000",
                "Crockford base32 ULID",
            ),
            (
                "obsidian://obts?path=a.md&lines=1-2&nodes=n1,n2",
                "must not carry both lines=",
            ),
            ("obsidian://obts?path=a.md&unknown=1", "is not supported"),
            ("obsidian://obts?path=a.md&path=b.md", "is repeated"),
            (
                "obsidian://obts?path=a.md&nodes=bad%20id",
                "comma-separated canvas node ids",
            ),
        ] {
            let error = parse_file_reference(input).unwrap_err();
            assert!(error.to_string().contains(expected), "{input}: {error}");
        }
    }

    #[test]
    fn node_selection_is_bounded_and_deduplicated() {
        let ids = (0..MAX_REFERENCE_NODES)
            .map(|index| format!("n{index}"))
            .collect::<Vec<_>>();
        let parsed = parsed_reference(&format!(
            "obsidian://obts?path=a.canvas&nodes={}",
            ids.join(",")
        ));
        assert_eq!(
            parsed.nodes.as_ref().map(Vec::len),
            Some(MAX_REFERENCE_NODES)
        );

        let too_many = (0..=MAX_REFERENCE_NODES)
            .map(|index| format!("n{index}"))
            .collect::<Vec<_>>()
            .join(",");
        assert!(
            parse_file_reference(&format!("obsidian://obts?path=a.canvas&nodes={too_many}"))
                .is_err()
        );

        let parsed = parsed_reference("obsidian://obts?path=a.canvas&nodes=n1,n1,n2");
        assert_eq!(parsed.nodes, Some(vec!["n1".to_string(), "n2".to_string()]));
    }

    #[test]
    fn built_links_round_trip_through_the_parser() {
        let selected = FileReference {
            target: ReferenceTarget::Path("Areas/Project & Notes/Plan.md".to_string()),
            lines: Some(LineRange::lines(3, 9)),
            nodes: None,
            vault: Some("Work Vault".to_string()),
        };
        let link = build_reference(&selected);
        assert!(
            link.contains("path=Areas%2FProject%20%26%20Notes%2FPlan.md"),
            "{link}"
        );
        assert!(link.contains("lines=3-9"), "{link}");
        assert!(link.contains("vault=Work%20Vault"), "{link}");
        assert_eq!(parsed_reference(&link), selected);

        let nodes = FileReference {
            target: ReferenceTarget::Uid("01JF8Z3T9K4Q7X2V6MB1NC5RTA".to_string()),
            lines: None,
            nodes: Some(vec!["n1".to_string(), "n2".to_string()]),
            vault: None,
        };
        let link = build_reference(&nodes);
        assert!(link.contains("nodes=n1,n2"), "{link}");
        assert_eq!(parsed_reference(&link), nodes);

        let characters = FileReference {
            target: ReferenceTarget::Path("Areas/Board.canvas".to_string()),
            lines: Some(LineRange::characters(12, 5, 14, 2)),
            nodes: Some(vec!["n1".to_string()]),
            vault: None,
        };
        let link = build_reference(&characters);
        assert!(link.contains("lines=12:5-14:2"), "{link}");
        assert!(link.contains("nodes=n1"), "{link}");
        assert_eq!(parsed_reference(&link), characters);
    }

    #[test]
    fn a_selection_marks_the_reference_as_partial() {
        let whole = parsed_reference("obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA");
        assert!(!whole.has_selection());
        let partial = parsed_reference("obsidian://obts?uid=01JF8Z3T9K4Q7X2V6MB1NC5RTA&lines=2-4");
        assert!(partial.has_selection());
    }
}
