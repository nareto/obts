//! All-or-nothing application of a multi-file Bridge change.
//!
//! A Bridge batch validates every item before the first byte, then applies the
//! whole batch and records what it changed here. If any step fails, the journal
//! is replayed backwards so the vault working tree returns to the bytes it had:
//! the OBTS commit boundary is atomic, but the working tree is not, and a
//! half-applied batch would otherwise reach the next capture.

use crate::filesystem::{FilesystemError, FilesystemSource};
use crate::new_note::WriteError;

/// One applied change, journaled so it can be undone.
#[derive(Debug)]
enum AppliedChange {
    CreatedFile { path: String },
    UpdatedFile { path: String, original: Vec<u8> },
    RenamedFile { from: String, to: String },
    RemovedFile { path: String, original: Vec<u8> },
    CreatedDir { path: String },
    RemovedDir { path: String },
}

/// A write batch over one [`FilesystemSource`].
#[derive(Debug, Default)]
pub struct VaultWriteBatch {
    applied: Vec<AppliedChange>,
    paths: Vec<String>,
}

impl VaultWriteBatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// Paths the batch has changed so far, in apply order, without duplicates.
    pub fn changed_paths(&self) -> &[String] {
        &self.paths
    }

    pub fn is_empty(&self) -> bool {
        self.applied.is_empty()
    }

    pub async fn create_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
        content: &str,
    ) -> Result<String, FilesystemError> {
        self.create_raw_file(source, path, content.as_bytes()).await
    }

    /// Creates one file from exact bytes, for a file the bridge does not parse.
    pub async fn create_raw_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
        content: &[u8],
    ) -> Result<String, FilesystemError> {
        let revision = source.create_bytes(path, content).await?;
        self.applied.push(AppliedChange::CreatedFile {
            path: path.to_string(),
        });
        self.record_path(path);
        Ok(revision)
    }

    pub async fn update_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
        content: &str,
        expected_revision: Option<&str>,
    ) -> Result<String, FilesystemError> {
        self.update_raw_file(source, path, content.as_bytes(), expected_revision)
            .await
    }

    /// Replaces one file with exact bytes under the same journal entry.
    pub async fn update_raw_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
        content: &[u8],
        expected_revision: Option<&str>,
    ) -> Result<String, FilesystemError> {
        let original = source.read_raw(path).await?;
        let revision = source
            .update_bytes(path, content, expected_revision)
            .await?;
        self.applied.push(AppliedChange::UpdatedFile {
            path: path.to_string(),
            original: original.bytes,
        });
        self.record_path(path);
        Ok(revision)
    }

    pub async fn rename_file(
        &mut self,
        source: &FilesystemSource,
        from: &str,
        to: &str,
    ) -> Result<(), FilesystemError> {
        source.rename_file(from, to).await?;
        self.applied.push(AppliedChange::RenamedFile {
            from: from.to_string(),
            to: to.to_string(),
        });
        self.record_path(from);
        self.record_path(to);
        Ok(())
    }

    pub async fn remove_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
    ) -> Result<(), FilesystemError> {
        let original = source.read_raw(path).await?;
        source.remove_file(path).await?;
        self.applied.push(AppliedChange::RemovedFile {
            path: path.to_string(),
            original: original.bytes,
        });
        self.record_path(path);
        Ok(())
    }

    /// Deletes one file whose bytes still match `expected_revision`, keeping the
    /// removed bytes in the journal so a rollback restores them.
    pub async fn delete_file(
        &mut self,
        source: &FilesystemSource,
        path: &str,
        expected_revision: &str,
    ) -> Result<(), FilesystemError> {
        let original = source
            .remove_file_at_revision(path, expected_revision)
            .await?;
        self.applied.push(AppliedChange::RemovedFile {
            path: path.to_string(),
            original,
        });
        self.record_path(path);
        Ok(())
    }

    pub async fn create_dir(
        &mut self,
        source: &FilesystemSource,
        path: &str,
    ) -> Result<(), FilesystemError> {
        source.create_dir(path).await?;
        self.applied.push(AppliedChange::CreatedDir {
            path: path.to_string(),
        });
        Ok(())
    }

    pub async fn remove_empty_dir(
        &mut self,
        source: &FilesystemSource,
        path: &str,
    ) -> Result<(), FilesystemError> {
        source.remove_empty_dir(path).await?;
        self.applied.push(AppliedChange::RemovedDir {
            path: path.to_string(),
        });
        Ok(())
    }

    /// Undoes everything the batch applied, newest first, and marks the
    /// projection dirty so the next pass re-reads the restored tree. Rollback
    /// is best effort: the first failure to undo is reported but the rest is
    /// still attempted, because leaving more bytes half-applied is worse.
    pub async fn rollback(mut self, source: &FilesystemSource) -> Result<(), WriteError> {
        let mut failures: Vec<String> = Vec::new();
        while let Some(change) = self.applied.pop() {
            let result = match change {
                AppliedChange::CreatedFile { path } => source.remove_file(&path).await,
                AppliedChange::UpdatedFile { path, original } => source
                    .update_bytes(&path, &original, None)
                    .await
                    .map(|_| ()),
                AppliedChange::RenamedFile { from, to } => source.rename_file(&to, &from).await,
                AppliedChange::RemovedFile { path, original } => {
                    source.create_bytes(&path, &original).await.map(|_| ())
                }
                AppliedChange::CreatedDir { path } => source.remove_empty_dir(&path).await,
                AppliedChange::RemovedDir { path } => source.create_dir(&path).await,
            };
            if let Err(error) = result {
                failures.push(error.to_string());
            }
        }
        source.mark_dirty();
        if failures.is_empty() {
            Ok(())
        } else {
            Err(WriteError::BatchRolledBack {
                reason: failures.join("; "),
            })
        }
    }

    fn record_path(&mut self, path: &str) {
        if !self.paths.iter().any(|current| current == path) {
            self.paths.push(path.to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::VaultWriteBatch;
    use crate::filesystem::{FilesystemError, FilesystemSource};
    use crate::new_note::WriteError;

    async fn fixture() -> (tempfile::TempDir, FilesystemSource) {
        let root = tempdir().unwrap();
        let source = FilesystemSource::new(root.path()).unwrap();
        std::fs::create_dir_all(root.path().join("Notes/Inbox")).unwrap();
        source
            .create("Notes/Inbox/Note.md", "# Note\n")
            .await
            .unwrap();
        (root, source)
    }

    #[tokio::test]
    async fn rollback_restores_a_partially_applied_batch() {
        let (_root, source) = fixture().await;
        let mut batch = VaultWriteBatch::new();
        batch
            .create_file(&source, "Notes/New.md", "# New\n")
            .await
            .unwrap();
        batch
            .update_file(&source, "Notes/Inbox/Note.md", "# Changed\n", None)
            .await
            .unwrap();
        batch
            .remove_file(&source, "Notes/Inbox/Note.md")
            .await
            .unwrap();
        assert_eq!(batch.changed_paths().len(), 2);

        batch.rollback(&source).await.expect("clean rollback");

        assert_eq!(
            source.read("Notes/Inbox/Note.md").await.unwrap().content,
            "# Note\n"
        );
        assert!(matches!(
            source.read("Notes/New.md").await,
            Err(FilesystemError::NotFound)
        ));
    }

    #[tokio::test]
    async fn rollback_undoes_renames_and_folders() {
        let (root, source) = fixture().await;
        let mut batch = VaultWriteBatch::new();
        batch
            .rename_file(&source, "Notes/Inbox/Note.md", "Notes/Note.md")
            .await
            .unwrap();
        batch.create_dir(&source, "Areas").await.unwrap();
        batch
            .create_file(&source, "Areas/Project.md", "# Project\n")
            .await
            .unwrap();

        batch.rollback(&source).await.expect("clean rollback");

        assert_eq!(
            source.read("Notes/Inbox/Note.md").await.unwrap().content,
            "# Note\n"
        );
        assert!(!root.path().join("Notes/Note.md").exists());
        assert!(!root.path().join("Areas").exists());
    }

    #[tokio::test]
    async fn rollback_reports_what_it_could_not_undo() {
        let (_root, source) = fixture().await;
        let mut batch = VaultWriteBatch::new();
        batch
            .create_file(&source, "Notes/New.md", "# New\n")
            .await
            .unwrap();
        batch.create_dir(&source, "Areas").await.unwrap();
        // A later write into the new folder makes it non-empty, so the recorded
        // folder removal cannot be undone in reverse order without it.
        std::fs::write(_root.path().join("Areas/Project.md"), "# Project\n").unwrap();

        let result = batch.rollback(&source).await;

        assert!(matches!(result, Err(WriteError::BatchRolledBack { .. })));
        assert!(matches!(
            source.read("Notes/New.md").await,
            Err(FilesystemError::NotFound)
        ));
    }

    #[tokio::test]
    async fn a_delete_is_revision_bound_and_rolled_back_with_its_bytes() {
        let (_root, source) = fixture().await;
        let revision = source.read("Notes/Inbox/Note.md").await.unwrap().revision;
        let mut batch = VaultWriteBatch::new();

        // Bytes that changed after the revision was taken are not removed.
        assert!(matches!(
            batch
                .delete_file(&source, "Notes/Inbox/Note.md", "sha256:stale")
                .await,
            Err(FilesystemError::Changed { .. })
        ));
        assert!(batch.is_empty());

        batch
            .delete_file(&source, "Notes/Inbox/Note.md", &revision)
            .await
            .expect("matching delete");
        assert!(matches!(
            source.read("Notes/Inbox/Note.md").await,
            Err(FilesystemError::NotFound)
        ));
        assert_eq!(batch.changed_paths(), ["Notes/Inbox/Note.md".to_string()]);

        batch.rollback(&source).await.expect("clean rollback");
        assert_eq!(
            source.read("Notes/Inbox/Note.md").await.unwrap().content,
            "# Note\n"
        );
    }

    #[tokio::test]
    async fn failed_primitive_does_not_record_a_change() {
        let (_root, source) = fixture().await;
        let mut batch = VaultWriteBatch::new();
        assert!(matches!(
            batch
                .create_file(&source, "Notes/Inbox/Note.md", "# Duplicate\n")
                .await,
            Err(FilesystemError::AlreadyExists)
        ));
        assert!(batch.is_empty());
        assert_eq!(
            source.read("Notes/Inbox/Note.md").await.unwrap().content,
            "# Note\n"
        );
    }
}
