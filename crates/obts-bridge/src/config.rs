use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use globset::GlobBuilder;

use crate::authorization::{
    AccessMatcher, AccessPolicy, AccessRule, add_unique_tag, normalize_tag,
};

/// Operation name of the tag-only right, the only rule list whose matchers may
/// carry `tag_patterns`.
const TAG_OPERATION: &str = "tag";

/// Rights whose targets are folders, or that a file extension cannot decide.
const PATH_ONLY_OPERATIONS: [&str; 6] = [
    "move",
    "tag",
    "folders:create",
    "folders:rename",
    "folders:move",
    "folders:delete",
];

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub struct AppConfig {
    pub server: ServerConfig,
    pub client: ClientConfig,
    pub couchdb: CouchDbConfig,
    pub database: DatabaseConfig,
    pub api_tokens: BTreeMap<String, ApiTokenConfig>,
    pub mcp_tokens: BTreeMap<String, McpTokenConfig>,
    pub contexts: BTreeMap<String, AccessPolicy>,
    pub indexer: IndexerConfig,
    pub embedding: EmbeddingConfig,
    pub context_assembly: ContextAssemblyConfig,
    pub new_note: NewNoteConfig,
    pub writes: WritesConfig,
    pub audit: AuditConfig,
    pub images: ImageConfig,
}

/// Bounded write admission for one Bridge call.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct WritesConfig {
    /// Maximum number of items one `apply_vault_changes` call may carry.
    pub max_batch_items: usize,
    /// Maximum size of an HTTP write request body. The JSON envelope and any
    /// base64 expansion count against it, so it is not a per-file limit.
    pub max_request_bytes: usize,
    /// Maximum size of one opaque file body: a file the Bridge stores without
    /// parsing it. Managed Markdown, Bases and canvas writes keep using
    /// `client.projection_max_file_text_bytes`.
    pub max_opaque_file_bytes: usize,
}

impl Default for WritesConfig {
    fn default() -> Self {
        Self {
            max_batch_items: 200,
            max_request_bytes: 16 * 1024 * 1024,
            max_opaque_file_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LoadedAppConfig {
    pub config: AppConfig,
    pub source_path: Option<PathBuf>,
}

impl AppConfig {
    pub fn load_from_env_or_default() -> Result<Self, ConfigError> {
        Ok(Self::load_with_source_from_env_or_default()?.config)
    }

    pub fn load_with_source_from_env_or_default() -> Result<LoadedAppConfig, ConfigError> {
        if let Ok(path) = env::var("CONFIG_PATH") {
            let source_path = PathBuf::from(path);
            return Ok(LoadedAppConfig {
                config: Self::load_from_path(&source_path)?,
                source_path: Some(source_path),
            });
        }

        let default_path = PathBuf::from("config.yaml");
        let default_path_exists = default_path.exists();
        let mut cfg = if default_path_exists {
            Self::load_from_path(&default_path)?
        } else {
            Self::default()
        };
        cfg.apply_legacy_env_overrides()?;
        cfg.validate()?;
        Ok(LoadedAppConfig {
            config: cfg,
            source_path: default_path_exists.then_some(default_path),
        })
    }

    pub fn load_from_path(path: impl AsRef<Path>) -> Result<Self, ConfigError> {
        let raw = fs::read_to_string(path.as_ref())?;
        let expanded = expand_env_placeholders(&raw)?;
        let mut cfg = serde_yaml::from_str::<Self>(&expanded)?;
        cfg.apply_legacy_env_overrides()?;
        cfg.validate()?;
        cfg.apply_new_note_tags();
        Ok(cfg)
    }

    /// Gives every context the `new_note.add_tags` tags, so a context or token
    /// added later cannot miss them: each `create` allow rule adds them, and
    /// each `edit` and `tag` allow rule protects them on a file that has them.
    fn apply_new_note_tags(&mut self) {
        for policy in self.contexts.values_mut() {
            for tag in &self.new_note.add_tags {
                for rule in policy.create.iter_mut().filter(|rule| rule.is_allow()) {
                    add_unique_tag(&mut rule.add_tags, tag);
                }
                for rule in policy.edit.iter_mut().chain(&mut policy.tag) {
                    if rule.is_allow() {
                        add_unique_tag(&mut rule.preserve_tags, tag);
                    }
                }
            }
        }
    }

    pub fn server_addr(&self) -> String {
        format!("{}:{}", self.server.host, self.server.port)
    }

    fn validate(&self) -> Result<(), ConfigError> {
        validate_context_tokens("API token", &self.api_tokens)?;
        validate_context_tokens("MCP token", &self.mcp_tokens)?;
        self.embedding.validate()?;
        self.client.validate()?;
        self.images.validate()?;
        if self.writes.max_batch_items == 0 {
            return Err(ConfigError::InvalidClient(
                "writes.max_batch_items must be at least 1".to_string(),
            ));
        }
        if self.writes.max_request_bytes == 0 {
            return Err(ConfigError::InvalidClient(
                "writes.max_request_bytes must be at least 1".to_string(),
            ));
        }
        if self.writes.max_opaque_file_bytes == 0 {
            return Err(ConfigError::InvalidClient(
                "writes.max_opaque_file_bytes must be at least 1".to_string(),
            ));
        }
        if self
            .new_note
            .add_tags
            .iter()
            .any(|tag| normalize_tag(tag).is_empty())
        {
            return Err(ConfigError::InvalidClient(
                "new_note.add_tags must not contain an empty tag".to_string(),
            ));
        }
        self.validate_contexts()?;
        Ok(())
    }

    fn validate_contexts(&self) -> Result<(), ConfigError> {
        if self.contexts.is_empty() {
            return Err(ConfigError::MissingContexts);
        }
        validate_token_context_references(&self.contexts, self.api_tokens.values())?;
        validate_token_context_references(&self.contexts, self.mcp_tokens.values())?;
        for (name, policy) in &self.contexts {
            validate_policy(name, policy)?;
        }
        Ok(())
    }

    fn apply_legacy_env_overrides(&mut self) -> Result<(), ConfigError> {
        if let Ok(host) = env::var("OBTS_BRIDGE_HOST")
            && !host.trim().is_empty()
        {
            self.server.host = host;
        }

        if let Ok(port) = env::var("OBTS_BRIDGE_PORT") {
            self.server.port = port
                .parse::<u16>()
                .map_err(|_| ConfigError::InvalidPort(port))?;
        }

        if let Ok(log_level) = env::var("RUST_LOG")
            && !log_level.trim().is_empty()
        {
            self.server.log_level = log_level;
        }

        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    pub log_level: String,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "0.0.0.0".to_string(),
            port: 8080,
            log_level: "info".to_string(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ClientConfig {
    pub vault_dir: String,
    pub headless_command: String,
    pub server_url: String,
    pub device_name: String,
    pub scan_interval_seconds: u64,
    pub projection_audit_interval_seconds: u64,
    pub projection_max_file_text_bytes: u64,
    pub projection_max_inflight_bodies: usize,
    pub projection_batch_rows: usize,
    pub projection_batch_bytes: u64,
    #[serde(rename = "projection_max_text_bytes", default)]
    pub legacy_projection_max_text_bytes: Option<u64>,
    pub request_inactivity_timeout_seconds: u64,
    #[serde(default)]
    pub headless_startup_timeout_seconds: Option<u64>,
    pub foreground_write_timeout_seconds: u64,
    pub restart_failure_window_seconds: u64,
    pub restart_max_failures: u32,
    pub restart_recovery_cooldown_seconds: u64,
    pub restart_base_backoff_seconds: u64,
    pub restart_max_backoff_seconds: u64,
    pub auto_start: bool,
}

impl Default for ClientConfig {
    fn default() -> Self {
        Self {
            vault_dir: "/var/lib/obts-bridge/vault".to_string(),
            headless_command: "node /app/obts/dist/src/headless.js".to_string(),
            server_url: String::new(),
            device_name: "obts-bridge".to_string(),
            scan_interval_seconds: 2,
            projection_audit_interval_seconds: 7 * 24 * 60 * 60,
            projection_max_file_text_bytes: 64 * 1024 * 1024,
            projection_max_inflight_bodies: 2,
            projection_batch_rows: 128,
            projection_batch_bytes: 8 * 1024 * 1024,
            legacy_projection_max_text_bytes: None,
            request_inactivity_timeout_seconds: 5 * 60,
            headless_startup_timeout_seconds: None,
            foreground_write_timeout_seconds: 120,
            restart_failure_window_seconds: 15 * 60,
            restart_max_failures: 3,
            restart_recovery_cooldown_seconds: 5 * 60,
            restart_base_backoff_seconds: 5,
            restart_max_backoff_seconds: 60,
            auto_start: false,
        }
    }
}

impl ClientConfig {
    fn validate(&self) -> Result<(), ConfigError> {
        if self.vault_dir.trim().is_empty() {
            return Err(ConfigError::InvalidClient(
                "client.vault_dir is required".to_string(),
            ));
        }
        if self.auto_start && self.headless_command.trim().is_empty() {
            return Err(ConfigError::InvalidClient(
                "client.headless_command is required when auto_start is true".to_string(),
            ));
        }
        if self.auto_start && self.server_url.trim().is_empty() {
            return Err(ConfigError::InvalidClient(
                "client.server_url is required when auto_start is true".to_string(),
            ));
        }
        if self.device_name.trim().is_empty() {
            return Err(ConfigError::InvalidClient(
                "client.device_name is required".to_string(),
            ));
        }
        if self.legacy_projection_max_text_bytes.is_some() {
            return Err(ConfigError::InvalidClient(
                "client.projection_max_text_bytes is obsolete; use projection_max_file_text_bytes (the old aggregate setting is not migrated implicitly)".to_string(),
            ));
        }
        if self.projection_max_file_text_bytes == 0 {
            return Err(ConfigError::InvalidClient(
                "client.projection_max_file_text_bytes must be at least 1".to_string(),
            ));
        }
        if self.projection_max_inflight_bodies == 0 {
            return Err(ConfigError::InvalidClient(
                "client.projection_max_inflight_bodies must be at least 1".to_string(),
            ));
        }
        if self.request_inactivity_timeout_seconds == 0 {
            return Err(ConfigError::InvalidClient(
                "client.request_inactivity_timeout_seconds must be at least 1".to_string(),
            ));
        }
        if self.headless_startup_timeout_seconds == Some(0) {
            return Err(ConfigError::InvalidClient(
                "client.headless_startup_timeout_seconds must be at least 1".to_string(),
            ));
        }
        if self.foreground_write_timeout_seconds == 0 {
            return Err(ConfigError::InvalidClient(
                "client.foreground_write_timeout_seconds must be at least 1".to_string(),
            ));
        }
        if self.projection_batch_rows == 0 {
            return Err(ConfigError::InvalidClient(
                "client.projection_batch_rows must be at least 1".to_string(),
            ));
        }
        if self.projection_batch_bytes == 0 {
            return Err(ConfigError::InvalidClient(
                "client.projection_batch_bytes must be at least 1".to_string(),
            ));
        }
        if self.restart_max_failures == 0 {
            return Err(ConfigError::InvalidClient(
                "client.restart_max_failures must be at least 1".to_string(),
            ));
        }
        Ok(())
    }

    /// Silence budget for the child's startup `ready` line. An absent setting
    /// inherits the request inactivity timeout.
    pub fn headless_startup_timeout(&self) -> Duration {
        Duration::from_secs(
            self.headless_startup_timeout_seconds
                .unwrap_or(self.request_inactivity_timeout_seconds)
                .max(1),
        )
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct CouchDbConfig {
    pub url: String,
    pub database: String,
    pub username: String,
    pub password: String,
    pub poll_interval_seconds: u64,
    pub feed_mode: FeedMode,
    pub encryption: EncryptionConfig,
    pub longpoll_timeout_grace_seconds: u64,
}

impl Default for CouchDbConfig {
    fn default() -> Self {
        Self {
            url: String::new(),
            database: String::new(),
            username: String::new(),
            password: String::new(),
            poll_interval_seconds: 5,
            feed_mode: FeedMode::Longpoll,
            encryption: EncryptionConfig::default(),
            longpoll_timeout_grace_seconds: 10,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub struct EncryptionConfig {
    pub passphrase: String,
}

impl EncryptionConfig {
    pub fn is_enabled(&self) -> bool {
        !self.passphrase.is_empty()
    }
}

impl CouchDbConfig {
    pub fn is_configured(&self) -> bool {
        !self.url.trim().is_empty() && !self.database.trim().is_empty()
    }

    pub fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.poll_interval_seconds.max(1))
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum FeedMode {
    #[default]
    Longpoll,
    Continuous,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct DatabaseConfig {
    pub url: String,
    pub max_connections: u32,
}

impl Default for DatabaseConfig {
    fn default() -> Self {
        Self {
            url: "postgres://obts_bridge:${PG_PASS}@localhost:5432/obts_bridge".to_string(),
            max_connections: 10,
        }
    }
}

impl DatabaseConfig {
    pub fn is_configured(&self) -> bool {
        let url = self.url.trim();
        !url.is_empty() && !url.contains("${")
    }

    pub fn host_for_diagnostics(&self) -> Option<String> {
        parse_database_host(&self.url)
    }

    pub fn points_to_localhost(&self) -> bool {
        matches!(
            self.host_for_diagnostics().as_deref(),
            Some("localhost" | "127.0.0.1" | "::1")
        )
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub struct ApiTokenConfig {
    pub context: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
#[serde(default)]
pub struct McpTokenConfig {
    pub context: String,
}

impl ApiTokenConfig {
    pub fn context(&self) -> &str {
        self.context.trim()
    }
}

impl McpTokenConfig {
    pub fn context(&self) -> &str {
        self.context.trim()
    }
}

fn parse_database_host(database_url: &str) -> Option<String> {
    let trimmed = database_url.trim();
    let (_, rest) = trimmed.split_once("://")?;
    let host_and_path = rest.rsplit_once('@').map(|(_, rhs)| rhs).unwrap_or(rest);
    let host = if let Some(stripped) = host_and_path.strip_prefix('[') {
        stripped.split_once(']')?.0
    } else {
        host_and_path
            .split([':', '/', '?'])
            .next()
            .unwrap_or_default()
    };
    let host = host.trim();
    if host.is_empty() {
        None
    } else {
        Some(host.to_string())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct IndexerConfig {
    pub debounce_seconds: u64,
    pub max_changes_per_batch: usize,
    pub max_link_context_chars: usize,
    pub hub_note_threshold: usize,
    pub hub_note_fanout: usize,
    pub hub_note_folders: Vec<String>,
    pub chunk_staging_timeout_seconds: u64,
    pub recovery_batch_size: usize,
    pub recovery_max_failures: usize,
    pub recovery_base_backoff_seconds: u64,
    pub recovery_max_backoff_seconds: u64,
}

impl Default for IndexerConfig {
    fn default() -> Self {
        Self {
            debounce_seconds: 5,
            max_changes_per_batch: 128,
            max_link_context_chars: 250,
            hub_note_threshold: 20,
            hub_note_fanout: 6,
            hub_note_folders: vec!["MOC/".to_string(), "99MOC/".to_string()],
            chunk_staging_timeout_seconds: 60,
            recovery_batch_size: 4,
            recovery_max_failures: 5,
            recovery_base_backoff_seconds: 30,
            recovery_max_backoff_seconds: 3_600,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddingMode {
    Disabled,
    #[default]
    Local,
    Localai,
}

impl EmbeddingMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Local => "local",
            Self::Localai => "localai",
        }
    }

    fn from_legacy_provider(provider: &str, localai_url: &str) -> Self {
        match provider.trim().to_ascii_lowercase().as_str() {
            "disabled" | "none" | "off" => Self::Disabled,
            "localai" if !localai_url.trim().is_empty() => Self::Localai,
            _ => Self::Local,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct LocalAiEmbeddingConfig {
    pub url: String,
    pub model: String,
    pub request_dimensions: bool,
}

impl Default for LocalAiEmbeddingConfig {
    fn default() -> Self {
        Self {
            url: String::new(),
            model: "nomic-embed-text".to_string(),
            request_dimensions: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct EmbeddingConfig {
    pub mode: EmbeddingMode,
    pub localai: LocalAiEmbeddingConfig,
    pub dimensions: usize,
    pub hnsw_m: usize,
    pub hnsw_ef_construction: usize,
    pub batch_size: usize,
    pub poll_interval_seconds: u64,
    pub timeout_seconds: u64,
    pub note_chunk_bytes: usize,
    pub block_min_chars: usize,
    pub block_chunk_bytes: usize,
    pub block_chunk_overlap_sentences: usize,
    pub block_embedding_enabled: bool,
    pub max_embedding_failures: usize,
}

impl Default for EmbeddingConfig {
    fn default() -> Self {
        Self {
            mode: EmbeddingMode::Local,
            localai: LocalAiEmbeddingConfig::default(),
            dimensions: 768,
            hnsw_m: 16,
            hnsw_ef_construction: 64,
            batch_size: 32,
            poll_interval_seconds: 5,
            timeout_seconds: 30,
            note_chunk_bytes: 800,
            block_min_chars: 200,
            block_chunk_bytes: 800,
            block_chunk_overlap_sentences: 1,
            block_embedding_enabled: true,
            max_embedding_failures: 3,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(default)]
struct EmbeddingConfigWire {
    mode: Option<EmbeddingMode>,
    localai: LocalAiEmbeddingConfig,
    provider: Option<String>,
    url: Option<String>,
    model: Option<String>,
    dimensions: usize,
    hnsw_m: usize,
    hnsw_ef_construction: usize,
    batch_size: usize,
    poll_interval_seconds: u64,
    timeout_seconds: u64,
    note_chunk_bytes: usize,
    block_min_chars: usize,
    block_chunk_bytes: usize,
    block_chunk_overlap_sentences: usize,
    block_embedding_enabled: bool,
    max_embedding_failures: usize,
}

impl Default for EmbeddingConfigWire {
    fn default() -> Self {
        let defaults = EmbeddingConfig::default();
        Self {
            mode: None,
            localai: defaults.localai,
            provider: None,
            url: None,
            model: None,
            dimensions: defaults.dimensions,
            hnsw_m: defaults.hnsw_m,
            hnsw_ef_construction: defaults.hnsw_ef_construction,
            batch_size: defaults.batch_size,
            poll_interval_seconds: defaults.poll_interval_seconds,
            timeout_seconds: defaults.timeout_seconds,
            note_chunk_bytes: defaults.note_chunk_bytes,
            block_min_chars: defaults.block_min_chars,
            block_chunk_bytes: defaults.block_chunk_bytes,
            block_chunk_overlap_sentences: defaults.block_chunk_overlap_sentences,
            block_embedding_enabled: defaults.block_embedding_enabled,
            max_embedding_failures: defaults.max_embedding_failures,
        }
    }
}

impl<'de> Deserialize<'de> for EmbeddingConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = EmbeddingConfigWire::deserialize(deserializer)?;
        let mut localai = wire.localai;
        if let Some(url) = wire.url {
            localai.url = url;
        }
        if let Some(model) = wire.model {
            localai.model = model;
        }

        let mode = wire.mode.unwrap_or_else(|| {
            wire.provider
                .as_deref()
                .map(|provider| EmbeddingMode::from_legacy_provider(provider, &localai.url))
                .unwrap_or_default()
        });

        Ok(Self {
            mode,
            localai,
            dimensions: wire.dimensions,
            hnsw_m: wire.hnsw_m,
            hnsw_ef_construction: wire.hnsw_ef_construction,
            batch_size: wire.batch_size,
            poll_interval_seconds: wire.poll_interval_seconds,
            timeout_seconds: wire.timeout_seconds,
            note_chunk_bytes: wire.note_chunk_bytes,
            block_min_chars: wire.block_min_chars,
            block_chunk_bytes: wire.block_chunk_bytes,
            block_chunk_overlap_sentences: wire.block_chunk_overlap_sentences,
            block_embedding_enabled: wire.block_embedding_enabled,
            max_embedding_failures: wire.max_embedding_failures,
        })
    }
}

impl EmbeddingConfig {
    pub fn poll_interval(&self) -> Duration {
        Duration::from_secs(self.poll_interval_seconds.max(1))
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_secs(self.timeout_seconds.max(1))
    }

    pub fn note_chunk_bytes(&self) -> usize {
        self.note_chunk_bytes.max(32)
    }

    pub fn block_chunk_bytes(&self) -> usize {
        self.block_chunk_bytes.max(32)
    }

    pub fn localai_url(&self) -> &str {
        self.localai.url.as_str()
    }

    pub fn localai_model(&self) -> &str {
        self.localai.model.as_str()
    }

    pub fn schema_model(&self) -> &str {
        match self.mode {
            EmbeddingMode::Disabled => "disabled",
            EmbeddingMode::Local => "builtin-token-hash",
            EmbeddingMode::Localai => self.localai_model(),
        }
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.mode == EmbeddingMode::Localai && self.localai.url.trim().is_empty() {
            return Err(ConfigError::MissingLocalAiUrl);
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ContextAssemblyConfig {
    pub default_max_tokens: usize,
    pub max_max_tokens: usize,
    pub default_max_depth: usize,
}

impl Default for ContextAssemblyConfig {
    fn default() -> Self {
        Self {
            default_max_tokens: 8_000,
            max_max_tokens: 32_000,
            default_max_depth: 2,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct NewNoteConfig {
    pub base_path: String,
    pub path_template: String,
    pub date_format: String,
    pub max_title_slug_length: usize,
    pub max_title_length: usize,
    /// Tags every created note and canvas gets, whatever the context.
    pub add_tags: Vec<String>,
}

impl Default for NewNoteConfig {
    fn default() -> Self {
        Self {
            base_path: "11New".to_string(),
            path_template: "{base}/{date}-{slug}.md".to_string(),
            date_format: "%Y-%m-%d".to_string(),
            max_title_slug_length: 60,
            max_title_length: 200,
            add_tags: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct AuditConfig {
    pub enabled: bool,
    pub retention_days: u64,
}

impl Default for AuditConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            retention_days: 90,
        }
    }
}

/// Bounds for image attachments returned to a vision-capable agent. The
/// defaults fit common model input limits; `max_long_side` is the pixel side a
/// downscaled image is fitted to, `max_bytes` is the per-returned-image budget
/// after downscaling, and `max_source_bytes` refuses to decode a larger
/// original. `max_write_bytes` bounds one image a write stores.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default)]
pub struct ImageConfig {
    pub enabled: bool,
    pub max_long_side: u32,
    pub max_bytes: u64,
    pub max_source_bytes: u64,
    pub max_write_bytes: u64,
    pub max_per_call: usize,
    pub types: Vec<String>,
}

impl Default for ImageConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_long_side: 1_568,
            max_bytes: 1_572_864,
            max_source_bytes: 33_554_432,
            max_write_bytes: 16_777_216,
            max_per_call: 12,
            types: crate::images::IMAGE_EXTENSIONS
                .iter()
                .map(|extension| (*extension).to_string())
                .collect(),
        }
    }
}

impl ImageConfig {
    /// Largest long side the resize step may attempt. Keeps a decoded image
    /// bounded well below the decoder allocation limit.
    pub fn max_decoded_long_side(&self) -> u32 {
        self.max_long_side.saturating_mul(8).clamp(1_568, 16_384)
    }

    /// Whether this configuration serves `path` as an image: the feature must
    /// be enabled and the extension must be one of the configured types.
    pub fn serves_path(&self, path: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let Some((_, extension)) = path.rsplit_once('.') else {
            return false;
        };
        self.types
            .iter()
            .any(|file_type| extension.eq_ignore_ascii_case(file_type.trim()))
    }

    fn validate(&self) -> Result<(), ConfigError> {
        if self.max_long_side == 0 || self.max_long_side > 16_384 {
            return Err(ConfigError::InvalidImages(
                "images.max_long_side must be between 1 and 16384".to_string(),
            ));
        }
        if self.max_bytes == 0 {
            return Err(ConfigError::InvalidImages(
                "images.max_bytes must be positive".to_string(),
            ));
        }
        if self.max_source_bytes == 0 {
            return Err(ConfigError::InvalidImages(
                "images.max_source_bytes must be positive".to_string(),
            ));
        }
        if self.max_write_bytes == 0 {
            return Err(ConfigError::InvalidImages(
                "images.max_write_bytes must be positive".to_string(),
            ));
        }
        if self.max_bytes > self.max_source_bytes {
            return Err(ConfigError::InvalidImages(
                "images.max_bytes must not exceed images.max_source_bytes".to_string(),
            ));
        }
        if self.max_per_call == 0 || self.max_per_call > 128 {
            return Err(ConfigError::InvalidImages(
                "images.max_per_call must be between 1 and 128".to_string(),
            ));
        }
        for file_type in &self.types {
            if !crate::images::IMAGE_EXTENSIONS
                .iter()
                .any(|supported| supported.eq_ignore_ascii_case(file_type.trim()))
            {
                return Err(ConfigError::InvalidImages(format!(
                    "images.types entry '{}' is not a supported image type ({}); svg is not an image",
                    file_type,
                    crate::images::IMAGE_EXTENSIONS.join(", ")
                )));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("failed to read config: {0}")]
    Io(#[from] std::io::Error),
    #[error("failed to parse config yaml: {0}")]
    Yaml(#[from] serde_yaml::Error),
    #[error("missing environment variable '{var}' used in config")]
    MissingEnvVar { var: String },
    #[error("OBTS_BRIDGE_PORT is invalid: '{0}'")]
    InvalidPort(String),
    #[error("invalid headless client configuration: {0}")]
    InvalidClient(String),
    #[error("invalid image configuration: {0}")]
    InvalidImages(String),
    #[error("{kind} names must not be empty")]
    EmptyTokenName { kind: &'static str },
    #[error("{kind} '{name}' must declare a context")]
    EmptyTokenContext { kind: &'static str, name: String },
    #[error("embedding.localai.url must be set when embedding.mode is localai")]
    MissingLocalAiUrl,
    #[error("at least one context must be configured")]
    MissingContexts,
    #[error("token references unknown context '{0}'")]
    UnknownContext(String),
    #[error("context '{context}' has an invalid {operation} rule at index {index}: {reason}")]
    InvalidContextRule {
        context: String,
        operation: &'static str,
        index: usize,
        reason: String,
    },
}

pub fn expand_env_placeholders(raw: &str) -> Result<String, ConfigError> {
    expand_env_placeholders_with(raw, |var| env::var(var).ok())
}

/// Expand `${VAR}` and `${VAR:-default}` placeholders against `lookup` instead of
/// the process environment, so a test never mutates environment shared with the
/// other test threads.
fn expand_env_placeholders_with(
    raw: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<String, ConfigError> {
    let mut out = String::with_capacity(raw.len());
    let mut cursor = 0usize;

    while let Some(start_rel) = raw[cursor..].find("${") {
        let start = cursor + start_rel;
        out.push_str(&raw[cursor..start]);

        let var_start = start + 2;
        let Some(end_rel) = raw[var_start..].find('}') else {
            out.push_str(&raw[start..]);
            cursor = raw.len();
            break;
        };

        let end = var_start + end_rel;
        let spec = raw[var_start..end].trim();
        if spec.is_empty() {
            out.push_str("${}");
            cursor = end + 1;
            continue;
        }

        let (var, default) = split_env_placeholder_spec(spec);
        let value = match lookup(var) {
            Some(value) if !value.is_empty() => value,
            Some(_) => default.unwrap_or("").to_string(),
            None => {
                if let Some(default) = default {
                    default.to_string()
                } else {
                    return Err(ConfigError::MissingEnvVar {
                        var: var.to_string(),
                    });
                }
            }
        };
        out.push_str(&value);
        cursor = end + 1;
    }

    if cursor < raw.len() {
        out.push_str(&raw[cursor..]);
    }
    Ok(out)
}

fn split_env_placeholder_spec(spec: &str) -> (&str, Option<&str>) {
    if let Some((var, default)) = spec.split_once(":-") {
        (var.trim(), Some(default))
    } else {
        (spec, None)
    }
}

trait ContextToken {
    fn context(&self) -> &str;
}

impl ContextToken for ApiTokenConfig {
    fn context(&self) -> &str {
        self.context()
    }
}

impl ContextToken for McpTokenConfig {
    fn context(&self) -> &str {
        self.context()
    }
}

fn validate_context_tokens<T>(
    kind: &'static str,
    tokens: &BTreeMap<String, T>,
) -> Result<(), ConfigError>
where
    T: ContextToken,
{
    for (name, token) in tokens {
        if name.trim().is_empty() {
            return Err(ConfigError::EmptyTokenName { kind });
        }
        if token.context().is_empty() {
            return Err(ConfigError::EmptyTokenContext {
                kind,
                name: name.clone(),
            });
        }
    }
    Ok(())
}

fn validate_token_context_references<'a, T>(
    contexts: &BTreeMap<String, AccessPolicy>,
    tokens: impl IntoIterator<Item = &'a T>,
) -> Result<(), ConfigError>
where
    T: ContextToken + 'a,
{
    for token in tokens {
        if !contexts.contains_key(token.context()) {
            return Err(ConfigError::UnknownContext(token.context().to_string()));
        }
    }
    Ok(())
}

fn validate_policy(context: &str, policy: &AccessPolicy) -> Result<(), ConfigError> {
    validate_rules(context, "read", &policy.read)?;
    validate_rules(context, "create", &policy.create)?;
    validate_rules(context, "edit", &policy.edit)?;
    validate_rules(context, "move", &policy.r#move)?;
    validate_rules(context, "rename", &policy.rename)?;
    validate_rules(context, "delete", &policy.delete)?;
    validate_rules(context, "tag", &policy.tag)?;
    validate_rules(context, "folders:create", &policy.folders.create)?;
    validate_rules(context, "folders:rename", &policy.folders.rename)?;
    validate_rules(context, "folders:move", &policy.folders.r#move)?;
    validate_rules(context, "folders:delete", &policy.folders.delete)?;
    Ok(())
}

fn validate_rules(
    context: &str,
    operation: &'static str,
    rules: &[AccessRule],
) -> Result<(), ConfigError> {
    for (index, rule) in rules.iter().enumerate() {
        if rule.is_allow() == rule.is_deny() {
            return Err(ConfigError::InvalidContextRule {
                context: context.to_string(),
                operation,
                index,
                reason: "rule must contain exactly one of allow or deny".to_string(),
            });
        }
        if rule.is_deny() && rule.has_mutations() {
            return Err(ConfigError::InvalidContextRule {
                context: context.to_string(),
                operation,
                index,
                reason: "deny rules cannot declare mutation fields".to_string(),
            });
        }
        let Some(matcher) = rule.matcher() else {
            continue;
        };
        if let Some(pattern) = matcher.title_regex.as_deref()
            && let Err(error) = regex::Regex::new(pattern)
        {
            return Err(ConfigError::InvalidContextRule {
                context: context.to_string(),
                operation,
                index,
                reason: format!("invalid title_regex: {error}"),
            });
        }
        validate_matcher_conditions(context, operation, index, rule.is_allow(), matcher)?;
    }
    Ok(())
}

fn validate_matcher_conditions(
    context: &str,
    operation: &'static str,
    index: usize,
    rule_is_allow: bool,
    matcher: &AccessMatcher,
) -> Result<(), ConfigError> {
    if let Some(pattern) = matcher.path_glob.as_deref() {
        if let Err(error) = GlobBuilder::new(pattern).literal_separator(true).build() {
            return Err(ConfigError::InvalidContextRule {
                context: context.to_string(),
                operation,
                index,
                reason: format!("invalid path_glob: {error}"),
            });
        }
    }
    if let (Some(min_depth), Some(max_depth)) = (matcher.min_depth, matcher.max_depth)
        && min_depth > max_depth
    {
        return Err(ConfigError::InvalidContextRule {
            context: context.to_string(),
            operation,
            index,
            reason: format!("min_depth {min_depth} exceeds max_depth {max_depth}"),
        });
    }
    // Only the tag right carries the tag under test. There, an allow rule must
    // name the tag patterns it grants, so a note-shaped rule can never
    // silently authorise every tag; a deny rule may still deny by path or note
    // state alone.
    if operation == TAG_OPERATION && rule_is_allow && matcher.tag_patterns.is_empty() {
        return Err(ConfigError::InvalidContextRule {
            context: context.to_string(),
            operation,
            index,
            reason: "tag allow rules must declare tag_patterns".to_string(),
        });
    }
    if operation != TAG_OPERATION && !matcher.tag_patterns.is_empty() {
        return Err(ConfigError::InvalidContextRule {
            context: context.to_string(),
            operation,
            index,
            reason: "tag_patterns is only valid on tag rules".to_string(),
        });
    }
    // A file extension only ever decides a file target, so an extension
    // condition on a folder, move or tag rule would be inert at best and would
    // silently refuse every folder operation at worst.
    if !matcher.extensions.is_empty() && PATH_ONLY_OPERATIONS.contains(&operation) {
        return Err(ConfigError::InvalidContextRule {
            context: context.to_string(),
            operation,
            index,
            reason: format!("extensions is not valid on {operation} rules"),
        });
    }
    for extension in &matcher.extensions {
        if extension.is_empty()
            || extension.starts_with('.')
            || extension.contains('/')
            || *extension != extension.to_ascii_lowercase()
        {
            return Err(ConfigError::InvalidContextRule {
                context: context.to_string(),
                operation,
                index,
                reason: format!(
                    "extension '{extension}' must be a lowercase file extension without a leading dot or a path separator"
                ),
            });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::time::Duration;

    use tempfile::NamedTempFile;

    use super::{
        AppConfig, ConfigError, EmbeddingMode, expand_env_placeholders,
        expand_env_placeholders_with,
    };

    fn run_config_test<T>(test: impl FnOnce() -> T) -> T {
        test()
    }

    fn load_config(contents: &str) -> Result<AppConfig, ConfigError> {
        let mut file = NamedTempFile::new().expect("temp file");
        file.write_all(contents.as_bytes()).expect("write config");
        AppConfig::load_from_path(file.path())
    }

    #[test]
    fn expands_env_placeholders() {
        let expanded = expand_env_placeholders_with("value: ${VAULT_BRIDGE_TEST_ENV}", |var| {
            (var == "VAULT_BRIDGE_TEST_ENV").then(|| "expanded-value".to_string())
        })
        .expect("placeholder should expand");
        assert_eq!(expanded, "value: expanded-value");
    }

    #[test]
    fn missing_env_placeholder_is_error() {
        let error = expand_env_placeholders_with("value: ${VAULT_BRIDGE_MISSING_ENV}", |_| None)
            .expect_err("missing variable should error");
        assert!(matches!(error, ConfigError::MissingEnvVar { .. }));
    }

    #[test]
    fn supports_env_placeholder_default_for_missing_value() {
        let expanded =
            expand_env_placeholders_with("value: ${VAULT_BRIDGE_OPTIONAL_ENV:-fallback}", |_| None)
                .expect("missing optional variable should use fallback");
        assert_eq!(expanded, "value: fallback");
    }

    #[test]
    fn supports_env_placeholder_default_for_empty_value() {
        let expanded = expand_env_placeholders_with(
            "value: ${VAULT_BRIDGE_EMPTY_OPTIONAL_ENV:-fallback}",
            |var| (var == "VAULT_BRIDGE_EMPTY_OPTIONAL_ENV").then(String::new),
        )
        .expect("empty variable should use fallback");
        assert_eq!(expanded, "value: fallback");
    }

    // The process-wide entry point still reads the environment it is given.
    #[test]
    fn expands_placeholders_from_the_process_environment() {
        assert_eq!(
            expand_env_placeholders("value: ${PATH}").expect("the process PATH should expand"),
            format!("value: {}", std::env::var("PATH").expect("process PATH"))
        );
    }

    #[test]
    fn loads_config_and_preserves_defaults_for_missing_sections() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "server:\n  host: 127.0.0.1\ncouchdb:\n  url: https://example.test\n  database: mainvault\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.server.host, "127.0.0.1");
            assert_eq!(cfg.server.port, 8080);
            assert_eq!(cfg.couchdb.database, "mainvault");
            assert_eq!(cfg.indexer.max_changes_per_batch, 128);
            assert_eq!(cfg.indexer.max_link_context_chars, 250);
            assert_eq!(cfg.indexer.hub_note_fanout, 6);
            assert_eq!(
                cfg.indexer.hub_note_folders,
                vec!["MOC/".to_string(), "99MOC/".to_string()]
            );
            assert!(cfg.api_tokens.is_empty());
            assert!(cfg.mcp_tokens.is_empty());
            assert!(cfg.contexts.contains_key("smoke"));
            assert_eq!(cfg.embedding.hnsw_m, 16);
            assert_eq!(cfg.embedding.hnsw_ef_construction, 64);
            assert_eq!(cfg.embedding.note_chunk_bytes, 800);
            assert_eq!(cfg.embedding.mode, EmbeddingMode::Local);
        });
    }

    #[test]
    fn rejects_legacy_aggregate_projection_limit() {
        let mut file = NamedTempFile::new().expect("temp file");
        writeln!(
            file,
            "client:\n  projection_max_text_bytes: 123\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
        )
        .expect("write config");

        let error = AppConfig::load_from_path(file.path()).expect_err("legacy setting must fail");
        assert!(
            matches!(error, ConfigError::InvalidClient(message) if message.contains("obsolete"))
        );
    }

    #[test]
    fn uses_bounded_per_file_projection_defaults() {
        let config = AppConfig::default();
        assert_eq!(
            config.client.projection_max_file_text_bytes,
            64 * 1024 * 1024
        );
        assert_eq!(config.client.projection_max_inflight_bodies, 2);
        assert_eq!(config.client.projection_batch_rows, 128);
        assert_eq!(config.client.projection_batch_bytes, 8 * 1024 * 1024);
        assert_eq!(config.client.request_inactivity_timeout_seconds, 5 * 60);
        assert_eq!(config.client.headless_startup_timeout_seconds, None);
        assert_eq!(
            config.client.headless_startup_timeout(),
            Duration::from_secs(5 * 60)
        );
        assert_eq!(config.client.foreground_write_timeout_seconds, 120);
    }

    #[test]
    fn headless_startup_timeout_inherits_or_overrides_the_request_window() {
        let inherited = AppConfig {
            client: super::ClientConfig {
                request_inactivity_timeout_seconds: 7,
                ..super::ClientConfig::default()
            },
            ..AppConfig::default()
        };
        assert_eq!(
            inherited.client.headless_startup_timeout(),
            Duration::from_secs(7)
        );

        let mut file = NamedTempFile::new().expect("temp file");
        writeln!(
            file,
            "client:\n  request_inactivity_timeout_seconds: 1\n  headless_startup_timeout_seconds: 45\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
        )
        .expect("write config");
        let config = AppConfig::load_from_path(file.path()).expect("load config");
        assert_eq!(config.client.headless_startup_timeout_seconds, Some(45));
        assert_eq!(
            config.client.headless_startup_timeout(),
            Duration::from_secs(45)
        );
    }

    #[test]
    fn rejects_zero_headless_startup_timeout() {
        let mut file = NamedTempFile::new().expect("temp file");
        writeln!(
            file,
            "client:\n  headless_startup_timeout_seconds: 0\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
        )
        .expect("write config");

        let error = AppConfig::load_from_path(file.path()).expect_err("zero timeout must fail");
        assert!(
            matches!(error, ConfigError::InvalidClient(message) if message.contains("headless_startup_timeout_seconds"))
        );
    }

    #[test]
    fn rejects_zero_headless_request_inactivity_timeout() {
        let mut file = NamedTempFile::new().expect("temp file");
        writeln!(
            file,
            "client:\n  request_inactivity_timeout_seconds: 0\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
        )
        .expect("write config");

        let error = AppConfig::load_from_path(file.path()).expect_err("zero timeout must fail");
        assert!(
            matches!(error, ConfigError::InvalidClient(message) if message.contains("request_inactivity_timeout_seconds"))
        );
    }

    #[test]
    fn rejects_zero_foreground_write_timeout() {
        let mut file = NamedTempFile::new().expect("temp file");
        writeln!(
            file,
            "client:\n  foreground_write_timeout_seconds: 0\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
        )
        .expect("write config");

        let error = AppConfig::load_from_path(file.path()).expect_err("zero timeout must fail");
        assert!(
            matches!(error, ConfigError::InvalidClient(message) if message.contains("foreground_write_timeout_seconds"))
        );
    }

    #[test]
    fn loads_nested_localai_embedding_config() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "embedding:\n  mode: localai\n  localai:\n    url: http://localai.test/v1/embeddings\n    model: custom-embed\n  dimensions: 384\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.embedding.mode, EmbeddingMode::Localai);
            assert_eq!(
                cfg.embedding.localai.url,
                "http://localai.test/v1/embeddings"
            );
            assert_eq!(cfg.embedding.localai.model, "custom-embed");
            assert_eq!(cfg.embedding.schema_model(), "custom-embed");
            assert_eq!(cfg.embedding.dimensions, 384);
        });
    }

    #[test]
    fn rejects_localai_mode_without_url() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(file, "embedding:\n  mode: localai\n").expect("write config");

            let error = AppConfig::load_from_path(file.path()).expect_err("load should fail");
            assert!(matches!(error, ConfigError::MissingLocalAiUrl));
        });
    }

    #[test]
    fn accepts_legacy_flat_localai_embedding_config() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "embedding:\n  provider: localai\n  url: http://localai.test/v1/embeddings\n  model: legacy-embed\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.embedding.mode, EmbeddingMode::Localai);
            assert_eq!(
                cfg.embedding.localai.url,
                "http://localai.test/v1/embeddings"
            );
            assert_eq!(cfg.embedding.localai.model, "legacy-embed");
        });
    }

    #[test]
    fn loads_non_default_hub_and_hnsw_settings() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "indexer:\n  max_changes_per_batch: 64\n  hub_note_fanout: 9\n  hub_note_folders:\n    - Guides/\n    - Maps/\nembedding:\n  hnsw_m: 32\n  hnsw_ef_construction: 120\ncontexts:\n  smoke:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.indexer.max_changes_per_batch, 64);
            assert_eq!(cfg.indexer.hub_note_fanout, 9);
            assert_eq!(
                cfg.indexer.hub_note_folders,
                vec!["Guides/".to_string(), "Maps/".to_string()]
            );
            assert_eq!(cfg.embedding.hnsw_m, 32);
            assert_eq!(cfg.embedding.hnsw_ef_construction, 120);
        });
    }

    #[test]
    fn loads_api_tokens_from_config() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "api_tokens:\n  monitoring:\n    context: non_personal\ncontexts:\n  non_personal:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.api_tokens["monitoring"].context, "non_personal");
            assert_eq!(cfg.api_tokens.len(), 1);
        });
    }

    #[test]
    fn loads_contexts_and_mcp_token_contexts_from_config() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                r#"
mcp_tokens:
  claude-work:
    context: work
contexts:
  work:
    read:
      - allow:
          path_prefix: Work/
          tags_any: [work]
    create: []
    edit: []
"#
            )
            .expect("write config");

            let cfg = AppConfig::load_from_path(file.path()).expect("load config");
            assert_eq!(cfg.mcp_tokens["claude-work"].context, "work");
            assert_eq!(cfg.contexts["work"].read.len(), 1);
            assert!(cfg.contexts["work"].read[0].is_allow());
        });
    }

    #[test]
    fn rejects_unknown_context_reference() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(
                file,
                "api_tokens:\n  client:\n    context: missing-context\ncontexts:\n  known:\n    read: []\n    create: []\n    edit: []\n"
            )
            .expect("write config");

            let error = AppConfig::load_from_path(file.path())
                .expect_err("unknown context should fail validation");
            assert!(
                matches!(error, ConfigError::UnknownContext(context) if context == "missing-context")
            );
        });
    }

    #[test]
    fn rejects_empty_api_token_context() {
        run_config_test(|| {
            let mut file = NamedTempFile::new().expect("temp file");
            writeln!(file, "api_tokens:\n  client:\n    context: \"\"\ncontexts:\n  known:\n    read: []\n    create: []\n    edit: []\n").expect("write config");

            let error =
                AppConfig::load_from_path(file.path()).expect_err("empty context should fail");
            assert!(matches!(
                error,
                ConfigError::EmptyTokenContext { kind: "API token", name } if name == "client"
            ));
        });
    }

    #[test]
    fn accepts_move_tag_and_folder_rights() {
        run_config_test(|| {
            let cfg = load_config(
                r#"
contexts:
  work:
    move:
      - deny:
          path_prefix: Areas/Archive/
      - allow:
          path_glob: "**/*"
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
            max_depth: 4
      rename:
        - allow:
            min_depth: 2
      move:
        - allow:
            min_depth: 2
      delete:
        - allow:
            min_depth: 2
"#,
            )
            .expect("load config");

            let policy = &cfg.contexts["work"];
            assert_eq!(policy.r#move.len(), 2);
            assert_eq!(policy.tag.len(), 2);
            assert_eq!(policy.folders.create.len(), 2);
            assert_eq!(
                policy.folders.create[1].matcher().unwrap().max_depth,
                Some(4)
            );
        });
    }

    #[test]
    fn new_note_tags_reach_every_context_that_creates_or_edits() {
        run_config_test(|| {
            let cfg = load_config(
                r##"
new_note:
  add_tags: ["generated", "#shared"]
contexts:
  plain:
    create:
      - deny:
          path_prefix: Private/
      - allow:
          default: true
    edit:
      - allow:
          default: true
    tag:
      - allow:
          tag_patterns: ["**"]
  tagged:
    create:
      - allow:
          default: true
        add_tags: ["generated", "work"]
  reader:
    read:
      - allow:
          default: true
"##,
            )
            .expect("load config");

            let plain = &cfg.contexts["plain"];
            assert!(
                plain.create[0].add_tags.is_empty(),
                "a deny rule stays bare"
            );
            assert_eq!(plain.create[1].add_tags, ["generated", "shared"]);
            assert_eq!(plain.edit[0].preserve_tags, ["generated", "shared"]);
            assert_eq!(plain.tag[0].preserve_tags, ["generated", "shared"]);
            assert_eq!(
                cfg.contexts["tagged"].create[0].add_tags,
                ["generated", "work", "shared"]
            );
            assert!(cfg.contexts["reader"].create.is_empty());

            let error =
                load_config("new_note:\n  add_tags: ['#']\ncontexts:\n  reader:\n    read: []\n")
                    .expect_err("an empty tag is a mistake, not a tag");
            assert!(matches!(error, ConfigError::InvalidClient(_)));
        });
    }

    #[test]
    fn rename_is_its_own_rule_list_and_absent_means_none() {
        run_config_test(|| {
            let cfg = load_config(
                r#"
contexts:
  editor:
    edit:
      - allow:
          default: true
  renamer:
    rename:
      - deny:
          path_prefix: Areas/Archive/
      - allow:
          path_prefix: Notes/
          extensions: [md, canvas]
"#,
            )
            .expect("load config");

            // A context that only edits gets no rename rules.
            assert!(cfg.contexts["editor"].rename.is_empty());
            let rename = &cfg.contexts["renamer"].rename;
            assert_eq!(rename.len(), 2);
            assert!(rename[0].is_deny());
            assert_eq!(
                rename[1].matcher().unwrap().extensions,
                vec!["md".to_string(), "canvas".to_string()]
            );

            let error = load_config(
                "contexts:\n  work:\n    rename:\n      - allow:\n          tag_patterns: ['space/*']\n",
            )
            .expect_err("rename rules are validated like the other rights");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule {
                    operation: "rename",
                    ..
                }
            ));
        });
    }

    #[test]
    fn delete_is_its_own_rule_list_and_takes_file_conditions() {
        run_config_test(|| {
            let cfg = load_config(
                r#"
contexts:
  editor:
    edit:
      - allow:
          default: true
  cleaner:
    delete:
      - deny:
          tags_any: [keep]
      - allow:
          path_prefix: Inbox/
          extensions: [md]
"#,
            )
            .expect("load config");

            assert!(cfg.contexts["editor"].delete.is_empty());
            let delete = &cfg.contexts["cleaner"].delete;
            assert_eq!(delete.len(), 2);
            assert!(delete[0].is_deny());
            assert_eq!(
                delete[1].matcher().unwrap().extensions,
                vec!["md".to_string()]
            );

            let error = load_config(
                "contexts:\n  work:\n    delete:\n      - deny:\n          default: true\n        add_tags: [x]\n",
            )
            .expect_err("delete rules are validated like the other rights");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule {
                    operation: "delete",
                    ..
                }
            ));
        });
    }

    #[test]
    fn the_example_config_is_valid_and_its_admin_context_grants_every_right() {
        let example = include_str!("../config.example.yaml");
        let expanded = regex::Regex::new(r"\$\{[A-Z_]+\}")
            .unwrap()
            .replace_all(example, "example");
        let cfg: AppConfig = serde_yaml::from_str(&expanded).expect("the example parses");
        cfg.validate().expect("the example validates");

        let admin = &cfg.contexts["admin"];
        for (right, rules) in [
            ("read", &admin.read),
            ("create", &admin.create),
            ("edit", &admin.edit),
            ("move", &admin.r#move),
            ("rename", &admin.rename),
            ("delete", &admin.delete),
            ("tag", &admin.tag),
            ("folders.create", &admin.folders.create),
            ("folders.rename", &admin.folders.rename),
            ("folders.move", &admin.folders.r#move),
            ("folders.delete", &admin.folders.delete),
        ] {
            assert!(
                rules.iter().any(|rule| rule.is_allow()),
                "admin must grant {right}"
            );
        }

        // The agent context renames part of what it edits, and deletes nothing.
        let agents = &cfg.contexts["non_personal"];
        assert!(!agents.rename.is_empty());
        assert!(agents.delete.is_empty());
    }

    #[test]
    fn rejects_invalid_glob_and_depth_bounds() {
        run_config_test(|| {
            let error = load_config(
                "contexts:\n  work:\n    folders:\n      create:\n        - allow:\n            path_glob: 'Areas/['\n",
            )
            .expect_err("invalid glob");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule { operation: "folders:create", reason, .. }
                    if reason.contains("invalid path_glob")
            ));

            let error = load_config(
                "contexts:\n  work:\n    folders:\n      move:\n        - allow:\n            min_depth: 4\n            max_depth: 2\n",
            )
            .expect_err("invalid depth bounds");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule { operation: "folders:move", reason, .. }
                    if reason.contains("min_depth 4 exceeds max_depth 2")
            ));
        });
    }

    #[test]
    fn rejects_tag_patterns_outside_tag_rules_and_empty_tag_grants() {
        run_config_test(|| {
            let error = load_config(
                "contexts:\n  work:\n    read:\n      - allow:\n          tag_patterns: ['space/*']\n",
            )
            .expect_err("tag_patterns on read");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule { operation: "read", reason, .. }
                    if reason.contains("only valid on tag rules")
            ));

            let error = load_config(
                "contexts:\n  work:\n    tag:\n      - allow:\n          path_prefix: Areas/\n",
            )
            .expect_err("tag allow without patterns");
            assert!(matches!(
                error,
                ConfigError::InvalidContextRule { operation: "tag", reason, .. }
                    if reason.contains("must declare tag_patterns")
            ));

            load_config(
                "contexts:\n  work:\n    tag:\n      - deny:\n          tags_any: [personal]\n      - allow:\n          tag_patterns: ['space/*']\n",
            )
            .expect("tag deny without patterns is valid");
        });
    }

    #[test]
    fn accepts_lowercase_extension_conditions_on_file_rights() {
        run_config_test(|| {
            let config = load_config(
                "contexts:\n  work:\n    create:\n      - allow:\n          path_prefix: 00New/\n          extensions: [md, base, canvas]\n    read:\n      - allow:\n          extensions: [md, canvas]\n",
            )
            .expect("extension conditions are valid on file rights");
            let create = &config.contexts["work"].create[0];
            assert_eq!(
                create.allow.as_ref().unwrap().extensions,
                vec!["md".to_string(), "base".to_string(), "canvas".to_string()]
            );
        });
    }

    #[test]
    fn rejects_malformed_or_unusable_extension_conditions() {
        run_config_test(|| {
            for (rule, expected) in [
                (
                    "    create:\n      - allow:\n          extensions: [.md]\n",
                    "leading dot",
                ),
                (
                    "    create:\n      - allow:\n          extensions: [MD]\n",
                    "lowercase",
                ),
                (
                    "    create:\n      - allow:\n          extensions: ['']\n",
                    "lowercase",
                ),
                (
                    "    create:\n      - allow:\n          extensions: [md/js]\n",
                    "lowercase",
                ),
                (
                    "    edit:\n      - allow:\n          extensions: [md]\n    folders:\n      create:\n        - allow:\n            extensions: [md]\n",
                    "not valid on folders:create",
                ),
                (
                    "    edit:\n      - allow:\n          extensions: [md]\n    move:\n      - allow:\n          extensions: [md]\n",
                    "not valid on move",
                ),
                (
                    "    edit:\n      - allow:\n          extensions: [md]\n    tag:\n      - allow:\n          tag_patterns: ['space/*']\n          extensions: [md]\n",
                    "not valid on tag",
                ),
            ] {
                let error = load_config(&format!("contexts:\n  work:\n{rule}"))
                    .expect_err("invalid extension condition");
                let message = error.to_string();
                assert!(
                    message.contains(expected),
                    "expected '{expected}' in '{message}'"
                );
            }
        });
    }

    #[test]
    fn rejects_unknown_matcher_and_rule_keys() {
        run_config_test(|| {
            let error = load_config(
                "contexts:\n  work:\n    read:\n      - allow:\n          path_prefx: Notes/\n",
            )
            .expect_err("unknown matcher key");
            assert!(error.to_string().contains("unknown field"), "{}", error);

            let error = load_config(
                "contexts:\n  work:\n    read:\n      - allow:\n          default: true\n        add_tag: [x]\n",
            )
            .expect_err("unknown rule key");
            assert!(error.to_string().contains("unknown field"), "{}", error);
        });
    }

    #[test]
    fn write_limits_must_be_positive() {
        run_config_test(|| {
            let contexts =
                "contexts:\n  admin:\n    read:\n      - allow:\n          default: true\n";
            load_config(&format!("{contexts}writes:\n  max_request_bytes: 0\n"))
                .expect_err("zero body limit");
            load_config(&format!("{contexts}writes:\n  max_opaque_file_bytes: 0\n"))
                .expect_err("zero file limit");
            let config = load_config(&format!(
                "{contexts}writes:\n  max_request_bytes: 20971520\n"
            ))
            .expect("valid");
            assert_eq!(config.writes.max_request_bytes, 20971520);
            assert_eq!(config.writes.max_opaque_file_bytes, 16 * 1024 * 1024);
        });
    }

    #[test]
    fn parses_database_host_for_diagnostics() {
        let cfg = super::DatabaseConfig {
            url: "postgres://postgres:5432/vault_bridge?sslmode=disable".to_string(),
            max_connections: 10,
        };
        assert_eq!(cfg.host_for_diagnostics().as_deref(), Some("postgres"));
        assert!(!cfg.points_to_localhost());
    }

    #[test]
    fn detects_localhost_database_urls() {
        let cfg = super::DatabaseConfig {
            url: "postgres://localhost:5432/vault_bridge".to_string(),
            max_connections: 10,
        };
        assert_eq!(cfg.host_for_diagnostics().as_deref(), Some("localhost"));
        assert!(cfg.points_to_localhost());
    }
}
