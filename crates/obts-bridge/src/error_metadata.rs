use axum::http::StatusCode;
use serde::Serialize;
use serde_json::Value;

use crate::new_note::WriteError;
use crate::service::ServiceError;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ErrorCategory {
    Transient,
    Validation,
    Business,
    Permission,
}

impl ErrorCategory {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Transient => "transient",
            Self::Validation => "validation",
            Self::Business => "business",
            Self::Permission => "permission",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub(crate) struct ErrorMetadata {
    #[serde(rename = "errorCategory")]
    error_category: ErrorCategory,
    #[serde(rename = "isRetryable")]
    is_retryable: bool,
    message: String,
    description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "httpStatus")]
    http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    attempted: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "partialResult")]
    partial_result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "retryAfterSeconds")]
    retry_after_seconds: Option<u64>,
}

impl ErrorMetadata {
    pub(crate) fn new(
        error_category: ErrorCategory,
        is_retryable: bool,
        message: impl Into<String>,
        description: impl Into<String>,
    ) -> Self {
        Self {
            error_category,
            is_retryable,
            message: message.into(),
            description: description.into(),
            tool: None,
            http_status: None,
            attempted: None,
            partial_result: None,
            details: None,
            retry_after_seconds: None,
        }
    }

    pub(crate) fn with_tool(mut self, tool_name: &str) -> Self {
        self.tool = Some(tool_name.to_string());
        self
    }

    pub(crate) fn with_http_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    pub(crate) fn with_retry_after(mut self, seconds: u64) -> Self {
        self.retry_after_seconds = Some(seconds);
        self
    }

    pub(crate) fn with_details(mut self, details: Value) -> Self {
        if !details.is_null() {
            self.details = Some(details);
        }
        self
    }

    pub(crate) fn http_status(&self) -> Option<u16> {
        self.http_status
    }

    pub(crate) fn message(&self) -> &str {
        &self.message
    }

    pub(crate) fn retry_after_seconds(&self) -> Option<u64> {
        self.retry_after_seconds
    }

    pub(crate) fn summary(&self) -> String {
        let summary = format!(
            "{} error: {}",
            self.error_category.as_str(),
            self.description
        );
        match self.retry_after_seconds {
            Some(seconds) => format!(
                "{summary}. Suggested next check in {seconds} second(s); this delay is not a completion guarantee."
            ),
            None => summary,
        }
    }
}

pub(crate) fn service_error_status(error: &ServiceError) -> StatusCode {
    metadata_status(&service_error_metadata(error, None))
}

pub(crate) fn metadata_status(metadata: &ErrorMetadata) -> StatusCode {
    metadata
        .http_status()
        .and_then(|status| StatusCode::from_u16(status).ok())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

pub(crate) fn service_error_metadata(
    error: &ServiceError,
    tool_name: Option<&str>,
) -> ErrorMetadata {
    let mut metadata = match error {
        ServiceError::NotFound => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "resource not found",
            "The requested note or graph resource is not visible to this context",
        )
        .with_http_status(404),
        ServiceError::AmbiguousReference { candidates } => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "ambiguous reference",
            format!(
                "Several readable files carry that uid: {}; pass the uid of one of them or a vault path",
                candidates.join(", ")
            ),
        )
        .with_http_status(409)
        .with_details(serde_json::json!({ "candidates": candidates })),
        ServiceError::Forbidden => ErrorMetadata::new(
            ErrorCategory::Permission,
            false,
            "operation forbidden",
            "This operation requires the admin authorization context",
        )
        .with_http_status(403),
        ServiceError::HeadlessNotPaired => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "headless client not paired",
            "Pair the headless client through the authenticated administration endpoint before using vault tools",
        )
        .with_http_status(503),
        ServiceError::IndexCatchingUp => ErrorMetadata::new(
            ErrorCategory::Transient,
            true,
            "vault index catching up",
            "Retry after the filesystem projection reaches the current headless vault state",
        )
        .with_http_status(503)
        .with_retry_after(2),
        ServiceError::BadRequest(message) => {
            ErrorMetadata::new(ErrorCategory::Validation, false, "bad request", message)
                .with_http_status(400)
        }
        ServiceError::Write(error) => write_error_metadata(error),
        ServiceError::Headless(crate::headless::HeadlessError::Busy) => ErrorMetadata::new(
            ErrorCategory::Transient,
            true,
            "write admission busy",
            "The write admission deadline expired while another operation held a required lock; call get_status and retry after the suggested polling delay",
        )
        .with_http_status(503)
        .with_retry_after(1),
        ServiceError::Headless(crate::headless::HeadlessError::CircuitPaused { retry_after_seconds }) => ErrorMetadata::new(
            ErrorCategory::Transient,
            true,
            "headless recovery circuit paused",
            "Automatic headless recovery is paused; call get_status after the remaining cooldown before retrying",
        )
        .with_http_status(503)
        .with_retry_after(*retry_after_seconds)
        .with_details(serde_json::json!({"reason": "circuit_paused"})),
        ServiceError::Headless(_) => ErrorMetadata::new(
            ErrorCategory::Transient,
            true,
            "headless client recovering",
            "The headless client is unavailable or recovering; call get_status before retrying after the suggested polling delay",
        )
        .with_http_status(503)
        .with_retry_after(2),
        ServiceError::FilesystemWrite(error) => match error {
            crate::filesystem::FilesystemError::RootIgnore(_) => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "root ignore policy unavailable",
                "Review the vault-root .gitignore before trusting the current projection; local vault files remain intact",
            )
            .with_http_status(409),
            crate::filesystem::FilesystemError::AlreadyExists => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "vault file already exists",
                error.to_string(),
            )
            .with_http_status(409),
            crate::filesystem::FilesystemError::Changed { .. } => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "revision mismatch",
                "The vault file changed after it was read; read it again before retrying",
            )
            .with_http_status(412),
            crate::filesystem::FilesystemError::NotFound => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "vault file not found",
                error.to_string(),
            )
            .with_http_status(404),
            crate::filesystem::FilesystemError::AssetLimitExceeded { .. } => ErrorMetadata::new(
                ErrorCategory::Business,
                false,
                "vault file not found",
                "The requested attachment is not readable in this context",
            )
            .with_http_status(404),
            _ => ErrorMetadata::new(
                ErrorCategory::Transient,
                true,
                "vault filesystem unavailable",
                "The authorized change could not be persisted to the headless vault filesystem",
            )
            .with_http_status(503),
        },
    };
    if let Some(tool_name) = tool_name {
        metadata = metadata.with_tool(tool_name);
    }
    metadata
}

fn write_error_metadata(error: &WriteError) -> ErrorMetadata {
    match error {
        WriteError::PolicyDenied { .. } | WriteError::PathNotAllowed { .. } => ErrorMetadata::new(
            ErrorCategory::Permission,
            false,
            "write denied",
            error.to_string(),
        )
        .with_http_status(403),
        WriteError::AlreadyExists { .. } => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "resource already exists",
            error.to_string(),
        )
        .with_http_status(409),
        WriteError::PreconditionRequired => ErrorMetadata::new(
            ErrorCategory::Validation,
            false,
            "revision required",
            "Read the current vault file and submit its revision as expected_revision",
        )
        .with_http_status(428),
        WriteError::RevisionMismatch => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "revision mismatch",
            "The vault file changed after it was read; read it again before retrying",
        )
        .with_http_status(412),
        WriteError::BodyTooLarge { .. } => ErrorMetadata::new(
            ErrorCategory::Validation,
            false,
            "payload too large",
            error.to_string(),
        )
        .with_http_status(413),
        WriteError::NotFound { .. } => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "resource not found",
            "The requested note is not visible or not editable in this context",
        )
        .with_http_status(404),
        WriteError::TemplateNotFound { .. } => ErrorMetadata::new(
            ErrorCategory::Business,
            false,
            "resource not found",
            error.to_string(),
        )
        .with_http_status(404),
        WriteError::EmptyTitle
        | WriteError::InvalidCreate { .. }
        | WriteError::InvalidUpdate { .. } => ErrorMetadata::new(
            ErrorCategory::Validation,
            false,
            "write validation failed",
            error.to_string(),
        )
        .with_http_status(400),
        // The working tree is back to the bytes it had before the batch; the
        // caller can retry, but nothing partial reached the vault.
        WriteError::BatchRolledBack { reason } => ErrorMetadata::new(
            ErrorCategory::Transient,
            true,
            "batch rolled back",
            "The batch could not be applied completely and every applied change was undone",
        )
        .with_http_status(503)
        .with_details(serde_json::json!({
            "phase": "batch_apply",
            "sourceCommitted": false,
            "rollback": reason
        })),
        // Items failed validation, so the batch applied nothing; every failing
        // item is reported so the caller can fix them in one round trip.
        WriteError::BatchItemsFailed { failures, applied } => ErrorMetadata::new(
            ErrorCategory::Validation,
            false,
            "batch items failed",
            format!(
                "{} item(s) failed validation and the batch applied {}",
                failures.len(),
                if *applied { "nothing" } else { "nothing" }
            ),
        )
        .with_http_status(400)
        .with_details(serde_json::json!({
            "phase": "batch_validation",
            "sourceCommitted": false,
            "failingItems": failures,
        })),
        // Nothing was removed. Only an uncaptured change settles by itself, at
        // the next capture; conflict review and recovery need the owner.
        WriteError::DeleteRefused { work, .. } => {
            let metadata = ErrorMetadata::new(
                ErrorCategory::Business,
                work.retryable(),
                "delete refused",
                error.to_string(),
            )
            .with_http_status(409)
            .with_details(serde_json::json!({
                "phase": "delete_admission",
                "reason": work.code(),
                "sourceCommitted": false,
            }));
            if work.retryable() {
                metadata.with_retry_after(2)
            } else {
                metadata
            }
        }
        WriteError::ProjectionRejected { code } => ErrorMetadata::new(
            ErrorCategory::Transient,
            false,
            "projection rejected",
            "The file's own derived projection was rejected and quarantined",
        )
        .with_http_status(503)
        .with_details(serde_json::json!({
            "component": "postgres",
            "phase": "local_projection",
            "failureCode": code,
            "sourceCommitted": false
        })),
        WriteError::Persistence { kind } => {
            let (description, action) = match kind {
                crate::new_note::PersistenceFailureKind::InsufficientStorage => (
                    "PostgreSQL cannot persist the write because storage capacity is exhausted",
                    "restore database storage capacity and verify PostgreSQL recovery before retrying",
                ),
                crate::new_note::PersistenceFailureKind::DatabaseUnavailable => (
                    "PostgreSQL is unavailable; no authoritative source write was committed",
                    "restore PostgreSQL availability and retry with backoff",
                ),
                crate::new_note::PersistenceFailureKind::TransactionConflict => (
                    "The PostgreSQL transaction conflicted with concurrent work",
                    "retry the operation with backoff",
                ),
                crate::new_note::PersistenceFailureKind::Unknown => (
                    "The durable local content transaction failed before a source commit",
                    "inspect the correlated server log before retrying",
                ),
            };
            ErrorMetadata::new(
                ErrorCategory::Transient,
                kind.caller_retryable(),
                "persistence failed",
                description,
            )
            .with_http_status(503)
            .with_details(serde_json::json!({
                "component": "postgres",
                "phase": "local_persistence",
                "failureKind": kind.as_str(),
                "sourceCommitted": false,
                "action": action
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::service_error_metadata;
    use crate::filesystem::FilesystemError;
    use crate::new_note::{PersistenceFailureKind, WriteError};
    use crate::root_ignore::RootIgnoreError;
    use crate::service::ServiceError;

    #[test]
    fn invalid_root_policy_is_actionable_and_not_blindly_retryable() {
        let metadata = service_error_metadata(
            &ServiceError::FilesystemWrite(FilesystemError::RootIgnore(RootIgnoreError::TooLarge)),
            None,
        );
        let value = serde_json::to_value(metadata).expect("serialize metadata");
        assert_eq!(value["isRetryable"], false);
        assert_eq!(value["httpStatus"], 409);
        assert_eq!(value["message"], "root ignore policy unavailable");
    }

    #[test]
    fn busy_and_recovery_errors_are_distinct_and_suggest_polling() {
        let busy = service_error_metadata(
            &ServiceError::Headless(crate::headless::HeadlessError::Busy),
            Some("edit_vault_file"),
        );
        let busy_value = serde_json::to_value(&busy).expect("serialize busy metadata");
        assert_eq!(busy_value["message"], "write admission busy");
        assert_eq!(busy_value["retryAfterSeconds"], 1);
        assert!(busy.summary().contains("not a completion guarantee"));
        assert!(!busy.summary().contains("path"));

        let recovering = service_error_metadata(
            &ServiceError::Headless(crate::headless::HeadlessError::Unavailable),
            None,
        );
        let recovering_value =
            serde_json::to_value(recovering).expect("serialize recovery metadata");
        assert_eq!(recovering_value["message"], "headless client recovering");
        assert_eq!(recovering_value["retryAfterSeconds"], 2);
    }

    #[test]
    fn insufficient_storage_is_actionable_and_not_blindly_retryable() {
        let metadata = service_error_metadata(
            &ServiceError::Write(WriteError::Persistence {
                kind: PersistenceFailureKind::InsufficientStorage,
            }),
            None,
        );
        let value = serde_json::to_value(metadata).expect("serialize metadata");

        assert_eq!(value["isRetryable"], false);
        assert_eq!(value["httpStatus"], 503);
        assert_eq!(value["details"]["failureKind"], "insufficient_storage");
        assert_eq!(value["details"]["sourceCommitted"], false);
        assert_ne!(value["details"]["action"], json!(null));
    }
}
