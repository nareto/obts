//! Parity evidence for link rewriting: the Rust port in `links.rs` and the
//! server's `src/server/nameRepair.ts` must agree on one shared corpus.
//!
//! `tests/link-rewrite-parity.test.ts` runs the same fixtures through the
//! TypeScript implementation.

use std::collections::BTreeMap;
use std::path::PathBuf;

use obts_bridge::links::{
    LinkRewriteContext, RenameMap, VaultLinkIndex, rewrite_canvas_links, rewrite_markdown_links,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
struct FixtureFile {
    version: u32,
    cases: Vec<Case>,
}

#[derive(Debug, Deserialize)]
struct Case {
    name: String,
    kind: String,
    files: Vec<String>,
    renames: Vec<Rename>,
    source: String,
    source_new: String,
    text: String,
    expected: Option<String>,
    count: usize,
}

#[derive(Debug, Deserialize)]
struct Rename {
    from: String,
    to: String,
}

fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/link-rewrite/cases.json")
}

fn renames_of(case: &Case) -> RenameMap {
    case.renames
        .iter()
        .map(|rename| (rename.from.clone(), rename.to.clone()))
        .collect::<BTreeMap<_, _>>()
}

fn renamed_paths(case: &Case, renamed: &RenameMap) -> Vec<String> {
    case.files
        .iter()
        .map(|path| renamed.get(path).cloned().unwrap_or_else(|| path.clone()))
        .collect()
}

#[test]
fn link_rewrite_corpus_matches_the_shared_fixtures() {
    let raw = std::fs::read_to_string(fixture_path()).expect("shared link-rewrite fixtures");
    let fixtures: FixtureFile = serde_json::from_str(&raw).expect("fixtures parse");
    assert_eq!(fixtures.version, 1);
    assert!(!fixtures.cases.is_empty());

    for case in &fixtures.cases {
        let renamed = renames_of(case);
        let old_index = VaultLinkIndex::new(case.files.iter().cloned());
        let new_index = VaultLinkIndex::new(renamed_paths(case, &renamed));
        let result = match case.kind.as_str() {
            "markdown" => {
                let context = LinkRewriteContext {
                    source_old: &case.source,
                    source_new: &case.source_new,
                    old_index: &old_index,
                    new_index: &new_index,
                    renamed: &renamed,
                };
                rewrite_markdown_links(&case.text, &context)
            }
            "canvas" => rewrite_canvas_links(&case.text, &renamed),
            other => panic!("{}: unknown fixture kind {other}", case.name),
        };

        match (&case.expected, result) {
            (None, None) => {}
            (None, Some(result)) => {
                panic!("{}: expected no rewrite, got {:?}", case.name, result.text)
            }
            (Some(expected), Some(result)) => {
                assert_eq!(result.text, *expected, "{}: rewritten text", case.name);
                assert_eq!(result.count, case.count, "{}: rewrite count", case.name);
            }
            (Some(expected), None) => {
                panic!("{}: expected {expected:?}, got no rewrite", case.name)
            }
        }
    }
}

#[test]
fn link_rewrite_corpus_covers_every_supported_link_shape() {
    let raw = std::fs::read_to_string(fixture_path()).expect("shared link-rewrite fixtures");
    let fixtures: FixtureFile = serde_json::from_str(&raw).expect("fixtures parse");
    let names = fixtures
        .cases
        .iter()
        .map(|case| case.name.as_str())
        .collect::<Vec<_>>();

    for expected in [
        "wikilinks-preserve-alias-heading-block-and-code",
        "markdown-relative-absolute-percent-encoded-and-angle-bracketed",
        "wikilink-keeps-the-shortest-correct-path",
        "already-correct-links-are-not-rewritten",
        "moved-file-rewrites-its-own-links",
        "leading-slash-and-extension-forms",
        "fenced-code-with-info-string-and-inline-code-stay-untouched",
        "canvas-file-nodes-are-rewritten-byte-preservingly",
        "unchanged-content-returns-nothing",
    ] {
        assert!(
            names.contains(&expected),
            "shared corpus is missing {expected}"
        );
    }
}
