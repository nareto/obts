//! Search and tag listing over the canvases and Bases that have no `notes` row.

use super::*;
use crate::new_note::NewNoteFileType;
use std::collections::BTreeMap;
use std::time::{Duration as StdDuration, SystemTime};

const LAYOUT_UID: &str = "01JF8Z3T9K4Q7X2V6MB1NC5RTC";

fn canvas(frontmatter: serde_json::Value) -> String {
    serde_json::json!({
        "nodes": [{
            "id": "n1", "type": "text", "text": "Zucchini bed",
            "x": 0, "y": 0, "width": 200, "height": 60
        }],
        "edges": [],
        "metadata": {"frontmatter": frontmatter}
    })
    .to_string()
}

/// Writes `path` with a modification time `age_days` in the past, so listings
/// have a known update order.
fn write_aged(f: &Fixture, path: &str, content: &str, age_days: u64) {
    let target = f.root.path().join(path);
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    std::fs::write(&target, content).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&target)
        .unwrap()
        .set_modified(SystemTime::now() - StdDuration::from_secs(age_days * 86_400))
        .unwrap();
}

/// A folder holding one readable file of each kind, a canvas the `reader`
/// context may not read, and a canvas without metadata elsewhere.
async fn garden() -> Fixture {
    let f = Fixture::with_default_body_budget().await;
    write_aged(
        &f,
        "Garden/Diary.md",
        "---\ntags: [garden]\nstatus: active\n---\n# Diary\n\nWatered the layout beds.\n",
        4,
    );
    write_aged(
        &f,
        "Garden/Layout.canvas",
        &canvas(serde_json::json!({
            "tags": ["garden", "map"], "status": "draft", "uid": LAYOUT_UID
        })),
        3,
    );
    write_aged(&f, "Garden/Plants.base", "views:\n  - type: table\n", 2);
    write_aged(
        &f,
        "Garden/Secret layout.canvas",
        &canvas(serde_json::json!({"tags": ["garden", "Private"], "status": "draft"})),
        1,
    );
    write_aged(&f, "Loose.canvas", r#"{"nodes":[],"edges":[]}"#, 5);
    f.project().await;
    f
}

/// Result ids in order. The total must count exactly the listed files, so a
/// hidden file cannot show up as a number either.
async fn search(f: &Fixture, auth: &AuthContext, request: QueryNotesRequest) -> Vec<String> {
    let response = f.service.query_notes(auth, request).await.unwrap();
    assert_eq!(response.total, response.notes.len());
    assert_eq!(response.total_filtered, 0);
    response
        .notes
        .iter()
        .map(|note| note.id.to_string())
        .collect()
}

fn in_garden() -> QueryNotesRequest {
    QueryNotesRequest {
        path_prefix: Some("Garden/".into()),
        sort_by: Some(NoteSortField::Title),
        ..Default::default()
    }
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_search_returns_canvases_and_bases_with_their_file_type() {
    let f = garden().await;
    let listed = f
        .service
        .query_notes(&reader(), in_garden())
        .await
        .unwrap()
        .notes;
    assert_eq!(
        listed
            .iter()
            .map(|note| (note.id.as_str(), note.title.as_str(), note.file_type))
            .collect::<Vec<_>>(),
        [
            ("Garden/Diary.md", "Diary", NewNoteFileType::Md),
            ("Garden/Layout.canvas", "Layout", NewNoteFileType::Canvas),
            ("Garden/Plants.base", "Plants", NewNoteFileType::Base),
        ]
    );
    let layout = &listed[1];
    assert_eq!(layout.tags, ["garden", "map"]);
    assert_eq!(layout.uid.as_deref(), Some(LAYOUT_UID));
    let plants = serde_json::to_value(&listed[2]).unwrap();
    assert_eq!(plants["file_type"], "base");
    assert_eq!(plants["tags"], serde_json::json!([]));
    assert!(plants.get("uid").is_none());
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_search_filters_apply_to_canvases_and_bases() {
    let f = garden().await;
    let hours_ago = |hours: i64| Some(Utc::now() - Duration::hours(hours));
    let with = |request: QueryNotesRequest| QueryNotesRequest {
        sort_by: Some(NoteSortField::Title),
        ..request
    };
    let cases = [
        (
            "tags_all",
            QueryNotesRequest {
                tags_all: vec!["garden".into(), "map".into()],
                ..Default::default()
            },
            vec!["Garden/Layout.canvas"],
        ),
        (
            "tags_all is case-sensitive",
            QueryNotesRequest {
                tags_all: vec!["Garden".into()],
                ..Default::default()
            },
            vec![],
        ),
        (
            "tags_any",
            QueryNotesRequest {
                tags_any: vec!["map".into(), "absent".into()],
                ..Default::default()
            },
            vec!["Garden/Layout.canvas"],
        ),
        (
            "tags_none",
            QueryNotesRequest {
                tags_none: vec!["map".into()],
                ..Default::default()
            },
            vec!["Garden/Diary.md", "Loose.canvas", "Garden/Plants.base"],
        ),
        (
            "has_frontmatter",
            QueryNotesRequest {
                has_frontmatter: vec!["status".into()],
                ..Default::default()
            },
            vec!["Garden/Diary.md", "Garden/Layout.canvas"],
        ),
        (
            "missing_frontmatter",
            QueryNotesRequest {
                missing_frontmatter: vec!["status".into()],
                ..Default::default()
            },
            vec!["Loose.canvas", "Garden/Plants.base"],
        ),
        (
            "title_exact is the file stem",
            QueryNotesRequest {
                title_exact: Some(" LAYOUT ".into()),
                ..Default::default()
            },
            vec!["Garden/Layout.canvas"],
        ),
        (
            "title_exact with the extension",
            QueryNotesRequest {
                title_exact: Some("Layout.canvas".into()),
                ..Default::default()
            },
            vec![],
        ),
        (
            "updated window",
            QueryNotesRequest {
                time_filter: NoteTimeFilter {
                    updated_after: hours_ago(84),
                    updated_before: hours_ago(60),
                    ..Default::default()
                },
                ..Default::default()
            },
            vec!["Garden/Layout.canvas"],
        ),
        (
            "created before the files existed",
            QueryNotesRequest {
                time_filter: NoteTimeFilter {
                    created_before: hours_ago(24),
                    ..Default::default()
                },
                ..Default::default()
            },
            vec![],
        ),
        (
            "created after a past date",
            QueryNotesRequest {
                path_prefix: Some("Garden/".into()),
                time_filter: NoteTimeFilter {
                    created_after: hours_ago(24),
                    ..Default::default()
                },
                ..Default::default()
            },
            vec![
                "Garden/Diary.md",
                "Garden/Layout.canvas",
                "Garden/Plants.base",
            ],
        ),
    ];
    for (name, request, expected) in cases {
        assert_eq!(
            search(&f, &reader(), with(request)).await,
            expected,
            "{name}"
        );
    }
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_search_sorts_and_limits_all_file_types_together() {
    let f = garden().await;
    let newest_first = [
        "Garden/Plants.base",
        "Garden/Layout.canvas",
        "Garden/Diary.md",
        "Loose.canvas",
    ];
    assert_eq!(
        search(&f, &reader(), QueryNotesRequest::default()).await,
        newest_first
    );
    let limited = f
        .service
        .query_notes(
            &reader(),
            QueryNotesRequest {
                limit: Some(2),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(limited.total, 4);
    assert_eq!(
        limited
            .notes
            .iter()
            .map(|note| note.id.as_str())
            .collect::<Vec<_>>(),
        newest_first[..2]
    );
    let by_title = QueryNotesRequest {
        sort_by: Some(NoteSortField::Title),
        sort_order: Some(SortOrder::Desc),
        ..Default::default()
    };
    assert_eq!(
        search(&f, &reader(), by_title).await,
        [
            "Garden/Plants.base",
            "Loose.canvas",
            "Garden/Layout.canvas",
            "Garden/Diary.md",
        ]
    );
    let recent = f
        .service
        .recent_notes(&reader(), Some(Utc::now() - Duration::hours(84)), None, 10)
        .await
        .unwrap();
    assert_eq!(recent.total, 2);
    assert_eq!(
        recent
            .notes
            .iter()
            .map(|note| note.id.as_str())
            .collect::<Vec<_>>(),
        newest_first[..2]
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_text_query_finds_canvases_and_bases_by_file_name() {
    let f = garden().await;
    let text = |query: &str, search_mode: Option<SearchMode>| QueryNotesRequest {
        text_query: Some(query.into()),
        search_mode,
        ..Default::default()
    };
    // The note only mentions the word once in its body; a name counts twice.
    assert_eq!(
        search(&f, &reader(), text("LAYOUT", Some(SearchMode::Fulltext))).await,
        ["Garden/Layout.canvas", "Garden/Diary.md"]
    );
    assert_eq!(
        search(
            &f,
            &reader(),
            QueryNotesRequest {
                tags_all: vec!["map".into()],
                ..text("layout", None)
            }
        )
        .await,
        ["Garden/Layout.canvas"]
    );
    assert_eq!(
        search(&f, &reader(), text("lant", Some(SearchMode::Fulltext))).await,
        ["Garden/Plants.base"]
    );
    let hybrid = f
        .service
        .query_notes(&reader(), text("layout", None))
        .await
        .unwrap();
    let hit = hybrid
        .notes
        .iter()
        .find(|note| note.file_type == NewNoteFileType::Canvas)
        .expect("the default mode finds a canvas by its name");
    assert_eq!(hit.search_match_type, Some(MatchType::Fulltext));
    assert!(hit.search_score.is_some_and(|score| score > 0.0));
    assert_eq!(hit.search_snippet, None);
    drop(hybrid);

    // Only the name is searched, never the extension or the canvas text, and
    // semantic ranking stays Markdown-only.
    for request in [
        text("zucchini", Some(SearchMode::Fulltext)),
        text(".canvas", Some(SearchMode::Fulltext)),
    ] {
        assert_eq!(search(&f, &reader(), request).await, Vec::<String>::new());
    }
    let semantic = search(&f, &reader(), text("layout", Some(SearchMode::Semantic))).await;
    assert!(
        semantic.iter().all(|id| id.ends_with(".md")),
        "{semantic:?}"
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_search_lists_exactly_the_files_an_exact_read_returns() {
    let f = garden().await;
    write_aged(
        &f,
        "Garden/Owned.canvas",
        &canvas(serde_json::json!({"created_by": "synthetic-member"})),
        1,
    );
    f.project().await;
    let deny = |matcher: AccessMatcher| {
        vec![
            AccessRule::deny(matcher),
            AccessRule::allow(AccessMatcher::allow_all()),
        ]
    };
    let policies = [
        ("no rules", vec![], 0),
        (
            "tag deny",
            deny(AccessMatcher {
                tags_any: vec!["#private".into()],
                ..Default::default()
            }),
            5,
        ),
        (
            "path allow",
            vec![AccessRule::allow(AccessMatcher {
                path_prefix: Some("Garden/".into()),
                ..Default::default()
            })],
            5,
        ),
        (
            "tag allow",
            vec![AccessRule::allow(AccessMatcher {
                tags_all: vec!["garden".into()],
                ..Default::default()
            })],
            3,
        ),
        (
            "owner allow",
            vec![AccessRule::allow(AccessMatcher {
                owner: Some(true),
                ..Default::default()
            })],
            1,
        ),
        (
            "extension deny",
            deny(AccessMatcher {
                default: Some(true),
                extensions: vec!["canvas".into()],
                ..Default::default()
            }),
            2,
        ),
        (
            "title deny",
            deny(AccessMatcher {
                title_regex: Some("(?i)layout".into()),
                ..Default::default()
            }),
            4,
        ),
        (
            "recently updated",
            vec![AccessRule::allow(AccessMatcher {
                updated_within_seconds: Some(36 * 3600),
                ..Default::default()
            })],
            2,
        ),
    ];
    let member = AuthContext::new(ContextName::new("member"), "synthetic-member".to_string());
    let paths = [
        "Garden/Diary.md",
        "Garden/Layout.canvas",
        "Garden/Owned.canvas",
        "Garden/Plants.base",
        "Garden/Secret layout.canvas",
        "Loose.canvas",
    ];
    for (name, read, readable_count) in policies {
        f.service
            .store
            .set_authorization_config(BTreeMap::from([(
                "member".to_string(),
                AccessPolicy {
                    read,
                    ..Default::default()
                },
            )]))
            .await;
        let mut readable = Vec::new();
        for path in paths {
            if f.service
                .get_vault_file(&member, &NoteId::new(path))
                .await
                .is_ok()
            {
                readable.push(path.to_string());
            }
        }
        assert_eq!(readable.len(), readable_count, "{name}");
        let mut listed = search(&f, &member, QueryNotesRequest::default()).await;
        listed.sort();
        assert_eq!(listed, readable, "{name}");

        // The same files, narrowed by name or by tag.
        let mut named = search(
            &f,
            &member,
            QueryNotesRequest {
                text_query: Some("layout".into()),
                search_mode: Some(SearchMode::Fulltext),
                ..Default::default()
            },
        )
        .await;
        named.sort();
        let expected = readable
            .iter()
            .filter(|path| path.to_lowercase().contains("layout") || path.ends_with("Diary.md"))
            .cloned()
            .collect::<Vec<_>>();
        assert_eq!(named, expected, "{name}");
        let titled = search(
            &f,
            &member,
            QueryNotesRequest {
                title_exact: Some("Secret layout".into()),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(
            !titled.is_empty(),
            readable.contains(&"Garden/Secret layout.canvas".to_string()),
            "{name}"
        );
    }
    // An unknown context has no policy and sees nothing.
    let stranger = AuthContext::new(ContextName::new("stranger"), "nobody".to_string());
    assert!(
        search(&f, &stranger, QueryNotesRequest::default())
            .await
            .is_empty()
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_tag_listing_counts_what_a_tag_filter_returns() {
    let f = garden().await;
    for (auth, expected) in [
        (admin(), vec![("garden", 3), ("Private", 1), ("map", 1)]),
        // The unreadable canvas adds neither its tag nor a count.
        (reader(), vec![("garden", 2), ("map", 1)]),
    ] {
        let tags = f
            .service
            .list_tags(&auth, NoteTimeFilter::default())
            .await
            .unwrap()
            .tags;
        assert_eq!(
            tags.iter()
                .map(|tag| (tag.tag.as_str(), tag.count))
                .collect::<Vec<_>>(),
            expected
        );
        for tag in &tags {
            let tagged = QueryNotesRequest {
                tags_all: vec![tag.tag.clone()],
                ..Default::default()
            };
            assert_eq!(search(&f, &auth, tagged).await.len(), tag.count);
        }
    }
    let old = NoteTimeFilter {
        updated_before: Some(Utc::now() - Duration::hours(84)),
        ..Default::default()
    };
    let tags = f.service.list_tags(&reader(), old).await.unwrap().tags;
    assert_eq!(tags.len(), 1);
    assert_eq!((tags[0].tag.as_str(), tags[0].count), ("garden", 1));
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_note_lookup_by_title_ignores_a_newer_canvas_of_that_name() {
    let f = Fixture::new().await;
    write_aged(&f, "Notes/Plan.md", "# Plan\n\nThe note.\n", 2);
    write_aged(&f, "Boards/Plan.canvas", r#"{"nodes":[],"edges":[]}"#, 1);
    f.project().await;
    let note = f
        .service
        .get_note_by_title(&reader(), "plan")
        .await
        .unwrap();
    assert_eq!(note.id, NoteId::new("Notes/Plan.md"));
    drop(note);
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_upgrade_lists_canvases_projected_before_the_search_columns() {
    let f = garden().await;
    let pool = &f.service.store.db().pool;
    // Recreate a complete pre-0027 projection.
    sqlx::raw_sql("ALTER TABLE vault_files DROP COLUMN title, DROP COLUMN policy_title_ascii, DROP COLUMN lexical_title, DROP COLUMN frontmatter; DELETE FROM _sqlx_migrations WHERE version=27;")
        .execute(pool)
        .await
        .unwrap();
    f.service.store.db().migrate().await.unwrap();
    // Only the files search could not see are projected again.
    let pending = f
        .service
        .store
        .sql_revisions()
        .await
        .unwrap()
        .into_iter()
        .filter(|(_, revision)| revision.is_empty())
        .map(|(path, _)| path)
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(
        pending.iter().map(String::as_str).collect::<Vec<_>>(),
        [
            "Garden/Layout.canvas",
            "Garden/Plants.base",
            "Garden/Secret layout.canvas",
            "Loose.canvas",
        ]
    );
    f.project().await;
    assert_eq!(
        search(&f, &reader(), in_garden()).await,
        [
            "Garden/Diary.md",
            "Garden/Layout.canvas",
            "Garden/Plants.base",
        ]
    );
    f.cleanup().await;
}

#[tokio::test]
#[ignore = "requires synthetic PostgreSQL; run explicitly with --ignored"]
async fn postgres_search_follows_canvas_edits_moves_and_deletes() {
    let f = garden().await;
    let tagged = |tag: &str| QueryNotesRequest {
        tags_all: vec![tag.into()],
        ..Default::default()
    };
    write_aged(
        &f,
        "Garden/Layout.canvas",
        &canvas(serde_json::json!({"tags": ["orchard"]})),
        3,
    );
    f.project().await;
    assert_eq!(
        search(&f, &reader(), tagged("orchard")).await,
        ["Garden/Layout.canvas"]
    );
    assert!(search(&f, &reader(), tagged("map")).await.is_empty());
    std::fs::rename(
        f.root.path().join("Garden/Layout.canvas"),
        f.root.path().join("Orchard plan.canvas"),
    )
    .unwrap();
    std::fs::remove_file(f.root.path().join("Garden/Plants.base")).unwrap();
    f.project().await;
    assert_eq!(
        search(&f, &reader(), tagged("orchard")).await,
        ["Orchard plan.canvas"]
    );
    assert_eq!(
        search(&f, &reader(), in_garden()).await,
        ["Garden/Diary.md"]
    );
    f.cleanup().await;
}
