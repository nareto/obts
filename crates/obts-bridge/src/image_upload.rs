//! Single-use upload URLs for image bytes.
//!
//! An agent that sends an image as base64 pays for every byte in its model
//! context. Instead it asks for an upload over its authenticated MCP session,
//! where the policy is checked, and a shell then sends the raw bytes to the
//! returned URL without holding a credential. The URL is a capability for one
//! write: one path, one image type, one size limit and one revision, for a few
//! minutes and for one request. The write itself runs the ordinary checks again.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::time::Instant;

use crate::authorization::AuthContext;

/// How long an upload URL can be used after it was issued.
pub const UPLOAD_TTL: Duration = Duration::from_secs(300);

/// The one write an upload URL stands for.
#[derive(Clone, Debug)]
pub struct ImageUpload {
    pub auth: AuthContext,
    pub path: String,
    pub content_type: &'static str,
    pub max_bytes: usize,
    /// The revision a replacement must still find; absent for a create.
    pub expected_revision: Option<String>,
    expires_at: Instant,
}

impl ImageUpload {
    pub fn new(
        auth: AuthContext,
        path: String,
        content_type: &'static str,
        max_bytes: usize,
        expected_revision: Option<String>,
    ) -> Self {
        Self {
            auth,
            path,
            content_type,
            max_bytes,
            expected_revision,
            expires_at: Instant::now() + UPLOAD_TTL,
        }
    }
}

/// Uploads that were issued and not used yet. They live in memory only: a
/// restart invalidates them, and the agent asks for a new one. The map is keyed
/// by the token's digest, so no log or debug output of this state can leak a
/// usable token.
#[derive(Clone, Debug, Default)]
pub struct PendingImageUploads {
    uploads: Arc<Mutex<HashMap<String, ImageUpload>>>,
}

impl PendingImageUploads {
    /// Records `upload` and returns the token that redeems it once.
    pub fn issue(&self, upload: ImageUpload) -> String {
        let token = hex::encode(crate::encryption::rand_bytes::<32>());
        let mut uploads = self.uploads.lock().expect("image upload lock");
        let now = Instant::now();
        uploads.retain(|_, pending| pending.expires_at > now);
        uploads.insert(token_digest(&token), upload);
        token
    }

    /// Takes the upload `token` stands for. `accept` sees it first: a request
    /// refused on its headers leaves the URL usable, because no byte was read.
    /// `None` is an unknown, used or expired token.
    pub fn claim<E>(
        &self,
        token: &str,
        accept: impl FnOnce(&ImageUpload) -> Result<(), E>,
    ) -> Option<Result<ImageUpload, E>> {
        let digest = token_digest(token);
        let mut uploads = self.uploads.lock().expect("image upload lock");
        let upload = uploads.get(&digest)?;
        if upload.expires_at <= Instant::now() {
            uploads.remove(&digest);
            return None;
        }
        if let Err(error) = accept(upload) {
            return Some(Err(error));
        }
        uploads.remove(&digest).map(Ok)
    }
}

fn token_digest(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::authorization::ContextName;

    fn upload() -> ImageUpload {
        ImageUpload::new(
            AuthContext::new(ContextName::new("agent"), "mcp_token:agent".to_string()),
            "Attachments/Diagram.png".to_string(),
            "image/png",
            1024,
            None,
        )
    }

    #[test]
    fn a_token_is_redeemed_once_and_a_refused_request_keeps_it() {
        let pending = PendingImageUploads::default();
        let token = pending.issue(upload());
        assert_eq!(token.len(), 64);
        assert_ne!(token, pending.issue(upload()));
        assert!(!format!("{pending:?}").contains(&token));

        assert!(matches!(
            pending.claim(&token, |_| Err("wrong header")),
            Some(Err("wrong header"))
        ));
        let claimed = pending.claim(&token, |_| Ok::<_, ()>(()));
        assert_eq!(claimed.unwrap().unwrap().path, "Attachments/Diagram.png");
        assert!(pending.claim(&token, |_| Ok::<_, ()>(())).is_none());
        assert!(pending.claim("unknown", |_| Ok::<_, ()>(())).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn an_expired_token_is_unknown() {
        let pending = PendingImageUploads::default();
        let token = pending.issue(upload());
        tokio::time::advance(UPLOAD_TTL).await;
        assert!(pending.claim(&token, |_| Ok::<_, ()>(())).is_none());
    }
}
