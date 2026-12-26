use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::PathBuf;

use axum::extract::DefaultBodyLimit;
use axum::extract::rejection::{JsonRejection, QueryRejection};
use axum::extract::{FromRequest, Path, Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_TYPE, ETAG, IF_NONE_MATCH,
};
use axum::http::{HeaderMap, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;
use tracing::{info, warn};

use crate::api_docs;
use crate::authorization::{AuthContext, ContextName};
use crate::base_query::QueryBaseRequest;
use crate::config::ApiTokenConfig;
use crate::context::AssembleContextRequest;
use crate::error_metadata::{
    ErrorCategory, ErrorMetadata, service_error_metadata, service_error_status,
};
use crate::model::NoteId;
use crate::new_note::{NewNoteRequest, UpdateNoteRequest};
use crate::runtime_config::{AuthConfigSnapshot, RuntimeAuthConfig, RuntimeConfigState};
use crate::search::SearchMode;
use crate::service::{
    CreateVaultFolderRequest, DeleteVaultFileRequest, MoveVaultFileRequest, MoveVaultFolderRequest,
    RenameVaultFileRequest, RenameVaultFolderRequest, ServiceError, VaultBridgeService,
};
use crate::store::{
    MAX_GRAPH_TRAVERSAL_DEPTH, MAX_NOTE_LIST_LIMIT, NeighborDirection, NoteTimeFilter,
    QueryNotesRequest, StatusResponse,
};
use crate::vault_export::{MarkdownExportError, MarkdownExportResponse};

#[derive(Clone, Debug)]
pub struct AppState {
    pub service: VaultBridgeService,
    pub api_tokens: ApiTokenState,
    pub mcp: Option<crate::mcp::McpState>,
    pub runtime_config: RuntimeConfigState,
}

impl AppState {
    #[cfg(test)]
    pub async fn with_seed_data() -> Self {
        let config = crate::config::AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let store =
            crate::store::VaultStore::new_with_auth_config(20, runtime_config.auth_config());
        store.seed_example_data().await;
        Self {
            service: VaultBridgeService::new_for_tests(store),
            api_tokens: ApiTokenState::default(),
            mcp: None,
            runtime_config,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ApiTokenState {
    token_file: Option<PathBuf>,
    token_dir: Option<PathBuf>,
    inline_tokens: Vec<(String, String)>,
    auth_config: RuntimeAuthConfig,
}

#[derive(Clone, Debug)]
struct ApiTokenIdentity {
    token: String,
    auth: AuthContext,
}

impl ApiTokenState {
    pub fn new(
        token_file: Option<PathBuf>,
        token_dir: Option<PathBuf>,
        tokens: BTreeMap<String, ApiTokenConfig>,
    ) -> Self {
        let snapshot = AuthConfigSnapshot {
            api_tokens: tokens,
            ..AuthConfigSnapshot::default()
        };
        Self {
            token_file,
            token_dir,
            inline_tokens: Vec::new(),
            auth_config: RuntimeAuthConfig::new(snapshot),
        }
    }

    pub fn new_with_auth_config(
        token_file: Option<PathBuf>,
        token_dir: Option<PathBuf>,
        auth_config: RuntimeAuthConfig,
    ) -> Self {
        Self {
            token_file,
            token_dir,
            inline_tokens: Vec::new(),
            auth_config,
        }
    }

    pub fn from_env(tokens: BTreeMap<String, ApiTokenConfig>) -> Self {
        let token_file = std::env::var("API_TOKEN_FILE")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let token_dir = std::env::var("API_TOKEN_DIR")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);

        Self::new(token_file, token_dir, tokens)
    }

    pub fn from_env_with_auth_config(auth_config: RuntimeAuthConfig) -> Self {
        let token_file = std::env::var("API_TOKEN_FILE")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let token_dir = std::env::var("API_TOKEN_DIR")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);

        Self::new_with_auth_config(token_file, token_dir, auth_config)
    }

    pub fn for_tests(
        entries: impl IntoIterator<Item = (&'static str, &'static str, &'static str)>,
    ) -> Self {
        let mut tokens = BTreeMap::new();
        let mut token_identities = Vec::new();
        for (name, token, context) in entries {
            tokens.insert(
                name.to_string(),
                ApiTokenConfig {
                    context: context.to_string(),
                },
            );
            token_identities.push((name.to_string(), token.to_string()));
        }
        Self {
            token_file: None,
            token_dir: None,
            inline_tokens: token_identities,
            auth_config: RuntimeAuthConfig::new(AuthConfigSnapshot {
                api_tokens: tokens,
                ..AuthConfigSnapshot::default()
            }),
        }
    }

    fn read_token_file(path: &std::path::Path) -> Option<String> {
        let contents = std::fs::read_to_string(path).ok()?;
        let token = contents.trim().to_string();
        if token.is_empty() { None } else { Some(token) }
    }

    async fn expected_tokens(&self) -> Vec<ApiTokenIdentity> {
        let mut tokens = Vec::new();
        let snapshot = self.auth_config.snapshot().await;

        if let Some(dir) = self.token_dir.as_ref()
            && let Ok(entries) = std::fs::read_dir(dir)
        {
            let mut paths = entries
                .filter_map(|entry| entry.ok().map(|entry| entry.path()))
                .filter(|path| path.is_file())
                .collect::<Vec<_>>();
            paths.sort();
            for path in paths {
                if let Some(token) = Self::read_token_file(&path)
                    && !tokens
                        .iter()
                        .any(|identity: &ApiTokenIdentity| identity.token == token)
                    && let Some(identity) =
                        self.identity_for_token_path(&snapshot.api_tokens, &path, token)
                {
                    tokens.push(identity);
                }
            }
        }

        if let Some(path) = self.token_file.as_ref()
            && let Some(token) = Self::read_token_file(path)
            && !tokens
                .iter()
                .any(|identity: &ApiTokenIdentity| identity.token == token)
            && let Some(identity) = self.identity_for_token_path(&snapshot.api_tokens, path, token)
        {
            tokens.push(identity);
        }

        for (name, token) in &self.inline_tokens {
            if !tokens
                .iter()
                .any(|identity: &ApiTokenIdentity| identity.token == *token)
                && let Some(identity) =
                    Self::identity_for_token(&snapshot.api_tokens, name.clone(), token.clone())
            {
                tokens.push(identity);
            }
        }

        tokens
    }

    fn identity_for_token_path(
        &self,
        token_config: &BTreeMap<String, ApiTokenConfig>,
        path: &std::path::Path,
        token: String,
    ) -> Option<ApiTokenIdentity> {
        let name = path.file_stem()?.to_str()?.to_string();
        Self::identity_for_token(token_config, name, token)
    }

    fn identity_for_token(
        token_config: &BTreeMap<String, ApiTokenConfig>,
        name: String,
        token: String,
    ) -> Option<ApiTokenIdentity> {
        let config = token_config.get(&name)?;
        Some(ApiTokenIdentity {
            token,
            auth: AuthContext::new(
                ContextName::new(config.context.clone()),
                format!("api_token:{name}"),
            ),
        })
    }

    async fn authorize(&self, token: &str) -> Option<AuthContext> {
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        self.expected_tokens()
            .await
            .into_iter()
            .find(|identity| identity.token == token)
            .map(|identity| identity.auth)
    }
}

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("unauthorized")]
    Unauthorized,
    #[error("not found")]
    NotFound,
    #[error("upload URL is unknown, used or expired")]
    UploadUrlSpent,
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("too many requests: {0}")]
    TooManyRequests(String),
    #[error("payload too large: {0}")]
    PayloadTooLarge(String),
    #[error("service unavailable: {0}")]
    Unavailable(String),
    #[error("internal error: {0}")]
    Internal(String),
    #[error(transparent)]
    Service(#[from] ServiceError),
}

#[derive(Debug, Serialize)]
struct ApiErrorResponse {
    error: String,
    #[serde(flatten)]
    metadata: ErrorMetadata,
}

impl ApiError {
    fn status(&self) -> StatusCode {
        match self {
            Self::Unauthorized => StatusCode::UNAUTHORIZED,
            Self::NotFound | Self::UploadUrlSpent => StatusCode::NOT_FOUND,
            Self::BadRequest(_) => StatusCode::BAD_REQUEST,
            Self::Forbidden(_) => StatusCode::FORBIDDEN,
            Self::Conflict(_) => StatusCode::CONFLICT,
            Self::TooManyRequests(_) => StatusCode::TOO_MANY_REQUESTS,
            Self::PayloadTooLarge(_) => StatusCode::PAYLOAD_TOO_LARGE,
            Self::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            Self::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            Self::Service(error) => service_error_status(error),
        }
    }

    fn legacy_error(&self) -> String {
        match self {
            Self::Unauthorized => "unauthorized".to_string(),
            Self::NotFound => "not found".to_string(),
            Self::UploadUrlSpent => self.to_string(),
            Self::BadRequest(message)
            | Self::Forbidden(message)
            | Self::Conflict(message)
            | Self::TooManyRequests(message)
            | Self::PayloadTooLarge(message)
            | Self::Unavailable(message)
            | Self::Internal(message) => message.clone(),
            Self::Service(error) => service_error_legacy_error(error),
        }
    }

    fn metadata(&self) -> ErrorMetadata {
        match self {
            Self::Unauthorized => ErrorMetadata::new(
                ErrorCategory::Permission,
                false,
                "unauthorized",
                "API key is missing or invalid for this REST endpoint",
            )
            .with_http_status(401),
            Self::NotFound => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "resource not found",
                "The requested note or graph resource is not visible to this context",
            )
            .with_http_status(404),
            Self::UploadUrlSpent => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "upload URL not usable",
                "This upload URL is unknown, already used or expired; ask for a new one with the create_image_upload_url MCP tool",
            )
            .with_http_status(404),
            Self::BadRequest(message) => {
                ErrorMetadata::new(ErrorCategory::Validation, false, "bad request", message)
                    .with_http_status(400)
            }
            Self::Forbidden(message) => ErrorMetadata::new(
                ErrorCategory::Permission,
                false,
                "permission denied",
                message,
            )
            .with_http_status(403),
            Self::Conflict(message) => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "resource already exists",
                message,
            )
            .with_http_status(409),
            Self::TooManyRequests(message) => ErrorMetadata::new(
                ErrorCategory::Transient,
                true,
                "export already running",
                message,
            )
            .with_http_status(429),
            Self::PayloadTooLarge(message) => ErrorMetadata::new(
                ErrorCategory::Validation,
                false,
                "payload too large",
                message,
            )
            .with_http_status(413),
            Self::Unavailable(message) => ErrorMetadata::new(
                ErrorCategory::Transient,
                true,
                "service unavailable",
                message,
            )
            .with_http_status(503),
            Self::Internal(message) => ErrorMetadata::new(
                ErrorCategory::Transient,
                true,
                "internal server error",
                message,
            )
            .with_http_status(500),
            Self::Service(error) => service_error_metadata(error, None),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let metadata = self.metadata();
        let status = self.status();
        let retry_after = metadata.retry_after_seconds();
        let body = ApiErrorResponse {
            error: self.legacy_error(),
            metadata,
        };

        let mut response = (status, Json(body)).into_response();
        if let Some(seconds) = retry_after {
            if let Ok(value) = HeaderValue::from_str(&seconds.to_string()) {
                response
                    .headers_mut()
                    .insert(axum::http::header::RETRY_AFTER, value);
            }
        }
        response
    }
}

fn service_error_legacy_error(error: &ServiceError) -> String {
    match error {
        ServiceError::NotFound => "not found".to_string(),
        ServiceError::AmbiguousReference { .. } => "ambiguous reference".to_string(),
        ServiceError::Forbidden => "forbidden".to_string(),
        ServiceError::HeadlessNotPaired => "headless OBTS client is not paired".to_string(),
        ServiceError::IndexCatchingUp => "vault index is catching up".to_string(),
        ServiceError::BadRequest(message) => message.clone(),
        ServiceError::Write(error) => match error {
            crate::new_note::WriteError::NotFound { .. } => "not found".to_string(),
            other => other.to_string(),
        },
        ServiceError::FilesystemWrite(crate::filesystem::FilesystemError::Changed { .. }) => {
            "the vault file changed after it was read".to_string()
        }
        ServiceError::FilesystemWrite(error) => error.to_string(),
        ServiceError::Headless(_) => service_error_metadata(error, None).message().to_string(),
    }
}

#[derive(Debug, Deserialize)]
struct HeadlessCommandRequest {
    command: String,
    #[serde(default)]
    arguments: Value,
}

async fn headless_command(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<HeadlessCommandRequest>, JsonRejection>,
) -> Result<Json<Value>, ApiError> {
    let auth = authorize_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let result = state
        .service
        .headless_command(&auth, request.command.trim(), request.arguments)
        .await?;
    Ok(Json(result))
}

#[derive(Debug, Deserialize)]
struct SearchParams {
    q: String,
    #[serde(default)]
    mode: Option<SearchMode>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct RecentParams {
    #[serde(default)]
    since: Option<String>,
    #[serde(default)]
    last_n_days: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct TimeFilterParams {
    #[serde(default)]
    created_after: Option<String>,
    #[serde(default)]
    created_before: Option<String>,
    #[serde(default)]
    updated_after: Option<String>,
    #[serde(default)]
    updated_before: Option<String>,
}

#[derive(Debug, Deserialize)]
struct NeighborsParams {
    #[serde(default)]
    depth: Option<usize>,
    #[serde(default)]
    direction: Option<NeighborDirection>,
}

#[derive(Debug, Deserialize)]
struct PathParams {
    from: String,
    to: String,
}

#[derive(Debug, Deserialize)]
struct GetNoteLookupRequest {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct VaultFileReadParams {
    #[serde(default)]
    include_images: bool,
    #[serde(default)]
    include_content: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct VaultExportParams {
    #[serde(default)]
    include: Option<String>,
}

pub async fn serve(state: AppState, addr: SocketAddr) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(addr).await?;
    info!("obts_bridge listening on {}", addr);
    axum::serve(listener, app_router(state)).await?;
    Ok(())
}

pub fn app_router(state: AppState) -> Router {
    let mcp_state = state.mcp.clone();
    let body_limit = state.runtime_config.writes_config().max_request_bytes;
    let write_body_limit = DefaultBodyLimit::max(body_limit);
    let mut router = Router::new()
        .route("/api/v1/notes/recent", get(recent_notes))
        .route("/api/v1/notes/query", post(query_notes))
        .route("/api/v1/base/query", post(query_base))
        .route("/api/v1/notes/get", post(get_note_lookup))
        .route("/api/v1/notes", post(create_note))
        .route("/api/v1/notes/{*id}", get(get_note).put(update_note))
        .route(
            "/api/v1/vault-files",
            post(create_vault_file_endpoint).layer(write_body_limit),
        )
        .route("/api/v1/vault-files/move", post(move_vault_file_endpoint))
        .route(
            "/api/v1/vault-files/rename",
            post(rename_vault_file_endpoint),
        )
        .route(
            "/api/v1/vault-files/delete",
            post(delete_vault_file_endpoint),
        )
        .route(
            "/api/v1/vault-files/tags",
            post(update_vault_file_tags_endpoint),
        )
        .route(
            "/api/v1/vault-changes",
            post(apply_vault_changes_endpoint).layer(write_body_limit),
        )
        .route("/api/v1/vault-folders", post(create_vault_folder_endpoint))
        .route(
            "/api/v1/vault-folders/rename",
            post(rename_vault_folder_endpoint),
        )
        .route(
            "/api/v1/vault-folders/move",
            post(move_vault_folder_endpoint),
        )
        .route(
            "/api/v1/vault-folders/{*path}",
            delete(delete_vault_folder_endpoint),
        )
        .route(
            "/api/v1/vault-files/export",
            get(export_vault_files_endpoint),
        )
        .route(
            "/api/v1/vault-files/{*id}",
            get(get_vault_file_endpoint)
                .put(edit_vault_file_endpoint)
                .layer(write_body_limit),
        )
        .route("/api/v1/image-uploads/{token}", put(upload_image_endpoint))
        .route("/api/v1/search", get(search_notes))
        .route("/api/v1/neighbors/{*id}", get(get_neighbors))
        .route("/api/v1/backlinks/{*id}", get(get_backlinks))
        .route("/api/v1/assemble-context", post(assemble_context_endpoint))
        .route("/api/v1/graph/path", get(find_path))
        .route("/api/v1/tags", get(list_tags))
        .route("/api/v1/admin/headless/command", post(headless_command))
        .route("/health/live", get(liveness))
        .route("/health/ready", get(readiness))
        .route("/api/v1/status", get(status))
        .route("/api/v1/metrics", get(metrics))
        .merge(api_docs::router::<AppState>())
        .with_state(state.clone());
    if let Some(mcp_state) = mcp_state {
        router = router.merge(crate::mcp::app_router(mcp_state));
    }
    router.layer(middleware::from_fn_with_state(state, freshness_headers))
}

async fn freshness_headers(
    State(_state): State<AppState>,
    request: Request<axum::body::Body>,
    next: Next,
) -> Response {
    let (mut response, freshness) = crate::service::with_read_sync_status(next.run(request)).await;
    if response.status().is_success()
        && let Some(freshness) = freshness
    {
        response
            .headers_mut()
            .insert("x-obts-sync", HeaderValue::from_static(freshness));
    }
    response
}

async fn auth_from_headers(state: &AppState, headers: &HeaderMap) -> Result<AuthContext, ApiError> {
    authorize_from_headers(state, headers).await
}

async fn authorize_from_headers(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AuthContext, ApiError> {
    let key = api_key_from_headers(headers).ok_or(ApiError::Unauthorized)?;
    state
        .api_tokens
        .authorize(key)
        .await
        .ok_or(ApiError::Unauthorized)
}

fn decode_json<T>(payload: Result<Json<T>, JsonRejection>) -> Result<T, ApiError> {
    decode_json_body(payload, None)
}

/// Decodes a JSON body of a write route, naming the configured body limit in the
/// 413 a caller gets when the body is too large.
fn decode_write_json<T>(
    state: &AppState,
    payload: Result<Json<T>, JsonRejection>,
) -> Result<T, ApiError> {
    decode_json_body(
        payload,
        Some(state.runtime_config.writes_config().max_request_bytes),
    )
}

fn decode_json_body<T>(
    payload: Result<Json<T>, JsonRejection>,
    body_limit_bytes: Option<usize>,
) -> Result<T, ApiError> {
    let Json(payload) = payload.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            let limit = match body_limit_bytes {
                Some(limit) => {
                    format!("the configured writes.max_request_bytes limit of {limit} bytes")
                }
                None => "the configured request body limit".to_string(),
            };
            return ApiError::PayloadTooLarge(format!(
                "the request body exceeds {limit}; send fewer or smaller items, or raise the limit"
            ));
        }
        ApiError::BadRequest(rejection.body_text())
    })?;
    Ok(payload)
}

fn decode_query<T>(query: Result<Query<T>, QueryRejection>) -> Result<T, ApiError> {
    let Query(query) = query.map_err(|rejection| ApiError::BadRequest(rejection.body_text()))?;
    Ok(query)
}

async fn get_note(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<crate::model::Note>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let note_id = state
        .service
        .resolve_file_id(&auth, &id)
        .await
        .map_err(map_service_error)?;
    let note = state
        .service
        .get_note(&auth, &note_id)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/notes/{id}",
        &json!({"id": note_id}),
        std::slice::from_ref(&note.id),
    )
    .await;
    Ok(Json(note))
}

async fn get_note_lookup(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<GetNoteLookupRequest>, JsonRejection>,
) -> Result<Json<crate::model::Note>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let note = if let Some(id) = request
        .id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        let note_id = state
            .service
            .resolve_file_id(&auth, id)
            .await
            .map_err(map_service_error)?;
        state.service.get_note(&auth, &note_id).await
    } else if let Some(title) = request
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
    {
        state.service.get_note_by_title(&auth, title).await
    } else {
        return Err(ApiError::BadRequest(
            "either id or title is required".to_string(),
        ));
    }
    .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/notes/get",
        &json!({"id": note.id}),
        std::slice::from_ref(&note.id),
    )
    .await;
    Ok(Json(note))
}

async fn search_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<SearchParams>, QueryRejection>,
) -> Result<Json<crate::search::SearchResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    if params.q.trim().is_empty() {
        return Err(ApiError::BadRequest("q is required".to_string()));
    }
    let mode = params.mode.unwrap_or_default();
    let limit = params.limit.unwrap_or(20).min(50);
    let response = state
        .service
        .search(&auth, &params.q, mode, limit)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .results
        .iter()
        .map(|hit| hit.id.clone())
        .collect::<Vec<_>>();
    log_access(
        &state,
        &auth,
        "/api/v1/search",
        &json!({"q": params.q, "mode": mode, "limit": limit}),
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn recent_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<RecentParams>, QueryRejection>,
) -> Result<Json<crate::store::RecentNotesResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    let since = parse_datetime_option(params.since.as_deref())?;
    let limit = params.limit.unwrap_or(20).min(MAX_NOTE_LIST_LIMIT);
    let response = state
        .service
        .recent_notes(&auth, since, params.last_n_days, limit)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .notes
        .iter()
        .map(|note| note.id.clone())
        .collect::<Vec<_>>();
    log_access(
        &state,
        &auth,
        "/api/v1/notes/recent",
        &json!({"since": since, "last_n_days": params.last_n_days, "limit": limit}),
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn query_notes(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<QueryNotesRequest>, JsonRejection>,
) -> Result<Json<crate::store::RecentNotesResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let request_log = json!(&request);
    let response = state
        .service
        .query_notes(&auth, request)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .notes
        .iter()
        .map(|note| note.id.clone())
        .collect::<Vec<_>>();
    log_access(&state, &auth, "/api/v1/notes/query", &request_log, &ids).await;
    Ok(Json(response))
}

async fn query_base(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<QueryBaseRequest>, JsonRejection>,
) -> Result<Json<crate::base_query::QueryBaseResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let request_log = json!(&request);
    let response = state
        .service
        .query_base(&auth, request)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .rows
        .iter()
        .map(|row| row.note_id.clone())
        .collect::<Vec<_>>();
    log_access(&state, &auth, "/api/v1/base/query", &request_log, &ids).await;
    Ok(Json(response))
}

async fn get_neighbors(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    query: Result<Query<NeighborsParams>, QueryRejection>,
) -> Result<Json<crate::store::NeighborsResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    let note_id = state
        .service
        .resolve_file_id(&auth, &id)
        .await
        .map_err(map_service_error)?;
    let depth = params
        .depth
        .unwrap_or(1)
        .clamp(1, MAX_GRAPH_TRAVERSAL_DEPTH);
    let direction = params.direction.unwrap_or_default();
    let response = state
        .service
        .neighbors(&auth, &note_id, depth, direction)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .nodes
        .iter()
        .map(|node| node.id.clone())
        .collect::<Vec<_>>();
    log_access(
        &state,
        &auth,
        "/api/v1/neighbors/{id}",
        &json!({"id": note_id, "depth": depth, "direction": direction}),
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn get_backlinks(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<crate::store::BacklinksResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let note_id = state
        .service
        .resolve_file_id(&auth, &id)
        .await
        .map_err(map_service_error)?;
    let response = state
        .service
        .backlinks(&auth, &note_id)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .backlinks
        .iter()
        .map(|entry| entry.id.clone())
        .collect::<Vec<_>>();
    log_access(
        &state,
        &auth,
        "/api/v1/backlinks/{id}",
        &json!({"id": note_id}),
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn assemble_context_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<AssembleContextRequest>, JsonRejection>,
) -> Result<Json<crate::context::AssembleContextResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let mut request = decode_json(payload)?;
    let request_log = serde_json::to_value(&request).unwrap_or_else(|_| json!({}));
    let mut seeds = Vec::with_capacity(request.seeds.len());
    for seed in std::mem::take(&mut request.seeds) {
        seeds.push(
            state
                .service
                .resolve_file_id(&auth, seed.as_str())
                .await
                .map_err(map_service_error)?,
        );
    }
    request.seeds = seeds;
    let response = state
        .service
        .assemble_context(&auth, request)
        .await
        .map_err(map_service_error)?;
    let ids = response
        .notes
        .iter()
        .map(|note| note.id.clone())
        .collect::<Vec<_>>();
    log_access(
        &state,
        &auth,
        "/api/v1/assemble-context",
        &request_log,
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn find_path(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<PathParams>, QueryRejection>,
) -> Result<Json<crate::store::PathResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    let from = NoteId::new(params.from);
    let to = NoteId::new(params.to);
    let response = state
        .service
        .shortest_path(&auth, &from, &to)
        .await
        .map_err(map_service_error)?;
    let ids = response.path.clone().unwrap_or_default();
    log_access(
        &state,
        &auth,
        "/api/v1/graph/path",
        &json!({"from": from, "to": to}),
        &ids,
    )
    .await;
    Ok(Json(response))
}

async fn list_tags(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<TimeFilterParams>, QueryRejection>,
) -> Result<Json<crate::store::TagsResponse>, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    let filter = parse_time_filter(params)?;
    let request_log = json!(&filter);
    let response = state
        .service
        .list_tags(&auth, filter)
        .await
        .map_err(map_service_error)?;
    log_access(&state, &auth, "/api/v1/tags", &request_log, &[]).await;
    Ok(Json(response))
}

async fn create_note(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<NewNoteRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .create_note(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/notes",
        &json!({"id": response.id}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn update_note(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<UpdateNoteRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let note_id = state
        .service
        .resolve_file_id(&auth, &id)
        .await
        .map_err(map_service_error)?;
    let response = state
        .service
        .update_note(&auth, &note_id, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/notes/{id}",
        &json!({"id": response.id, "action": "update"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn create_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<NewNoteRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_write_json(&state, payload)?;
    let response = state
        .service
        .create_vault_file(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files",
        &json!({"id": response.id}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn export_vault_files_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    query: Result<Query<VaultExportParams>, QueryRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    if params.include.as_deref().unwrap_or("markdown") != "markdown" {
        return Err(ApiError::BadRequest(
            "include must be exactly 'markdown'; binary assets are not supported".to_string(),
        ));
    }
    let if_none_match = headers
        .get_all(IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok().map(ToOwned::to_owned))
        .collect::<Vec<_>>();
    let export = state
        .service
        .export_markdown(&auth, &if_none_match)
        .await
        .map_err(map_export_error)?;
    let (metadata, not_modified) = match &export {
        MarkdownExportResponse::NotModified(metadata) => (metadata, true),
        MarkdownExportResponse::Archive(archive) => (&archive.metadata, false),
    };
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/export",
        &json!({
            "include": "markdown",
            "export_revision": metadata.export_revision,
            "exported_markdown_files": metadata.exported_markdown_files,
            "unavailable_markdown_files": metadata.unavailable_markdown_files,
            "policy_filtered_markdown_files": "omitted_without_disclosing_paths_or_counts",
            "not_modified": not_modified,
        }),
        &[],
    )
    .await;

    let etag = metadata.etag.clone();
    let mut response = match export {
        MarkdownExportResponse::NotModified(_) => StatusCode::NOT_MODIFIED.into_response(),
        MarkdownExportResponse::Archive(archive) => {
            let (body, size) = archive.into_body().map_err(map_export_error)?;
            let mut response = Response::new(body);
            response
                .headers_mut()
                .insert(CONTENT_TYPE, HeaderValue::from_static("application/zip"));
            response.headers_mut().insert(
                CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"vault-markdown-export.zip\""),
            );
            response.headers_mut().insert(
                CONTENT_LENGTH,
                HeaderValue::from_str(&size.to_string())
                    .map_err(|_| ApiError::Internal("could not encode export size".to_string()))?,
            );
            response
        }
    };
    response.headers_mut().insert(
        ETAG,
        HeaderValue::from_str(&etag)
            .map_err(|_| ApiError::Internal("could not encode export ETag".to_string()))?,
    );
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
    Ok(response)
}

fn map_export_error(error: MarkdownExportError) -> ApiError {
    match error {
        MarkdownExportError::Busy => ApiError::TooManyRequests(error.to_string()),
        MarkdownExportError::LimitExceeded { .. } => ApiError::PayloadTooLarge(error.to_string()),
        MarkdownExportError::IndexCatchingUp => {
            ApiError::Unavailable("vault index is not current".to_string())
        }
        MarkdownExportError::Source(_)
        | MarkdownExportError::Projection(_)
        | MarkdownExportError::SnapshotChanged => {
            warn!("policy-aware Markdown export source became unavailable");
            ApiError::Unavailable("vault export source is unavailable".to_string())
        }
        MarkdownExportError::DuplicatePath(_)
        | MarkdownExportError::InvalidPath(_)
        | MarkdownExportError::Serialize(_)
        | MarkdownExportError::Zip(_)
        | MarkdownExportError::Io(_)
        | MarkdownExportError::Task(_) => {
            warn!("failed to build policy-aware Markdown export");
            ApiError::Internal("could not build vault export".to_string())
        }
    }
}

async fn get_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    query: Result<Query<VaultFileReadParams>, QueryRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let params = decode_query(query)?;
    let resolved = state
        .service
        .resolve_file_reference(&auth, &id)
        .await
        .map_err(map_service_error)?;
    if crate::images::is_image_path(resolved.id.as_str()) {
        if params.include_images || params.include_content {
            return Err(ApiError::BadRequest(
                "include_images and include_content do not apply to an image attachment"
                    .to_string(),
            ));
        }
        if resolved.selection.is_some() {
            return Err(ApiError::BadRequest(
                "an image is read whole; drop lines= or nodes= from the reference".to_string(),
            ));
        }
        let asset = state
            .service
            .get_vault_asset(&auth, &resolved)
            .await
            .map_err(map_service_error)?;
        log_access(
            &state,
            &auth,
            "/api/v1/vault-files/{id}",
            &json!({"id": resolved.id, "file_type": "image"}),
            std::slice::from_ref(&resolved.id),
        )
        .await;
        let etag = asset.revision.clone();
        let if_none_match = headers
            .get_all(IF_NONE_MATCH)
            .iter()
            .filter_map(|value| value.to_str().ok().map(ToOwned::to_owned))
            .collect::<Vec<_>>();
        let mut response = if crate::vault_export::if_none_match_matches(&if_none_match, &etag) {
            StatusCode::NOT_MODIFIED.into_response()
        } else {
            let mut response = Response::new(axum::body::Body::from(asset.image.bytes.clone()));
            response.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_str(&asset.mime_type)
                    .map_err(|_| ApiError::Internal("invalid image content type".to_string()))?,
            );
            response.headers_mut().insert(
                CONTENT_LENGTH,
                HeaderValue::from_str(&asset.size_bytes.to_string())
                    .map_err(|_| ApiError::Internal("could not encode image size".to_string()))?,
            );
            response
        };
        response.headers_mut().insert(
            ETAG,
            HeaderValue::from_str(&etag)
                .map_err(|_| ApiError::Internal("could not encode image ETag".to_string()))?,
        );
        response
            .headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("private, no-cache"));
        return Ok(response);
    }
    let read = state
        .service
        .read_vault_file(
            &auth,
            resolved,
            crate::service::VaultFileReadOptions {
                include_content: params.include_content,
                include_images: params.include_images,
            },
        )
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/{id}",
        &json!({
            "id": read.read.id,
            "include_images": params.include_images,
            "include_content": params.include_content,
        }),
        std::slice::from_ref(&read.read.id),
    )
    .await;
    Ok(Json(read.read).into_response())
}

async fn edit_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    payload: Result<Json<UpdateNoteRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_write_json(&state, payload)?;
    let file_id = state
        .service
        .resolve_file_id(&auth, &id)
        .await
        .map_err(map_service_error)?;
    let response = state
        .service
        .edit_vault_file(&auth, &file_id, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/{id}",
        &json!({"id": response.id, "action": "edit"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

/// Stores the raw bytes of one image. The token in the URL is the whole
/// credential: the `create_image_upload_url` MCP tool issues it for one path,
/// and it works for one request.
async fn upload_image_endpoint(
    State(state): State<AppState>,
    Path(token): Path<String>,
    headers: HeaderMap,
    mut request: Request<axum::body::Body>,
) -> Result<Response, ApiError> {
    let header = |name| headers.get(name).and_then(|value| value.to_str().ok());
    // The token is checked before a single byte of the body is read.
    let upload = state
        .service
        .claim_image_upload(
            &token,
            header(CONTENT_TYPE),
            header(CONTENT_LENGTH).and_then(|value| value.parse().ok()),
        )
        .ok_or(ApiError::UploadUrlSpent)?
        .map_err(map_service_error)?;
    DefaultBodyLimit::max(upload.max_bytes).apply(&mut request);
    let bytes = axum::body::Bytes::from_request(request, &state)
        .await
        .map_err(|rejection| {
            if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
                ApiError::PayloadTooLarge(format!(
                    "this upload takes at most {} bytes",
                    upload.max_bytes
                ))
            } else {
                ApiError::BadRequest(rejection.body_text())
            }
        })?;
    let auth = upload.auth.clone();
    let response = state
        .service
        .store_image_upload(upload, bytes.into())
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/image-uploads/{token}",
        &json!({"id": response.id, "status": response.status}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn move_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<MoveVaultFileRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .move_vault_file(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/move",
        &json!({"id": response.id, "action": "move"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn rename_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<RenameVaultFileRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .rename_vault_file(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/rename",
        &json!({"id": response.id, "action": "rename"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn delete_vault_file_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<DeleteVaultFileRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .delete_vault_file(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/delete",
        &json!({"id": response.id, "action": "delete"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn apply_vault_changes_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<crate::batch_api::ApplyVaultChangesRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_write_json(&state, payload)?;
    let response = state
        .service
        .apply_vault_changes(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-changes",
        &json!({
            "batch_id": response.batch_id,
            "dry_run": response.dry_run,
            "items_applied": response.items_applied,
        }),
        &[],
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn update_vault_file_tags_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<crate::new_note::UpdateVaultFileTagsRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .update_vault_file_tags(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-files/tags",
        &json!({"id": response.id, "action": "tags"}),
        std::slice::from_ref(&response.id),
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn create_vault_folder_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<CreateVaultFolderRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .create_vault_folder(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-folders",
        &json!({"action": "create"}),
        &[],
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn rename_vault_folder_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<RenameVaultFolderRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .rename_vault_folder(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-folders/rename",
        &json!({"action": "rename"}),
        &[],
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn move_vault_folder_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<MoveVaultFolderRequest>, JsonRejection>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let request = decode_json(payload)?;
    let response = state
        .service
        .move_vault_folder(&auth, request)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-folders/move",
        &json!({"action": "move"}),
        &[],
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

async fn delete_vault_folder_endpoint(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(path): Path<String>,
) -> Result<Response, ApiError> {
    let auth = auth_from_headers(&state, &headers).await?;
    let response = state
        .service
        .delete_vault_folder(&auth, &path)
        .await
        .map_err(map_service_error)?;
    log_access(
        &state,
        &auth,
        "/api/v1/vault-folders/{path}",
        &json!({"action": "delete"}),
        &[],
    )
    .await;
    Ok(write_response(response.local_projection, response))
}

fn write_response<T: Serialize>(local_projection: &str, response: T) -> Response {
    let status = if local_projection == "pending" {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    (status, Json(response)).into_response()
}

async fn liveness() -> impl IntoResponse {
    (StatusCode::OK, Json(json!({"status": "ok"})))
}

async fn readiness(State(state): State<AppState>) -> Response {
    let status = state.service.status().await;
    let http_status = if status.status == "ok" {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        http_status,
        Json(json!({
            "status": status.status,
            "dependencies": status.dependencies,
            "writeProjection": status.write_projection,
        })),
    )
        .into_response()
}

// Status and metrics report degraded readiness instead of being gated on it:
// operators and alerting need them most while the projection is catching up or
// the headless child is down.
async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<StatusResponse>, ApiError> {
    let auth = authorize_from_headers(&state, &headers).await?;
    let mut response = state.service.status().await;
    if auth.context.as_str() != "admin" {
        for entry in &mut response.filesystem_projection.quarantined {
            entry.path = None;
        }
    }
    response.config_reload = state.runtime_config.reload_status().await;
    log_access(&state, &auth, "/api/v1/status", &json!({}), &[]).await;
    Ok(Json(response))
}

async fn metrics(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    let auth = authorize_from_headers(&state, &headers).await?;
    metrics_response(&state, auth.context.as_str()).await
}

async fn log_access(
    state: &AppState,
    auth: &AuthContext,
    endpoint: &str,
    query_params: &serde_json::Value,
    returned_ids: &[NoteId],
) {
    state
        .service
        .store
        .log_access(
            auth.context.as_str(),
            endpoint,
            query_params,
            returned_ids,
            0,
        )
        .await;
}

async fn metrics_response(state: &AppState, auth_context: &str) -> Result<Response, ApiError> {
    let mut status = state.service.status().await;
    status.config_reload = state.runtime_config.reload_status().await;
    let body = render_prometheus_metrics(&status);

    state
        .service
        .store
        .log_access(auth_context, "/api/v1/metrics", &json!({}), &[], 0)
        .await;

    Ok((
        [(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        body,
    )
        .into_response())
}

fn api_key_from_headers(headers: &HeaderMap) -> Option<&str> {
    headers
        .get("x-api-key")
        .or_else(|| headers.get("X-Api-Key"))
        .and_then(|value| value.to_str().ok())
}

fn map_service_error(error: ServiceError) -> ApiError {
    ApiError::Service(error)
}

fn parse_datetime_option(value: Option<&str>) -> Result<Option<DateTime<Utc>>, ApiError> {
    parse_named_datetime_option("since", value)
}

fn parse_named_datetime_option(
    field: &str,
    value: Option<&str>,
) -> Result<Option<DateTime<Utc>>, ApiError> {
    match value {
        None => Ok(None),
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .map(|dt| Some(dt.with_timezone(&Utc)))
            .map_err(|_| ApiError::BadRequest(format!("{field} must be RFC3339"))),
    }
}

fn parse_time_filter(params: TimeFilterParams) -> Result<NoteTimeFilter, ApiError> {
    Ok(NoteTimeFilter {
        updated_strictly_after: None,
        created_after: parse_named_datetime_option(
            "created_after",
            params.created_after.as_deref(),
        )?,
        created_before: parse_named_datetime_option(
            "created_before",
            params.created_before.as_deref(),
        )?,
        updated_after: parse_named_datetime_option(
            "updated_after",
            params.updated_after.as_deref(),
        )?,
        updated_before: parse_named_datetime_option(
            "updated_before",
            params.updated_before.as_deref(),
        )?,
    })
}

fn render_prometheus_metrics(status: &StatusResponse) -> String {
    let image_tag = std::env::var("OBTS_BRIDGE_IMAGE_TAG").ok();
    let git_commit = std::env::var("OBTS_BRIDGE_GIT_COMMIT").ok();
    let mut lines = vec![
        "# HELP obts_bridge_build_info Build and deployment metadata for the OBTS Bridge API process.".to_string(),
        "# TYPE obts_bridge_build_info gauge".to_string(),
        build_info_metric_line(
            env!("CARGO_PKG_VERSION"),
            image_tag.as_deref(),
            git_commit.as_deref(),
        ),
        "# HELP obts_bridge_dependency_up Whether a required service dependency is available.".to_string(),
        "# TYPE obts_bridge_dependency_up gauge".to_string(),
        format!(
            "obts_bridge_dependency_up{{dependency=\"postgres\"}} {}",
            usize::from(status.dependencies.postgres != "unavailable")
        ),
        format!(
            "obts_bridge_dependency_up{{dependency=\"couchdb\"}} {}",
            usize::from(status.dependencies.couchdb != "unavailable")
        ),
        format!(
            "obts_bridge_dependency_up{{dependency=\"obts_client\"}} {}",
            usize::from(status.dependencies.obts_client == "healthy")
        ),
        format!(
            "obts_bridge_dependency_up{{dependency=\"headless_vault\"}} {}",
            usize::from(status.dependencies.headless_vault == "healthy")
        ),
        "# HELP obts_bridge_headless_process_up Whether the supervised headless child is available.".to_string(),
        "# TYPE obts_bridge_headless_process_up gauge".to_string(),
        format!(
            "obts_bridge_headless_process_up {}",
            usize::from(status.headless_process.up)
        ),
        "# HELP obts_bridge_headless_restarts_total Successful headless child restarts.".to_string(),
        "# TYPE obts_bridge_headless_restarts_total counter".to_string(),
        format!(
            "obts_bridge_headless_restarts_total {}",
            status.headless_process.restart_count
        ),
        "# HELP obts_bridge_headless_unexpected_exits_total Observed unexpected headless child exits.".to_string(),
        "# TYPE obts_bridge_headless_unexpected_exits_total counter".to_string(),
        format!(
            "obts_bridge_headless_unexpected_exits_total {}",
            status.headless_process.unexpected_exits
        ),
        "# HELP obts_bridge_headless_restart_circuit_open Whether repeated failures are pausing automatic restarts during the recovery cooldown.".to_string(),
        "# TYPE obts_bridge_headless_restart_circuit_open gauge".to_string(),
        format!(
            "obts_bridge_headless_restart_circuit_open {}",
            usize::from(status.headless_process.circuit_open)
        ),
        "# HELP obts_bridge_headless_recovery_attempts_total Bounded automatic recovery attempts after the restart circuit opened.".to_string(),
        "# TYPE obts_bridge_headless_recovery_attempts_total counter".to_string(),
        format!(
            "obts_bridge_headless_recovery_attempts_total {}",
            status.headless_process.recovery_attempts
        ),
        "# HELP obts_bridge_filesystem_projection_attempts_total Commit-attested filesystem projection attempts.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_attempts_total counter".to_string(),
        format!(
            "obts_bridge_filesystem_projection_attempts_total {}",
            status.filesystem_projection.attempts_total
        ),
        "# HELP obts_bridge_filesystem_projection_failures_total Failed commit-attested filesystem projection attempts.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_failures_total counter".to_string(),
        format!(
            "obts_bridge_filesystem_projection_failures_total {}",
            status.filesystem_projection.failures_total
        ),
        "# HELP obts_bridge_filesystem_projection_consecutive_failures Current consecutive projection failures.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_consecutive_failures gauge".to_string(),
        format!(
            "obts_bridge_filesystem_projection_consecutive_failures {}",
            status.filesystem_projection.consecutive_failures
        ),
        "# HELP obts_bridge_filesystem_projection_full_audits_total Successful full filesystem audits.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_full_audits_total counter".to_string(),
        format!(
            "obts_bridge_filesystem_projection_full_audits_total {}",
            status.filesystem_projection.full_audits_total
        ),
        "# HELP obts_bridge_filesystem_projection_last_success_timestamp_seconds Last successful projection Unix timestamp.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_last_success_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_filesystem_projection_last_success_timestamp_seconds {}",
            status
                .filesystem_projection
                .last_success_at
                .map(|value| value.timestamp())
                .unwrap_or(0)
        ),
        "# HELP obts_bridge_filesystem_projection_last_audit_timestamp_seconds Last successful full audit Unix timestamp.".to_string(),
        "# TYPE obts_bridge_filesystem_projection_last_audit_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_filesystem_projection_last_audit_timestamp_seconds {}",
            status
                .filesystem_projection
                .last_full_audit_at
                .map(|value| value.timestamp())
                .unwrap_or(0)
        ),
        "# HELP obts_bridge_pending_write_projections Source-committed writes waiting for local PostgreSQL projection.".to_string(),
        "# TYPE obts_bridge_pending_write_projections gauge".to_string(),
        format!(
            "obts_bridge_pending_write_projections {}",
            status.write_projection.pending
        ),
        "# HELP obts_bridge_sync_behind_by CouchDB change-sequence lag.".to_string(),
        "# TYPE obts_bridge_sync_behind_by gauge".to_string(),
        format!("obts_bridge_sync_behind_by {}", status.sync.behind_by),
        "# HELP obts_bridge_sync_current_sequence_live Whether sync lag uses a live CouchDB watermark.".to_string(),
        "# TYPE obts_bridge_sync_current_sequence_live gauge".to_string(),
        format!(
            "obts_bridge_sync_current_sequence_live {}",
            usize::from(status.sync.current_seq_source == "live")
        ),
        "# HELP obts_bridge_pending_sync_recoveries Unresolved sync recovery targets waiting for retry.".to_string(),
        "# TYPE obts_bridge_pending_sync_recoveries gauge".to_string(),
        format!(
            "obts_bridge_pending_sync_recoveries {}",
            status.index.pending_sync_recoveries
        ),
        "# HELP obts_bridge_quarantined_sync_recoveries Sync recovery targets quarantined after repeated failures.".to_string(),
        "# TYPE obts_bridge_quarantined_sync_recoveries gauge".to_string(),
        format!(
            "obts_bridge_quarantined_sync_recoveries {}",
            status.index.quarantined_sync_recoveries
        ),
        "# HELP obts_bridge_pending_embeddings Notes missing embeddings.".to_string(),
        "# TYPE obts_bridge_pending_embeddings gauge".to_string(),
        format!(
            "obts_bridge_pending_embeddings {}",
            status.index.pending_embeddings
        ),
        "# HELP obts_bridge_quarantined_embeddings Notes that exceeded max embedding failures."
            .to_string(),
        "# TYPE obts_bridge_quarantined_embeddings gauge".to_string(),
        format!(
            "obts_bridge_quarantined_embeddings {}",
            status.index.quarantined_embeddings
        ),
        "# HELP obts_bridge_pending_chunk_embeddings Semantic chunks missing embeddings."
            .to_string(),
        "# TYPE obts_bridge_pending_chunk_embeddings gauge".to_string(),
        format!(
            "obts_bridge_pending_chunk_embeddings {}",
            status.index.pending_chunk_embeddings
        ),
        "# HELP obts_bridge_quarantined_chunk_embeddings Semantic chunks that exceeded max embedding failures."
            .to_string(),
        "# TYPE obts_bridge_quarantined_chunk_embeddings gauge".to_string(),
        format!(
            "obts_bridge_quarantined_chunk_embeddings {}",
            status.index.quarantined_chunk_embeddings
        ),
        "# HELP obts_bridge_embedding_backend_degraded Embedding backend degraded state."
            .to_string(),
        "# TYPE obts_bridge_embedding_backend_degraded gauge".to_string(),
        format!(
            "obts_bridge_embedding_backend_degraded {}",
            usize::from(status.embedding.backend_state == "degraded")
        ),
        "# HELP obts_bridge_embedding_last_success_timestamp_seconds Last embedding provider success timestamp."
            .to_string(),
        "# TYPE obts_bridge_embedding_last_success_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_embedding_last_success_timestamp_seconds {}",
            status
                .embedding
                .last_success_at
                .map(|timestamp| timestamp.timestamp())
                .unwrap_or(0)
        ),
        "# HELP obts_bridge_embedding_last_error_timestamp_seconds Last embedding provider or payload error timestamp."
            .to_string(),
        "# TYPE obts_bridge_embedding_last_error_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_embedding_last_error_timestamp_seconds {}",
            status
                .embedding
                .last_error_at
                .map(|timestamp| timestamp.timestamp())
                .unwrap_or(0)
        ),
        "# HELP obts_bridge_pending_chunks Parents waiting for full chunk sets.".to_string(),
        "# TYPE obts_bridge_pending_chunks gauge".to_string(),
        format!(
            "obts_bridge_pending_chunks {}",
            status.index.pending_chunks
        ),
        "# HELP obts_bridge_orphan_leaf_staging Parents in chunk staging that are bare LiveSync leaf ids without a current file alias.".to_string(),
        "# TYPE obts_bridge_orphan_leaf_staging gauge".to_string(),
        format!(
            "obts_bridge_orphan_leaf_staging {}",
            status.index.orphan_leaf_staging_count
        ),
        "# HELP obts_bridge_stale_file_aliases LiveSync file aliases whose raw file or Markdown index row is missing or stale.".to_string(),
        "# TYPE obts_bridge_stale_file_aliases gauge".to_string(),
        format!(
            "obts_bridge_stale_file_aliases {}",
            status.index.stale_file_aliases
        ),
        "# HELP obts_bridge_stale_aliases_blocked_unavailable_children Stale LiveSync aliases diagnosed with missing or tombstoned children.".to_string(),
        "# TYPE obts_bridge_stale_aliases_blocked_unavailable_children gauge".to_string(),
        format!(
            "obts_bridge_stale_aliases_blocked_unavailable_children {}",
            status.index.stale_aliases_blocked_by_unavailable_children
        ),
        "# HELP obts_bridge_unavailable_livesync_children LiveSync child documents unavailable to note assembly by source state.".to_string(),
        "# TYPE obts_bridge_unavailable_livesync_children gauge".to_string(),
        format!(
            "obts_bridge_unavailable_livesync_children{{state=\"missing\"}} {}",
            status.index.missing_livesync_children
        ),
        format!(
            "obts_bridge_unavailable_livesync_children{{state=\"tombstoned\"}} {}",
            status.index.tombstoned_livesync_children
        ),
        "# HELP obts_bridge_missing_vault_files_for_notes Indexed Markdown notes without a matching raw vault file.".to_string(),
        "# TYPE obts_bridge_missing_vault_files_for_notes gauge".to_string(),
        format!(
            "obts_bridge_missing_vault_files_for_notes {}",
            status.index.missing_vault_files_for_notes
        ),
        "# HELP obts_bridge_unindexed_markdown_vault_files Raw Markdown vault files without a matching indexed note.".to_string(),
        "# TYPE obts_bridge_unindexed_markdown_vault_files gauge".to_string(),
        format!(
            "obts_bridge_unindexed_markdown_vault_files {}",
            status.index.unindexed_markdown_vault_files
        ),
        "# HELP obts_bridge_total_notes Total indexed notes.".to_string(),
        "# TYPE obts_bridge_total_notes gauge".to_string(),
        format!("obts_bridge_total_notes {}", status.index.total_notes),
        "# HELP obts_bridge_total_links Total indexed links.".to_string(),
        "# TYPE obts_bridge_total_links gauge".to_string(),
        format!("obts_bridge_total_links {}", status.index.total_links),
        "# HELP obts_bridge_total_tags Total unique tags.".to_string(),
        "# TYPE obts_bridge_total_tags gauge".to_string(),
        format!("obts_bridge_total_tags {}", status.index.total_tags),
        "# HELP obts_bridge_config_reload_enabled Config hot reload enabled state.".to_string(),
        "# TYPE obts_bridge_config_reload_enabled gauge".to_string(),
        format!(
            "obts_bridge_config_reload_enabled {}",
            usize::from(status.config_reload.enabled)
        ),
        "# HELP obts_bridge_config_reload_generation Active validated config generation.".to_string(),
        "# TYPE obts_bridge_config_reload_generation gauge".to_string(),
        format!(
            "obts_bridge_config_reload_generation {}",
            status.config_reload.generation
        ),
        "# HELP obts_bridge_config_reload_success_total Successful config reload attempts."
            .to_string(),
        "# TYPE obts_bridge_config_reload_success_total counter".to_string(),
        format!(
            "obts_bridge_config_reload_success_total {}",
            status.config_reload.success_count
        ),
        "# HELP obts_bridge_config_reload_failure_total Failed config reload attempts.".to_string(),
        "# TYPE obts_bridge_config_reload_failure_total counter".to_string(),
        format!(
            "obts_bridge_config_reload_failure_total {}",
            status.config_reload.failure_count
        ),
        "# HELP obts_bridge_config_reload_last_success_timestamp_seconds Last successful config load or reload timestamp.".to_string(),
        "# TYPE obts_bridge_config_reload_last_success_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_config_reload_last_success_timestamp_seconds {}",
            status
                .config_reload
                .last_success_at
                .map(|timestamp| timestamp.timestamp())
                .unwrap_or(0)
        ),
        "# HELP obts_bridge_config_reload_last_failure_timestamp_seconds Last failed config reload timestamp.".to_string(),
        "# TYPE obts_bridge_config_reload_last_failure_timestamp_seconds gauge".to_string(),
        format!(
            "obts_bridge_config_reload_last_failure_timestamp_seconds {}",
            status
                .config_reload
                .last_failure_at
                .map(|timestamp| timestamp.timestamp())
                .unwrap_or(0)
        ),
    ];

    let mut contexts = status.context_stats.iter().collect::<Vec<_>>();
    contexts.sort_by_key(|(context, _)| *context);
    for (context, stats) in contexts {
        lines.push(format!(
            "obts_bridge_accessible_notes{{context=\"{}\"}} {}",
            context, stats.accessible_notes
        ));
        lines.push(format!(
            "obts_bridge_filtered_notes{{context=\"{}\"}} {}",
            context, stats.filtered_notes
        ));
    }

    lines.push(String::new());
    lines.join("\n")
}

fn build_info_metric_line(
    version: &str,
    image_tag: Option<&str>,
    git_commit: Option<&str>,
) -> String {
    let image_tag = non_empty_label_value(image_tag).unwrap_or("unknown");
    let commit = non_empty_label_value(git_commit)
        .or_else(|| commit_from_image_tag(image_tag))
        .unwrap_or("unknown");

    format!(
        "obts_bridge_build_info{{version=\"{}\",image_tag=\"{}\",commit=\"{}\"}} 1",
        prometheus_label_escape(version),
        prometheus_label_escape(image_tag),
        prometheus_label_escape(commit)
    )
}

fn non_empty_label_value(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|value| !value.is_empty())
}

fn commit_from_image_tag(image_tag: &str) -> Option<&str> {
    image_tag
        .strip_prefix("sha-")
        .filter(|value| !value.is_empty())
}

fn prometheus_label_escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use axum::body::Body;
    use axum::http::header::{CONTENT_TYPE, ETAG, IF_NONE_MATCH};
    use axum::http::{HeaderMap, HeaderValue, Request, StatusCode};
    use axum::response::IntoResponse;
    use chrono::Utc;
    use http_body_util::BodyExt;
    use serde_json::{Value, json};
    use tempfile::tempdir;
    use tower::ServiceExt;

    use super::{
        ApiError, ApiTokenState, AppState, app_router, auth_from_headers, build_info_metric_line,
        commit_from_image_tag, prometheus_label_escape, render_prometheus_metrics, write_response,
    };
    use crate::authorization::AccessPolicy;
    use crate::config::{ApiTokenConfig, AppConfig};
    use crate::filesystem::FilesystemSource;
    use crate::new_note::{NewNoteFileType, WriteError};
    use crate::runtime_config::{AuthConfigSnapshot, RuntimeConfigState};
    use crate::service::{ServiceError, VaultBridgeService};
    use crate::store::{HeadlessProcessStatus, RecoveredVaultFileState, VaultStore};

    async fn relocation_state(source: &std::sync::Arc<FilesystemSource>) -> (AppState, VaultStore) {
        let runtime_config = RuntimeConfigState::for_tests(&AppConfig {
            contexts: BTreeMap::from([("admin".to_string(), AccessPolicy::admin())]),
            ..AppConfig::default()
        });
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([(
                "admin".to_string(),
                AccessPolicy::admin(),
            )]))
            .await;
        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None),
            api_tokens: ApiTokenState::for_tests([("agent", "secret-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        (state, store)
    }

    async fn project_file(root: &std::path::Path, store: &VaultStore, path: &str, content: &str) {
        if let Some(parent) = std::path::Path::new(path).parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(root.join(parent)).unwrap();
        }
        std::fs::write(root.join(path), content).unwrap();
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: content.to_string(),
                file_type: NewNoteFileType::from_path(path).unwrap(),
                couchdb_rev: "sha256:test".to_string(),
                created_at: Some(Utc::now()),
                updated_at: Utc::now(),
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn move_and_rename_endpoints_return_the_new_path() {
        let root = tempdir().unwrap();
        let source = std::sync::Arc::new(FilesystemSource::new(root.path()).unwrap());
        std::fs::create_dir_all(root.path().join("Areas")).unwrap();
        let (state, store) = relocation_state(&source).await;
        project_file(root.path(), &store, "Notes/Note.md", "# Note\n").await;
        let app = app_router(state);

        let moved = app
            .clone()
            .oneshot(
                Request::post("/api/v1/vault-files/move")
                    .header("x-api-key", "secret-token")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"id": "Notes/Note.md", "to_folder": "Areas"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = moved.status();
        let body = moved.into_body().collect().await.unwrap().to_bytes();
        assert!(
            status == StatusCode::OK || status == StatusCode::ACCEPTED,
            "{status}"
        );
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["id"], json!("Areas/Note.md"));
        assert_eq!(body["status"], json!("moved"));

        let renamed = app
            .oneshot(
                Request::post("/api/v1/vault-files/rename")
                    .header("x-api-key", "secret-token")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(
                        json!({"id": "Areas/Note.md", "name": "Renamed"}).to_string(),
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        let body = renamed.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["id"], json!("Areas/Renamed.md"));
        assert_eq!(body["status"], json!("renamed"));
    }

    #[tokio::test]
    async fn delete_endpoint_requires_the_revision_and_deletes_the_file() {
        let root = tempdir().unwrap();
        let source = std::sync::Arc::new(FilesystemSource::new(root.path()).unwrap());
        let (state, store) = relocation_state(&source).await;
        project_file(root.path(), &store, "Notes/Old.md", "# Old\n").await;
        let app = app_router(state);
        let delete = |body: Value| {
            Request::post("/api/v1/vault-files/delete")
                .header("x-api-key", "secret-token")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap()
        };

        let missing = app
            .clone()
            .oneshot(delete(json!({"id": "Notes/Old.md"})))
            .await
            .unwrap();
        assert_eq!(missing.status(), StatusCode::PRECONDITION_REQUIRED);
        let stale = app
            .clone()
            .oneshot(delete(
                json!({"id": "Notes/Old.md", "expected_revision": "v1:sha256:0000"}),
            ))
            .await
            .unwrap();
        assert_eq!(stale.status(), StatusCode::PRECONDITION_FAILED);
        let unknown = app
            .clone()
            .oneshot(delete(json!({"id": "Notes/Old.md", "force": true})))
            .await
            .unwrap();
        assert_eq!(unknown.status(), StatusCode::BAD_REQUEST);
        assert!(root.path().join("Notes/Old.md").exists());

        let deleted = app
            .oneshot(delete(json!({
                "id": "Notes/Old.md",
                "expected_revision": crate::store::whole_file_revision("# Old\n"),
            })))
            .await
            .unwrap();
        assert_eq!(deleted.status(), StatusCode::OK);
        let body = deleted.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["id"], json!("Notes/Old.md"));
        assert_eq!(body["status"], json!("deleted"));
        assert_eq!(body["local_projection"], json!("applied"));
        assert!(!root.path().join("Notes/Old.md").exists());
    }

    /// A state whose one context denies `Protected/Sensitive` in every right.
    async fn protected_state(
        source: &std::sync::Arc<FilesystemSource>,
        deny_delete_only: bool,
    ) -> (AppState, VaultStore) {
        let deny = || {
            crate::authorization::AccessRule::deny(crate::authorization::AccessMatcher {
                path_prefix: Some("Protected/Sensitive".to_string()),
                ..Default::default()
            })
        };
        let allow = || {
            crate::authorization::AccessRule::allow(crate::authorization::AccessMatcher::allow_all())
        };
        let policy = if deny_delete_only {
            AccessPolicy {
                read: vec![allow()],
                delete: vec![deny(), allow()],
                ..AccessPolicy::default()
            }
        } else {
            AccessPolicy {
                read: vec![deny(), allow()],
                delete: vec![allow()],
                ..AccessPolicy::default()
            }
        };
        let runtime_config = RuntimeConfigState::for_tests(&AppConfig {
            contexts: BTreeMap::from([("admin".to_string(), policy.clone())]),
            ..AppConfig::default()
        });
        let store = VaultStore::new(10);
        store
            .set_authorization_config(BTreeMap::from([("admin".to_string(), policy)]))
            .await;
        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None),
            api_tokens: ApiTokenState::for_tests([("agent", "secret-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        (state, store)
    }

    #[tokio::test]
    async fn a_delete_is_decided_on_the_path_the_request_spells() {
        let root = tempdir().unwrap();
        let source = std::sync::Arc::new(FilesystemSource::new(root.path()).unwrap());
        let (state, store) = protected_state(&source, true).await;
        project_file(
            root.path(),
            &store,
            "Protected/Sensitive/Note.md",
            "# Note\n",
        )
        .await;
        let app = app_router(state);
        let delete = |id: &str| {
            Request::post("/api/v1/vault-files/delete")
                .header("x-api-key", "secret-token")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(
                    json!({
                        "id": id,
                        "expected_revision": crate::store::whole_file_revision("# Note\n"),
                    })
                    .to_string(),
                ))
                .unwrap()
        };

        for spelling in [
            "Protected//Sensitive/Note.md",
            "Protected/./Sensitive/Note.md",
            "Protected/Sensitive/Note.md/",
        ] {
            let response = app.clone().oneshot(delete(spelling)).await.unwrap();
            let status = response.status();
            assert_eq!(status, StatusCode::FORBIDDEN, "{spelling}");
            assert!(
                root.path().join("Protected/Sensitive/Note.md").exists(),
                "{spelling} deleted the file the deny rule protects"
            );
        }

        // Delete is allowed; read is not, and an unreadable file is missing.
        let (state, store) = protected_state(&source, false).await;
        project_file(
            root.path(),
            &store,
            "Protected/Sensitive/Note.md",
            "# Note\n",
        )
        .await;
        let app = app_router(state);
        let response = app
            .oneshot(delete("Protected//Sensitive/Note.md"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert!(root.path().join("Protected/Sensitive/Note.md").exists());
    }

    #[tokio::test]
    async fn a_write_body_above_the_configured_limit_is_413() {
        let root = tempdir().unwrap();
        let source = std::sync::Arc::new(FilesystemSource::new(root.path()).unwrap());
        let (mut state, _store) = relocation_state(&source).await;
        state.runtime_config = RuntimeConfigState::for_tests(&AppConfig {
            contexts: BTreeMap::from([("admin".to_string(), AccessPolicy::admin())]),
            writes: crate::config::WritesConfig {
                max_request_bytes: 256,
                ..crate::config::WritesConfig::default()
            },
            ..AppConfig::default()
        });
        let app = app_router(state);

        let oversized = json!({
            "items": [{
                "op": "write_file",
                "path": "Plugins/main.js",
                "content": "x".repeat(4096),
            }]
        })
        .to_string();
        let response = app
            .clone()
            .oneshot(
                Request::post("/api/v1/vault-changes")
                    .header("x-api-key", "secret-token")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(oversized))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["message"], json!("payload too large"));
        assert_eq!(body["httpStatus"], json!(413));
        assert!(
            body["description"]
                .as_str()
                .unwrap()
                .contains("writes.max_request_bytes"),
            "{body}"
        );

        // A body that fits is decoded normally.
        let response = app
            .oneshot(
                Request::post("/api/v1/vault-changes")
                    .header("x-api-key", "secret-token")
                    .header(CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({"items": []}).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_ne!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn folder_endpoints_create_rename_move_and_delete() {
        let root = tempdir().unwrap();
        let source = std::sync::Arc::new(FilesystemSource::new(root.path()).unwrap());
        std::fs::create_dir_all(root.path().join("Areas")).unwrap();
        let (state, _store) = relocation_state(&source).await;
        let app = app_router(state);
        let call = |path: &'static str, method: &'static str, body: Value| {
            let request = match method {
                "post" => Request::post(path),
                _ => Request::delete(path),
            };
            request
                .header("x-api-key", "secret-token")
                .header(CONTENT_TYPE, "application/json")
                .body(Body::from(if body.is_null() {
                    String::new()
                } else {
                    body.to_string()
                }))
                .unwrap()
        };

        let created = app
            .clone()
            .oneshot(call(
                "/api/v1/vault-folders",
                "post",
                json!({"path": "Areas/Project"}),
            ))
            .await
            .unwrap();
        assert!(created.status() == StatusCode::OK || created.status() == StatusCode::ACCEPTED);
        assert!(root.path().join("Areas/Project").is_dir());

        let renamed = app
            .clone()
            .oneshot(call(
                "/api/v1/vault-folders/rename",
                "post",
                json!({"path": "Areas/Project", "name": "Programme"}),
            ))
            .await
            .unwrap();
        let body = renamed.into_body().collect().await.unwrap().to_bytes();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["path"], json!("Areas/Programme"));
        assert_eq!(body["status"], json!("renamed"));

        std::fs::create_dir_all(root.path().join("Archive")).unwrap();
        let moved = app
            .clone()
            .oneshot(call(
                "/api/v1/vault-folders/move",
                "post",
                json!({"path": "Areas/Programme", "parent": "Archive"}),
            ))
            .await
            .unwrap();
        assert!(moved.status() == StatusCode::OK || moved.status() == StatusCode::ACCEPTED);
        assert!(root.path().join("Archive/Programme").is_dir());

        let deleted = app
            .oneshot(call(
                "/api/v1/vault-folders/Archive/Programme",
                "delete",
                Value::Null,
            ))
            .await
            .unwrap();
        assert!(deleted.status() == StatusCode::OK || deleted.status() == StatusCode::ACCEPTED);
        assert!(!root.path().join("Archive/Programme").exists());
    }

    async fn api_error_body(error: ApiError) -> (StatusCode, Value) {
        let response = error.into_response();
        let status = response.status();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("collect body")
            .to_bytes();
        let body = serde_json::from_slice(&body).expect("json body");
        (status, body)
    }

    #[tokio::test]
    async fn api_tokens_resolve_contexts_and_follow_runtime_rotation() {
        let state = ApiTokenState::for_tests([("agent", "secret-token", "non_personal")]);
        let auth = state
            .authorize("  secret-token  ")
            .await
            .expect("authorized");
        assert_eq!(auth.context.as_str(), "non_personal");
        assert_eq!(auth.principal.as_str(), "api_token:agent");
        assert!(state.authorize("").await.is_none());
        assert!(state.authorize("wrong-token").await.is_none());

        state
            .auth_config
            .set_snapshot(AuthConfigSnapshot {
                api_tokens: BTreeMap::from([(
                    "agent".to_string(),
                    ApiTokenConfig {
                        context: "admin".to_string(),
                    },
                )]),
                loaded_at: Utc::now(),
                ..AuthConfigSnapshot::default()
            })
            .await;
        let rotated = state
            .authorize("secret-token")
            .await
            .expect("rotated context");
        assert_eq!(rotated.context.as_str(), "admin");
        assert_eq!(rotated.principal.as_str(), "api_token:agent");
    }

    #[tokio::test]
    async fn rest_authentication_precedes_index_readiness() {
        let config = AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let source_root = tempdir().expect("source root");
        let source = std::sync::Arc::new(
            FilesystemSource::new(source_root.path()).expect("filesystem source"),
        );
        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(
                VaultStore::new_with_auth_config(10, runtime_config.auth_config()),
                source,
                None,
            ),
            api_tokens: ApiTokenState::for_tests([("agent", "secret-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        let missing = auth_from_headers(&state, &HeaderMap::new()).await;
        assert!(matches!(missing, Err(ApiError::Unauthorized)));

        let mut valid_headers = HeaderMap::new();
        valid_headers.insert("x-api-key", HeaderValue::from_static("secret-token"));
        let authenticated = auth_from_headers(&state, &valid_headers).await;
        assert!(
            authenticated.is_ok(),
            "authentication must not wait for index freshness"
        );
    }

    async fn diagnostic_response(
        app: &axum::Router,
        endpoint: &str,
        token: Option<&str>,
    ) -> (StatusCode, Vec<u8>) {
        let mut request = Request::builder().uri(endpoint);
        if let Some(token) = token {
            request = request.header("x-api-key", token);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).expect("diagnostic request"))
            .await
            .expect("diagnostic response");
        let status = response.status();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("diagnostic body")
            .to_bytes()
            .to_vec();
        (status, body)
    }

    // Regression for OBTS issue #34: status and metrics are the signals operators
    // need while the projection is stale or the headless child is down, so they
    // keep authentication but must not be gated on readiness themselves.
    #[tokio::test]
    async fn diagnostics_stay_authenticated_and_available_while_degraded() {
        let config = AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let root = tempdir().expect("source root");
        let source =
            std::sync::Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let script_dir = tempdir().expect("script directory");
        let headless = crate::headless::test_support::spawn_scripted_client(
            script_dir.path(),
            true,
            "read -r _\nsleep 5",
            1,
        )
        .await;
        crate::headless::test_support::quarantine_by_timeout(&headless).await;
        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(
                VaultStore::new_with_auth_config(10, runtime_config.auth_config()),
                source,
                Some(headless),
            ),
            api_tokens: ApiTokenState::for_tests([("monitor", "secret-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        let app = super::app_router(state);

        for endpoint in ["/api/v1/status", "/api/v1/metrics"] {
            for token in [None, Some("wrong-token")] {
                let (status, _) = diagnostic_response(&app, endpoint, token).await;
                assert_eq!(status, StatusCode::UNAUTHORIZED, "{endpoint}");
            }
        }

        let (status, body) =
            diagnostic_response(&app, "/api/v1/status", Some("secret-token")).await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("status JSON");
        assert_eq!(body["status"], "degraded");
        assert_eq!(body["dependencies"]["obts_client"], "unavailable");
        assert_eq!(body["dependencies"]["headless_vault"], "index_catching_up");
        assert_eq!(body["headless_process"]["up"], false);

        let (status, body) =
            diagnostic_response(&app, "/api/v1/metrics", Some("secret-token")).await;
        assert_eq!(status, StatusCode::OK);
        let body = String::from_utf8(body).expect("metrics text");
        assert!(body.contains("obts_bridge_headless_process_up 0"));
        assert!(body.contains("obts_bridge_dependency_up{dependency=\"obts_client\"} 0"));
        assert!(body.contains("obts_bridge_dependency_up{dependency=\"headless_vault\"} 0"));

        // Content routes still fail closed with a retryable error.
        let (status, body) =
            diagnostic_response(&app, "/api/v1/notes/Note.md", Some("secret-token")).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        let body: Value = serde_json::from_slice(&body).expect("error JSON");
        assert_eq!(body["isRetryable"], true);
        assert_eq!(body["errorCategory"], "transient");
    }

    #[tokio::test]
    async fn status_reports_quarantined_paths_only_to_the_admin_context() {
        let config = AppConfig {
            contexts: BTreeMap::from([
                ("admin".to_string(), AccessPolicy::admin()),
                ("reader".to_string(), AccessPolicy::default()),
            ]),
            ..AppConfig::default()
        };
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let root = tempdir().expect("source root");
        let source =
            std::sync::Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let store = VaultStore::new_with_auth_config(10, runtime_config.auth_config());
        store
            .set_authorization_config(config.contexts.clone())
            .await;
        store
            .record_projection_quarantine(
                "Notes/Plan.canvas".to_string(),
                "v1:test".to_string(),
                "projection_manifest_mismatch",
            )
            .await;
        let service = VaultBridgeService::new_with_filesystem(store, source, None);
        let redacted = service.operational_status().await;
        assert!(!redacted.to_string().contains("Notes/Plan.canvas"));
        assert!(redacted.get("filesystem_projection").is_none());
        let state = AppState {
            service,
            api_tokens: ApiTokenState::for_tests([
                ("admin", "admin-token", "admin"),
                ("reader", "reader-token", "reader"),
            ]),
            mcp: None,
            runtime_config,
        };
        let app = super::app_router(state);

        let (status, body) = diagnostic_response(&app, "/api/v1/status", Some("admin-token")).await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("status JSON");
        let quarantined = &body["filesystem_projection"]["quarantined"];
        assert_eq!(quarantined[0]["path"], "Notes/Plan.canvas");
        assert_eq!(
            quarantined[0]["failure_code"],
            "projection_manifest_mismatch"
        );
        assert!(
            quarantined[0]["path_hash"]
                .as_str()
                .is_some_and(|hash| !hash.is_empty())
        );

        let (status, body) =
            diagnostic_response(&app, "/api/v1/status", Some("reader-token")).await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("status JSON");
        let quarantined = &body["filesystem_projection"]["quarantined"];
        assert!(quarantined[0].get("path").is_none());
        assert_eq!(
            quarantined[0]["failure_code"],
            "projection_manifest_mismatch"
        );
        assert!(
            quarantined[0]["path_hash"]
                .as_str()
                .is_some_and(|hash| !hash.is_empty())
        );

        let (_status, ready) = diagnostic_response(&app, "/health/ready", None).await;
        let ready = String::from_utf8(ready).expect("ready JSON");
        assert!(!ready.contains("Notes/Plan.canvas"));
        assert!(!ready.contains("quarantined"));
    }

    #[tokio::test]
    async fn markdown_export_route_streams_and_honors_weak_etags() {
        let config = AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let root = tempdir().expect("source root");
        let source =
            std::sync::Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        let path = "Visible.md";
        source
            .create(path, "# Visible\n")
            .await
            .expect("create source file");
        let snapshot = source.scan().await.expect("scan source");
        source.mark_indexed(&snapshot);
        let file = snapshot.get(path).expect("scanned source file");
        let store = VaultStore::new_with_auth_config(10, runtime_config.auth_config());
        store
            .set_authorization_config(BTreeMap::from([(
                "admin".to_string(),
                AccessPolicy::admin(),
            )]))
            .await;
        store
            .project_filesystem_file(RecoveredVaultFileState {
                path: path.to_string(),
                content: file.content.clone(),
                file_type: NewNoteFileType::Md,
                couchdb_rev: file.revision.clone(),
                created_at: file.created_at,
                updated_at: file.updated_at,
            })
            .await
            .expect("project source file");
        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(store, source, None),
            api_tokens: ApiTokenState::for_tests([("agent", "secret-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        let router = super::app_router(state);
        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/api/v1/vault-files/export?include=markdown")
                    .header("x-api-key", "secret-token")
                    .body(Body::empty())
                    .expect("export request"),
            )
            .await
            .expect("export response");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[CONTENT_TYPE], "application/zip");
        let etag = response.headers()[ETAG]
            .to_str()
            .expect("export ETag")
            .to_string();
        let bytes = response
            .into_body()
            .collect()
            .await
            .expect("collect export")
            .to_bytes();
        assert_eq!(&bytes[..2], b"PK");

        let cached = router
            .oneshot(
                Request::builder()
                    .uri("/api/v1/vault-files/export?include=markdown")
                    .header("x-api-key", "secret-token")
                    .header(IF_NONE_MATCH, format!("W/{etag}"))
                    .body(Body::empty())
                    .expect("conditional export request"),
            )
            .await
            .expect("conditional export response");
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(cached.headers()[ETAG], etag);
    }

    #[tokio::test]
    async fn internal_rest_errors_are_structured() {
        let (status, body) =
            api_error_body(ApiError::Internal("unexpected failure".to_string())).await;

        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(body["error"], "unexpected failure");
        assert_eq!(body["errorCategory"], "transient");
        assert_eq!(body["isRetryable"], true);
        assert_eq!(body["message"], "internal server error");
        assert_eq!(body["description"], "unexpected failure");
        assert_eq!(body["httpStatus"], 500);
    }

    #[tokio::test]
    async fn revision_precondition_errors_use_428_and_412() {
        let (missing_status, missing_body) = api_error_body(ApiError::Service(
            ServiceError::Write(WriteError::PreconditionRequired),
        ))
        .await;
        assert_eq!(missing_status, StatusCode::PRECONDITION_REQUIRED);
        assert_eq!(missing_body["httpStatus"], 428);

        let (stale_status, stale_body) = api_error_body(ApiError::Service(ServiceError::Write(
            WriteError::RevisionMismatch,
        )))
        .await;
        assert_eq!(stale_status, StatusCode::PRECONDITION_FAILED);
        assert_eq!(stale_body["httpStatus"], 412);

        let (source_race_status, source_race_body) = api_error_body(ApiError::Service(
            ServiceError::FilesystemWrite(crate::filesystem::FilesystemError::Changed {
                expected: "sha256:internal-old".to_string(),
                actual: "sha256:internal-new".to_string(),
            }),
        ))
        .await;
        assert_eq!(source_race_status, StatusCode::PRECONDITION_FAILED);
        assert_eq!(source_race_body["httpStatus"], 412);
        assert_eq!(
            source_race_body["error"],
            "the vault file changed after it was read"
        );
        assert!(!source_race_body.to_string().contains("internal-old"));
        assert!(!source_race_body.to_string().contains("internal-new"));
    }

    #[test]
    fn write_response_uses_accepted_for_pending_projection() {
        assert_eq!(
            write_response("pending", json!({"status": "accepted"})).status(),
            StatusCode::ACCEPTED
        );
        assert_eq!(
            write_response("applied", json!({"status": "updated"})).status(),
            StatusCode::OK
        );
    }

    #[tokio::test]
    async fn headless_child_messages_are_redacted_from_legacy_rest_errors() {
        let (_, body) = api_error_body(ApiError::Service(ServiceError::Headless(
            crate::headless::HeadlessError::Remote {
                code: "synthetic_failure".into(),
                message: "PRIVATE_CHILD_MESSAGE_AND_PATH".into(),
            },
        )))
        .await;
        assert!(!body.to_string().contains("PRIVATE_CHILD_MESSAGE_AND_PATH"));
        assert_eq!(body["error"], body["message"]);
    }

    #[tokio::test]
    async fn retry_after_header_matches_busy_recovery_and_circuit_metadata() {
        for error in [
            crate::headless::HeadlessError::Busy,
            crate::headless::HeadlessError::Unavailable,
            crate::headless::HeadlessError::CircuitPaused {
                retry_after_seconds: 17,
            },
        ] {
            let response = ApiError::Service(ServiceError::Headless(error)).into_response();
            assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
            let header = response.headers()["retry-after"]
                .to_str()
                .unwrap()
                .parse::<u64>()
                .unwrap();
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let value: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(value["retryAfterSeconds"], header);
            assert_eq!(value["isRetryable"], true);
        }
    }

    #[tokio::test]
    async fn metrics_expose_fixed_cardinality_headless_process_counters() {
        let mut status = VaultStore::new(10).status().await;
        status.headless_process = HeadlessProcessStatus {
            up: false,
            busy: false,
            restart_count: 2,
            unexpected_exits: 3,
            circuit_open: true,
            recovery_attempts: 4,
            retry_after_seconds: Some(12),
            last_exit_code: None,
            last_exit_signal: Some(9),
        };
        status.filesystem_projection.attempts_total = 7;
        status.filesystem_projection.failures_total = 2;
        status.filesystem_projection.consecutive_failures = 1;
        status.filesystem_projection.full_audits_total = 3;

        let metrics = render_prometheus_metrics(&status);

        assert!(metrics.contains("obts_bridge_headless_process_up 0"));
        assert!(metrics.contains("obts_bridge_headless_restarts_total 2"));
        assert!(metrics.contains("obts_bridge_headless_unexpected_exits_total 3"));
        assert!(metrics.contains("obts_bridge_headless_restart_circuit_open 1"));
        assert!(metrics.contains("obts_bridge_headless_recovery_attempts_total 4"));
        assert!(metrics.contains("obts_bridge_filesystem_projection_attempts_total 7"));
        assert!(metrics.contains("obts_bridge_filesystem_projection_failures_total 2"));
        assert!(metrics.contains("obts_bridge_filesystem_projection_consecutive_failures 1"));
        assert!(metrics.contains("obts_bridge_filesystem_projection_full_audits_total 3"));
    }

    #[test]
    fn build_info_metric_derives_commit_from_sha_image_tag() {
        assert_eq!(
            build_info_metric_line("0.1.0", Some("sha-1f0ad51"), None),
            r#"obts_bridge_build_info{version="0.1.0",image_tag="sha-1f0ad51",commit="1f0ad51"} 1"#
        );
    }

    #[test]
    fn build_info_metric_prefers_explicit_git_commit() {
        assert_eq!(
            build_info_metric_line(
                "0.1.0",
                Some("sha-1f0ad51"),
                Some("1f0ad51fdd49f437cb61a09ab14cbb2d4c508dde")
            ),
            r#"obts_bridge_build_info{version="0.1.0",image_tag="sha-1f0ad51",commit="1f0ad51fdd49f437cb61a09ab14cbb2d4c508dde"} 1"#
        );
    }

    #[test]
    fn build_info_metric_uses_unknown_for_unset_deploy_metadata() {
        assert_eq!(
            build_info_metric_line("0.1.0", None, None),
            r#"obts_bridge_build_info{version="0.1.0",image_tag="unknown",commit="unknown"} 1"#
        );
    }

    #[test]
    fn build_info_metric_escapes_prometheus_label_values() {
        assert_eq!(
            prometheus_label_escape("quote\"slash\\newline\n"),
            "quote\\\"slash\\\\newline\\n"
        );
    }

    #[test]
    fn commit_from_image_tag_requires_sha_prefix() {
        assert_eq!(commit_from_image_tag("sha-abc123"), Some("abc123"));
        assert_eq!(commit_from_image_tag("prod"), None);
        assert_eq!(commit_from_image_tag("sha-"), None);
    }
}

#[cfg(test)]
mod reference_api_tests {
    use std::collections::BTreeMap;

    use axum::body::Body;
    use axum::http::header::{CONTENT_TYPE, ETAG, IF_NONE_MATCH};
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use serde_json::Value;
    use tempfile::{TempDir, tempdir};
    use tower::ServiceExt;

    use super::{ApiTokenState, AppState};
    use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule};
    use crate::config::AppConfig;
    use crate::filesystem::FilesystemSource;
    use crate::runtime_config::RuntimeConfigState;
    use crate::service::VaultBridgeService;
    use crate::store::{RecoveredVaultFileState, VaultStore};

    const NOTE_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTA";
    const CANVAS_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTB";

    struct Fixture {
        app: axum::Router,
        _root: TempDir,
    }

    async fn fixture() -> Fixture {
        let config = AppConfig::default();
        let runtime_config = RuntimeConfigState::for_tests(&config);
        let store = VaultStore::new_with_auth_config(10, runtime_config.auth_config());
        store
            .set_authorization_config(BTreeMap::from([
                ("admin".to_string(), AccessPolicy::admin()),
                (
                    "reader".to_string(),
                    AccessPolicy {
                        read: vec![
                            AccessRule::deny(AccessMatcher {
                                tags_any: vec!["personal".into()],
                                ..Default::default()
                            }),
                            AccessRule::allow(AccessMatcher::allow_all()),
                        ],
                        ..Default::default()
                    },
                ),
            ]))
            .await;
        let root = tempdir().expect("source root");
        let source =
            std::sync::Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
        for (path, content) in [
            (
                "Areas/Project/Plan.md",
                format!("---\nuid: {NOTE_UID}\n---\n\n# Plan\n\n![[Attachments/Diagram.png]]\n")
                    .as_str(),
            ),
            (
                "Areas/Board.canvas",
                format!(
                    "{}",
                    serde_json::json!({
                        "nodes": [{"id": "n1", "type": "text", "text": "First line\nsecond line here", "x": 0, "y": 0, "width": 10, "height": 10}],
                        "edges": [],
                        "metadata": {"frontmatter": {"uid": CANVAS_UID}},
                    })
                )
                .as_str(),
            ),
            ("Attachments/placed.png", ""),
        ] {
            if path.ends_with(".png") {
                continue;
            }
            let revision = source.create(path, content).await.expect("create");
            store
                .project_filesystem_file(RecoveredVaultFileState {
                    path: path.into(),
                    content: content.into(),
                    file_type: crate::store::file_type_from_path(path),
                    couchdb_rev: revision,
                    created_at: Some(chrono::Utc::now()),
                    updated_at: chrono::Utc::now(),
                })
                .await
                .expect("project");
        }
        let mut png = Vec::new();
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            8,
            image::Rgba([10, 20, 30, 255]),
        ))
        .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        .expect("encode png");
        let image_target = root.path().join("Attachments/Diagram.png");
        std::fs::create_dir_all(image_target.parent().unwrap()).unwrap();
        std::fs::write(&image_target, &png).unwrap();

        let state = AppState {
            service: VaultBridgeService::new_with_filesystem(store, source, None),
            api_tokens: ApiTokenState::for_tests([("admin", "admin-token", "admin")]),
            mcp: None,
            runtime_config,
        };
        Fixture {
            app: super::app_router(state),
            _root: root,
        }
    }

    async fn get(
        app: &axum::Router,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> (StatusCode, Vec<(String, String)>, Vec<u8>) {
        let mut request = Request::builder()
            .uri(uri)
            .header("x-api-key", "admin-token");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let response = app
            .clone()
            .oneshot(request.body(Body::empty()).unwrap())
            .await
            .expect("response");
        let status = response.status();
        let headers = response
            .headers()
            .iter()
            .map(|(name, value)| {
                (
                    name.as_str().to_string(),
                    value.to_str().unwrap_or_default().to_string(),
                )
            })
            .collect::<Vec<_>>();
        let body = response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes()
            .to_vec();
        (status, headers, body)
    }

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    #[tokio::test]
    async fn image_endpoint_returns_bytes_with_content_type_and_etag() {
        let fixture = fixture().await;
        let (status, headers, body) = get(
            &fixture.app,
            "/api/v1/vault-files/Attachments/Diagram.png",
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(header(&headers, CONTENT_TYPE.as_str()), Some("image/png"));
        assert_eq!(
            header(&headers, "content-length").map(str::to_string),
            Some(body.len().to_string())
        );
        let etag = header(&headers, ETAG.as_str()).expect("etag").to_string();
        assert!(etag.starts_with("v1:sha256:"), "{etag}");
        assert!(!body.is_empty());

        let (status, _, _) = get(
            &fixture.app,
            "/api/v1/vault-files/Attachments/Diagram.png",
            &[(IF_NONE_MATCH.as_str(), etag.as_str())],
        )
        .await;
        assert_eq!(status, StatusCode::NOT_MODIFIED);
    }

    #[tokio::test]
    async fn image_endpoint_rejects_read_options_and_unknown_images() {
        let fixture = fixture().await;
        let (status, _, _) = get(
            &fixture.app,
            "/api/v1/vault-files/Attachments/Diagram.png?include_images=true",
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, _) = get(
            &fixture.app,
            "/api/v1/vault-files/Attachments/Missing.png",
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_file_endpoint_accepts_a_uid_reference_and_reports_uid() {
        let fixture = fixture().await;
        let (status, _, body) = get(
            &fixture.app,
            &format!(
                "/api/v1/vault-files/{}",
                urlencoding::encode(&format!("obsidian://obts?uid={NOTE_UID}"))
            ),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(body["path"], "Areas/Project/Plan.md");
        assert_eq!(body["uid"], NOTE_UID);
        assert!(body["content"].as_str().unwrap().contains("# Plan"));
        assert!(body.get("selection").is_none());
    }

    #[tokio::test]
    async fn opaque_vault_file_reads_return_the_revision_a_replace_needs() {
        let fixture = fixture().await;
        let content = "module.exports = {};\n";
        let target = fixture
            ._root
            .path()
            .join(".obsidian/plugins/wingman/main.js");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&target, content).unwrap();

        let (status, _, body) = get(
            &fixture.app,
            "/api/v1/vault-files/.obsidian/plugins/wingman/main.js",
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(body["file_type"], "other");
        assert_eq!(body["encoding"], "text");
        assert_eq!(body["content"], content);
        // The revision is what a replace sends back as `expected_revision`.
        assert_eq!(body["revision"], crate::store::whole_file_revision(content));

        let (status, _, _) = get(
            &fixture.app,
            "/api/v1/vault-files/.obsidian/plugins/wingman/missing.js",
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn vault_file_endpoint_returns_a_selection_and_includes_images() {
        let fixture = fixture().await;
        let (status, _, body) = get(
            &fixture.app,
            &format!(
                "/api/v1/vault-files/{}?include_images=true",
                urlencoding::encode(&format!("obsidian://obts?uid={NOTE_UID}&lines=1-2"))
            ),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(body["selection"]["kind"], "lines");
        assert_eq!(body["selection"]["start"], 1);
        assert_eq!(body["selection"]["end"], 2);
        assert!(body.get("content").is_none(), "{body}");
        assert_eq!(body["images"][0]["path"], "Attachments/Diagram.png");
        assert_eq!(body["images"][0]["mime_type"], "image/png");
    }

    #[tokio::test]
    async fn vault_file_endpoint_returns_a_character_range_and_node_text() {
        let fixture = fixture().await;
        let (status, _, body) = get(
            &fixture.app,
            &format!(
                "/api/v1/vault-files/{}",
                // The note's "# Plan" heading is line 5 of the file: the
                // frontmatter takes lines 1 to 3 and line 4 is blank.
                urlencoding::encode(&format!("obsidian://obts?uid={NOTE_UID}&lines=5:3-5:6"))
            ),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(body["selection"]["kind"], "lines");
        assert_eq!(body["selection"]["start"], 5);
        assert_eq!(body["selection"]["end"], 5);
        assert_eq!(body["selection"]["start_column"], 3);
        assert_eq!(body["selection"]["end_column"], 6);
        assert_eq!(body["selection"]["text"], "Plan");
        assert_eq!(body["selection"]["truncated"], false);
        assert!(body.get("content").is_none(), "{body}");

        let (status, _, body) = get(
            &fixture.app,
            &format!(
                "/api/v1/vault-files/{}",
                urlencoding::encode(&format!(
                    "obsidian://obts?uid={CANVAS_UID}&nodes=n1&lines=2:1-2:6"
                ))
            ),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let body: Value = serde_json::from_slice(&body).expect("json body");
        assert_eq!(body["selection"]["kind"], "node_text");
        assert_eq!(body["selection"]["node_id"], "n1");
        assert_eq!(body["selection"]["start"], 2);
        assert_eq!(body["selection"]["end"], 2);
        assert_eq!(body["selection"]["start_column"], 1);
        assert_eq!(body["selection"]["end_column"], 6);
        assert_eq!(body["selection"]["text"], "second");
        assert!(body.get("content").is_none(), "{body}");
    }

    #[tokio::test]
    async fn image_reads_reject_a_selection() {
        let fixture = fixture().await;
        for suffix in ["&lines=1", "&nodes=n1"] {
            let (status, _, body) = get(
                &fixture.app,
                &format!(
                    "/api/v1/vault-files/{}",
                    urlencoding::encode(&format!(
                        "obsidian://obts?path=Attachments%2FDiagram.png{suffix}"
                    ))
                ),
                &[],
            )
            .await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{suffix}");
            let body: Value = serde_json::from_slice(&body).expect("json body");
            assert!(
                body["description"].as_str().unwrap().contains("read whole"),
                "{body}"
            );
        }
    }

    #[tokio::test]
    async fn note_reads_through_a_reference_reject_a_selection() {
        let fixture = fixture().await;
        let (status, _, _) = get(
            &fixture.app,
            &format!(
                "/api/v1/notes/{}",
                urlencoding::encode(&format!("obsidian://obts?uid={NOTE_UID}&lines=1"))
            ),
            &[],
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
}
