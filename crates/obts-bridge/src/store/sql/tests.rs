use super::*;
use crate::authorization::{AccessMatcher, AccessPolicy};
use crate::filesystem::{FilesystemSource, synchronize_snapshot};
use crate::service::VaultBridgeService;
use crate::vault_export::MarkdownExportResponse;
use sqlx::postgres::PgPoolOptions;
use tempfile::TempDir;

/// Guard for waits whose completion is the property; never a verdict.
pub(super) const HANG_GUARD: std::time::Duration = std::time::Duration::from_secs(60);

struct Fixture {
    service: VaultBridgeService,
    root: TempDir,
    database: String,
    admin_pool: sqlx::PgPool,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_budgets(128, 8 * 1024 * 1024).await
    }
    /// A fixture with the production default of two in-flight bodies. Several
    /// assertions in one test read a file, act on it and read again; a single
    /// permit makes that depend on exactly when a read's lease is dropped.
    async fn with_default_body_budget() -> Self {
        Self::with_pool_limit_and_bodies(128, 8 * 1024 * 1024, 4, 2).await
    }
    async fn with_budgets(rows: usize, bytes: u64) -> Self {
        Self::with_pool_limit(rows, bytes, 4).await
    }
    async fn with_pool_limit(rows: usize, bytes: u64, connections: u32) -> Self {
        Self::with_pool_limit_and_bodies(rows, bytes, connections, 1).await
    }
    async fn with_pool_limit_and_bodies(
        rows: usize,
        bytes: u64,
        connections: u32,
        body_budget: usize,
    ) -> Self {
        let url = std::env::var("OBTS_SYNTHETIC_POSTGRES_URL").expect(
            "set OBTS_SYNTHETIC_POSTGRES_URL to a disposable synthetic PostgreSQL database",
        );
        let admin_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .expect("synthetic PostgreSQL must be available; this test never silently skips");
        // A clock sample alone can collide across parallel test threads.
        static NEXT_DATABASE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let database = format!(
            "bounded_{}_{}_{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap(),
            NEXT_DATABASE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        sqlx::query(&format!("CREATE DATABASE {database}"))
            .execute(&admin_pool)
            .await
            .unwrap();
        let options = url
            .parse::<sqlx::postgres::PgConnectOptions>()
            .unwrap()
            .database(&database);
        let pool = PgPoolOptions::new()
            .max_connections(connections)
            .connect_with(options)
            .await
            .unwrap();
        let persistence = Arc::new(PostgresPersistence { pool });
        persistence
            .prepare_embedding_column_for_migrations(64)
            .await
            .unwrap();
        persistence.migrate().await.unwrap();
        persistence
            .ensure_embedding_schema("synthetic", 64, 16, 64)
            .await
            .unwrap();
        let root = tempfile::tempdir().unwrap();
        let source = Arc::new(
            FilesystemSource::new_with_persistence_and_budgets(
                root.path(),
                persistence.clone(),
                64 * 1024 * 1024,
                body_budget,
            )
            .await
            .unwrap(),
        );
        let store = VaultStore::new_with_persistence(20, persistence)
            .with_filesystem(source.clone())
            .with_projection_budgets(rows, bytes);
        store
            .set_authorization_config(std::collections::BTreeMap::from([
                ("admin".to_string(), AccessPolicy::admin()),
                (
                    "reader".to_string(),
                    AccessPolicy {
                        read: vec![
                            AccessRule::deny(AccessMatcher {
                                tags_any: vec!["private".to_string()],
                                ..Default::default()
                            }),
                            AccessRule::allow(AccessMatcher::allow_all()),
                        ],
                        ..Default::default()
                    },
                ),
            ]))
            .await;
        Self {
            service: VaultBridgeService::new_with_filesystem(store, source, None),
            root,
            database,
            admin_pool,
        }
    }
    async fn project(&self) {
        synchronize_snapshot(
            &self.service.store,
            self.service.filesystem.as_ref().unwrap(),
        )
        .await
        .unwrap();
    }
    async fn assert_no_resident_text(&self) {
        let inner = self.service.store.inner.read().await;
        assert!(inner.notes.is_empty());
        assert!(inner.vault_files.is_empty());
        assert!(inner.links.is_empty());
        drop(inner);
        let raw: i64=sqlx::query_scalar("SELECT (SELECT count(*) FROM notes WHERE content<>'' OR search_text<>'')+(SELECT count(*) FROM vault_files WHERE content<>'')+(SELECT count(*) FROM blocks WHERE content<>'')")
            .fetch_one(&self.service.store.db().pool).await.unwrap();
        assert_eq!(raw, 0);
    }
    async fn cleanup(self) {
        self.service.store.db().pool.close().await;
        sqlx::query(&format!("DROP DATABASE {} WITH (FORCE)", self.database))
            .execute(&self.admin_pool)
            .await
            .unwrap();
        self.admin_pool.close().await;
    }
}
fn admin() -> AuthContext {
    AuthContext::new(ContextName::new("admin"), "synthetic-admin".to_string())
}
fn reader() -> AuthContext {
    AuthContext::new(ContextName::new("reader"), "synthetic-reader".to_string())
}

async fn successful_headless(directory: &std::path::Path) -> crate::headless::HeadlessClient {
    crate::headless::test_support::spawn_scripted_client(
        directory,
        true,
        r#"while read -r request; do
  ID=$(printf '%s' "$request" | sed 's/.*"id":\([0-9]*\).*/\1/')
  printf '{"type":"response","id":%s,"ok":true,"result":{}}\n' "$ID"
done"#,
        1,
    )
    .await
}

/// Wait until another operation is visibly queued for a body lease, so a
/// "must not proceed yet" assertion follows a parked reader rather than a sleep.
pub(super) async fn wait_for_body_lease_waiter(source: &FilesystemSource) {
    tokio::time::timeout(HANG_GUARD, async {
        while source.body_lease_waiters() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the queued reader should wait for a body lease");
}

/// Wait until a write is visibly queued for the shared headless guard, so a
/// "must not proceed yet" assertion follows a parked writer rather than a sleep.
pub(super) async fn wait_for_headless_waiter(headless: &crate::headless::HeadlessClient) {
    tokio::time::timeout(HANG_GUARD, async {
        while headless.filesystem_waiters() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the queued writer should wait for the headless filesystem guard");
}

fn edit_request(revision: String) -> UpdateNoteRequest {
    UpdateNoteRequest {
        content: Some("# Updated\n\nEdited body.\n".into()),
        content_patch: None,
        tags: None,
        metadata: None,
        expected_revision: Some(revision),
        content_encoding: Default::default(),
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_create_then_edit_waits_for_healthy_maintenance() {
    let mut f = Fixture::new().await;
    f.project().await;
    let scripts = tempfile::tempdir().unwrap();
    let headless = successful_headless(scripts.path()).await;
    f.service.headless = Some(headless.clone());
    let created = f
        .service
        .create_vault_file(
            &admin(),
            crate::new_note::NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Admission regression".into(),
                content: "# Original\n\nBefore edit.\n".into(),
                template_id: None,
                file_type: crate::new_note::NewNoteFileType::Md,
                folder: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(created.local_projection, "applied");
    let original = f
        .service
        .get_vault_file(&admin(), &created.id)
        .await
        .unwrap();
    let original_bytes = original.content.clone();
    let revision = original.revision.clone();
    drop(original);
    let held = headless.lock_filesystem().await.unwrap();
    let service = f.service.clone();
    let id = created.id.clone();
    let edit = tokio::spawn(async move {
        service
            .edit_vault_file(&admin(), &id, edit_request(revision))
            .await
    });
    wait_for_headless_waiter(&headless).await;
    assert!(
        !edit.is_finished(),
        "healthy maintenance must not evict the queued writer"
    );
    let read = tokio::time::timeout(HANG_GUARD, f.service.get_vault_file(&admin(), &created.id))
        .await
        .expect("a read must not wait for the queued writer")
        .unwrap();
    assert_eq!(read.content, original_bytes);
    drop(read);
    drop(held);
    let updated = tokio::time::timeout(HANG_GUARD, edit)
        .await
        .expect("the queued writer should proceed once the guard is released")
        .unwrap()
        .unwrap();
    let after = f
        .service
        .get_vault_file(&admin(), &created.id)
        .await
        .unwrap();
    assert!(after.content.contains("Edited body."));
    assert_eq!(updated.revision, after.revision);
    assert!(headless.is_available());
    drop(after);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_canvas_policy_columns_gate_agent_edits() {
    let f = Fixture::new().await;
    f.service
        .store
        .set_authorization_config(std::collections::BTreeMap::from([(
            "agent".to_string(),
            AccessPolicy::default_agent(),
        )]))
        .await;
    let agent = AuthContext::new(ContextName::new("agent"), "mcp_token:planner".to_string());
    let other = AuthContext::new(ContextName::new("agent"), "mcp_token:other".to_string());
    std::fs::write(
        f.root.path().join("User.canvas"),
        r#"{"nodes":[],"edges":[],"metadata":{"frontmatter":{"tags":["private"]}}}"#,
    )
    .unwrap();
    f.project().await;
    let created = f
        .service
        .create_vault_file(
            &agent,
            crate::new_note::NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Plan".into(),
                content: r#"{"nodes":[{"id":"a1","type":"text","text":"Step","x":0,"y":0,"width":200,"height":60}],"edges":[]}"#.into(),
                template_id: None,
                file_type: crate::new_note::NewNoteFileType::Canvas,
                folder: None,
            },
        )
        .await
        .unwrap();
    f.project().await;
    let columns = |path: String| {
        let pool = f.service.store.db().pool.clone();
        async move {
            sqlx::query_as::<_, (Vec<String>, Option<String>)>(
                "SELECT policy_tags, policy_owner FROM vault_files WHERE path=$1",
            )
            .bind(path)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(
        columns(created.id.to_string()).await,
        (
            vec!["ai-created".to_string()],
            Some("mcp_token:planner".to_string())
        )
    );
    assert_eq!(
        columns("User.canvas".to_string()).await,
        (vec!["private".to_string()], None)
    );
    let file = f.service.get_vault_file(&agent, &created.id).await.unwrap();
    let moved = file.content.replace(r#""x":0"#, r#""x":240"#);
    let revision = file.revision.clone();
    // The read owns the fixture's one body slot until its response is dropped.
    drop(file);
    let replace = |revision: String, content: String| UpdateNoteRequest {
        content_encoding: Default::default(),
        content: Some(content),
        content_patch: None,
        tags: None,
        metadata: None,
        expected_revision: Some(revision),
    };
    assert!(matches!(
        f.service
            .edit_vault_file(
                &other,
                &created.id,
                replace(revision.clone(), moved.clone())
            )
            .await,
        Err(ServiceError::Write(WriteError::PolicyDenied { .. }))
    ));
    assert!(matches!(
        f.service
            .edit_vault_file(
                &agent,
                &created.id,
                replace(
                    revision.clone(),
                    moved.replace("\"ai-created\"", "\"mine\"")
                )
            )
            .await,
        Err(ServiceError::Write(WriteError::InvalidUpdate { .. }))
    ));
    f.service
        .edit_vault_file(
            &agent,
            &created.id,
            replace(revision.clone(), moved.clone()),
        )
        .await
        .unwrap();
    f.project().await;
    let edited = f.service.get_vault_file(&agent, &created.id).await.unwrap();
    assert_eq!(edited.content, moved);
    drop(edited);
    f.cleanup().await;
}

// Regression: the SQL backend keeps no resident notes, so a policy note built
// from an empty index would lose every Markdown tag and owner. Move, rename and
// tag-only writes must evaluate tag/owner rules and protected tags against the
// file's real frontmatter, or they fail open.
#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_move_rename_and_tag_honour_markdown_tag_and_owner_rules() {
    let f = Fixture::with_default_body_budget().await;
    std::fs::create_dir_all(f.root.path().join("Areas")).unwrap();
    std::fs::create_dir_all(f.root.path().join("Archive")).unwrap();
    std::fs::write(
        f.root.path().join("Notes.md"),
        "---\ntags:\n  - private\ncreated_by: mcp_token:owner\n---\n\n# Notes\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Other.md"),
        "---\ntags:\n  - pinned\n---\n\n# Other\n",
    )
    .unwrap();
    f.project().await;
    // `move`, `rename`, `edit` and `tag` all deny the private tag and only allow
    // the owner's files; `edit` protects `pinned` on files that carry it.
    let policy = AccessPolicy {
        read: vec![AccessRule::allow(AccessMatcher::allow_all())],
        create: vec![AccessRule::allow(AccessMatcher::allow_all())],
        edit: vec![
            AccessRule::deny(AccessMatcher {
                tags_any: vec!["private".into()],
                ..Default::default()
            }),
            AccessRule {
                allow: Some(AccessMatcher {
                    owner: Some(true),
                    tags_any: vec!["pinned".into()],
                    ..Default::default()
                }),
                preserve_tags: vec!["pinned".into()],
                ..AccessRule::default()
            },
            AccessRule::allow(AccessMatcher::allow_all()),
        ],
        r#move: vec![
            AccessRule::deny(AccessMatcher {
                tags_any: vec!["private".into()],
                ..Default::default()
            }),
            AccessRule::allow(AccessMatcher::allow_all()),
        ],
        rename: vec![
            AccessRule::deny(AccessMatcher {
                tags_any: vec!["private".into()],
                ..Default::default()
            }),
            AccessRule::allow(AccessMatcher::allow_all()),
        ],
        delete: Vec::new(),
        tag: vec![
            AccessRule::deny(AccessMatcher {
                tags_any: vec!["private".into()],
                ..Default::default()
            }),
            AccessRule {
                allow: Some(AccessMatcher {
                    tag_patterns: vec!["**".into()],
                    ..Default::default()
                }),
                preserve_tags: vec!["pinned".into()],
                ..AccessRule::default()
            },
        ],
        folders: crate::authorization::FolderPolicy {
            create: vec![AccessRule::allow(AccessMatcher::allow_all())],
            r#move: vec![AccessRule::allow(AccessMatcher::allow_all())],
            rename: vec![AccessRule::allow(AccessMatcher::allow_all())],
            delete: vec![AccessRule::allow(AccessMatcher::allow_all())],
        },
    };
    f.service
        .store
        .set_authorization_config(std::collections::BTreeMap::from([(
            "agent".to_string(),
            policy,
        )]))
        .await;
    let agent = AuthContext::new(ContextName::new("agent"), "mcp_token:agent".to_string());

    // The tagged-private file must not move: the tag deny is the only thing that
    // refuses it, so an empty policy note would let the move through.
    assert!(
        matches!(
            f.service
                .move_vault_file(
                    &agent,
                    crate::service::MoveVaultFileRequest {
                        id: "Notes.md".into(),
                        to_folder: "Areas".into(),
                        expected_revision: None,
                    },
                )
                .await,
            Err(ServiceError::Write(WriteError::PolicyDenied {
                operation: "move",
                ..
            }))
        ),
        "a move must see the note's private tag on the SQL backend"
    );
    assert!(f.root.path().join("Notes.md").exists());

    // The rename right carries the same deny, so it refuses the rename.
    assert!(matches!(
        f.service
            .rename_vault_file(
                &agent,
                crate::service::RenameVaultFileRequest {
                    id: "Notes.md".into(),
                    name: "Renamed".into(),
                    expected_revision: None,
                },
            )
            .await,
        Err(ServiceError::Write(WriteError::PolicyDenied {
            operation: "rename",
            ..
        }))
    ));
    assert!(f.root.path().join("Notes.md").exists());

    // A tag-only write on the private file is refused by the tag deny.
    // A read holds one of the bounded body permits, so the test releases it
    // before asking the service to read the file again.
    let (notes_revision, notes_content) = {
        let notes = f
            .service
            .get_vault_file(&agent, &crate::model::NoteId::new("Notes.md".to_string()))
            .await
            .unwrap();
        (notes.revision.clone(), notes.content.clone())
    };
    assert!(matches!(
        f.service
            .update_vault_file_tags(
                &agent,
                crate::new_note::UpdateVaultFileTagsRequest {
                    id: "Notes.md".into(),
                    add: vec!["space/work".into()],
                    remove: Vec::new(),
                    expected_revision: Some(notes_revision),
                },
            )
            .await,
        Err(ServiceError::Write(WriteError::PolicyDenied {
            operation: "tag",
            ..
        }))
    ));
    assert_eq!(
        std::fs::read_to_string(f.root.path().join("Notes.md")).unwrap(),
        notes_content
    );

    // `pinned` is protected by the tag rule itself: removing it is refused.
    let (other_revision, other_content) = {
        let other = f
            .service
            .get_vault_file(&agent, &crate::model::NoteId::new("Other.md".to_string()))
            .await
            .unwrap();
        (other.revision.clone(), other.content.clone())
    };
    assert!(matches!(
        f.service
            .update_vault_file_tags(
                &agent,
                crate::new_note::UpdateVaultFileTagsRequest {
                    id: "Other.md".into(),
                    add: Vec::new(),
                    remove: vec!["pinned".into()],
                    expected_revision: Some(other_revision.clone()),
                },
            )
            .await,
        Err(ServiceError::Write(WriteError::PolicyDenied {
            operation: "tag",
            ..
        }))
    ));
    // Adding a tag is allowed and leaves everything else untouched.
    let revision = other_revision;
    f.service
        .update_vault_file_tags(
            &agent,
            crate::new_note::UpdateVaultFileTagsRequest {
                id: "Other.md".into(),
                add: vec!["space/work".into()],
                remove: Vec::new(),
                expected_revision: Some(revision),
            },
        )
        .await
        .unwrap();
    let updated = std::fs::read_to_string(f.root.path().join("Other.md")).unwrap();
    assert!(updated.contains("space/work"), "{updated}");
    assert!(updated.contains("pinned"), "{updated}");
    assert!(crate::markdown::only_tags_changed(&other_content, &updated));
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_queued_writers_share_deadline_and_cancel_safely() {
    let mut f = Fixture::new().await;
    std::fs::write(f.root.path().join("Queued.md"), "# Original\n").unwrap();
    f.project().await;
    let scripts = tempfile::tempdir().unwrap();
    let headless = successful_headless(scripts.path()).await;
    f.service.headless = Some(headless.clone());
    f.service = f
        .service
        .clone()
        .with_foreground_write_timeout(std::time::Duration::from_secs(1));
    let revision = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Queued.md"))
        .await
        .unwrap()
        .revision;
    let held = headless.lock_filesystem().await.unwrap();
    let service = f.service.clone();
    let rev = revision.clone();
    let first = tokio::spawn(async move {
        service
            .edit_vault_file(&admin(), &NoteId::new("Queued.md"), edit_request(rev))
            .await
    });
    wait_for_headless_waiter(&headless).await;
    let service = f.service.clone();
    let rev = revision.clone();
    let second = tokio::spawn(async move {
        service
            .edit_vault_file(&admin(), &NoteId::new("Queued.md"), edit_request(rev))
            .await
    });
    for result in [first, second] {
        let error = tokio::time::timeout(HANG_GUARD, result)
            .await
            .expect("both queued writers should finish their admission budget")
            .unwrap()
            .unwrap_err();
        assert!(matches!(
            error,
            crate::service::ServiceError::Headless(crate::headless::HeadlessError::Busy)
        ));
    }
    let service = f.service.clone();
    let waiting = tokio::spawn(async move {
        service
            .edit_vault_file(&admin(), &NoteId::new("Queued.md"), edit_request(revision))
            .await
    });
    wait_for_headless_waiter(&headless).await;
    assert!(!waiting.is_finished());
    waiting.abort();
    assert!(waiting.await.unwrap_err().is_cancelled());
    assert!(headless.is_available());
    assert_eq!(
        std::fs::read_to_string(f.root.path().join("Queued.md")).unwrap(),
        "# Original\n"
    );
    drop(held);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_revision_changed_during_admission_is_rejected() {
    let mut f = Fixture::new().await;
    std::fs::write(f.root.path().join("Stale.md"), "# Before\n").unwrap();
    f.project().await;
    let scripts = tempfile::tempdir().unwrap();
    let headless = successful_headless(scripts.path()).await;
    f.service.headless = Some(headless.clone());
    let revision = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Stale.md"))
        .await
        .unwrap()
        .revision;
    let held = headless.lock_filesystem().await.unwrap();
    let service = f.service.clone();
    let waiting = tokio::spawn(async move {
        service
            .edit_vault_file(&admin(), &NoteId::new("Stale.md"), edit_request(revision))
            .await
    });
    wait_for_headless_waiter(&headless).await;
    assert!(!waiting.is_finished());
    // Simulated Node apply owns the same guard while changing source/projection.
    std::fs::write(
        f.root.path().join("Stale.md"),
        "# Newer background content\n",
    )
    .unwrap();
    f.project().await;
    drop(held);
    let error = tokio::time::timeout(HANG_GUARD, waiting)
        .await
        .expect("the queued writer should resume once the guard is released")
        .unwrap()
        .unwrap_err();
    assert!(matches!(
        error,
        crate::service::ServiceError::Write(crate::new_note::WriteError::RevisionMismatch)
    ));
    assert_eq!(
        std::fs::read_to_string(f.root.path().join("Stale.md")).unwrap(),
        "# Newer background content\n"
    );
    assert!(headless.is_available());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn root_ignore_removes_stale_sql_projection_without_touching_file() {
    let f = Fixture::new().await;
    std::fs::write(f.root.path().join("Visible.md"), "# Visible\n").unwrap();
    std::fs::write(f.root.path().join("Local.md"), "# Local\n").unwrap();
    f.project().await;
    assert_eq!(f.service.store.sql_revisions().await.unwrap().len(), 2);
    std::fs::write(f.root.path().join(".gitignore"), "Local.md\n").unwrap();
    f.project().await;
    let projected = f.service.store.sql_revisions().await.unwrap();
    assert_eq!(
        projected.keys().cloned().collect::<Vec<_>>(),
        vec!["Visible.md"]
    );
    let stale: i64 = sqlx::query_scalar("SELECT (SELECT count(*) FROM notes WHERE id='Local.md')+(SELECT count(*) FROM vault_files WHERE path='Local.md')+(SELECT count(*) FROM tags WHERE note_id='Local.md')+(SELECT count(*) FROM links WHERE source_id='Local.md')+(SELECT count(*) FROM blocks WHERE note_id='Local.md')")
        .fetch_one(&f.service.store.db().pool).await.unwrap();
    assert_eq!(stale, 0);
    assert_eq!(
        std::fs::read_to_string(f.root.path().join("Local.md")).unwrap(),
        "# Local\n"
    );
    let read = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Local.md"))
        .await
        .unwrap();
    assert_eq!(read.content, "# Local\n");
    let expected_revision = read.revision.clone();
    drop(read);
    let updated = f
        .service
        .update_note(
            &admin(),
            &NoteId::new("Local.md"),
            UpdateNoteRequest {
                content_encoding: Default::default(),
                content: Some("changed".into()),
                content_patch: None,
                tags: None,
                metadata: None,
                expected_revision: Some(expected_revision),
            },
        )
        .await
        .unwrap();
    let local_content = std::fs::read_to_string(f.root.path().join("Local.md")).unwrap();
    assert!(local_content.ends_with("\nchanged\n"));
    assert_eq!(
        updated.revision,
        crate::store::whole_file_revision(&local_content)
    );
    f.project().await;
    assert_eq!(f.service.store.sql_revisions().await.unwrap().len(), 1);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_foreground_read_completes_while_shared_headless_lock_is_held() {
    let mut f = Fixture::new().await;
    std::fs::write(
        f.root.path().join("Visible.md"),
        "# Visible\n\nReadable body.\n",
    )
    .unwrap();
    f.project().await;
    let script_dir = tempfile::tempdir().unwrap();
    let headless = successful_headless(script_dir.path()).await;
    f.service.headless = Some(headless.clone());
    let held = headless.lock_filesystem().await.unwrap();
    let note = tokio::time::timeout(
        HANG_GUARD,
        f.service.get_note(&reader(), &NoteId::new("Visible.md")),
    )
    .await
    .expect("read should not wait for the shared headless lock")
    .unwrap();
    assert!(note.content.contains("Readable body"));
    drop(note);
    let expected_revision = f
        .service
        .get_note(&reader(), &NoteId::new("Visible.md"))
        .await
        .unwrap()
        .revision;
    let writer_service = f.service.clone();
    let writer_auth = admin();
    let writer_id = NoteId::new("Visible.md");
    let writer = tokio::spawn(async move {
        writer_service
            .update_note(
                &writer_auth,
                &writer_id,
                UpdateNoteRequest {
                    content_encoding: Default::default(),
                    content: Some("# Visible\n\nUpdated body.\n".into()),
                    content_patch: None,
                    tags: None,
                    metadata: None,
                    expected_revision: Some(expected_revision),
                },
            )
            .await
    });
    wait_for_headless_waiter(&headless).await;
    assert!(
        !writer.is_finished(),
        "writer should retain admission while maintenance holds the guard"
    );
    let during_wait = tokio::time::timeout(
        HANG_GUARD,
        f.service.get_note(&reader(), &NoteId::new("Visible.md")),
    )
    .await
    .expect("read must not wait behind the queued writer")
    .unwrap();
    assert!(during_wait.content.contains("Readable body"));
    drop(during_wait);
    drop(held);
    tokio::time::timeout(HANG_GUARD, writer)
        .await
        .expect("writer should proceed after healthy maintenance releases ownership")
        .expect("writer task should complete")
        .expect("revision-bound write should succeed");
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_transport_freshness_and_failclosed_contracts() {
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    let mut f = Fixture::new().await;
    std::fs::write(
        f.root.path().join("Visible.md"),
        "# Visible\\n\\nReadable body.\\n",
    )
    .unwrap();
    f.project().await;
    let script_dir = tempfile::tempdir().unwrap();
    let headless =
        crate::headless::test_support::spawn_scripted_client(script_dir.path(), true, "sleep 5", 1)
            .await;
    f.service.headless = Some(headless.clone());

    let config = crate::config::AppConfig::default();
    let runtime_config = crate::runtime_config::RuntimeConfigState::for_tests(&config);
    let mcp = crate::mcp::McpState::new(
        f.service.clone(),
        Some("mcp-secret".into()),
        None,
        None,
        std::collections::BTreeMap::from([(
            "env-token".into(),
            crate::config::McpTokenConfig {
                context: "reader".into(),
            },
        )]),
    )
    .unwrap();
    let app = crate::api::app_router(crate::api::AppState {
        service: f.service.clone(),
        api_tokens: crate::api::ApiTokenState::for_tests([("reader", "rest-secret", "reader")]),
        mcp: Some(mcp),
        runtime_config,
    });

    let held = headless.lock_filesystem().await.unwrap();
    let ready = app
        .clone()
        .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(
        ready.status(),
        StatusCode::OK,
        "healthy sync-pending service remains ready"
    );

    let rest = app
        .clone()
        .oneshot(
            Request::post("/api/v1/notes/get")
                .header("x-api-key", "rest-secret")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"id":"Visible.md"}"#))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rest.status(), StatusCode::OK);
    assert_eq!(rest.headers().get("x-obts-sync").unwrap(), "pending");
    drop(rest.into_body().collect().await.unwrap());

    let mcp_tool = app.clone().oneshot(
        Request::post("/mcp")
            .header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_vault_file","arguments":{"id":"Visible.md"}}}"#)).unwrap(),
    ).await.unwrap();
    assert_eq!(mcp_tool.status(), StatusCode::OK);
    let tool_body = mcp_tool.into_body().collect().await.unwrap().to_bytes();
    let tool_json: serde_json::Value = serde_json::from_slice(&tool_body).unwrap();
    assert_eq!(tool_json["result"]["_meta"]["sync_status"], "pending");

    let operational = app.clone().oneshot(
        Request::post("/mcp").header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"get_status","arguments":{}}}"#)).unwrap(),
    ).await.unwrap();
    let operational_body = operational.into_body().collect().await.unwrap().to_bytes();
    let operational_json: serde_json::Value = serde_json::from_slice(&operational_body).unwrap();
    assert_eq!(
        operational_json["result"]["structuredContent"]["headless"]["status"],
        "busy"
    );
    assert_eq!(
        operational_json["result"]["structuredContent"]["readiness"], "ok",
        "healthy busy sync is not degraded readiness"
    );
    assert_eq!(
        operational_json["result"]["structuredContent"]["maintenance"]["status"],
        "progressing"
    );

    let mcp_resource = app.clone().oneshot(
        Request::post("/mcp")
            .header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":2,"method":"resources/read","params":{"uri":"obts-bridge://files/Visible.md"}}"#)).unwrap(),
    ).await.unwrap();
    assert_eq!(mcp_resource.status(), StatusCode::OK);
    let resource_body = mcp_resource.into_body().collect().await.unwrap().to_bytes();
    let resource_json: serde_json::Value = serde_json::from_slice(&resource_body).unwrap();
    assert_eq!(resource_json["result"]["_meta"]["sync_status"], "pending");
    drop(held);

    let projection = f
        .service
        .filesystem
        .as_ref()
        .unwrap()
        .projection_lock
        .write()
        .await;
    let busy = tokio::time::timeout(
        HANG_GUARD,
        app.clone().oneshot(
            Request::post("/api/v1/notes/get")
                .header("x-api-key", "rest-secret")
                .header("content-type", "application/json")
                .body(Body::from(r#"{"id":"Visible.md"}"#))
                .unwrap(),
        ),
    )
    .await
    .expect("a held projection lock must fail closed instead of waiting")
    .unwrap();
    assert_eq!(busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    drop(projection);

    f.service.filesystem.as_ref().unwrap().mark_dirty();
    let projection_status = app.clone().oneshot(
        Request::post("/mcp").header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"get_status","arguments":{}}}"#)).unwrap(),
    ).await.unwrap();
    let projection_body = projection_status
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    let projection_json: serde_json::Value = serde_json::from_slice(&projection_body).unwrap();
    assert_eq!(projection_json["result"]["isError"], false);
    assert_eq!(
        projection_json["result"]["structuredContent"]["readiness"],
        "degraded"
    );
    assert_eq!(
        projection_json["result"]["structuredContent"]["dependencies"]["headless_vault"],
        "index_catching_up"
    );
    f.project().await;

    std::fs::write(
        f.root.path().join("Visible.md"),
        "# Changed outside bridge\\n",
    )
    .unwrap();
    let mismatch = app
        .clone()
        .oneshot(
            Request::get("/api/v1/notes/Visible.md")
                .header("x-api-key", "rest-secret")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mismatch.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(mismatch.headers().get("retry-after").unwrap(), "2");
    let mismatch_body = mismatch.into_body().collect().await.unwrap().to_bytes();
    let mismatch_json: serde_json::Value = serde_json::from_slice(&mismatch_body).unwrap();
    assert_eq!(mismatch_json["retryAfterSeconds"], 2);

    let mcp_mismatch = app.clone().oneshot(
        Request::post("/mcp")
            .header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_vault_file","arguments":{"id":"Visible.md"}}}"#)).unwrap(),
    ).await.unwrap();
    let mcp_mismatch_body = mcp_mismatch.into_body().collect().await.unwrap().to_bytes();
    let mcp_mismatch_json: serde_json::Value = serde_json::from_slice(&mcp_mismatch_body).unwrap();
    assert_eq!(
        mcp_mismatch_json["result"]["structuredContent"]["retryAfterSeconds"],
        2
    );

    f.service.store.db().pool.close().await;
    let unavailable_status = app.clone().oneshot(
        Request::post("/mcp").header("authorization", "Bearer mcp-secret")
            .header("content-type", "application/json")
            .body(Body::from(r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"get_status","arguments":{}}}"#)).unwrap(),
    ).await.unwrap();
    let unavailable_body = unavailable_status
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes();
    let unavailable_json: serde_json::Value = serde_json::from_slice(&unavailable_body).unwrap();
    assert_eq!(unavailable_json["result"]["isError"], false);
    assert_eq!(
        unavailable_json["result"]["structuredContent"]["readiness"],
        "degraded"
    );
    assert_eq!(
        unavailable_json["result"]["structuredContent"]["dependencies"]["postgres"],
        "unavailable"
    );
    let db_unavailable = app
        .oneshot(Request::get("/health/ready").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(db_unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_own_write_is_immediately_readable_before_sync_tick() {
    let mut f = Fixture::new().await;
    use crate::filesystem::apply_commit_delta;
    std::fs::write(
        f.root.path().join("Own.md"),
        "---\ntags: [first]\n---\n# Own\n\nBefore.\n",
    )
    .unwrap();
    let first_commit = "1".repeat(40);
    let source = f.service.filesystem.as_ref().unwrap();
    let baseline_file = source.read("Own.md").await.unwrap();
    let baseline_oid = baseline_file.oid.clone();
    drop(baseline_file);
    apply_commit_delta(
        &f.service.store,
        source,
        None,
        crate::headless::HeadlessIndexDelta {
            head: Some(first_commit.clone()),
            base: None,
            mode: "rebuild".into(),
            files: vec![crate::headless::HeadlessIndexFile {
                path: "Own.md".into(),
                oid: baseline_oid.clone(),
            }],
            changes: vec![crate::headless::HeadlessIndexChange {
                path: "Own.md".into(),
                kind: "add".into(),
                oid: Some(baseline_oid.clone()),
            }],
        },
        true,
        false,
    )
    .await
    .unwrap();
    let headless_dir = tempfile::tempdir().unwrap();
    let headless = crate::headless::test_support::spawn_scripted_client(
        headless_dir.path(),
        true,
        r#"while read -r request; do
  ID=$(printf '%s' "$request" | sed 's/.*"id":\([0-9]*\).*/\1/')
  printf '{"type":"response","id":%s,"ok":true,"result":{"applied":false,"local_head":"2222222222222222222222222222222222222222"}}\n' "$ID"
done"#,
        1,
    )
    .await;
    f.service.headless = Some(headless);
    let before = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Own.md"))
        .await
        .unwrap();
    let expected_revision = before.revision.clone();
    drop(before);
    let first_edit = f
        .service
        .update_note(
            &admin(),
            &NoteId::new("Own.md"),
            crate::new_note::UpdateNoteRequest {
                content_encoding: Default::default(),
                content: Some("---\ntags: [second]\n---\n# Own\n\nAfter.\n".into()),
                content_patch: None,
                tags: Some(vec!["second".to_string()]),
                metadata: None,
                expected_revision: Some(expected_revision),
            },
        )
        .await
        .unwrap();
    f.service
        .update_note(
            &admin(),
            &NoteId::new("Own.md"),
            UpdateNoteRequest {
                content_encoding: Default::default(),
                content: Some("---\ntags: [second]\n---\n# Own\n\nAfter second edit.\n".into()),
                content_patch: None,
                tags: None,
                metadata: None,
                expected_revision: Some(first_edit.revision),
            },
        )
        .await
        .unwrap();

    let own = f
        .service
        .get_note(&admin(), &NoteId::new("Own.md"))
        .await
        .unwrap();
    assert!(own.content.contains("After second edit."));
    drop(own);
    assert!(
        f.service
            .query_notes(&admin(), QueryNotesRequest::default())
            .await
            .unwrap()
            .total
            > 0
    );
    assert!(
        f.service
            .list_tags(&admin(), NoteTimeFilter::default())
            .await
            .unwrap()
            .tags
            .iter()
            .any(|tag| tag.tag == "second")
    );
    let raw = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Own.md"))
        .await
        .unwrap();
    assert!(raw.content.contains("After second edit."));
    drop(raw);
    let base = f
        .service
        .query_base(
            &admin(),
            QueryBaseRequest {
                base_query: "views:\n  - type: table\n".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(base.total > 0);
    let _neighbors = f
        .service
        .neighbors(&admin(), &NoteId::new("Own.md"), 1, NeighborDirection::Both)
        .await
        .unwrap();
    let created = f
        .service
        .create_note(
            &admin(),
            NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Fresh local create".into(),
                content: "# Fresh local create\n\nImmediately projected.\n".into(),
                template_id: None,
                file_type: Default::default(),
                folder: None,
            },
        )
        .await
        .unwrap();
    let created_note = f.service.get_note(&admin(), &created.id).await.unwrap();
    assert!(created_note.content.contains("Immediately projected."));
    drop(created_note);

    let old_tick = crate::headless::HeadlessIndexDelta {
        head: Some(first_commit.clone()),
        base: Some(first_commit.clone()),
        mode: "incremental".into(),
        files: vec![crate::headless::HeadlessIndexFile {
            path: "Own.md".into(),
            oid: baseline_oid.clone(),
        }],
        changes: Vec::new(),
    };
    apply_commit_delta(
        &f.service.store,
        source,
        Some(first_commit.clone()),
        old_tick,
        false,
        false,
    )
    .await
    .unwrap();
    assert_eq!(source.indexed_commit(), Some(first_commit.clone()));
    assert!(f.service.read_available());
    let still_current = f
        .service
        .get_note(&admin(), &NoteId::new("Own.md"))
        .await
        .unwrap();
    assert!(still_current.content.contains("After second edit."));
    drop(still_current);

    let own_file = source.read("Own.md").await.unwrap();
    let own_oid = own_file.oid.clone();
    drop(own_file);
    let created_file = source.read(created.id.as_str()).await.unwrap();
    let created_oid = created_file.oid.clone();
    drop(created_file);
    let second_commit = "2".repeat(40);
    apply_commit_delta(
        &f.service.store,
        source,
        Some(first_commit.clone()),
        crate::headless::HeadlessIndexDelta {
            head: Some(second_commit.clone()),
            base: Some(first_commit),
            mode: "incremental".into(),
            files: vec![
                crate::headless::HeadlessIndexFile {
                    path: "Own.md".into(),
                    oid: own_oid.clone(),
                },
                crate::headless::HeadlessIndexFile {
                    path: created.id.to_string(),
                    oid: created_oid.clone(),
                },
            ],
            changes: vec![
                crate::headless::HeadlessIndexChange {
                    path: "Own.md".into(),
                    kind: "modify".into(),
                    oid: Some(own_oid),
                },
                crate::headless::HeadlessIndexChange {
                    path: created.id.to_string(),
                    kind: "add".into(),
                    oid: Some(created_oid),
                },
            ],
        },
        false,
        false,
    )
    .await
    .unwrap();
    assert_eq!(source.indexed_commit(), Some(second_commit.clone()));
    assert!(f.service.read_available());

    let persistence = f.service.store.persistence.as_ref().unwrap().clone();
    let restarted_source = Arc::new(
        FilesystemSource::new_with_persistence_and_budgets(
            f.root.path(),
            persistence.clone(),
            64 * 1024 * 1024,
            1,
        )
        .await
        .unwrap(),
    );
    let restarted_store =
        VaultStore::new_with_persistence(20, persistence).with_filesystem(restarted_source.clone());
    restarted_store
        .set_authorization_config(std::collections::BTreeMap::from([(
            "admin".to_string(),
            AccessPolicy::admin(),
        )]))
        .await;
    let restarted_service =
        VaultBridgeService::new_with_filesystem(restarted_store, restarted_source.clone(), None);
    assert!(!restarted_service.read_available());
    assert!(matches!(
        restarted_service
            .get_note(&admin(), &NoteId::new("Own.md"))
            .await,
        Err(crate::service::ServiceError::IndexCatchingUp)
    ));
    let own_after_restart = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        restarted_source.read("Own.md"),
    )
    .await
    .expect("restart read must not wait for a body slot")
    .unwrap();
    let own_restart_oid = own_after_restart.oid.clone();
    drop(own_after_restart);
    let created_after_restart = tokio::time::timeout(
        std::time::Duration::from_secs(15),
        restarted_source.read(created.id.as_str()),
    )
    .await
    .expect("restart read must not wait for a body slot")
    .unwrap();
    let created_restart_oid = created_after_restart.oid.clone();
    drop(created_after_restart);
    let rebuild_files = vec![
        crate::headless::HeadlessIndexFile {
            path: "Own.md".into(),
            oid: own_restart_oid,
        },
        crate::headless::HeadlessIndexFile {
            path: created.id.to_string(),
            oid: created_restart_oid,
        },
    ];
    tokio::time::timeout(
        std::time::Duration::from_secs(20),
        apply_commit_delta(
            &restarted_service.store,
            &restarted_source,
            None,
            crate::headless::HeadlessIndexDelta {
                head: Some(second_commit.clone()),
                base: None,
                mode: "rebuild".into(),
                files: rebuild_files,
                changes: Vec::new(),
            },
            true,
            false,
        ),
    )
    .await
    .expect("restart projection must finish within its test budget")
    .unwrap();
    assert!(restarted_service.read_available());
    let recovered = restarted_service
        .get_note(&admin(), &NoteId::new("Own.md"))
        .await
        .unwrap();
    assert!(recovered.content.contains("After second edit."));
    drop(recovered);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_source_mismatch_does_not_block_unrelated_note_body_read() {
    let f = Fixture::new().await;
    std::fs::write(f.root.path().join("Alpha.md"), "# Alpha\n\nOld body.\n").unwrap();
    std::fs::write(f.root.path().join("Beta.md"), "# Beta\n\nSafe body.\n").unwrap();
    f.project().await;
    std::fs::write(
        f.root.path().join("Alpha.md"),
        "# Alpha\n\nChanged outside bridge.\n",
    )
    .unwrap();

    assert!(matches!(
        f.service
            .get_note(&reader(), &NoteId::new("Alpha.md"))
            .await,
        Err(crate::service::ServiceError::IndexCatchingUp)
    ));
    let beta = f
        .service
        .get_note(&reader(), &NoteId::new("Beta.md"))
        .await
        .unwrap();
    assert!(beta.content.contains("Safe body"));
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_projection_reads_queries_acl_edits_and_faults() {
    let f = Fixture::new().await;
    let raw = "---\ntags: [project]\nstatus: active\n---\n# Heading alpha\n\nUniquequartz alpha body links [[Beta.md]] and [[Private.md]].\n";
    std::fs::write(f.root.path().join("Alpha.md"), raw).unwrap();
    std::fs::write(
        f.root.path().join("Beta.md"),
        "# Beta\n\nUniquequartz beta body [[Alpha.md]].\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Private.md"),
        "---\ntags: [private]\n---\n# Private\n\nUniquequartz hidden.\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Table.base"),
        "views:\n  - type: table\n",
    )
    .unwrap();
    f.project().await;
    f.assert_no_resident_text().await;
    assert_eq!(f.service.store.status().await.index.total_notes, 3);
    let auth = admin();
    let read = reader();
    let id = NoteId::new("Alpha.md");
    let file = f.service.get_vault_file(&auth, &id).await.unwrap();
    assert_eq!(file.content, raw);
    assert_eq!(
        file.content_sha256,
        hex::encode(Sha256::digest(raw.as_bytes()))
    );
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    assert!(
        serde_json::to_value(&file)
            .unwrap()
            .get("_body_lease")
            .is_none()
    );
    drop(file);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    let note = f.service.get_note(&read, &id).await.unwrap();
    assert!(note.content.contains("Uniquequartz alpha body"));
    assert!(!note.content.contains("tags: [project]"));
    assert_eq!(note.heading_title.as_deref(), Some("Heading alpha"));
    assert_eq!(note.links, vec![NoteId::new("Beta.md")]);
    drop(note);
    assert!(f.service.get_note_by_title(&read, "Alpha").await.is_ok());
    let hits = f
        .service
        .search(&read, "Uniquequartz", SearchMode::Fulltext, 10)
        .await
        .unwrap();
    assert_eq!(hits.results.len(), 2);
    assert!(
        hits.results
            .iter()
            .all(|hit| hit.snippet.contains("Uniquequartz"))
    );
    drop(hits);
    let private_count:i64=sqlx::query_scalar("SELECT count(*) FROM notes WHERE id='Private.md' AND search_vector @@ plainto_tsquery('simple','Uniquequartz')")
        .fetch_one(&f.service.store.db().pool).await.unwrap();
    assert_eq!(private_count, 1);
    let query = f
        .service
        .query_notes(
            &read,
            QueryNotesRequest {
                tags_all: vec!["project".to_string()],
                has_frontmatter: vec!["status".to_string()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(query.total, 1);
    assert_eq!(query.notes[0].id, id);
    let base=f.service.query_base(&read,QueryBaseRequest { base_query:"filters:\n  and:\n    - 'file.hasTag(\"project\")'\nviews:\n  - type: table\n    order: [file.name, status]\n".to_string(),..Default::default() }).await.unwrap();
    assert_eq!(base.total, 1);
    assert_eq!(base.rows[0].note_id, id);
    assert_eq!(
        f.service
            .neighbors(&read, &id, 1, NeighborDirection::Outgoing)
            .await
            .unwrap()
            .nodes
            .len(),
        1
    );
    assert_eq!(
        f.service
            .backlinks(&read, &id)
            .await
            .unwrap()
            .backlinks
            .len(),
        1
    );
    assert_eq!(
        f.service
            .shortest_path(&read, &id, &NoteId::new("Beta.md"))
            .await
            .unwrap()
            .length,
        Some(1)
    );
    assert_eq!(
        f.service
            .list_tags(&read, NoteTimeFilter::default())
            .await
            .unwrap()
            .tags
            .len(),
        1
    );
    let context = f
        .service
        .assemble_context(
            &read,
            AssembleContextRequest {
                seeds: vec![id.clone()],
                seed_query: None,
                max_depth: Some(1),
                max_tokens: Some(2048),
                include_graph_summary: None,
                format: None,
            },
        )
        .await
        .unwrap();
    assert_eq!(context.notes.len(), 2);
    assert!(context.notes.iter().any(|n| {
        n.content
            .as_ref()
            .is_some_and(|c| c.contains("Uniquequartz alpha"))
    }));
    drop(context);
    std::fs::remove_file(f.root.path().join("Private.md")).unwrap();
    assert!(matches!(
        f.service.get_note(&read, &NoteId::new("Private.md")).await,
        Err(ServiceError::NotFound)
    ));
    assert!(f.service.filesystem.as_ref().unwrap().is_index_current());
    assert!(matches!(
        f.service
            .edit_vault_file(
                &auth,
                &id,
                serde_json::from_value(
                    serde_json::json!({"content":"# changed", "expected_revision":format!("v1:sha256:{}", "0".repeat(64))})
                )
                .unwrap()
            )
            .await,
        Err(ServiceError::Write(WriteError::RevisionMismatch))
    ));
    f.service
        .store
        .log_access(
            "admin",
            "synthetic",
            &serde_json::json!({}),
            &[id.clone()],
            0,
        )
        .await;
    let audit_before: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert!(audit_before > 0);
    std::fs::write(f.root.path().join("Alpha.md"), "# Source drift\n").unwrap();
    assert!(matches!(
        f.service.get_note(&auth, &id).await,
        Err(ServiceError::IndexCatchingUp)
    ));
    f.project().await;
    std::fs::remove_file(f.root.path().join("Alpha.md")).unwrap();
    assert!(matches!(
        f.service.get_vault_file(&auth, &id).await,
        Err(ServiceError::IndexCatchingUp)
    ));
    f.project().await;
    let audit_after: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert_eq!(audit_before, audit_after);
    f.assert_no_resident_text().await;
    f.service.store.db().pool.close().await;
    assert!(matches!(
        f.service
            .query_notes(&auth, QueryNotesRequest::default())
            .await,
        Err(ServiceError::IndexCatchingUp)
    ));
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_distributed_corpus_above_64_mib_has_no_body_mirror() {
    let f = Fixture::new().await;
    let text = format!(
        "# Synthetic distributed corpus\n\n{}",
        "boundedword ".repeat(94_000)
    );
    let mut bytes = 0;
    for i in 0..64 {
        std::fs::write(f.root.path().join(format!("Synthetic-{i:03}.md")), &text).unwrap();
        bytes += text.len();
    }
    assert!(bytes > 64 * 1024 * 1024);
    drop(text);
    f.project().await;
    f.assert_no_resident_text().await;
    let result = f
        .service
        .search(&admin(), "boundedword", SearchMode::Fulltext, 3)
        .await
        .unwrap();
    assert_eq!(result.results.len(), 3);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    assert!(
        serde_json::to_value(&result)
            .unwrap()
            .get("_body_lease")
            .is_none()
    );
    drop(result);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    let file = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Synthetic-000.md"))
        .await
        .unwrap();
    assert!(file.content.len() > 1024 * 1024);
    drop(file);
    f.assert_no_resident_text().await;
    f.cleanup().await;
}

impl Fixture {
    async fn delta(
        &self,
        head: &str,
        base: Option<&str>,
        changed: bool,
    ) -> crate::headless::HeadlessIndexDelta {
        let source = self.service.filesystem.as_ref().unwrap();
        let file = source.read("Fault.md").await.unwrap();
        let oid = file.oid.clone();
        drop(file);
        crate::headless::HeadlessIndexDelta {
            head: Some(head.to_string()),
            base: base.map(str::to_string),
            mode: if base.is_some() {
                "incremental"
            } else {
                "rebuild"
            }
            .to_string(),
            files: vec![crate::headless::HeadlessIndexFile {
                path: "Fault.md".to_string(),
                oid: oid.clone(),
            }],
            changes: if changed {
                vec![crate::headless::HeadlessIndexChange {
                    path: "Fault.md".to_string(),
                    kind: "modify".to_string(),
                    oid: Some(oid),
                }]
            } else {
                Vec::new()
            },
        }
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_failed_block_batch_retains_cursor_and_revert_replays() {
    use crate::filesystem::apply_commit_delta;
    let f = Fixture::new().await;
    let source = f.service.filesystem.as_ref().unwrap();
    let old = format!("# Fault\n\n{}", "Original synthetic body. ".repeat(40));
    std::fs::write(f.root.path().join("Fault.md"), &old).unwrap();
    let first = "1".repeat(40);
    let second = "2".repeat(40);
    let reverted = "3".repeat(40);
    apply_commit_delta(
        &f.service.store,
        source,
        None,
        f.delta(&first, None, false).await,
        true,
        false,
    )
    .await
    .unwrap();
    f.service
        .store
        .log_access(
            "admin",
            "synthetic",
            &serde_json::json!({}),
            &[NoteId::new("Fault.md")],
            0,
        )
        .await;
    let audit: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    sqlx::raw_sql("CREATE FUNCTION fail_blocks() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic block write failure' USING ERRCODE='40001'; END $$; CREATE TRIGGER fail_blocks BEFORE INSERT OR UPDATE ON blocks FOR EACH ROW EXECUTE FUNCTION fail_blocks();")
        .execute(&f.service.store.db().pool).await.unwrap();
    std::fs::write(
        f.root.path().join("Fault.md"),
        format!("# Fault\n\n{}", "Changed synthetic body. ".repeat(40)),
    )
    .unwrap();
    assert!(
        apply_commit_delta(
            &f.service.store,
            source,
            Some(first.clone()),
            f.delta(&second, Some(&first), true).await,
            false,
            false
        )
        .await
        .is_err()
    );
    let state = f
        .service
        .store
        .db()
        .load_obts_projection_state()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(state.indexed_commit, Some(first.clone()));
    assert_eq!(state.status, "projecting");
    assert!(state.failure_code.is_some());
    assert!(!source.is_index_current());
    assert_eq!(source.available_body_slots(), 1);
    let complete: bool =
        sqlx::query_scalar("SELECT projection_complete FROM vault_files WHERE path='Fault.md'")
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap();
    assert!(!complete);
    sqlx::query("DROP TRIGGER fail_blocks ON blocks")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    std::fs::write(f.root.path().join("Fault.md"), &old).unwrap();
    apply_commit_delta(
        &f.service.store,
        source,
        Some(first.clone()),
        f.delta(&reverted, Some(&first), false).await,
        false,
        false,
    )
    .await
    .unwrap();
    assert_eq!(source.indexed_commit(), Some(reverted.clone()));
    assert_eq!(
        f.service
            .get_vault_file(&admin(), &NoteId::new("Fault.md"))
            .await
            .unwrap()
            .content,
        old
    );
    assert_eq!(source.available_body_slots(), 1);
    let body = source.read("Fault.md").await.unwrap();
    assert_eq!(source.available_body_slots(), 0);
    let second_source = source.clone();
    let second = tokio::spawn(async move { second_source.read("Fault.md").await });
    wait_for_body_lease_waiter(source).await;
    assert!(!second.is_finished());
    drop(body);
    let second = second.await.unwrap().unwrap();
    drop(second);
    assert_eq!(source.available_body_slots(), 1);
    let mut bad = f.delta(&"4".repeat(40), Some(&reverted), true).await;
    bad.files[0].oid = "5".repeat(40);
    bad.changes[0].oid = Some("5".repeat(40));
    assert!(
        apply_commit_delta(
            &f.service.store,
            source,
            Some(reverted.clone()),
            bad,
            true,
            false
        )
        .await
        .is_err()
    );
    assert_eq!(source.indexed_commit(), Some(reverted));
    assert_eq!(source.available_body_slots(), 1);
    assert_eq!(
        audit,
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM access_log")
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap()
    );
    f.assert_no_resident_text().await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_projection_replaces_stale_note_rows_for_non_note_paths() {
    let f = Fixture::new().await;
    let source = f.service.filesystem.as_ref().unwrap();
    let path = "Notes/Plan.canvas";
    std::fs::create_dir_all(f.root.path().join("Notes")).unwrap();
    let markdown = "---\ntags: [stale]\n---\n# Plan\n\nStale body [[Target.md]]\n";
    std::fs::write(f.root.path().join(path), markdown).unwrap();
    let file = source.read(path).await.unwrap();
    let revision = file.revision.clone();
    let created_at = file.created_at;
    let updated_at = file.updated_at;
    drop(file);

    // A path once projected as Markdown leaves note-derived rows behind.
    let projected = f
        .service
        .store
        .project_filesystem_file(RecoveredVaultFileState {
            path: path.to_string(),
            content: markdown.to_string(),
            file_type: NewNoteFileType::Md,
            couchdb_rev: revision.clone(),
            created_at,
            updated_at,
        })
        .await
        .unwrap();
    assert_eq!(projected.state(), "applied");
    let stale: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM notes WHERE id=$1)+(SELECT count(*) FROM blocks WHERE note_id=$1)+(SELECT count(*) FROM tags WHERE note_id=$1)+(SELECT count(*) FROM links WHERE source_id=$1)",
    )
    .bind(path)
    .fetch_one(&f.service.store.db().pool)
    .await
    .unwrap();
    assert!(stale > 0, "the stale Markdown projection must exist first");

    // The `.canvas` extension decides the kind: the invalid canvas content is
    // still non-note projection, and the stale note rows no longer block it.
    let projected = f
        .service
        .store
        .project_filesystem_file(RecoveredVaultFileState {
            path: path.to_string(),
            content: markdown.to_string(),
            file_type: NewNoteFileType::Canvas,
            couchdb_rev: revision.clone(),
            created_at,
            updated_at,
        })
        .await
        .unwrap();
    assert_eq!(projected.state(), "applied");
    let stale: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM notes WHERE id=$1)+(SELECT count(*) FROM blocks WHERE note_id=$1)+(SELECT count(*) FROM tags WHERE note_id=$1)+(SELECT count(*) FROM links WHERE source_id=$1)",
    )
    .bind(path)
    .fetch_one(&f.service.store.db().pool)
    .await
    .unwrap();
    assert_eq!(stale, 0);
    let complete: bool =
        sqlx::query_scalar("SELECT projection_complete FROM vault_files WHERE path=$1")
            .bind(path)
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap();
    assert!(complete);
    assert_eq!(
        f.service.store.sql_revisions().await.unwrap().get(path),
        Some(&revision)
    );

    // The reverse transition still works: a canvas-projected path projects as a
    // Markdown note with its derived rows.
    let projected = f
        .service
        .store
        .project_filesystem_file(RecoveredVaultFileState {
            path: path.to_string(),
            content: markdown.to_string(),
            file_type: NewNoteFileType::Md,
            couchdb_rev: revision.clone(),
            created_at,
            updated_at,
        })
        .await
        .unwrap();
    assert_eq!(projected.state(), "applied");
    let note_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM notes WHERE id=$1")
        .bind(path)
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert_eq!(note_rows, 1);
    let block_rows: i64 = sqlx::query_scalar("SELECT count(*) FROM blocks WHERE note_id=$1")
        .bind(path)
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert!(block_rows > 0);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_deterministic_projection_failure_quarantines_only_that_file() {
    let f = Fixture::new().await;
    let source = f.service.filesystem.as_ref().unwrap();
    std::fs::write(
        f.root.path().join("Poison.md"),
        "# Poison\n\nsynthetic deterministic body\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Healthy.md"),
        "# Healthy\n\nsynthetic healthy body\n",
    )
    .unwrap();
    sqlx::raw_sql("CREATE FUNCTION fail_poison() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='Poison.md' THEN RAISE EXCEPTION USING ERRCODE='22000', MESSAGE='synthetic deterministic failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_poison BEFORE INSERT OR UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION fail_poison();")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();

    synchronize_snapshot(&f.service.store, source)
        .await
        .unwrap();
    assert!(source.is_index_current());
    let status = f.service.status().await;
    assert_eq!(status.status, "ok");
    assert_eq!(status.dependencies.headless_vault, "healthy");
    assert_eq!(status.filesystem_projection.quarantined.len(), 1);
    assert_eq!(
        status.filesystem_projection.quarantined[0].path.as_deref(),
        Some("Poison.md")
    );
    assert_eq!(
        status.filesystem_projection.quarantined[0].failure_code,
        "projection_rejected"
    );
    let revisions = f.service.store.sql_revisions().await.unwrap();
    assert_eq!(
        revisions.get("Poison.md").map(String::as_str),
        None,
        "the poisoned file has no complete projection"
    );
    assert!(
        revisions
            .get("Healthy.md")
            .is_some_and(|revision| !revision.is_empty()),
        "the healthy file projects independently"
    );
    let leftover: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM notes WHERE id='Poison.md')+(SELECT count(*) FROM blocks WHERE note_id='Poison.md')+(SELECT count(*) FROM tags WHERE note_id='Poison.md')+(SELECT count(*) FROM links WHERE source_id='Poison.md')+(SELECT count(*) FROM vault_files WHERE path='Poison.md')",
    )
    .fetch_one(&f.service.store.db().pool)
    .await
    .unwrap();
    assert_eq!(leftover, 0, "quarantine removes partial derived rows");

    // Removing the fault alone must not retry the same revision; a new healthy
    // file still projects while the quarantined file is skipped.
    sqlx::query("DROP TRIGGER fail_poison ON notes")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    std::fs::write(
        f.root.path().join("Healthy2.md"),
        "# Healthy 2\n\nsynthetic second body\n",
    )
    .unwrap();
    synchronize_snapshot(&f.service.store, source)
        .await
        .unwrap();
    let revisions = f.service.store.sql_revisions().await.unwrap();
    assert!(
        revisions
            .get("Healthy2.md")
            .is_some_and(|revision| !revision.is_empty())
    );
    assert_eq!(revisions.get("Poison.md").map(String::as_str), None);
    assert_eq!(
        f.service
            .status()
            .await
            .filesystem_projection
            .quarantined
            .len(),
        1
    );

    // Changing the file's revision retries it and clears the quarantine.
    std::fs::write(
        f.root.path().join("Poison.md"),
        "# Poison\n\nsynthetic fixed body\n",
    )
    .unwrap();
    synchronize_snapshot(&f.service.store, source)
        .await
        .unwrap();
    assert!(source.is_index_current());
    let status = f.service.status().await;
    assert_eq!(status.status, "ok");
    assert!(status.filesystem_projection.quarantined.is_empty());
    let revisions = f.service.store.sql_revisions().await.unwrap();
    assert!(
        revisions
            .get("Poison.md")
            .is_some_and(|revision| !revision.is_empty())
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_statement_timeout_retries_the_projection_instead_of_quarantining() {
    let f = Fixture::new().await;
    let source = f.service.filesystem.as_ref().unwrap();
    std::fs::write(
        f.root.path().join("Slow.md"),
        "# Slow\n\nsynthetic slow body\n",
    )
    .unwrap();
    // SQLSTATE 57014 is what a statement timeout raises: transient, so the file
    // keeps its retry and is never quarantined.
    sqlx::raw_sql("CREATE FUNCTION fail_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='Slow.md' THEN RAISE EXCEPTION USING ERRCODE='57014', MESSAGE='synthetic statement timeout'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_slow BEFORE INSERT OR UPDATE ON notes FOR EACH ROW EXECUTE FUNCTION fail_slow();")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();

    assert!(
        synchronize_snapshot(&f.service.store, source)
            .await
            .is_err()
    );
    assert!(!source.is_index_current());
    assert!(
        f.service
            .status()
            .await
            .filesystem_projection
            .quarantined
            .is_empty()
    );

    // Once the database recovers, the same revision projects without any change.
    sqlx::query("DROP TRIGGER fail_slow ON notes")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    synchronize_snapshot(&f.service.store, source)
        .await
        .unwrap();
    assert!(source.is_index_current());
    assert!(
        f.service
            .store
            .sql_revisions()
            .await
            .unwrap()
            .get("Slow.md")
            .is_some_and(|revision| !revision.is_empty())
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_markdown_export_pages_all_policy_visible_files_and_weak_etags() {
    let f = Fixture::new().await;
    for i in 0..520 {
        std::fs::write(
            f.root.path().join(format!("Export-{i:03}.md")),
            format!("---\ntags: [exported]\n---\n# Export {i}\n"),
        )
        .unwrap();
    }
    f.project().await;
    let auth = admin();
    let export = f
        .service
        .export_markdown(&auth, &[])
        .await
        .expect("SQL-backed Markdown export");
    let export_etag = match export {
        MarkdownExportResponse::Archive(archive) => {
            assert_eq!(archive.metadata.exported_markdown_files, 520);
            assert_eq!(archive.metadata.unavailable_markdown_files, 0);
            archive.metadata.etag.clone()
        }
        MarkdownExportResponse::NotModified(_) => panic!("unconditional export returned 304"),
    };
    assert!(matches!(
        f.service
            .export_markdown(&auth, &[format!("W/{export_etag}")])
            .await
            .expect("conditional SQL-backed Markdown export"),
        MarkdownExportResponse::NotModified(_)
    ));
    f.assert_no_resident_text().await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_paged_totals_semantic_blocks_and_successful_cas_writes() {
    let f = Fixture::new().await;
    for i in 0..520 {
        std::fs::write(
            f.root.path().join(format!("Page-{i:03}.md")),
            format!(
                "---\ntags: [paged]\nrank: {i}\n---\n# Paged heading\n\n{}",
                "pagedlexical synthetic searchable sentence. ".repeat(8)
            ),
        )
        .unwrap();
    }
    f.project().await;
    let auth = admin();
    let query = f
        .service
        .query_notes(
            &auth,
            QueryNotesRequest {
                text_query: Some("pagedlexical".to_string()),
                search_mode: Some(SearchMode::Fulltext),
                sort_by: Some(NoteSortField::Title),
                sort_order: Some(SortOrder::Desc),
                limit: Some(2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(query.total, 520);
    assert_eq!(query.notes.len(), 2);
    assert_eq!(query.notes[0].id, NoteId::new("Page-519.md"));
    drop(query);
    let base=f.service.query_base(&auth,QueryBaseRequest { base_query:"views:\n  - type: table\n    order: [file.name, rank]\n    sort:\n      - property: rank\n        direction: DESC\n".to_string(),limit:Some(2),..Default::default() }).await.unwrap();
    assert_eq!(base.total, 520);
    assert_eq!(base.returned, 2);
    f.service.store.settings.write().await.embedding_provider = "synthetic".to_string();
    let vector = pgvector::Vector::from(embed_text("semanticneedle", 64));
    sqlx::query("UPDATE blocks SET embedding=$1 WHERE note_id='Page-519.md'")
        .bind(vector.clone())
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    sqlx::query("UPDATE notes SET embedding=$1 WHERE id='Page-518.md'")
        .bind(vector)
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    let semantic = f
        .service
        .search(&auth, "semanticneedle", SearchMode::Semantic, 4)
        .await
        .unwrap();
    assert_eq!(semantic.results.len(), 2);
    assert!(
        semantic
            .results
            .iter()
            .any(|h| h.id == NoteId::new("Page-519.md")
                && h.matched_chunk_id.is_some()
                && h.matched_snippet.as_ref().is_some_and(|s| !s.is_empty()))
    );
    drop(semantic);
    let hybrid = f
        .service
        .search(&auth, "pagedlexical", SearchMode::Hybrid, 3)
        .await
        .unwrap();
    assert_eq!(hybrid.results.len(), 3);
    drop(hybrid);
    let created = f
        .service
        .create_vault_file(
            &auth,
            NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "SQL Created".to_string(),
                content: "# SQL Created\n\nCreated body.\n".to_string(),
                template_id: None,
                file_type: NewNoteFileType::Md,
                folder: None,
            },
        )
        .await
        .unwrap();
    f.project().await;
    let original = f.service.get_vault_file(&auth, &created.id).await.unwrap();
    assert!(original.content.contains("created_by: synthetic-admin"));
    assert!(original.content.contains("ai-created"));
    assert!(original.revision.starts_with("v1:sha256:"));
    let original_revision = original.revision.clone();
    drop(original);
    let missing_precondition: UpdateNoteRequest =
        serde_json::from_value(serde_json::json!({"content":"must not land"})).unwrap();
    assert!(matches!(
        f.service
            .edit_vault_file(&auth, &created.id, missing_precondition)
            .await,
        Err(ServiceError::Write(WriteError::PreconditionRequired))
    ));
    let update: UpdateNoteRequest = serde_json::from_value(serde_json::json!({
        "expected_revision": original_revision,
        "content_patch": [{"op":"append","text":"\nAppended exactly once.\n"}]
    }))
    .unwrap();
    let update_response = f
        .service
        .edit_vault_file(&auth, &created.id, update.clone())
        .await
        .unwrap();
    assert_ne!(update_response.revision, original_revision);
    f.project().await;
    let updated = f.service.get_vault_file(&auth, &created.id).await.unwrap();
    assert_eq!(updated.content.matches("Appended exactly once.").count(), 1);
    assert!(updated.content.contains("created_by: synthetic-admin"));
    drop(updated);
    let mut stale_update = update;
    stale_update.metadata = Some(serde_json::Value::String("invalid".to_string()));
    assert!(matches!(
        f.service
            .edit_vault_file(&auth, &created.id, stale_update)
            .await,
        Err(ServiceError::Write(WriteError::RevisionMismatch))
    ));
    let denied = std::collections::BTreeMap::from([(
        "admin".to_string(),
        AccessPolicy {
            read: vec![AccessRule::deny(AccessMatcher::allow_all())],
            ..Default::default()
        },
    )]);
    f.service.store.set_authorization_config(denied).await;
    std::fs::remove_file(f.root.path().join(created.id.as_str())).unwrap();
    assert!(matches!(
        f.service.get_vault_file(&auth, &created.id).await,
        Err(ServiceError::NotFound)
    ));
    assert!(f.service.filesystem.as_ref().unwrap().is_index_current());
    f.assert_no_resident_text().await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_default_budget_accepts_9mib_frontmatter_and_lexical_singletons() {
    let f = Fixture::new().await;
    let huge = "q".repeat(9 * 1024 * 1024);
    std::fs::write(
        f.root.path().join("Large.md"),
        format!("---\npayload: {huge}\nrank: 7\n---\n# Large\n\nquartz\n"),
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Lexical.md"),
        format!("# Lexical\n\n{}", "word ".repeat(1_900_000)),
    )
    .unwrap();
    drop(huge);
    f.project().await;
    let m = &f.service.store.projection_metrics;
    assert!(m.singleton_bytes.load(Ordering::Relaxed) > 9 * 1024 * 1024);
    assert!(m.singleton_operations.load(Ordering::Relaxed) >= 2);
    assert!(m.normal_bytes.load(Ordering::Relaxed) <= 8 * 1024 * 1024);
    assert!(m.normal_rows.load(Ordering::Relaxed) <= 128);
    assert_eq!(f.service.store.projection_singleton.available_permits(), 1);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    let page = f.service.store.metadata_page("").await.unwrap();
    assert!(page.iter().all(|n| n.frontmatter.to_string().len() < 100
        && n.content.is_empty()
        && n.search_text.is_empty()));
    let q = f
        .service
        .query_notes(
            &admin(),
            QueryNotesRequest {
                has_frontmatter: vec!["payload".into()],
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(q.total, 1);
    let base = f
        .service
        .query_base(
            &admin(),
            QueryBaseRequest {
                base_query: "views:\n  - type: table\n    order: [file.name, rank]\n".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(base.total, 2);
    let raw = f
        .service
        .get_vault_file(&admin(), &NoteId::new("Large.md"))
        .await
        .unwrap();
    assert!(raw.content.len() > 9 * 1024 * 1024);
    drop(raw);
    f.assert_no_resident_text().await;
    let derived: i64 = sqlx::query_scalar(
        "SELECT octet_length(lexical_plaintext)::bigint FROM notes WHERE id='Lexical.md'",
    )
    .fetch_one(&f.service.store.db().pool)
    .await
    .unwrap();
    assert!(derived > 8 * 1024 * 1024);
    eprintln!(
        "default highwaters: normal rows={}, encoded bytes={}, singleton bytes={}, operations={}",
        m.normal_rows.load(Ordering::Relaxed),
        m.normal_bytes.load(Ordering::Relaxed),
        m.singleton_bytes.load(Ordering::Relaxed),
        m.singleton_operations.load(Ordering::Relaxed)
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_tiny_batches_fanout_failure_restart_revert_and_upgrade() {
    use crate::filesystem::apply_commit_delta;
    if let Ok(database) = std::env::var("OBTS_CORE_RESTART_DATABASE") {
        assert!(database.starts_with("bounded_"));
        let root = std::env::var("OBTS_CORE_RESTART_ROOT").unwrap();
        let options = std::env::var("OBTS_SYNTHETIC_POSTGRES_URL")
            .unwrap()
            .parse::<sqlx::postgres::PgConnectOptions>()
            .unwrap()
            .database(&database);
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options)
            .await
            .unwrap();
        let persistence = Arc::new(PostgresPersistence { pool });
        let source = Arc::new(
            FilesystemSource::new_with_persistence_and_budgets(
                &root,
                persistence.clone(),
                64 * 1024 * 1024,
                1,
            )
            .await
            .unwrap(),
        );
        let store = VaultStore::new_with_persistence(20, persistence)
            .with_filesystem(source.clone())
            .with_projection_budgets(3, 256);
        let file = source.read("Fault.md").await.unwrap();
        let oid = file.oid.clone();
        drop(file);
        let base = source.indexed_commit();
        assert_eq!(base, Some("1".repeat(40)));
        let delta = crate::headless::HeadlessIndexDelta {
            head: Some("2".repeat(40)),
            base: base.clone(),
            mode: "incremental".into(),
            files: vec![crate::headless::HeadlessIndexFile {
                path: "Fault.md".into(),
                oid: oid.clone(),
            }],
            changes: vec![crate::headless::HeadlessIndexChange {
                path: "Fault.md".into(),
                kind: "modify".into(),
                oid: Some(oid),
            }],
        };
        apply_commit_delta(&store, &source, base, delta, true, false)
            .await
            .unwrap();
        assert_eq!(source.indexed_commit(), Some("2".repeat(40)));
        store.db().pool.close().await;
        return;
    }

    let f = Fixture::with_budgets(3, 256).await;
    let source = f.service.filesystem.as_ref().unwrap();
    let old = "# Fault\n\nold quartz";
    std::fs::write(f.root.path().join("Fault.md"), old).unwrap();
    let first = "1".repeat(40);
    apply_commit_delta(
        &f.service.store,
        source,
        None,
        f.delta(&first, None, false).await,
        true,
        false,
    )
    .await
    .unwrap();
    f.service
        .store
        .log_access("admin", "synthetic", &serde_json::json!({}), &[], 0)
        .await;
    let audit: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    let tags = (0..70)
        .map(|i| format!("tag{i:03}"))
        .collect::<Vec<_>>()
        .join(", ");
    let links = (0..70)
        .map(|i| format!("[[Target{i:03}.md]]"))
        .collect::<Vec<_>>()
        .join(" ");
    std::fs::write(
        f.root.path().join("Fault.md"),
        format!(
            "---\ntags: [{tags}]\n---\n# Fault\n\n{links}\n{}",
            "body paragraph. ".repeat(60)
        ),
    )
    .unwrap();
    sqlx::raw_sql("CREATE FUNCTION fail_links() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.target_id='Target035.md' THEN RAISE EXCEPTION 'synthetic link failure' USING ERRCODE='40001'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_links BEFORE INSERT ON links FOR EACH ROW EXECUTE FUNCTION fail_links();").execute(&f.service.store.db().pool).await.unwrap();
    let second = "2".repeat(40);
    assert!(
        apply_commit_delta(
            &f.service.store,
            source,
            Some(first.clone()),
            f.delta(&second, Some(&first), true).await,
            false,
            false
        )
        .await
        .is_err()
    );
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM links WHERE source_id='Fault.md'")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert!(count > 0 && count < 70);
    assert_eq!(source.indexed_commit(), Some(first.clone()));
    assert_eq!(source.available_body_slots(), 1);
    assert_eq!(f.service.store.projection_singleton.available_permits(), 1);
    assert_eq!(
        f.service.store.sql_revisions().await.unwrap()["Fault.md"],
        ""
    );
    sqlx::query("DROP TRIGGER fail_links ON links")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    let executable = std::env::current_exe().unwrap();
    let database = f.database.clone();
    let root = f.root.path().to_path_buf();
    let child=tokio::task::spawn_blocking(move || std::process::Command::new(executable)
        .args(["--exact","store::sql::tests::postgres_tiny_batches_fanout_failure_restart_revert_and_upgrade","--ignored","--nocapture"])
        .env("OBTS_CORE_RESTART_DATABASE",database).env("OBTS_CORE_RESTART_ROOT",root)
        .status().unwrap()).await.unwrap();
    assert!(child.success());
    assert_eq!(
        f.service
            .store
            .db()
            .load_obts_projection_state()
            .await
            .unwrap()
            .unwrap()
            .indexed_commit,
        Some(second.clone())
    );
    // A fresh subprocess has replayed the interrupted target without parent memory.

    let restart_source = Arc::new(
        FilesystemSource::new_with_persistence_and_budgets(
            f.root.path(),
            f.service.store.persistence.as_ref().unwrap().clone(),
            64 * 1024 * 1024,
            1,
        )
        .await
        .unwrap(),
    );
    let restart_store =
        VaultStore::new_with_persistence(20, f.service.store.persistence.as_ref().unwrap().clone())
            .with_filesystem(restart_source.clone())
            .with_projection_budgets(3, 256);
    apply_commit_delta(
        &restart_store,
        &restart_source,
        Some(second.clone()),
        f.delta(&second, Some(&second), false).await,
        true,
        false,
    )
    .await
    .unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM links WHERE source_id='Fault.md'")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert_eq!(count, 70);
    let m = &restart_store.projection_metrics;
    assert_eq!(m.normal_rows.load(Ordering::Relaxed), 3);
    assert!(m.normal_bytes.load(Ordering::Relaxed) <= 256);
    assert!(m.singleton_operations.load(Ordering::Relaxed) > 0);
    eprintln!(
        "tiny highwaters: normal rows={}, encoded bytes={}, singleton bytes={}",
        m.normal_rows.load(Ordering::Relaxed),
        m.normal_bytes.load(Ordering::Relaxed),
        m.singleton_bytes.load(Ordering::Relaxed)
    );
    sqlx::raw_sql("CREATE FUNCTION omit_tag() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tag='tag035' THEN RETURN NULL; END IF; RETURN NEW; END $$; CREATE TRIGGER omit_tag BEFORE INSERT ON tags FOR EACH ROW EXECUTE FUNCTION omit_tag();").execute(&f.service.store.db().pool).await.unwrap();
    assert_eq!(
        apply_commit_delta(
            &restart_store,
            &restart_source,
            Some(second.clone()),
            f.delta(&second, Some(&second), false).await,
            true,
            false,
        )
        .await
        .unwrap(),
        0
    );
    assert_eq!(restart_source.indexed_commit(), Some(second.clone()));
    assert_eq!(
        restart_store
            .sql_revisions()
            .await
            .unwrap()
            .get("Fault.md")
            .map(String::as_str),
        None
    );
    let quarantined = restart_store
        .status()
        .await
        .filesystem_projection
        .quarantined;
    assert_eq!(quarantined.len(), 1);
    assert_eq!(quarantined[0].path.as_deref(), Some("Fault.md"));
    assert_eq!(quarantined[0].failure_code, "projection_manifest_mismatch");
    sqlx::query("DROP TRIGGER omit_tag ON tags")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    std::fs::write(f.root.path().join("Fault.md"), old).unwrap();
    let third = "3".repeat(40);
    apply_commit_delta(
        &restart_store,
        &restart_source,
        Some(second.clone()),
        f.delta(&third, Some(&second), true).await,
        true,
        false,
    )
    .await
    .unwrap();
    assert!(
        restart_store
            .status()
            .await
            .filesystem_projection
            .quarantined
            .is_empty()
    );
    let count: i64 =
        sqlx::query_scalar("SELECT (SELECT count(*) FROM links)+(SELECT count(*) FROM tags)")
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap();
    assert_eq!(count, 0);
    // Recreate the pre-0020 schema with a complete same-commit projection, then run the real migration.
    sqlx::raw_sql("ALTER TABLE notes DROP COLUMN lexical_title,DROP COLUMN lexical_plaintext,DROP COLUMN policy_owner,DROP COLUMN policy_title_ascii,DROP COLUMN projection_hub,DROP COLUMN body_bytes; ALTER TABLE tags DROP COLUMN policy_tag; ALTER TABLE vault_files ALTER COLUMN projected_row_count TYPE INT; UPDATE vault_files SET projection_complete=TRUE,projected_row_count=0; DELETE FROM _sqlx_migrations WHERE version=20;")
        .execute(&f.service.store.db().pool).await.unwrap();
    f.service.store.db().migrate().await.unwrap();
    assert_eq!(restart_store.sql_revisions().await.unwrap()["Fault.md"], "");
    let state = f
        .service
        .store
        .db()
        .load_obts_projection_state()
        .await
        .unwrap()
        .unwrap();
    assert_eq!(state.indexed_commit, Some(third.clone()));
    apply_commit_delta(
        &restart_store,
        &restart_source,
        Some(third.clone()),
        f.delta(&third, Some(&third), false).await,
        true,
        false,
    )
    .await
    .unwrap();
    assert!(!restart_store.sql_revisions().await.unwrap()["Fault.md"].is_empty());
    assert_eq!(
        audit,
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM access_log")
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap()
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_lexical_order_recent_and_acl_base_differential() {
    let f = Fixture::new().await;
    let legacy = VaultStore::new(20);
    legacy
        .set_authorization_config(f.service.store.authorization_config().await)
        .await;
    let docs = [
        ("Array.md", "---\n[status]\n---\n# Array\n\nbody"),
        (
            "quartz.md",
            "# quartz\n\nUniquequartz quartz QUARTZ [[Private.md]] [[Z.md]] [[A.md]]",
        ),
        ("Z.md", "# Z\n\nuniquequartz İΣΣ ß"),
        ("A.md", "# A\n\nuniquequartz İΣΣ ß"),
        ("alpha.md", "# alpha\n\nquartzquartz"),
        (
            "Private.md",
            "---\ntags: [private]\n---\n# Private\n\nquartz",
        ),
    ];
    for (path, raw) in docs {
        std::fs::write(f.root.path().join(path), raw).unwrap();
    }
    f.project().await;
    for (path, _) in docs {
        let file = f
            .service
            .filesystem
            .as_ref()
            .unwrap()
            .read(path)
            .await
            .unwrap();
        let persisted = f
            .service
            .store
            .sql_metadata(&NoteId::new(path))
            .await
            .unwrap()
            .unwrap();
        legacy
            .project_filesystem_file(RecoveredVaultFileState {
                path: file.path,
                content: file.content,
                file_type: NewNoteFileType::Md,
                couchdb_rev: file.revision,
                created_at: persisted.created_at,
                updated_at: persisted.updated_at,
            })
            .await
            .unwrap();
    }
    for query in ["quartz", "İΣΣ", "ß"] {
        for field in [
            NoteSortField::Relevance,
            NoteSortField::Title,
            NoteSortField::UpdatedAt,
        ] {
            for order in [SortOrder::Asc, SortOrder::Desc] {
                let request = QueryNotesRequest {
                    text_query: Some(query.into()),
                    search_mode: Some(SearchMode::Fulltext),
                    sort_by: Some(field),
                    sort_order: Some(order),
                    ..Default::default()
                };
                let actual = f
                    .service
                    .query_notes(&reader(), request.clone())
                    .await
                    .unwrap();
                let expected = legacy.query_notes_for_policy(&reader(), request).await;
                assert_eq!(
                    actual
                        .notes
                        .iter()
                        .map(|n| (&n.id, n.search_score))
                        .collect::<Vec<_>>(),
                    expected
                        .notes
                        .iter()
                        .map(|n| (&n.id, n.search_score))
                        .collect::<Vec<_>>(),
                    "{query} {field:?} {order:?}"
                );
            }
        }
    }
    let request = QueryNotesRequest {
        sort_by: Some(NoteSortField::Title),
        ..Default::default()
    };
    assert_eq!(
        f.service
            .query_notes(&reader(), request.clone())
            .await
            .unwrap()
            .notes
            .iter()
            .map(|n| &n.id)
            .collect::<Vec<_>>(),
        legacy
            .query_notes_for_policy(&reader(), request)
            .await
            .notes
            .iter()
            .map(|n| &n.id)
            .collect::<Vec<_>>()
    );
    let timestamp = f
        .service
        .store
        .sql_metadata(&NoteId::new("A.md"))
        .await
        .unwrap()
        .unwrap()
        .updated_at;
    let actual = f
        .service
        .recent_notes(&reader(), Some(timestamp), None, 100)
        .await
        .unwrap();
    let expected = legacy
        .recent_notes_for_policy(&reader(), Some(timestamp), None, 100)
        .await
        .unwrap();
    assert_eq!(
        actual.notes.iter().map(|n| &n.id).collect::<Vec<_>>(),
        expected.notes.iter().map(|n| &n.id).collect::<Vec<_>>()
    );
    assert_eq!(
        f.service
            .get_note(&reader(), &NoteId::new("quartz.md"))
            .await
            .unwrap()
            .links,
        vec![NoteId::new("Z.md"), NoteId::new("A.md")]
    );
    let base=QueryBaseRequest { base_query:"filters:\n  and:\n    - 'file.hasLink(\"Private\")'\nviews:\n  - type: table\n    order: [file.name, file.links]\n".into(),..Default::default() };
    assert_eq!(
        f.service.query_base(&reader(), base).await.unwrap().total,
        0
    );
    let base = QueryBaseRequest {
        base_query: "views:\n  - type: table\n    order: [file.name, file.links]\n".into(),
        ..Default::default()
    };
    assert!(
        !serde_json::to_string(&f.service.query_base(&reader(), base).await.unwrap())
            .unwrap()
            .contains("Private.md")
    );
    assert_eq!(
        f.service
            .query_notes(
                &reader(),
                QueryNotesRequest {
                    has_frontmatter: vec!["status".into()],
                    ..Default::default()
                }
            )
            .await
            .unwrap()
            .total,
        0
    );
    std::fs::remove_file(f.root.path().join("quartz.md")).unwrap();
    assert!(
        f.service
            .query_notes(
                &reader(),
                QueryNotesRequest {
                    text_query: Some("quartz".into()),
                    search_mode: Some(SearchMode::Fulltext),
                    sort_by: Some(NoteSortField::Title),
                    ..Default::default()
                }
            )
            .await
            .is_err()
    );
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_complete_graph_counts_late_context_hub_and_single_slot_response() {
    let f = Fixture::new().await;
    let links = (0..505)
        .map(|i| format!("[[Node{i:03}.md]]"))
        .collect::<Vec<_>>()
        .join(" ");
    std::fs::write(
        f.root.path().join("Center.md"),
        format!("# Center\n\n{links}"),
    )
    .unwrap();
    for i in 0..505 {
        std::fs::write(
            f.root.path().join(format!("Node{i:03}.md")),
            format!("# Node{i:03}\n\n[[Center.md]] useful body."),
        )
        .unwrap();
    }
    std::fs::write(
        f.root.path().join("Hub.md"),
        "---\ntype: moc\n---\n# Hub\n\n[[Z.md]] [[A.md]]",
    )
    .unwrap();
    for name in ["Z", "A"] {
        std::fs::write(
            f.root.path().join(format!("{name}.md")),
            format!("# {name}\n\nbody"),
        )
        .unwrap();
    }
    f.project().await;
    f.service.store.settings.write().await.hub_note_threshold = 1000;
    f.service.store.settings.write().await.hub_note_fanout = 1;
    let center = NoteId::new("Center.md");
    let note = f.service.get_note(&admin(), &center).await.unwrap();
    assert_eq!(note.links.len(), 505);
    assert_eq!(note.backlinks.len(), 505);
    drop(note);
    let query = f
        .service
        .query_notes(
            &admin(),
            QueryNotesRequest {
                title_exact: Some("Center".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(query.notes[0].link_count, 505);
    assert_eq!(query.notes[0].backlink_count, 505);
    assert_eq!(
        f.service
            .backlinks(&admin(), &center)
            .await
            .unwrap()
            .backlinks
            .len(),
        505
    );
    let graph = f
        .service
        .neighbors(&admin(), &center, 1, NeighborDirection::Both)
        .await
        .unwrap();
    assert_eq!(graph.nodes.len(), 505);
    assert_eq!(graph.edges.len(), 1010);
    let req = |seeds, max_tokens| AssembleContextRequest {
        seeds,
        seed_query: None,
        max_depth: Some(1),
        max_tokens: Some(max_tokens),
        include_graph_summary: None,
        format: None,
    };
    let context = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        f.service
            .assemble_context(&admin(), req(vec![NoteId::new("Hub.md")], 1000)),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(context.notes.iter().any(|n| n.id == NoteId::new("Z.md")));
    assert!(!context.notes.iter().any(|n| n.id == NoteId::new("A.md")));
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    assert!(
        serde_json::to_value(&context)
            .unwrap()
            .get("_body_lease")
            .is_none()
    );
    drop(context);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    f.service.store.settings.write().await.embedding_provider = "synthetic".into();
    let emb = embed_text("late candidate", 64);
    let negative = pgvector::Vector::from(emb.iter().map(|v| -*v).collect::<Vec<_>>());
    sqlx::query("UPDATE notes SET embedding=$1 WHERE id LIKE 'Node%' AND id<>'Node504.md'")
        .bind(negative)
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    sqlx::query("UPDATE notes SET embedding=$1 WHERE id>='Node000.md' AND id<='Node007.md'")
        .bind(pgvector::Vector::from(emb.clone()))
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    let mut late = emb.clone();
    let index = emb.iter().position(|v| v.abs() > 0.01).unwrap();
    let next = (index + 1) % emb.len();
    late[index] = -emb[next];
    late[next] = emb[index];
    for i in 0..late.len() {
        late[i] = 0.8 * emb[i] + 0.2 * late[i];
    }
    sqlx::query("UPDATE notes SET embedding=$1 WHERE id='Node504.md'")
        .bind(pgvector::Vector::from(late))
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    let semantic = f
        .service
        .search(&admin(), "late candidate", SearchMode::Semantic, 500)
        .await
        .unwrap();
    assert!(semantic.results.iter().any(|hit| hit.score < 0.0));
    drop(semantic);
    let mut request = req(vec![center], 115);
    request.seed_query = Some("late candidate".into());
    let context = f.service.assemble_context(&admin(), request).await.unwrap();
    assert!(
        context
            .notes
            .iter()
            .any(|n| n.id == NoteId::new("Node504.md"))
    );
    assert!(
        context
            .notes
            .iter()
            .filter(|n| matches!(n.role, crate::context::ContextRole::Seed))
            .all(|n| n.id != NoteId::new("Node504.md"))
    );
    drop(context);
    let context = f
        .service
        .assemble_context(
            &admin(),
            req(vec![NoteId::new("Z.md"), NoteId::new("A.md")], 1000),
        )
        .await
        .unwrap();
    assert_eq!(
        context.notes.iter().filter(|n| n.content.is_some()).count(),
        2
    );
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    let service = f.service.clone();
    let second = tokio::spawn(async move {
        service
            .assemble_context(&admin(), req(vec![NoteId::new("A.md")], 1000))
            .await
    });
    wait_for_body_lease_waiter(f.service.filesystem.as_ref().unwrap()).await;
    assert!(!second.is_finished());
    drop(context);
    let second = second.await.unwrap().unwrap();
    assert!(second.notes.iter().any(|n| n.id == NoteId::new("A.md")));
    drop(second);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .input_highwater
            .load(Ordering::SeqCst),
        1
    );
    std::fs::remove_file(f.root.path().join("Z.md")).unwrap();
    assert!(
        f.service
            .assemble_context(
                &admin(),
                req(vec![NoteId::new("A.md"), NoteId::new("Z.md")], 1000)
            )
            .await
            .is_err()
    );
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_cancel_singleton_drains_owned_body_before_replay() {
    let f = Fixture::with_budgets(2, 256).await;
    std::fs::write(
        f.root.path().join("Cancel.md"),
        format!(
            "---\npayload: {}\n---\n# Cancel\n\nbody",
            "synthetic ".repeat(200)
        ),
    )
    .unwrap();
    sqlx::raw_sql("CREATE FUNCTION slow_note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$; CREATE TRIGGER slow_note BEFORE INSERT ON notes FOR EACH ROW EXECUTE FUNCTION slow_note();").execute(&f.service.store.db().pool).await.unwrap();
    let store = f.service.store.clone();
    let source = f.service.filesystem.as_ref().unwrap().clone();
    let task = tokio::spawn(async move { synchronize_snapshot(&store, &source).await });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while f.service.store.projection_singleton.available_permits() != 0 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    task.abort();
    let _ = task.await;
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    assert_eq!(f.service.store.projection_singleton.available_permits(), 0);
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while f
            .service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots()
            != 1
        {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(f.service.store.projection_singleton.available_permits(), 1);
    assert!(!f.service.filesystem.as_ref().unwrap().is_index_current());
    sqlx::query("DROP TRIGGER slow_note ON notes")
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    f.project().await;
    assert!(f.service.filesystem.as_ref().unwrap().is_index_current());
    *f.service.store.forced_projection_failure.write().await =
        Some(PersistenceFailureKind::DatabaseUnavailable);
    let cancel_id = NoteId::new("Cancel.md");
    let expected_revision = f
        .service
        .get_vault_file(&admin(), &cancel_id)
        .await
        .unwrap()
        .revision;
    let edited = f
        .service
        .edit_vault_file(
            &admin(),
            &cancel_id,
            serde_json::from_value(serde_json::json!({
                "content":"# durable local edit",
                "expected_revision": expected_revision,
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(edited.local_projection, "pending");
    assert_eq!(edited.status, "accepted");
    assert!(
        std::fs::read_to_string(f.root.path().join("Cancel.md"))
            .unwrap()
            .contains("durable local edit")
    );
    assert!(!f.service.filesystem.as_ref().unwrap().is_index_current());
    *f.service.store.forced_projection_failure.write().await = None;
    f.project().await;
    std::fs::remove_file(f.root.path().join("Cancel.md")).unwrap();
    f.project().await;
    assert!(f.service.store.sql_revisions().await.unwrap().is_empty());
    f.cleanup().await;
}

impl Fixture {
    async fn legacy_for_paths(&self, paths: &[&str]) -> VaultStore {
        let legacy = VaultStore::new(20);
        legacy
            .set_authorization_config(self.service.store.authorization_config().await)
            .await;
        for path in paths {
            let file = self
                .service
                .filesystem
                .as_ref()
                .unwrap()
                .read(path)
                .await
                .unwrap();
            legacy
                .project_filesystem_file(RecoveredVaultFileState {
                    path: file.path,
                    content: file.content,
                    file_type: NewNoteFileType::Md,
                    couchdb_rev: file.revision,
                    created_at: file.created_at,
                    updated_at: file.updated_at,
                })
                .await
                .unwrap();
        }
        legacy
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_review_cancel_before_invalidation_blocks_noop_revert_publication() {
    use crate::filesystem::apply_commit_delta;
    let f = Fixture::new().await;
    let source = f.service.filesystem.as_ref().unwrap();
    let old = "---\ntags: [original]\n---\n# Fault\n\nOriginal body [[Old.md]]";
    std::fs::write(f.root.path().join("Fault.md"), old).unwrap();
    let first = "1".repeat(40);
    let initial = f.delta(&first, None, false).await;
    let old_oid = initial.files[0].oid.clone();
    apply_commit_delta(&f.service.store, source, None, initial, true, false)
        .await
        .unwrap();
    f.service
        .store
        .log_access("admin", "synthetic", &serde_json::json!({}), &[], 0)
        .await;
    let audit: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    assert!(audit > 0);
    let old_revision = f.service.store.sql_revisions().await.unwrap()["Fault.md"].clone();
    let mut lock = f.service.store.db().pool.begin().await.unwrap();
    let blocker: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    sqlx::query("SELECT path FROM vault_files WHERE path='Fault.md' FOR UPDATE")
        .fetch_one(&mut *lock)
        .await
        .unwrap();
    std::fs::write(
        f.root.path().join("Fault.md"),
        "---\ntags: [abandoned]\n---\n# Changed\n\nAbandoned body [[Wrong.md]]",
    )
    .unwrap();
    let second = "2".repeat(40);
    let delta = f.delta(&second, Some(&first), true).await;
    let task_store = f.service.store.clone();
    let task_source = source.clone();
    let base = first.clone();
    let abandoned = tokio::spawn(async move {
        apply_commit_delta(&task_store, &task_source, Some(base), delta, false, false).await
    });
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let waiting: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=$1 AND $2=ANY(pg_blocking_pids(pid)))")
                .bind(&f.database).bind(blocker).fetch_one(&f.service.store.db().pool).await.unwrap();
            if waiting { break; }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }).await.unwrap();
    abandoned.abort();
    assert!(abandoned.await.unwrap_err().is_cancelled());
    assert_eq!(source.available_body_slots(), 0);
    std::fs::write(f.root.path().join("Fault.md"), old).unwrap();
    let third = "3".repeat(40);
    let revert = crate::headless::HeadlessIndexDelta {
        head: Some(third.clone()),
        base: Some(first.clone()),
        mode: "incremental".into(),
        files: vec![crate::headless::HeadlessIndexFile {
            path: "Fault.md".into(),
            oid: old_oid,
        }],
        changes: Vec::new(),
    };
    let task_store = f.service.store.clone();
    let task_source = source.clone();
    let base = first.clone();
    let replay = tokio::spawn(async move {
        apply_commit_delta(&task_store, &task_source, Some(base), revert, false, false).await
    });
    assert_eq!(f.service.store.projection_drain_waiters(), 0);
    let parked = tokio::time::timeout(HANG_GUARD, async {
        loop {
            if replay.is_finished() {
                return false;
            }
            if f.service.store.projection_drain_waiters() > 0 {
                return true;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the replay should reach the drain gate or publish");
    let early_finished = replay.is_finished();
    let early_ready = source.is_index_current();
    let early_cursor = f
        .service
        .store
        .db()
        .load_obts_projection_state()
        .await
        .unwrap()
        .unwrap()
        .indexed_commit;
    if !parked || early_finished || early_ready || early_cursor != Some(first.clone()) {
        lock.rollback().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), replay)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while source.available_body_slots() != 1 {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        f.cleanup().await;
        panic!(
            "replay published before abandoned work drained: parked={parked}, finished={early_finished}, ready={early_ready}, cursor={early_cursor:?}"
        );
    }
    assert!(!replay.is_finished());
    assert!(!source.is_index_current());
    assert_eq!(early_cursor, Some(first.clone()));
    lock.rollback().await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(10), replay)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while source.available_body_slots() != 1 {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    let final_note = f
        .service
        .store
        .sql_metadata(&NoteId::new("Fault.md"))
        .await
        .unwrap()
        .unwrap();
    let final_cursor = source.indexed_commit();
    let final_targets: Vec<String> =
        sqlx::query_scalar("SELECT target_id FROM links WHERE source_id='Fault.md'")
            .fetch_all(&f.service.store.db().pool)
            .await
            .unwrap();
    let audit_after: i64 = sqlx::query_scalar("SELECT count(*) FROM access_log")
        .fetch_one(&f.service.store.db().pool)
        .await
        .unwrap();
    let final_ready = source.is_index_current();
    let final_inventory = f.service.store.sql_revisions().await.unwrap();
    f.cleanup().await;

    assert_eq!(final_cursor, Some(third));
    assert!(final_ready);
    assert_eq!(final_note.couchdb_rev, old_revision);
    assert_eq!(
        final_inventory,
        HashMap::from([("Fault.md".to_string(), old_revision)])
    );
    assert_eq!(final_note.tags, vec!["original"]);
    assert_eq!(final_targets, vec!["Old.md"]);
    assert_eq!(audit_after, audit);
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_review_context_uses_single_connection_pool() {
    let f = Fixture::with_pool_limit(128, 8 * 1024 * 1024, 1).await;
    for (path, raw) in [
        (
            "Hub.md",
            "---\ntype: moc\n---\n# Hub\n\n[[Z.md]] [[A.md]] [[Private.md]]",
        ),
        ("Z.md", "# Z\n\nVisible Z body"),
        ("A.md", "# A\n\nVisible A body"),
        (
            "Private.md",
            "---\ntags: [private]\n---\n# Private\n\nSecret body",
        ),
    ] {
        std::fs::write(f.root.path().join(path), raw).unwrap();
    }
    f.project().await;
    f.service.store.settings.write().await.hub_note_fanout = 1;
    f.service.store.settings.write().await.embedding_provider = "synthetic".into();
    sqlx::query("UPDATE notes SET embedding=$1")
        .bind(pgvector::Vector::from(embed_text("connection", 64)))
        .execute(&f.service.store.db().pool)
        .await
        .unwrap();
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        f.service.assemble_context(
            &reader(),
            AssembleContextRequest {
                seeds: vec![NoteId::new("Hub.md"), NoteId::new("A.md")],
                seed_query: Some("connection".into()),
                max_depth: Some(1),
                max_tokens: Some(1000),
                include_graph_summary: Some(true),
                format: None,
            },
        ),
    )
    .await;
    let success = match response {
        Ok(Ok(context)) => {
            context.notes.len() == 3
                && context
                    .notes
                    .iter()
                    .all(|n| n.id != NoteId::new("Private.md"))
                && context.notes.iter().filter(|n| n.content.is_some()).count() == 2
        }
        _ => false,
    };
    let slots = f
        .service
        .filesystem
        .as_ref()
        .unwrap()
        .available_body_slots();
    f.cleanup().await;
    assert!(
        success,
        "nonempty scoped context must finish with max_connections=1"
    );
    assert_eq!(slots, 1);
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_review_base_bare_builtin_names_are_properties() {
    let f = Fixture::new().await;
    for (path, value) in [("Match.md", "2026-01-01"), ("Other.md", "2025-01-01")] {
        std::fs::write(
            f.root.path().join(path),
            format!(
                "---\ndate: '{value}'\ntoday: '{value}'\nnow: '{value}'\n---\n# {path}\n\nbody"
            ),
        )
        .unwrap();
    }
    f.project().await;
    let legacy = f.legacy_for_paths(&["Match.md", "Other.md"]).await;
    let mut comparisons = Vec::new();
    for expression in [
        "date == \"2026-01-01\"",
        "today == \"2026-01-01\"",
        "now == \"2026-01-01\"",
        "date(\"2026-01-01\") == date(\"2026-01-01\")",
        "date(date) == date(\"2026-01-01\")",
        "today() <= now()",
    ] {
        let request = QueryBaseRequest {
            base_query: format!(
                "filters: '{expression}'\nviews:\n  - type: table\n    order: [file.name]\n"
            ),
            ..Default::default()
        };
        let expected = legacy
            .query_base_for_policy(&reader(), request.clone())
            .await
            .unwrap();
        let actual = f.service.query_base(&reader(), request).await.unwrap();
        comparisons.push((
            expression,
            serde_json::to_value(actual).unwrap(),
            serde_json::to_value(expected).unwrap(),
        ));
    }
    f.cleanup().await;
    for (expression, actual, expected) in comparisons {
        assert_eq!(actual, expected, "{expression}");
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL"]
async fn postgres_review_endpoint_specific_backlink_and_diamond_order() {
    let f = Fixture::new().await;
    for (path, raw) in [
        (
            "Center.md",
            "# Center\n\n[[Z.md]] then [[A.md]]".to_string(),
        ),
        (
            "A.md",
            format!("# A\n\n{} from-A [[Target.md]]", "padding ".repeat(50)),
        ),
        ("Z.md", "from-Z [[Target.md]]\n\n# Z".to_string()),
        ("Target.md", "# Target\n\nbody".to_string()),
    ] {
        std::fs::write(f.root.path().join(path), raw).unwrap();
    }
    f.project().await;
    let legacy = f
        .legacy_for_paths(&["Center.md", "A.md", "Z.md", "Target.md"])
        .await;
    let target = NoteId::new("Target.md");
    let center = NoteId::new("Center.md");
    let expected_backlinks = legacy
        .backlinks_for_policy(&admin(), &target)
        .await
        .unwrap();
    let actual_backlinks = f.service.backlinks(&admin(), &target).await.unwrap();
    let expected_graph = legacy
        .neighbors_for_policy(&admin(), &center, 2, NeighborDirection::Outgoing)
        .await
        .unwrap();
    let actual_graph = f
        .service
        .neighbors(&admin(), &center, 2, NeighborDirection::Outgoing)
        .await
        .unwrap();
    let note = f.service.get_note(&admin(), &center).await.unwrap();
    let positional_refs = note.links.clone();
    drop(note);
    let target_note = f.service.get_note(&admin(), &target).await.unwrap();
    let positional_backrefs = target_note.backlinks.clone();
    drop(target_note);
    let backward_ids = actual_backlinks
        .backlinks
        .iter()
        .map(|n| n.id.clone())
        .collect::<Vec<_>>();
    let expected_ids = expected_backlinks
        .backlinks
        .iter()
        .map(|n| n.id.clone())
        .collect::<Vec<_>>();
    let actual_parent = actual_graph
        .nodes
        .iter()
        .find(|n| n.id == target)
        .unwrap()
        .link_context
        .clone();
    let expected_parent = expected_graph
        .nodes
        .iter()
        .find(|n| n.id == target)
        .unwrap()
        .link_context
        .clone();
    f.cleanup().await;
    assert_eq!(
        positional_refs,
        vec![NoteId::new("Z.md"), NoteId::new("A.md")]
    );
    assert_eq!(
        positional_backrefs,
        vec![NoteId::new("Z.md"), NoteId::new("A.md")]
    );
    assert_eq!(
        (backward_ids, actual_parent),
        (expected_ids, expected_parent)
    );
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_worker_schema_reset_fences_already_empty_note() {
    let f = Fixture::with_pool_limit(128, 8 * 1024 * 1024, 1).await;
    std::fs::write(
        f.root.path().join("Private.md"),
        "---\ntags: [private]\n---\n# Private\n\nSynthetic body.\n",
    )
    .unwrap();
    f.project().await;
    let db = f.service.store.db();
    let before: i64 = sqlx::query_scalar("SELECT embedding_epoch FROM notes WHERE id='Private.md'")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    db.ensure_embedding_schema("replacement-same-dimension", 64, 16, 64)
        .await
        .unwrap();
    let after: i64 = sqlx::query_scalar("SELECT embedding_epoch FROM notes WHERE id='Private.md'")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_ne!(
        before, after,
        "pending rows must invalidate old provider tokens"
    );
    f.assert_no_resident_text().await;
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_worker_projection_invalidates_block_source_generation() {
    let f = Fixture::with_pool_limit(128, 8 * 1024 * 1024, 1).await;
    std::fs::write(
        f.root.path().join("Private.md"),
        "# Private\n\nSynthetic body.\n",
    )
    .unwrap();
    f.project().await;
    let db = f.service.store.db();
    let before: i64 = sqlx::query_scalar("SELECT derived_epoch FROM blocks LIMIT 1")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    std::fs::write(
        f.root.path().join("Private.md"),
        "---\ntags: [private]\n---\n# Private\n\nSynthetic body.\n",
    )
    .unwrap();
    f.project().await;
    let after: i64 = sqlx::query_scalar("SELECT derived_epoch FROM blocks LIMIT 1")
        .fetch_one(&db.pool)
        .await
        .unwrap();
    assert_ne!(
        before, after,
        "same block hash cannot hide a parent replacement"
    );
    f.cleanup().await;
}

mod embedding;
mod file_search;

use serde_json::json;

fn uid_note(uid: &str, body: &str) -> String {
    format!("---\nuid: {uid}\n---\n\n{body}\n")
}

fn uid_canvas(uid: &str, nodes: serde_json::Value, edges: serde_json::Value) -> String {
    serde_json::json!({
        "nodes": nodes,
        "edges": edges,
        "metadata": {"frontmatter": {"uid": uid}},
    })
    .to_string()
}

fn tiny_png() -> Vec<u8> {
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        8,
        8,
        image::Rgba([3, 5, 7, 255]),
    ))
    .write_to(
        &mut std::io::Cursor::new(&mut bytes),
        image::ImageFormat::Png,
    )
    .expect("encode png");
    bytes
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_uid_references_resolve_projected_files_and_report_uid_on_reads() {
    let f = Fixture::new().await;
    let note_uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTA";
    let canvas_uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTB";
    std::fs::create_dir_all(f.root.path().join("Areas/Project")).unwrap();
    std::fs::write(
        f.root.path().join("Areas/Project/Plan.md"),
        uid_note(note_uid, "# Plan\n\nBody"),
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Areas/Board.canvas"),
        uid_canvas(canvas_uid, json!([]), json!([])),
    )
    .unwrap();
    f.project().await;

    let resolved = f
        .service
        .resolve_file_reference(&admin(), note_uid)
        .await
        .unwrap();
    assert_eq!(resolved.id.as_str(), "Areas/Project/Plan.md");
    let note = f.service.get_note(&admin(), &resolved.id).await.unwrap();
    assert_eq!(note.uid.as_deref(), Some(note_uid));
    // The read owns the fixture's one body slot until its response is dropped.
    drop(note);

    let resolved = f
        .service
        .resolve_file_reference(
            &admin(),
            &format!("obsidian://obts?uid={canvas_uid}&vault={}", "board"),
        )
        .await;
    assert!(resolved.is_err(), "the bridge cannot confirm another vault");
    let resolved = f
        .service
        .resolve_file_reference(&admin(), &format!("obsidian://obts?uid={canvas_uid}"))
        .await
        .unwrap();
    assert_eq!(resolved.id.as_str(), "Areas/Board.canvas");
    let file = f
        .service
        .get_vault_file(&admin(), &resolved.id)
        .await
        .unwrap();
    assert_eq!(file.uid.as_deref(), Some(canvas_uid));
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_uid_duplicates_are_ambiguous_only_through_readable_targets() {
    let f = Fixture::new().await;
    let uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTC";
    std::fs::create_dir_all(f.root.path().join("Areas/Shared")).unwrap();
    std::fs::write(
        f.root.path().join("Areas/Shared/Plan.md"),
        uid_note(uid, "# Shared"),
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Hidden.md"),
        format!("---\nuid: {uid}\ntags:\n  - private\n---\n\n# Hidden\n"),
    )
    .unwrap();
    f.project().await;

    let resolved = f
        .service
        .resolve_file_reference(&reader(), uid)
        .await
        .unwrap();
    assert_eq!(resolved.id.as_str(), "Areas/Shared/Plan.md");
    let error = f
        .service
        .resolve_file_reference(&admin(), uid)
        .await
        .unwrap_err();
    let crate::service::ServiceError::AmbiguousReference { candidates } = &error else {
        panic!("{error}");
    };
    assert_eq!(
        candidates,
        &vec!["Areas/Shared/Plan.md".to_string(), "Hidden.md".to_string()]
    );
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_attachment_index_hides_an_image_embedded_by_an_unreadable_note() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Shared")).unwrap();
    std::fs::create_dir_all(f.root.path().join("Areas/Project")).unwrap();
    std::fs::write(f.root.path().join("Shared/Photo.png"), tiny_png()).unwrap();
    std::fs::write(
        f.root.path().join("Hidden.md"),
        "---\ntags:\n  - private\n---\n\n# Hidden\n\n![[Shared/Photo.png]]\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Areas/Project/Note.md"),
        "# Note\n\n![](../../Shared/Photo.png)\n",
    )
    .unwrap();
    f.project().await;

    let targets = sqlx::query_as::<_, (String, String)>(
        "SELECT source_id, target FROM note_attachments ORDER BY source_id",
    )
    .fetch_all(&f.service.store.db().pool)
    .await
    .unwrap();
    assert_eq!(
        targets,
        vec![
            (
                "Areas/Project/Note.md".to_string(),
                "Shared/Photo.png".to_string()
            ),
            ("Hidden.md".to_string(), "Shared/Photo.png".to_string()),
        ]
    );

    let resolved = f
        .service
        .resolve_file_reference(&reader(), "Shared/Photo.png")
        .await
        .unwrap();
    assert!(matches!(
        f.service.get_vault_asset(&reader(), &resolved).await,
        Err(ServiceError::NotFound)
    ));
    let asset = f
        .service
        .get_vault_asset(&admin(), &resolved)
        .await
        .unwrap();
    assert_eq!(asset.mime_type, "image/png");
    assert_eq!(asset.width, 8);
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_deleting_an_embedder_releases_the_images_it_denied() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Shared")).unwrap();
    std::fs::write(f.root.path().join("Shared/Photo.png"), tiny_png()).unwrap();
    std::fs::write(
        f.root.path().join("Hidden.md"),
        "---\ntags:\n  - private\n---\n\n# Hidden\n\n![[Shared/Photo.png]]\n",
    )
    .unwrap();
    f.project().await;

    let resolved = f
        .service
        .resolve_file_reference(&reader(), "Shared/Photo.png")
        .await
        .unwrap();
    assert!(
        matches!(
            f.service.get_vault_asset(&reader(), &resolved).await,
            Err(ServiceError::NotFound)
        ),
        "the unreadable embedder hides the image"
    );

    std::fs::remove_file(f.root.path().join("Hidden.md")).unwrap();
    f.project().await;
    let rows = sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM note_attachments WHERE source_id='Hidden.md'",
    )
    .fetch_one(&f.service.store.db().pool)
    .await
    .unwrap();
    assert_eq!(rows, 0, "a deleted source keeps no attachment rows");
    let asset = f
        .service
        .get_vault_asset(&reader(), &resolved)
        .await
        .expect("no live unreadable embedder remains");
    assert_eq!(asset.mime_type, "image/png");
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_include_images_returns_canvas_images_and_node_scoping() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Attachments")).unwrap();
    std::fs::create_dir_all(f.root.path().join("Areas")).unwrap();
    std::fs::write(f.root.path().join("Attachments/First.png"), tiny_png()).unwrap();
    std::fs::write(f.root.path().join("Attachments/Second.png"), tiny_png()).unwrap();
    std::fs::write(
        f.root.path().join("Areas/Board.canvas"),
        json!({
            "nodes": [
                {"id": "n1", "type": "file", "file": "Attachments/First.png", "x": 0, "y": 0, "width": 10, "height": 10},
                {"id": "n2", "type": "file", "file": "Attachments/Second.png", "x": 0, "y": 0, "width": 10, "height": 10}
            ],
            "edges": []
        })
        .to_string(),
    )
    .unwrap();
    f.project().await;

    let resolved = f
        .service
        .resolve_file_reference(&admin(), "Areas/Board.canvas")
        .await
        .unwrap();
    let read = tokio::time::timeout(
        HANG_GUARD,
        f.service.read_vault_file(
            &admin(),
            resolved,
            crate::service::VaultFileReadOptions {
                include_content: false,
                include_images: true,
            },
        ),
    )
    .await
    .expect("an include-images read must not wait for a second body slot")
    .unwrap();
    assert_eq!(read.read.images.len(), 2);
    assert_eq!(read.image_blocks.len(), 2);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0
    );
    drop(read);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );

    let resolved = f
        .service
        .resolve_file_reference(
            &admin(),
            "obsidian://obts?path=Areas%2FBoard.canvas&nodes=n2",
        )
        .await
        .unwrap();
    let read = tokio::time::timeout(
        HANG_GUARD,
        f.service.read_vault_file(
            &admin(),
            resolved,
            crate::service::VaultFileReadOptions {
                include_content: false,
                include_images: true,
            },
        ),
    )
    .await
    .expect("a node-scoped include-images read must not wait for a second body slot")
    .unwrap();
    assert_eq!(
        read.read
            .images
            .iter()
            .map(|image| image.path.as_str())
            .collect::<Vec<_>>(),
        vec!["Attachments/Second.png"]
    );
    drop(read);
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_include_images_reads_attachments_under_the_file_body_slot() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Attachments")).unwrap();
    std::fs::write(f.root.path().join("Attachments/Photo.png"), tiny_png()).unwrap();
    std::fs::write(
        f.root.path().join("Note.md"),
        "# Note\n\n![[Attachments/Photo.png]]\n",
    )
    .unwrap();
    f.project().await;
    let resolved = f
        .service
        .resolve_file_reference(&admin(), "Note.md")
        .await
        .unwrap();
    // The read holds the fixture's one body slot for its response and reuses
    // it for the attachment; acquiring a second slot would never return.
    let read = tokio::time::timeout(
        HANG_GUARD,
        f.service.read_vault_file(
            &admin(),
            resolved,
            crate::service::VaultFileReadOptions {
                include_content: false,
                include_images: true,
            },
        ),
    )
    .await
    .expect("an include-images read must not wait for a second body slot")
    .unwrap();
    assert_eq!(read.read.images.len(), 1);
    assert_eq!(read.image_blocks.len(), 1);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        0,
        "the response holds one operation lease, not an extra attachment slot"
    );
    drop(read);
    assert_eq!(
        f.service
            .filesystem
            .as_ref()
            .unwrap()
            .available_body_slots(),
        1
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_quoted_uid_resolves_like_a_read_reports_it() {
    let f = Fixture::new().await;
    let uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTD";
    std::fs::create_dir_all(f.root.path().join("Areas/Project")).unwrap();
    std::fs::write(
        f.root.path().join("Areas/Project/Quoted.md"),
        format!("---\nuid: \" {uid} \"\n---\n\n# Quoted\n"),
    )
    .unwrap();
    f.project().await;

    let file = f
        .service
        .get_note(
            &admin(),
            &crate::model::NoteId::new("Areas/Project/Quoted.md"),
        )
        .await
        .unwrap();
    assert_eq!(file.uid.as_deref(), Some(uid), "reads trim the uid");
    let resolved = f
        .service
        .resolve_file_reference(&admin(), uid)
        .await
        .expect("a uid lookup trims the same way");
    assert_eq!(resolved.id.as_str(), "Areas/Project/Quoted.md");
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_list_and_graph_reads_report_uid() {
    let f = Fixture::new().await;
    let source_uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTA";
    let target_uid = "01JF8Z3T9K4Q7X2V6MB1NC5RTB";
    std::fs::create_dir_all(f.root.path().join("Areas")).unwrap();
    std::fs::write(
        f.root.path().join("Areas/Source.md"),
        format!("---\nuid: {source_uid}\n---\n\n# Source\n\n[[Areas/Target.md]]\n"),
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Areas/Target.md"),
        format!("---\nuid: {target_uid}\n---\n\n# Target\n"),
    )
    .unwrap();
    f.project().await;

    let listed = f
        .service
        .query_notes(
            &admin(),
            QueryNotesRequest {
                sort_by: Some(NoteSortField::Title),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let uids = listed
        .notes
        .iter()
        .map(|note| (note.id.as_str().to_string(), note.uid.clone()))
        .collect::<Vec<_>>();
    assert_eq!(
        uids,
        vec![
            ("Areas/Source.md".to_string(), Some(source_uid.to_string())),
            ("Areas/Target.md".to_string(), Some(target_uid.to_string())),
        ]
    );

    let neighbors = f
        .service
        .neighbors(
            &admin(),
            &crate::model::NoteId::new("Areas/Source.md"),
            1,
            NeighborDirection::Outgoing,
        )
        .await
        .unwrap();
    assert_eq!(
        neighbors
            .nodes
            .iter()
            .map(|node| node.uid.as_deref())
            .collect::<Vec<_>>(),
        vec![Some(target_uid)]
    );

    let backlinks = f
        .service
        .backlinks(&admin(), &crate::model::NoteId::new("Areas/Target.md"))
        .await
        .unwrap();
    assert_eq!(
        backlinks
            .backlinks
            .iter()
            .map(|entry| entry.uid.as_deref())
            .collect::<Vec<_>>(),
        vec![Some(source_uid)]
    );

    let base = f
        .service
        .query_base(
            &admin(),
            crate::base_query::QueryBaseRequest {
                base_query: "views:\n  - type: table\n    order: [file.name]\n".to_string(),
                view: None,
                limit: None,
            },
        )
        .await
        .unwrap();
    let rows = base
        .rows
        .iter()
        .map(|row| (row.note_id.as_str().to_string(), row.uid.clone()))
        .collect::<Vec<_>>();
    assert_eq!(
        rows,
        vec![
            ("Areas/Source.md".to_string(), Some(source_uid.to_string())),
            ("Areas/Target.md".to_string(), Some(target_uid.to_string())),
        ]
    );
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_created_files_receive_a_uid_that_reads_return() {
    let f = Fixture::new().await;
    f.project().await;
    let created = f
        .service
        .create_vault_file(
            &admin(),
            crate::new_note::NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Uid receipt".into(),
                content: "# Uid receipt\n\nBody\n".into(),
                template_id: None,
                folder: None,
                file_type: crate::new_note::NewNoteFileType::Md,
            },
        )
        .await
        .unwrap();
    let uid = created.uid.clone().expect("markdown create returns a uid");
    assert!(crate::reference::is_uid(&uid), "{uid}");
    let file = f
        .service
        .get_vault_file(&admin(), &created.id)
        .await
        .unwrap();
    assert_eq!(file.uid.as_deref(), Some(uid.as_str()));
    // The read owns the fixture's one body slot; the canvas create below needs it.
    drop(file);
    let resolved = f
        .service
        .resolve_file_reference(&admin(), &uid)
        .await
        .unwrap();
    assert_eq!(resolved.id.as_str(), created.id.as_str());

    let canvas = f
        .service
        .create_vault_file(
            &admin(),
            crate::new_note::NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Uid canvas".into(),
                content: r#"{"nodes":[],"edges":[]}"#.into(),
                template_id: None,
                folder: None,
                file_type: crate::new_note::NewNoteFileType::Canvas,
            },
        )
        .await
        .unwrap();
    let canvas_uid = canvas.uid.clone().expect("canvas create returns a uid");
    let column =
        sqlx::query_scalar::<_, Option<String>>("SELECT uid FROM vault_files WHERE path=$1")
            .bind(canvas.id.as_str())
            .fetch_one(&f.service.store.db().pool)
            .await
            .unwrap();
    assert_eq!(column.as_deref(), Some(canvas_uid.as_str()));

    let base = f
        .service
        .create_vault_file(
            &admin(),
            crate::new_note::NewNoteRequest {
                path: None,
                content_encoding: Default::default(),
                title: "Uid base".into(),
                content: "views: []\n".into(),
                template_id: None,
                folder: None,
                file_type: crate::new_note::NewNoteFileType::Base,
            },
        )
        .await
        .unwrap();
    assert!(base.uid.is_none(), "Bases files carry no uid");
}

async fn outgoing_link_ids(f: &Fixture, id: &str) -> Vec<String> {
    let note = f
        .service
        .get_note(&admin(), &NoteId::new(id))
        .await
        .unwrap();
    note.links
        .iter()
        .map(|link| link.as_str().to_string())
        .collect()
}

async fn backlink_ids(f: &Fixture, id: &str) -> Vec<String> {
    f.service
        .backlinks(&admin(), &NoteId::new(id))
        .await
        .unwrap()
        .backlinks
        .into_iter()
        .map(|entry| entry.id.as_str().to_string())
        .collect()
}

thread_local! {
    /// Statements sqlx executed on this test thread since the last reset. Tests
    /// run their own current-thread runtime, so one test's statements never
    /// reach another test's counter.
    static STATEMENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

struct StatementCounter;

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for StatementCounter {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        if event.metadata().target() == "sqlx::query" {
            STATEMENTS.with(|count| count.set(count.get() + 1));
        }
    }
}

/// Counts the statements sqlx executes, so a test can assert what a request
/// costs. The subscriber is process-wide but the counter is per test thread.
fn count_statements() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        use tracing_subscriber::layer::SubscriberExt;
        use tracing_subscriber::util::SubscriberInitExt;
        let _ = tracing_subscriber::registry()
            .with(StatementCounter)
            .try_init();
    });
}

fn reset_statements() {
    STATEMENTS.with(|count| count.set(0));
}

fn statements() -> usize {
    STATEMENTS.with(std::cell::Cell::get)
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_basename_wikilinks_feed_graph_counts_bases_and_hubs() {
    let f = Fixture::with_default_body_budget().await;
    for folder in ["Projects", "Inbox", "Archive/Old"] {
        std::fs::create_dir_all(f.root.path().join(folder)).unwrap();
    }
    for (path, raw) in [
        (
            "Projects/Garden plan.md",
            "# Garden plan\n\nSow from [[Seed list#Spring|the seed list]].\n\nThen check [[Tool shed#^inventory]] and [[Seed list]] again.\n",
        ),
        (
            "Inbox/Seed list.md",
            "# Seed list\n\nFor [[Garden plan]].\n",
        ),
        (
            "Archive/Old/Seed list.md",
            "# Seed list\n\nAn older list.\n",
        ),
        ("Tool shed.md", "# Tool shed\n\nRakes.\n"),
        (
            "Hub.md",
            "---\ntype: moc\n---\n# Hub\n\n[[Seed list]] [[Tool shed|shed]] [[Garden plan#Goals]]\n",
        ),
    ] {
        std::fs::write(f.root.path().join(path), raw).unwrap();
    }
    f.project().await;
    let garden = NoteId::new("Projects/Garden plan.md");
    let seeds = NoteId::new("Inbox/Seed list.md");
    let shed = NoteId::new("Tool shed.md");
    let hub = NoteId::new("Hub.md");

    // A basename link resolves to the shortest path; heading, block and alias
    // suffixes name the same note.
    assert_eq!(
        outgoing_link_ids(&f, garden.as_str()).await,
        [seeds.as_str(), shed.as_str()]
    );
    let backlinks = f.service.backlinks(&admin(), &seeds).await.unwrap();
    assert_eq!(
        backlinks
            .backlinks
            .iter()
            .map(|entry| entry.id.clone())
            .collect::<Vec<_>>(),
        vec![hub.clone(), garden.clone()]
    );
    let from_garden = backlinks
        .backlinks
        .iter()
        .find(|entry| entry.id == garden)
        .unwrap();
    assert!(from_garden.context.contains("Sow from"), "{from_garden:?}");
    assert!(
        backlink_ids(&f, "Archive/Old/Seed list.md")
            .await
            .is_empty()
    );

    let graph = f
        .service
        .neighbors(&admin(), &garden, 1, NeighborDirection::Both)
        .await
        .unwrap();
    let mut nodes = graph
        .nodes
        .iter()
        .map(|node| node.id.clone())
        .collect::<Vec<_>>();
    nodes.sort();
    assert_eq!(nodes, vec![hub.clone(), seeds.clone(), shed.clone()]);
    assert_eq!(graph.edges.len(), 6, "{:?}", graph.edges);
    assert!(graph.nodes.iter().any(|node| node.id == hub && node.is_hub));
    assert!(
        graph
            .nodes
            .iter()
            .any(|node| node.id == seeds && node.link_context.contains("Sow from"))
    );

    for (title, counts) in [
        ("Garden plan", (2, 2)),
        ("Hub", (3, 0)),
        ("Tool shed", (0, 2)),
    ] {
        let listed = f
            .service
            .query_notes(
                &admin(),
                QueryNotesRequest {
                    title_exact: Some(title.into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let note = &listed.notes[0];
        assert_eq!((note.link_count, note.backlink_count), counts, "{title}");
    }

    let base = |filter: &str| QueryBaseRequest {
        base_query: format!(
            "filters:\n  and:\n    - '{filter}'\nviews:\n  - type: table\n    order: [file.name, file.links]\n"
        ),
        ..Default::default()
    };
    for (filter, expected) in [
        (
            "file.hasLink(\"Seed list\")",
            vec![hub.clone(), garden.clone()],
        ),
        (
            "file.hasLink(\"Inbox/Seed list.md\")",
            vec![hub.clone(), garden.clone()],
        ),
        (
            "file.hasLink(\"Inbox/Seed list\")",
            vec![hub.clone(), garden.clone()],
        ),
        (
            "file.hasLink(\"inbox/SEED LIST.md\")",
            vec![hub.clone(), garden.clone()],
        ),
        ("file.hasLink(\"Archive/Old/Seed list.md\")", vec![]),
        ("file.hasLink(\"Notes/Seed list\")", vec![]),
        (
            "file.hasLink(\"tool shed\")",
            vec![hub.clone(), garden.clone()],
        ),
    ] {
        let response = f.service.query_base(&admin(), base(filter)).await.unwrap();
        assert_eq!(
            response
                .rows
                .iter()
                .map(|row| row.note_id.clone())
                .collect::<Vec<_>>(),
            expected,
            "{filter}"
        );
        if let Some(row) = response.rows.iter().find(|row| row.note_id == garden) {
            assert_eq!(
                row.cells["file.links"],
                serde_json::json!([seeds.as_str(), shed.as_str()])
            );
        }
    }

    // The hub's fanout picks among its resolved links in link order.
    let context_ids = |fanout: usize| {
        let store = f.service.store.clone();
        let service = &f.service;
        let hub = hub.clone();
        async move {
            store.settings.write().await.hub_note_fanout = fanout;
            let context = service
                .assemble_context(
                    &admin(),
                    AssembleContextRequest {
                        seeds: vec![hub],
                        seed_query: None,
                        max_depth: Some(1),
                        max_tokens: Some(1000),
                        include_graph_summary: None,
                        format: None,
                    },
                )
                .await
                .unwrap();
            let mut ids = context
                .notes
                .iter()
                .map(|note| note.id.clone())
                .collect::<Vec<_>>();
            ids.sort();
            ids
        }
    };
    assert_eq!(
        context_ids(10).await,
        vec![hub.clone(), seeds.clone(), garden.clone(), shed.clone()]
    );
    assert_eq!(context_ids(1).await, vec![hub.clone(), seeds.clone()]);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_wikilinks_follow_targets_that_appear_move_and_disappear() {
    let f = Fixture::new().await;
    for folder in ["Journal", "Notes", "Ideas", "Archive"] {
        std::fs::create_dir_all(f.root.path().join(folder)).unwrap();
    }
    let root = f.root.path().to_path_buf();
    std::fs::write(
        root.join("Journal/Day.md"),
        "# Day\n\n[[Later idea]] and [[Moving target#Part]].\n",
    )
    .unwrap();
    std::fs::write(root.join("Notes/Moving target.md"), "# Moving target\n").unwrap();
    f.project().await;
    let day = "Journal/Day.md";
    assert_eq!(outgoing_link_ids(&f, day).await, ["Notes/Moving target.md"]);

    // The target is created after the linking note; the linking note is not
    // projected again, and its link becomes an edge.
    std::fs::write(root.join("Ideas/Later idea.md"), "# Later idea\n").unwrap();
    f.project().await;
    assert_eq!(
        outgoing_link_ids(&f, day).await,
        ["Ideas/Later idea.md", "Notes/Moving target.md"]
    );
    assert_eq!(backlink_ids(&f, "Ideas/Later idea.md").await, [day]);

    // Moving the target to another folder keeps the edge.
    std::fs::rename(
        root.join("Notes/Moving target.md"),
        root.join("Archive/Moving target.md"),
    )
    .unwrap();
    f.project().await;
    assert_eq!(
        outgoing_link_ids(&f, day).await,
        ["Ideas/Later idea.md", "Archive/Moving target.md"]
    );
    assert_eq!(backlink_ids(&f, "Archive/Moving target.md").await, [day]);

    // So does a rename that only changes case: links match names case-insensitively.
    std::fs::rename(
        root.join("Ideas/Later idea.md"),
        root.join("Ideas/later IDEA.md"),
    )
    .unwrap();
    f.project().await;
    assert_eq!(
        outgoing_link_ids(&f, day).await,
        ["Ideas/later IDEA.md", "Archive/Moving target.md"]
    );

    // A note at the vault path the link names wins over the one found by name.
    std::fs::write(root.join("Moving target.md"), "# Moving target\n").unwrap();
    f.project().await;
    assert_eq!(
        outgoing_link_ids(&f, day).await,
        ["Ideas/later IDEA.md", "Moving target.md"]
    );
    assert!(
        backlink_ids(&f, "Archive/Moving target.md")
            .await
            .is_empty()
    );

    // A deleted target leaves the link unresolved.
    std::fs::remove_file(root.join("Ideas/later IDEA.md")).unwrap();
    f.project().await;
    assert_eq!(outgoing_link_ids(&f, day).await, ["Moving target.md"]);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_upgrade_reprojects_links_written_as_raw_text() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Folder")).unwrap();
    std::fs::write(
        f.root.path().join("Source.md"),
        "# Source\n\n[[Target#Heading]]\n",
    )
    .unwrap();
    std::fs::write(f.root.path().join("Folder/Target.md"), "# Target\n").unwrap();
    f.project().await;
    let pool = &f.service.store.db().pool;
    // Recreate a complete pre-0025 projection: raw link text, no resolution keys.
    sqlx::raw_sql("DROP INDEX idx_links_basename_key; DROP INDEX idx_notes_basename_key; ALTER TABLE links DROP COLUMN basename_key; ALTER TABLE notes DROP COLUMN basename_key; UPDATE links SET target_id='Target#Heading'; DELETE FROM _sqlx_migrations WHERE version=25;")
        .execute(pool)
        .await
        .unwrap();
    assert!(
        f.service
            .store
            .sql_revisions()
            .await
            .unwrap()
            .values()
            .all(|revision| !revision.is_empty())
    );
    f.service.store.db().migrate().await.unwrap();
    assert!(
        f.service
            .store
            .sql_revisions()
            .await
            .unwrap()
            .values()
            .all(String::is_empty)
    );
    f.project().await;
    assert_eq!(
        outgoing_link_ids(&f, "Source.md").await,
        ["Folder/Target.md"]
    );
    let written: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT target_id, basename_key FROM links")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(
        written,
        [("Target".to_string(), Some("target".to_string()))]
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_upgrade_repurges_tags_indexed_from_raw_text() {
    let f = Fixture::new().await;
    std::fs::write(
        f.root.path().join("Issue.md"),
        "# Issue\n\nSaw #199 and #v2, #2026-plan and #perché.\n\nA <span style=\"color: #fff\">raw</span> one.\n",
    )
    .unwrap();
    f.project().await;
    let pool = &f.service.store.db().pool;
    // Recreate the pre-0026 tag set of the same body: the numeric-only and raw
    // HTML tags the old extractor accepted, and the ASCII prefix it kept of a
    // Unicode tag.
    sqlx::raw_sql("INSERT INTO tags(note_id,tag,policy_tag) VALUES('Issue.md','199','199'),('Issue.md','fff','fff'),('Issue.md','perch','perch'); UPDATE vault_files SET projected_row_count=projected_row_count+3 WHERE path='Issue.md'; DELETE FROM _sqlx_migrations WHERE version=26;")
        .execute(pool)
        .await
        .unwrap();
    assert!(
        f.service
            .store
            .sql_revisions()
            .await
            .unwrap()
            .values()
            .all(|revision| !revision.is_empty())
    );
    f.service.store.db().migrate().await.unwrap();
    assert!(
        f.service
            .store
            .sql_revisions()
            .await
            .unwrap()
            .values()
            .all(String::is_empty)
    );
    f.project().await;
    let written: Vec<(String,)> =
        sqlx::query_as("SELECT tag FROM tags WHERE note_id='Issue.md' ORDER BY tag COLLATE \"C\"")
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(
        written,
        [
            ("2026-plan".to_string(),),
            ("perché".to_string(),),
            ("v2".to_string(),)
        ]
    );
    let listed = f
        .service
        .list_tags(&admin(), NoteTimeFilter::default())
        .await
        .unwrap()
        .tags
        .into_iter()
        .map(|tag| tag.tag)
        .collect::<Vec<_>>();
    assert_eq!(listed, ["2026-plan", "perché", "v2"]);
    f.cleanup().await;
}

/// Markers only an out-of-scope note carries, so a leak is visible in any
/// serialized graph, backlink, path or Base response.
const PRIVATE_MARKERS: [&str; 5] = [
    "Private/",
    "Guest list",
    "Hidden roster",
    "Hidden shared copy",
    "Hidden journal",
];

fn assert_no_private_marker<T: serde::Serialize>(response: &T, what: &str) {
    let json = serde_json::to_string(response).unwrap();
    for marker in PRIVATE_MARKERS {
        assert!(!json.contains(marker), "{what} leaked {marker}: {json}");
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_graph_reads_omit_out_of_scope_targets_without_repointing() {
    let f = Fixture::with_default_body_budget().await;
    for folder in ["Private", "Notes"] {
        std::fs::create_dir_all(f.root.path().join(folder)).unwrap();
    }
    for (path, raw) in [
        // A visible note whose links both land outside the reader's scope: one
        // target is private, the other is named like a visible note but the
        // private note wins resolution.
        (
            "Index.md",
            "# Index\n\nRead [[Guest list]] and [[Shared name]].\n",
        ),
        (
            "Private/Guest list.md",
            "---\ntags: [private]\n---\n# Hidden roster\n\nThe owner's guest list.\n",
        ),
        (
            "Shared name.md",
            "---\ntags: [private]\n---\n# Hidden shared copy\n\nThe owner's copy.\n",
        ),
        (
            "Notes/Shared name.md",
            "# Visible shared copy\n\nThe visible copy.\n",
        ),
        (
            "Private/Journal.md",
            "---\ntags: [private]\n---\n# Hidden journal\n\nBack to [[Index]].\n",
        ),
        (
            "Notes/Visible.md",
            "# Visible neighbour\n\nBack to [[Index]].\n",
        ),
    ] {
        std::fs::write(f.root.path().join(path), raw).unwrap();
    }
    f.project().await;
    let index = NoteId::new("Index.md");
    let visible_shared = NoteId::new("Notes/Shared name.md");
    let private_guest = NoteId::new("Private/Guest list.md");
    let private_journal = NoteId::new("Private/Journal.md");

    // Resolution stays vault-wide: the all-rights policy sees the private
    // targets, and the private `Shared name` wins over the visible one, so the
    // visible note of that name gets no edge at all.
    assert_eq!(
        outgoing_link_ids(&f, index.as_str()).await,
        [
            "Private/Guest list.md".to_string(),
            "Shared name.md".to_string()
        ]
    );
    assert!(backlink_ids(&f, visible_shared.as_str()).await.is_empty());
    assert_eq!(
        backlink_ids(&f, index.as_str()).await,
        ["Notes/Visible.md", private_journal.as_str()]
    );

    // The same links read under a policy that denies the private tag: no edge,
    // no count, and no id, title or path of a private note anywhere.
    let links = f.service.get_note(&reader(), &index).await.unwrap().links;
    assert!(links.is_empty(), "{links:?}");
    let note = f
        .service
        .get_note(&reader(), &visible_shared)
        .await
        .unwrap();
    assert!(note.links.is_empty(), "{:?}", note.links);
    assert!(note.backlinks.is_empty(), "{:?}", note.backlinks);
    drop(note);
    let backlinks = f.service.backlinks(&reader(), &index).await.unwrap();
    assert_eq!(
        backlinks
            .backlinks
            .iter()
            .map(|entry| entry.id.clone())
            .collect::<Vec<_>>(),
        vec![NoteId::new("Notes/Visible.md")]
    );
    assert_no_private_marker(&backlinks, "backlinks");
    assert!(
        f.service
            .backlinks(&reader(), &visible_shared)
            .await
            .unwrap()
            .backlinks
            .is_empty()
    );
    assert!(matches!(
        f.service.backlinks(&reader(), &private_guest).await,
        Err(ServiceError::NotFound)
    ));

    // The reader's listing counts the same edges: one visible backlink for the
    // index, nothing for the note whose only links point out of scope, and the
    // links of the visible note that does link back.
    let listed = f
        .service
        .query_notes(
            &reader(),
            QueryNotesRequest {
                limit: Some(50),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let mut listed_ids = listed
        .notes
        .iter()
        .map(|note| note.id.clone())
        .collect::<Vec<_>>();
    listed_ids.sort();
    let mut expected_ids = vec![
        visible_shared.clone(),
        index.clone(),
        NoteId::new("Notes/Visible.md"),
    ];
    expected_ids.sort();
    assert_eq!(listed_ids, expected_ids);
    for (id, counts) in [
        (&index, (0, 1)),
        (&visible_shared, (0, 0)),
        (&NoteId::new("Notes/Visible.md"), (1, 0)),
    ] {
        let note = listed.notes.iter().find(|note| &note.id == id).unwrap();
        assert_eq!((note.link_count, note.backlink_count), counts, "{id}");
    }

    let graph = f
        .service
        .neighbors(&reader(), &index, 2, NeighborDirection::Both)
        .await
        .unwrap();
    assert_eq!(
        graph
            .nodes
            .iter()
            .map(|node| node.id.clone())
            .collect::<Vec<_>>(),
        vec![NoteId::new("Notes/Visible.md")]
    );
    assert_eq!(graph.edges.len(), 1, "{:?}", graph.edges);
    assert_eq!(graph.edges[0].from, NoteId::new("Notes/Visible.md"));
    assert_eq!(graph.edges[0].to, index);
    assert_no_private_marker(&graph, "neighbors");

    // The path through the visible note exists; nothing reaches a private note
    // and no path names one.
    let reachable = f
        .service
        .shortest_path(&reader(), &NoteId::new("Notes/Visible.md"), &index)
        .await
        .unwrap();
    assert_eq!(
        reachable.path,
        Some(vec![NoteId::new("Notes/Visible.md"), index.clone()])
    );
    let unreachable = f
        .service
        .shortest_path(&reader(), &index, &visible_shared)
        .await
        .unwrap();
    assert!(unreachable.path.is_none(), "{unreachable:?}");
    assert_no_private_marker(&unreachable, "path");
    // The response echoes the target the caller named; no edge reaches it.
    let denied = f
        .service
        .shortest_path(&reader(), &index, &private_guest)
        .await
        .unwrap();
    assert!(denied.path.is_none(), "{denied:?}");

    let base = |filter: Option<&str>| QueryBaseRequest {
        base_query: format!(
            "{}views:\n  - type: table\n    order: [file.name, file.links]\n",
            filter
                .map(|filter| format!("filters:\n  and:\n    - '{filter}'\n"))
                .unwrap_or_default()
        ),
        ..Default::default()
    };
    // A link whose target is out of scope neither matches nor re-points the
    // visible note of the same name.
    for filter in [
        "file.hasLink(\"Guest list\")",
        "file.hasLink(\"Shared name\")",
        "file.hasLink(\"Notes/Shared name\")",
    ] {
        let response = f
            .service
            .query_base(&reader(), base(Some(filter)))
            .await
            .unwrap();
        assert!(response.rows.is_empty(), "{filter} -> {:?}", response.rows);
        assert_eq!(response.total, 0, "{filter}");
        assert_no_private_marker(&response, filter);
    }
    let all = f.service.query_base(&reader(), base(None)).await.unwrap();
    assert_eq!(
        all.rows
            .iter()
            .map(|row| row.note_id.clone())
            .collect::<Vec<_>>(),
        vec![
            index.clone(),
            visible_shared.clone(),
            NoteId::new("Notes/Visible.md")
        ]
    );
    for row in &all.rows {
        let expected = if row.note_id == NoteId::new("Notes/Visible.md") {
            serde_json::json!([index.as_str()])
        } else {
            serde_json::json!([])
        };
        assert_eq!(row.cells["file.links"], expected, "{}", row.note_id);
    }
    assert_no_private_marker(&all, "base rows");
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_base_has_link_folds_non_ascii_names_like_resolution() {
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Notes")).unwrap();
    std::fs::write(
        f.root.path().join("Notes/CAFÉ liste.md"),
        "# Café liste\n\nGroceries.\n",
    )
    .unwrap();
    std::fs::write(
        f.root.path().join("Index.md"),
        "# Index\n\nSee [[Notes/CAFÉ liste]].\n",
    )
    .unwrap();
    f.project().await;
    let base = |filter: &str| QueryBaseRequest {
        base_query: format!(
            "filters:\n  and:\n    - '{filter}'\nviews:\n  - type: table\n    order: [file.name]\n"
        ),
        ..Default::default()
    };
    // A bare file name compares with the folding resolution uses, not ASCII
    // case folding, so a non-ASCII name matches in either NFC or NFD.
    for filter in [
        "file.hasLink(\"café liste\")",
        "file.hasLink(\"CAFÉ LISTE\")",
        "file.hasLink(\"cafe\u{301} liste\")",
        "file.hasLink(\"Notes/café liste\")",
        "file.hasLink(\"Notes/CAFÉ liste.md\")",
    ] {
        let response = f.service.query_base(&admin(), base(filter)).await.unwrap();
        assert_eq!(
            response
                .rows
                .iter()
                .map(|row| row.note_id.clone())
                .collect::<Vec<_>>(),
            vec![NoteId::new("Index.md")],
            "{filter}"
        );
    }
    let unrelated = f
        .service
        .query_base(&admin(), base("file.hasLink(\"café\")"))
        .await
        .unwrap();
    assert!(unrelated.rows.is_empty());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_listing_counts_resolve_each_page_in_one_batched_pass() {
    count_statements();
    let f = Fixture::new().await;
    std::fs::create_dir_all(f.root.path().join("Pages")).unwrap();
    let page_count = 200;
    let links = (1..=page_count)
        .map(|page| format!("[[Pages/Page {page:02}]]"))
        .collect::<Vec<_>>()
        .join(" ");
    std::fs::write(
        f.root.path().join("Index.md"),
        format!("# Index\n\n{links}\n"),
    )
    .unwrap();
    for page in 1..=page_count {
        std::fs::write(
            f.root.path().join(format!("Pages/Page {page:02}.md")),
            format!("# Page {page:02}\n\nBack to [[Index]].\n"),
        )
        .unwrap();
    }
    f.project().await;
    let request = |limit: usize| QueryNotesRequest {
        limit: Some(limit),
        sort_by: Some(NoteSortField::Title),
        ..Default::default()
    };
    let listed = f
        .service
        .query_notes(&admin(), request(page_count + 1))
        .await
        .unwrap();
    assert_eq!(listed.notes.len(), page_count + 1);
    assert_eq!(
        listed
            .notes
            .iter()
            .map(|note| (note.id.clone(), note.link_count, note.backlink_count))
            .filter(|(id, _, _)| id == &NoteId::new("Index.md"))
            .collect::<Vec<_>>(),
        vec![(NoteId::new("Index.md"), page_count, page_count)],
    );
    // Every page links back to the index and is linked from it.
    assert!(
        listed
            .notes
            .iter()
            .filter(|note| note.id != NoteId::new("Index.md"))
            .all(|note| (note.link_count, note.backlink_count) == (1, 1)),
    );

    // A listing page must not resolve its links per row: counting each row's
    // own two adjacencies costs ten statements per row, while one pass over the
    // page costs the same handful of statements whatever the page size.
    reset_statements();
    f.service.query_notes(&admin(), request(4)).await.unwrap();
    let small = statements();
    reset_statements();
    f.service
        .query_notes(&admin(), request(page_count + 1))
        .await
        .unwrap();
    let large = statements();
    println!(
        "statement counts: 4 rows={small} {} rows={large}",
        page_count + 1
    );
    assert!(small > 0, "statement counting is not active");
    assert!(small <= 16, "a four-row listing costs {small} statements");
    assert!(
        large <= small,
        "{page_count} rows cost {large} statements against {small} for 4 rows"
    );
    f.cleanup().await;
}
