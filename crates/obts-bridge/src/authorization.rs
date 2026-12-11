use std::collections::BTreeMap;
use std::sync::Mutex;

use chrono::{DateTime, Duration, Utc};
use globset::{GlobBuilder, GlobMatcher};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const OWNER_METADATA_KEY: &str = "created_by";
pub const LEGACY_OWNER_METADATA_KEY: &str = "vault_bridge";
pub const OWNER_METADATA_FIELD: &str = "created_by";

pub type AuthorizationConfig = BTreeMap<String, AccessPolicy>;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(transparent)]
pub struct ContextName(String);

impl ContextName {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for ContextName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl From<&str> for ContextName {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

impl From<String> for ContextName {
    fn from(value: String) -> Self {
        Self::new(value)
    }
}

/// One rule list per right. No right implies another, and an absent list is
/// empty, which denies the operation.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AccessPolicy {
    pub read: Vec<AccessRule>,
    pub create: Vec<AccessRule>,
    pub edit: Vec<AccessRule>,
    pub r#move: Vec<AccessRule>,
    pub rename: Vec<AccessRule>,
    pub delete: Vec<AccessRule>,
    pub tag: Vec<AccessRule>,
    pub folders: FolderPolicy,
}

/// Folder-operation rules, one rule list per operation. `rename` and `move` are
/// also evaluated on the destination folder.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct FolderPolicy {
    pub create: Vec<AccessRule>,
    pub rename: Vec<AccessRule>,
    pub r#move: Vec<AccessRule>,
    pub delete: Vec<AccessRule>,
}

impl AccessPolicy {
    pub fn default_agent() -> Self {
        Self {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule {
                allow: Some(AccessMatcher::allow_all()),
                deny: None,
                add_tags: vec!["ai-created".to_string()],
                set_owner: true,
                preserve_tags: Vec::new(),
            }],
            edit: vec![
                AccessRule {
                    allow: Some(AccessMatcher {
                        tags_any: vec!["ai-editable".to_string()],
                        ..AccessMatcher::default()
                    }),
                    deny: None,
                    preserve_tags: vec!["ai-editable".to_string()],
                    ..AccessRule::default()
                },
                AccessRule {
                    allow: Some(AccessMatcher {
                        tags_all: vec!["ai-created".to_string()],
                        owner: Some(true),
                        ..AccessMatcher::default()
                    }),
                    deny: None,
                    preserve_tags: vec!["ai-created".to_string()],
                    ..AccessRule::default()
                },
            ],
            ..Self::default()
        }
    }

    /// Every right granted. Admin means full access, including the operations
    /// added after this constructor was written.
    pub fn admin() -> Self {
        Self {
            read: vec![AccessRule::allow(AccessMatcher::allow_all())],
            create: vec![AccessRule {
                allow: Some(AccessMatcher::allow_all()),
                deny: None,
                add_tags: vec!["ai-created".to_string()],
                set_owner: true,
                preserve_tags: Vec::new(),
            }],
            edit: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
            delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
            tag: vec![AccessRule {
                allow: Some(AccessMatcher {
                    // `**` crosses `/`, so nested tags such as `space/work` are
                    // covered: admin means every tag, not every top-level tag.
                    tag_patterns: vec!["**".to_string()],
                    ..AccessMatcher::default()
                }),
                ..AccessRule::default()
            }],
            folders: FolderPolicy {
                create: vec![AccessRule::allow(AccessMatcher::allow_all())],
                rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
                r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
                delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct AccessRule {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow: Option<AccessMatcher>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deny: Option<AccessMatcher>,
    pub add_tags: Vec<String>,
    pub set_owner: bool,
    pub preserve_tags: Vec<String>,
}

impl AccessRule {
    pub fn allow(matcher: AccessMatcher) -> Self {
        Self {
            allow: Some(matcher),
            ..Self::default()
        }
    }

    pub fn deny(matcher: AccessMatcher) -> Self {
        Self {
            deny: Some(matcher),
            ..Self::default()
        }
    }

    pub fn matcher(&self) -> Option<&AccessMatcher> {
        self.allow.as_ref().or(self.deny.as_ref())
    }

    pub fn is_allow(&self) -> bool {
        self.allow.is_some() && self.deny.is_none()
    }

    pub fn is_deny(&self) -> bool {
        self.deny.is_some() && self.allow.is_none()
    }

    pub fn has_mutations(&self) -> bool {
        !self.add_tags.is_empty() || self.set_owner || !self.preserve_tags.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub struct AccessMatcher {
    pub default: Option<bool>,
    pub path_prefix: Option<String>,
    pub path_prefixes: Vec<String>,
    pub tags_all: Vec<String>,
    pub tags_any: Vec<String>,
    pub tags_none: Vec<String>,
    pub created_after: Option<DateTime<Utc>>,
    pub created_before: Option<DateTime<Utc>>,
    pub updated_after: Option<DateTime<Utc>>,
    pub updated_before: Option<DateTime<Utc>>,
    pub created_within_seconds: Option<i64>,
    pub updated_within_seconds: Option<i64>,
    pub owner: Option<bool>,
    pub title_regex: Option<String>,
    /// Glob on the vault-relative path. `*` does not cross `/`; `**` does.
    pub path_glob: Option<String>,
    /// Lower bound on the number of `/`-separated path segments: a top-level
    /// folder is 1 and `A/B.md` is 2.
    pub min_depth: Option<usize>,
    pub max_depth: Option<usize>,
    /// Tag patterns a tag-only write may add or remove. Legal only on `tag`
    /// rules, and never sufficient to match a file or folder target.
    pub tag_patterns: Vec<String>,
    /// File extensions this rule applies to, lowercase and without the dot. A
    /// folder target has no extension, so a rule that names extensions never
    /// matches a folder operation.
    pub extensions: Vec<String>,
}

impl AccessMatcher {
    pub fn allow_all() -> Self {
        Self {
            default: Some(true),
            ..Self::default()
        }
    }

    pub fn matches(&self, note: &PolicyNote, principal: &str, now: DateTime<Utc>) -> bool {
        self.matches_target(PolicyTarget::File(note), principal, now)
    }

    /// Matches a rule against a file or a folder. A folder target only carries a
    /// path, so a rule that also requires note state never matches it.
    pub fn matches_target(
        &self,
        target: PolicyTarget<'_>,
        principal: &str,
        now: DateTime<Utc>,
    ) -> bool {
        // The extension condition narrows the rule before anything else: naming
        // extensions always keeps a rule to those files, so `default: true`
        // together with `extensions` means every path that carries one of them.
        if !self.matches_target_extension(target) {
            return false;
        }

        if self.default.unwrap_or(false) {
            return true;
        }

        if !self.tag_patterns.is_empty() {
            // Tag patterns authorize tag-only writes and are evaluated together
            // with the tag under test; alone they authorize no target.
            return false;
        }

        self.matches_path_target(target, principal, now)
    }

    /// Whether the rule's extension condition admits `target`. A folder target
    /// carries no extension, so a rule that names extensions never matches one.
    fn matches_target_extension(&self, target: PolicyTarget<'_>) -> bool {
        match target {
            PolicyTarget::File(note) => self.matches_extension(&note.path),
            PolicyTarget::Folder { .. } => self.extensions.is_empty(),
        }
    }

    /// Matches a tag-only write of `tag` on `note`: the note and path conditions
    /// plus the tag under test. An empty `tag_patterns` list applies to every
    /// tag, which is how a tag deny rule forbids all tag writes under a path;
    /// config validation forces tag allow rules to name their patterns.
    pub fn matches_tag(
        &self,
        note: &PolicyNote,
        tag: &str,
        principal: &str,
        now: DateTime<Utc>,
    ) -> bool {
        if !self.tag_patterns.is_empty() && !self.matches_tag_pattern(tag) {
            return false;
        }
        if self.default.unwrap_or(false) {
            return true;
        }
        self.matches_path_target(PolicyTarget::File(note), principal, now)
    }

    /// Whether the rule's note and path conditions match, ignoring the tag
    /// patterns. A tag rule protects `preserve_tags` for every tag write in its
    /// scope, not only for the tags it happens to grant.
    pub fn matches_note_scope(
        &self,
        note: &PolicyNote,
        principal: &str,
        now: DateTime<Utc>,
    ) -> bool {
        if self.default.unwrap_or(false) {
            return true;
        }
        self.matches_path_target(PolicyTarget::File(note), principal, now)
    }

    /// Case-insensitive glob match of one tag against `tag_patterns`.
    pub fn matches_tag_pattern(&self, tag: &str) -> bool {
        let tag = normalize_tag(tag).to_lowercase();
        self.tag_patterns
            .iter()
            .any(|pattern| glob_matches_lowercase(pattern, &tag))
    }

    fn matches_path_target(
        &self,
        target: PolicyTarget<'_>,
        principal: &str,
        now: DateTime<Utc>,
    ) -> bool {
        if !self.matches_path(target.path()) {
            return false;
        }

        let note = match target {
            PolicyTarget::File(note) => note,
            PolicyTarget::Folder { .. } => {
                return self.extensions.is_empty() && !self.requires_note_state();
            }
        };

        if !self.matches_extension(&note.path) {
            return false;
        }

        if !self.tags_all.is_empty()
            && !self.tags_all.iter().all(|tag| {
                note.tags
                    .iter()
                    .any(|candidate| tag_matches(candidate, tag))
            })
        {
            return false;
        }
        if !self.tags_any.is_empty()
            && !self.tags_any.iter().any(|tag| {
                note.tags
                    .iter()
                    .any(|candidate| tag_matches(candidate, tag))
            })
        {
            return false;
        }
        if self.tags_none.iter().any(|tag| {
            note.tags
                .iter()
                .any(|candidate| tag_matches(candidate, tag))
        }) {
            return false;
        }
        if let Some(created_after) = self.created_after
            && note
                .created_at
                .is_none_or(|created| created < created_after)
        {
            return false;
        }
        if let Some(created_before) = self.created_before
            && note
                .created_at
                .is_none_or(|created| created > created_before)
        {
            return false;
        }
        if let Some(updated_after) = self.updated_after
            && note.updated_at < updated_after
        {
            return false;
        }
        if let Some(updated_before) = self.updated_before
            && note.updated_at > updated_before
        {
            return false;
        }
        if let Some(seconds) = self.created_within_seconds {
            let Some(created_at) = note.created_at else {
                return false;
            };
            if now - created_at > Duration::seconds(seconds.max(0)) {
                return false;
            }
        }
        if let Some(seconds) = self.updated_within_seconds
            && now - note.updated_at > Duration::seconds(seconds.max(0))
        {
            return false;
        }
        if let Some(owner_required) = self.owner {
            let owned_by_principal = note.owner.as_deref() == Some(principal);
            if owned_by_principal != owner_required {
                return false;
            }
        }
        if let Some(pattern) = self.title_regex.as_deref() {
            let Ok(regex) = Regex::new(pattern) else {
                return false;
            };
            if !regex.is_match(&note.title) {
                return false;
            }
        }

        true
    }

    /// Path conditions shared by file and folder targets.
    fn matches_path(&self, path: &str) -> bool {
        if let Some(prefix) = self.path_prefix.as_deref()
            && !path_has_prefix(path, prefix)
        {
            return false;
        }
        if !self.path_prefixes.is_empty()
            && !self
                .path_prefixes
                .iter()
                .any(|prefix| path_has_prefix(path, prefix))
        {
            return false;
        }
        if let Some(pattern) = self.path_glob.as_deref()
            && !glob_matches(pattern, path)
        {
            return false;
        }
        let depth = path_depth(path);
        if let Some(min_depth) = self.min_depth
            && depth < min_depth
        {
            return false;
        }
        if let Some(max_depth) = self.max_depth
            && depth > max_depth
        {
            return false;
        }
        true
    }

    /// Whether this rule's extension condition selects a file path. A folder is
    /// never selected, because a folder target carries no extension.
    fn matches_extension(&self, path: &str) -> bool {
        self.extensions.is_empty()
            || self
                .extensions
                .iter()
                .any(|extension| path_has_extension(path, extension))
    }

    /// Conditions that can only be decided with note state, never with a path.
    fn requires_note_state(&self) -> bool {
        !self.tags_all.is_empty()
            || !self.tags_any.is_empty()
            || !self.tags_none.is_empty()
            || self.created_after.is_some()
            || self.created_before.is_some()
            || self.updated_after.is_some()
            || self.updated_before.is_some()
            || self.created_within_seconds.is_some()
            || self.updated_within_seconds.is_some()
            || self.owner.is_some()
            || self.title_regex.is_some()
    }
}

/// Whether `path` names a file whose extension is `extension`, case-insensitively.
/// A path without a dot in its last segment, such as a folder, has none.
fn path_has_extension(path: &str, extension: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((_, actual)) => actual.eq_ignore_ascii_case(extension),
        None => false,
    }
}

/// What a rule is evaluated against: a file with its policy metadata, or a
/// folder path.
#[derive(Debug, Clone, Copy)]
pub enum PolicyTarget<'a> {
    File(&'a PolicyNote),
    Folder { path: &'a str },
}

impl<'a> PolicyTarget<'a> {
    pub fn path(&self) -> &'a str {
        match self {
            Self::File(note) => &note.path,
            Self::Folder { path } => path,
        }
    }
}

impl<'a> From<&'a PolicyNote> for PolicyTarget<'a> {
    fn from(note: &'a PolicyNote) -> Self {
        Self::File(note)
    }
}

#[derive(Debug, Clone)]
pub struct AuthContext {
    pub context: ContextName,
    pub principal: String,
}

impl AuthContext {
    pub fn new(context: ContextName, principal: String) -> Self {
        Self { context, principal }
    }
}

#[derive(Debug, Clone)]
pub struct PolicyNote {
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub created_at: Option<DateTime<Utc>>,
    pub updated_at: DateTime<Utc>,
    pub owner: Option<String>,
}

pub fn owner_from_frontmatter(frontmatter: &Value) -> Option<&str> {
    owner_from_value(frontmatter.get(OWNER_METADATA_KEY)).or_else(|| {
        frontmatter
            .get(LEGACY_OWNER_METADATA_KEY)
            .and_then(Value::as_object)
            .and_then(|metadata| owner_from_value(metadata.get(OWNER_METADATA_FIELD)))
    })
}

pub fn set_owner_metadata(metadata: &mut Value, principal: &str) {
    let principal = principal.trim();
    if principal.is_empty() {
        return;
    }

    if !metadata.is_object() {
        *metadata = Value::Object(serde_json::Map::new());
    }
    let Some(map) = metadata.as_object_mut() else {
        return;
    };
    map.insert(
        OWNER_METADATA_KEY.to_string(),
        Value::String(principal.to_string()),
    );

    let remove_legacy_key = if let Some(legacy_value) = map.get_mut(LEGACY_OWNER_METADATA_KEY)
        && let Some(legacy_map) = legacy_value.as_object_mut()
    {
        legacy_map.remove(OWNER_METADATA_FIELD);
        legacy_map.is_empty()
    } else {
        false
    };
    if remove_legacy_key {
        map.remove(LEGACY_OWNER_METADATA_KEY);
    }
}

fn owner_from_value(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

pub fn add_unique_tag(tags: &mut Vec<String>, tag: &str) {
    let tag = normalize_tag(tag);
    if tag.is_empty() {
        return;
    }
    if !tags.iter().any(|candidate| tag_matches(candidate, &tag)) {
        tags.push(tag);
    }
}

pub fn normalize_tag(tag: &str) -> String {
    tag.trim().trim_start_matches('#').trim().to_string()
}

fn tag_matches(candidate: &str, expected: &str) -> bool {
    normalize_tag(candidate).eq_ignore_ascii_case(&normalize_tag(expected))
}

fn path_has_prefix(path: &str, prefix: &str) -> bool {
    let path = path.trim_start_matches('/');
    let prefix = prefix.trim().trim_start_matches('/');
    if prefix.is_empty() {
        return true;
    }
    if prefix.ends_with('/') {
        path.starts_with(prefix)
    } else {
        path == prefix || path.starts_with(&format!("{prefix}/"))
    }
}

/// Number of `/`-separated segments. A top-level folder is 1 and `A/B.md` is 2.
pub fn path_depth(path: &str) -> usize {
    path.split('/')
        .filter(|segment| !segment.is_empty())
        .count()
}

/// Compiled `path_glob` matchers, one per pattern. Rules are bounded by the
/// configuration, so the cache needs no eviction.
static GLOB_CACHE: Lazy<Mutex<BTreeMap<String, Option<GlobMatcher>>>> =
    Lazy::new(|| Mutex::new(BTreeMap::new()));

fn glob_matches(pattern: &str, path: &str) -> bool {
    let mut cache = match GLOB_CACHE.lock() {
        Ok(cache) => cache,
        Err(_) => return false,
    };
    let matcher = cache
        .entry(pattern.to_string())
        .or_insert_with(|| compile_glob(pattern));
    matcher
        .as_ref()
        .is_some_and(|matcher| matcher.is_match(path))
}

/// Tag matching ignores case, like every other tag comparison.
fn glob_matches_lowercase(pattern: &str, value: &str) -> bool {
    glob_matches(&pattern.to_lowercase(), value)
}

fn compile_glob(pattern: &str) -> Option<GlobMatcher> {
    let glob = GlobBuilder::new(pattern)
        .literal_separator(true)
        .build()
        .ok()?;
    Some(glob.compile_matcher())
}

#[cfg(test)]
mod tests {
    use chrono::{DateTime, Utc};
    use serde_json::json;

    use super::{
        AccessMatcher, AccessPolicy, PolicyNote, PolicyTarget, owner_from_frontmatter, path_depth,
        set_owner_metadata,
    };
    use super::{LEGACY_OWNER_METADATA_KEY, OWNER_METADATA_KEY};

    #[test]
    fn owner_from_frontmatter_reads_top_level_created_by() {
        let frontmatter = json!({
            "created_by": " mcp_token:example_agent "
        });

        assert_eq!(
            owner_from_frontmatter(&frontmatter),
            Some("mcp_token:example_agent")
        );
    }

    #[test]
    fn owner_from_frontmatter_reads_legacy_nested_created_by() {
        let frontmatter = json!({
            "vault_bridge": {
                "created_by": "mcp_token:example_agent"
            }
        });

        assert_eq!(
            owner_from_frontmatter(&frontmatter),
            Some("mcp_token:example_agent")
        );
    }

    #[test]
    fn owner_from_frontmatter_prefers_top_level_created_by() {
        let frontmatter = json!({
            "created_by": "mcp_token:current",
            "vault_bridge": {
                "created_by": "mcp_token:legacy"
            }
        });

        assert_eq!(
            owner_from_frontmatter(&frontmatter),
            Some("mcp_token:current")
        );
    }

    #[test]
    fn set_owner_metadata_writes_top_level_created_by() {
        let mut metadata = json!({});

        set_owner_metadata(&mut metadata, "mcp_token:example_agent");

        assert_eq!(
            metadata[OWNER_METADATA_KEY],
            json!("mcp_token:example_agent")
        );
        assert!(metadata.get(LEGACY_OWNER_METADATA_KEY).is_none());
    }

    #[test]
    fn set_owner_metadata_removes_empty_legacy_owner_metadata() {
        let mut metadata = json!({
            "vault_bridge": {
                "created_by": "mcp_token:legacy"
            }
        });

        set_owner_metadata(&mut metadata, "mcp_token:example_agent");

        assert_eq!(
            metadata[OWNER_METADATA_KEY],
            json!("mcp_token:example_agent")
        );
        assert!(metadata.get(LEGACY_OWNER_METADATA_KEY).is_none());
    }

    #[test]
    fn set_owner_metadata_preserves_other_legacy_metadata() {
        let mut metadata = json!({
            "vault_bridge": {
                "created_by": "mcp_token:legacy",
                "other": "value"
            }
        });

        set_owner_metadata(&mut metadata, "mcp_token:example_agent");

        assert_eq!(
            metadata[OWNER_METADATA_KEY],
            json!("mcp_token:example_agent")
        );
        assert_eq!(
            metadata[LEGACY_OWNER_METADATA_KEY],
            json!({"other": "value"})
        );
    }

    fn note(path: &str) -> PolicyNote {
        PolicyNote {
            path: path.to_string(),
            title: path.rsplit('/').next().unwrap_or(path).to_string(),
            tags: Vec::new(),
            created_at: None,
            updated_at: DateTime::UNIX_EPOCH,
            owner: None,
        }
    }

    fn folder(path: &str) -> PolicyTarget<'_> {
        PolicyTarget::Folder { path }
    }

    #[test]
    fn path_depth_counts_segments() {
        assert_eq!(path_depth("Projects"), 1);
        assert_eq!(path_depth("Projects/2026"), 2);
        assert_eq!(path_depth("Notes/Inbox/Note.md"), 3);
        assert_eq!(path_depth("/Projects/"), 1);
    }

    #[test]
    fn depth_bounds_reject_top_level_and_deep_paths() {
        let matcher = AccessMatcher {
            min_depth: Some(2),
            max_depth: Some(3),
            ..AccessMatcher::default()
        };

        assert!(!matcher.matches_target(folder("Projects"), "agent", Utc::now()));
        assert!(matcher.matches_target(folder("Projects/2026"), "agent", Utc::now()));
        assert!(!matcher.matches_target(folder("A/B/C/D"), "agent", Utc::now()));
    }

    #[test]
    fn the_vault_root_is_the_empty_folder_path_at_depth_zero() {
        let root = folder("");
        assert_eq!(path_depth(""), 0);
        assert!(AccessMatcher::allow_all().matches_target(root, "agent", Utc::now()));
        assert!(AccessMatcher::default().matches_target(root, "agent", Utc::now()));
        // `min_depth: 1` is how a context is kept off the root.
        let below_root = AccessMatcher {
            min_depth: Some(1),
            ..AccessMatcher::default()
        };
        assert!(!below_root.matches_target(root, "agent", Utc::now()));
        assert!(below_root.matches_target(folder("Areas"), "agent", Utc::now()));
        let in_areas = AccessMatcher {
            path_prefix: Some("Areas".to_string()),
            ..AccessMatcher::default()
        };
        assert!(!in_areas.matches_target(root, "agent", Utc::now()));
        // A glob that matches every path matches the root too, so a glob is no
        // way to exclude it; `min_depth` is.
        let any_path = AccessMatcher {
            path_glob: Some("**/*".to_string()),
            ..AccessMatcher::default()
        };
        assert!(any_path.matches_target(root, "agent", Utc::now()));
    }

    #[test]
    fn path_glob_does_not_cross_separators() {
        let nested_only = AccessMatcher {
            path_glob: Some("Areas/*".to_string()),
            ..AccessMatcher::default()
        };
        assert!(nested_only.matches_target(folder("Areas/Project"), "agent", Utc::now()));
        assert!(!nested_only.matches_target(folder("Areas/Project/Deep"), "agent", Utc::now()));

        let any_depth = AccessMatcher {
            path_glob: Some("**/Archive".to_string()),
            ..AccessMatcher::default()
        };
        assert!(any_depth.matches_target(folder("Archive"), "agent", Utc::now()));
        assert!(any_depth.matches_target(folder("Areas/Project/Archive"), "agent", Utc::now()));
        assert!(!any_depth.matches_target(folder("Areas/Archive/Old"), "agent", Utc::now()));
    }

    #[test]
    fn path_glob_matches_files() {
        let matcher = AccessMatcher {
            path_glob: Some("Notes/**/*.md".to_string()),
            ..AccessMatcher::default()
        };

        // `**` also covers zero segments.
        assert!(matcher.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(matcher.matches(&note("Notes/Inbox/Note.md"), "agent", Utc::now()));
        assert!(!matcher.matches(&note("Areas/Note.md"), "agent", Utc::now()));
        assert!(!matcher.matches(&note("Notes/Board.canvas"), "agent", Utc::now()));
    }

    #[test]
    fn extensions_select_files_and_never_folders() {
        let markdown_only = AccessMatcher {
            extensions: vec!["md".to_string()],
            ..AccessMatcher::default()
        };

        assert!(markdown_only.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(markdown_only.matches(&note("Notes/NOTE.MD"), "agent", Utc::now()));
        assert!(!markdown_only.matches(&note("Notes/main.js"), "agent", Utc::now()));
        assert!(!markdown_only.matches(&note("Notes/archive.md.bak"), "agent", Utc::now()));
        // A folder path has no extension, so an extension condition never
        // matches a folder target.
        assert!(!markdown_only.matches_target(folder("Notes"), "agent", Utc::now()));
        assert!(!markdown_only.matches_target(folder("Areas.md"), "agent", Utc::now()));
    }

    #[test]
    fn extensions_narrow_a_default_true_rule() {
        // `default: true` says "everything this rule is asked about"; naming
        // extensions still keeps it to those files, so the pair means every
        // path that carries one of the named extensions.
        let matcher = AccessMatcher {
            default: Some(true),
            extensions: vec!["md".to_string(), "canvas".to_string()],
            ..AccessMatcher::default()
        };

        assert!(matcher.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(matcher.matches(&note("Notes/Board.canvas"), "agent", Utc::now()));
        assert!(!matcher.matches(&note("Notes/main.js"), "agent", Utc::now()));
        assert!(!matcher.matches(
            &note(".obsidian/community-plugins.json"),
            "agent",
            Utc::now()
        ));
        assert!(!matcher.matches_target(folder("Notes"), "agent", Utc::now()));
    }

    #[test]
    fn invalid_glob_never_matches() {
        let matcher = AccessMatcher {
            path_glob: Some("Notes/[".to_string()),
            ..AccessMatcher::default()
        };

        assert!(!matcher.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(!matcher.matches_target(folder("Notes"), "agent", Utc::now()));
    }

    #[test]
    fn folder_targets_ignore_note_only_conditions() {
        let tagged = AccessMatcher {
            tags_any: vec!["private".to_string()],
            ..AccessMatcher::default()
        };
        assert!(!tagged.matches_target(folder("Notes"), "agent", Utc::now()));

        let owned = AccessMatcher {
            owner: Some(true),
            ..AccessMatcher::default()
        };
        assert!(!owned.matches_target(folder("Notes"), "agent", Utc::now()));

        let titled = AccessMatcher {
            title_regex: Some("^Notes$".to_string()),
            ..AccessMatcher::default()
        };
        assert!(!titled.matches_target(folder("Notes"), "agent", Utc::now()));
    }

    #[test]
    fn folder_targets_match_path_conditions() {
        let matcher = AccessMatcher {
            path_prefix: Some("Areas".to_string()),
            ..AccessMatcher::default()
        };

        assert!(matcher.matches_target(folder("Areas"), "agent", Utc::now()));
        assert!(matcher.matches_target(folder("Areas/Project"), "agent", Utc::now()));
        assert!(!matcher.matches_target(folder("Notes"), "agent", Utc::now()));
        assert!(!matcher.matches_target(folder("AreasArchive"), "agent", Utc::now()));
    }

    #[test]
    fn tag_patterns_match_the_tag_under_test() {
        let matcher = AccessMatcher {
            tag_patterns: vec!["space/*".to_string()],
            ..AccessMatcher::default()
        };
        let note = note("Notes/Note.md");

        assert!(matcher.matches_tag(&note, "space/work", "agent", Utc::now()));
        assert!(matcher.matches_tag(&note, "Space/Work", "agent", Utc::now()));
        assert!(!matcher.matches_tag(&note, "space", "agent", Utc::now()));
        assert!(!matcher.matches_tag(&note, "review/next", "agent", Utc::now()));
        assert!(matcher.matches_tag_pattern("space/work"));
        assert!(!matcher.matches_tag_pattern("space/work/archive"));
    }

    #[test]
    fn tag_matching_applies_note_conditions_too() {
        let matcher = AccessMatcher {
            path_prefix: Some("Areas".to_string()),
            tag_patterns: vec!["space/*".to_string()],
            ..AccessMatcher::default()
        };

        assert!(matcher.matches_tag(
            &note("Areas/Project/Note.md"),
            "space/work",
            "agent",
            Utc::now()
        ));
        assert!(!matcher.matches_tag(
            &note("Notes/Inbox/Note.md"),
            "space/work",
            "agent",
            Utc::now()
        ));
    }

    #[test]
    fn tag_rule_without_patterns_covers_every_tag() {
        let matcher = AccessMatcher {
            path_prefix: Some("Private".to_string()),
            ..AccessMatcher::default()
        };

        assert!(matcher.matches_tag(&note("Private/Note.md"), "space/work", "agent", Utc::now()));
        assert!(!matcher.matches_tag(&note("Notes/Note.md"), "space/work", "agent", Utc::now()));
    }

    #[test]
    fn tag_patterns_never_authorize_a_file_or_folder_target() {
        let matcher = AccessMatcher {
            tag_patterns: vec!["space/*".to_string()],
            ..AccessMatcher::default()
        };

        assert!(!matcher.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(!matcher.matches_target(folder("Notes"), "agent", Utc::now()));
    }

    #[test]
    fn default_allow_all_ignores_path_conditions() {
        let matcher = AccessMatcher {
            path_prefix: Some("Areas".to_string()),
            ..AccessMatcher::allow_all()
        };

        assert!(matcher.matches(&note("Notes/Note.md"), "agent", Utc::now()));
        assert!(matcher.matches_target(folder("Notes"), "agent", Utc::now()));
    }

    #[test]
    fn policy_without_new_rights_keeps_them_empty() {
        let policy: AccessPolicy = serde_yaml::from_str("read: []\n").expect("policy parses");

        assert!(policy.read.is_empty());
        assert!(policy.r#move.is_empty());
        assert!(policy.rename.is_empty());
        assert!(policy.delete.is_empty());
        assert!(policy.tag.is_empty());
        assert!(policy.folders.create.is_empty());
        assert!(policy.folders.rename.is_empty());
        assert!(policy.folders.r#move.is_empty());
        assert!(policy.folders.delete.is_empty());
    }

    #[test]
    fn folder_policy_and_match_conditions_parse_from_yaml() {
        let policy: AccessPolicy = serde_yaml::from_str(
            r#"
folders:
  create:
    - allow:
        min_depth: 2
    - deny:
        path_prefix: Private/
  delete:
    - allow:
        path_glob: "**/Archive"
        max_depth: 3
move:
  - allow:
      path_glob: "**/*"
tag:
  - allow:
      tag_patterns: ["space/*"]
"#,
        )
        .expect("policy parses");

        assert_eq!(policy.folders.create.len(), 2);
        assert!(policy.folders.create[0].is_allow());
        assert!(policy.folders.create[1].is_deny());
        assert_eq!(
            policy.folders.delete[0].matcher().unwrap().max_depth,
            Some(3)
        );
        assert_eq!(policy.folders.rename.len(), 0);
        assert_eq!(policy.r#move.len(), 1);
        assert_eq!(
            policy.tag[0].matcher().unwrap().tag_patterns,
            vec!["space/*".to_string()]
        );
    }
}
