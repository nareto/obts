//! Image writes over every surface, and every refusal.

use std::collections::BTreeMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::{Method, Request, StatusCode};
use base64::Engine;
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};
use tower::ServiceExt;

use crate::api::{ApiTokenState, AppState, app_router};
use crate::authorization::{AccessMatcher, AccessPolicy, AccessRule};
use crate::config::{AppConfig, ImageConfig, McpTokenConfig, WritesConfig};
use crate::filesystem::FilesystemSource;
use crate::images::image_revision;
use crate::mcp::McpState;
use crate::runtime_config::RuntimeConfigState;
use crate::service::VaultBridgeService;
use crate::store::{RecoveredVaultFileState, VaultStore};

const CONTEXTS: [&str; 3] = ["admin", "reader", "limited"];
const OK: u16 = 200;
const ACCEPTED: u16 = 202;
const BAD: u16 = 400;
const FORBIDDEN: u16 = 403;
const NOT_FOUND: u16 = 404;
const CONFLICT: u16 = 409;
const STALE: u16 = 412;
const TOO_LARGE: u16 = 413;
const NEED_REV: u16 = 428;

struct Fixture {
    root: TempDir,
    source: Arc<FilesystemSource>,
    store: VaultStore,
    app: axum::Router,
    _tokens: TempDir,
}

struct Reply {
    status: StatusCode,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

fn allow_all() -> AccessRule {
    AccessRule::allow(AccessMatcher::allow_all())
}
fn full_policy() -> AccessPolicy {
    AccessPolicy::admin()
}
fn limited_policy() -> AccessPolicy {
    let mut policy = AccessPolicy::admin();
    policy.read = vec![
        AccessRule::deny(AccessMatcher {
            path_prefix: Some("Private/".into()),
            ..Default::default()
        }),
        allow_all(),
    ];
    policy
}
fn policy_with(right: &str, rules: Vec<AccessRule>) -> AccessPolicy {
    let mut policy = AccessPolicy {
        read: vec![allow_all()],
        ..AccessPolicy::default()
    };
    match right {
        "create" => policy.create = rules,
        "edit" => policy.edit = rules,
        "move" => policy.r#move = rules,
        "rename" => policy.rename = rules,
        "delete" => policy.delete = rules,
        other => panic!("unknown right {other}"),
    }
    policy
}
fn ext_rule(extensions: &[&str]) -> AccessRule {
    AccessRule::allow(AccessMatcher {
        default: Some(true),
        extensions: extensions.iter().map(|e| (*e).to_string()).collect(),
        ..Default::default()
    })
}

async fn fixture() -> Fixture {
    let store = VaultStore::new(10);
    let contexts = BTreeMap::from([
        ("admin".to_string(), full_policy()),
        (
            "reader".to_string(),
            AccessPolicy {
                read: vec![allow_all()],
                ..Default::default()
            },
        ),
        ("limited".to_string(), limited_policy()),
    ]);
    store.set_authorization_config(contexts).await;
    store.set_image_settings(ImageConfig::default()).await;
    store.set_writes_settings(WritesConfig::default()).await;
    let root = tempdir().expect("vault root");
    let source = Arc::new(FilesystemSource::new(root.path()).expect("filesystem source"));
    let service = VaultBridgeService::new_with_filesystem(store.clone(), source.clone(), None);
    let runtime_config = RuntimeConfigState::for_tests(&AppConfig::default());
    let tokens = tempdir().expect("token dir");
    let mut mcp_tokens = BTreeMap::new();
    for context in CONTEXTS {
        std::fs::write(tokens.path().join(context), format!("mcp-{context}")).unwrap();
        mcp_tokens.insert(
            context.to_string(),
            McpTokenConfig {
                context: context.into(),
            },
        );
    }
    let path = Some(tokens.path().to_path_buf());
    let mcp = McpState::new(service.clone(), None, None, path, mcp_tokens).expect("mcp state");
    let api_tokens = ApiTokenState::for_tests([
        ("admin", "api-admin", "admin"),
        ("reader", "api-reader", "reader"),
        ("limited", "api-limited", "limited"),
    ]);
    let state = AppState {
        service,
        api_tokens,
        mcp: Some(mcp),
        runtime_config,
    };
    Fixture {
        root,
        source,
        store,
        app: app_router(state),
        _tokens: tokens,
    }
}

#[rustfmt::skip]
impl Fixture {
    fn path(&self, rel: &str) -> PathBuf { self.root.path().join(rel) }
    fn mkdir(&self, rel: &str) { std::fs::create_dir_all(self.path(rel)).expect("directory"); }
    fn write(&self, rel: &str, bytes: &[u8]) {
        if let Some(parent) = self.path(rel).parent() { std::fs::create_dir_all(parent).expect("parent"); }
        std::fs::write(self.path(rel), bytes).expect("write");
    }
    fn image(&self, rel: &str, bytes: &[u8]) { self.write(rel, bytes); }
    fn read(&self, rel: &str) -> Vec<u8> { std::fs::read(self.path(rel)).unwrap_or_else(|e| panic!("read {rel}: {e}")) }
    fn exists(&self, rel: &str) -> bool { self.path(rel).exists() }
    async fn project(&self, rel: &str, content: &str) {
        if let Some(parent) = Path::new(rel).parent() && !parent.as_os_str().is_empty() { self.mkdir(parent.to_str().unwrap()); }
        let revision = self.source.create(rel, content).await.expect("create");
        let state = RecoveredVaultFileState {
            path: rel.to_string(), content: content.to_string(), file_type: crate::store::file_type_from_path(rel),
            couchdb_rev: revision, created_at: Some(chrono::Utc::now()), updated_at: chrono::Utc::now(),
        };
        self.store.project_filesystem_file(state).await.expect("project");
    }
    async fn policy(&self, policy: AccessPolicy) {
        let config = BTreeMap::from([("admin".to_string(), policy)]);
        self.store.set_authorization_config(config).await;
    }
    async fn send(&self, request: Request<Body>) -> Reply {
        let response = self.app.clone().oneshot(request).await.expect("response");
        let status = response.status();
        let headers = response.headers().iter().map(|(k, v)| (k.as_str().to_string(), v.to_str().unwrap_or_default().to_string())).collect();
        let body = response.into_body().collect().await.expect("body").to_bytes().to_vec();
        Reply { status, headers, body }
    }
    async fn rest(&self, method: Method, uri: &str, context: &str, body: Option<Value>) -> Reply {
        let builder = Request::builder().method(method).uri(uri).header("x-api-key", format!("api-{context}"));
        let request = match body {
            Some(v) => builder.header("content-type", "application/json").body(Body::from(v.to_string())).expect("request"),
            None => builder.body(Body::empty()).expect("request"),
        };
        self.send(request).await
    }
    async fn get(&self, uri: &str, context: &str) -> Reply { self.rest(Method::GET, uri, context, None).await }
    async fn post(&self, uri: &str, context: &str, body: Value) -> Reply { self.rest(Method::POST, uri, context, Some(body)).await }
    async fn put(&self, uri: &str, context: &str, body: Value) -> Reply { self.rest(Method::PUT, uri, context, Some(body)).await }
    async fn post_ok(&self, uri: &str, body: Value) -> Value { let reply = self.post(uri, "admin", body).await; expect(&reply, OK); reply.json() }
    async fn post_is(&self, uri: &str, context: &str, body: Value, code: u16) { expect(&self.post(uri, context, body).await, code); }
    async fn create_b64(&self, context: &str, path: &str, bytes: &[u8]) -> Reply {
        let body = json!({"title": "", "content": b64(bytes), "path": path, "content_encoding": "base64"});
        self.post("/api/v1/vault-files", context, body).await
    }
    async fn create_ok(&self, path: &str, bytes: &[u8]) -> Value {
        let reply = self.create_b64("admin", path, bytes).await; expect(&reply, OK); reply.json()
    }
    async fn replace_b64(&self, context: &str, path: &str, bytes: &[u8], rev: Option<&str>) -> Reply {
        let mut body = json!({"content": b64(bytes), "content_encoding": "base64"});
        if let Some(rev) = rev { body["expected_revision"] = json!(rev); }
        self.put(&format!("/api/v1/vault-files/{path}"), context, body).await
    }
    async fn etag(&self, path: &str) -> String {
        let reply = self.get(&format!("/api/v1/vault-files/{path}"), "admin").await;
        expect(&reply, OK);
        reply.header("etag").unwrap_or_else(|| panic!("no ETag for {path}")).into()
    }
    async fn images(&self, path: &str) -> Value {
        let uri = format!("/api/v1/vault-files/{path}?include_images=true");
        let reply = self.get(&uri, "admin").await; expect(&reply, OK); reply.json()
    }
    async fn mcp_rpc(&self, context: &str, payload: Value, headers: &[(&str, &str)]) -> Reply {
        let builder = Request::builder().method(Method::POST).uri("/mcp")
            .header("content-type", "application/json").header("authorization", format!("Bearer mcp-{context}"));
        let request = headers.iter().fold(builder, |b, (n, v)| b.header(*n, *v))
            .body(Body::from(payload.to_string())).expect("mcp request");
        self.send(request).await
    }
    async fn mcp_call(&self, context: &str, tool: &str, args: Value, headers: &[(&str, &str)]) -> Reply {
        let params = json!({"name": tool, "arguments": args});
        let payload = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params});
        self.mcp_rpc(context, payload, headers).await
    }
    async fn mcp_tool(&self, tool: &str, args: Value) -> Value {
        let reply = self.mcp_call("admin", tool, args, &[]).await; expect(&reply, OK); reply.json()
    }
    async fn mcp_ok(&self, tool: &str, args: Value) -> Value { ok(&self.mcp_tool(tool, args).await) }
    async fn mcp_ok_with(&self, tool: &str, args: Value, headers: &[(&str, &str)]) -> Value {
        let reply = self.mcp_call("admin", tool, args, headers).await; expect(&reply, OK); ok(&reply.json())
    }
    async fn mcp_tools(&self, context: &str) -> Vec<String> {
        let payload = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}});
        let reply = self.mcp_rpc(context, payload, &[]).await; expect(&reply, OK);
        let payload = reply.json();
        let tools = payload["result"]["tools"].as_array().unwrap_or_else(|| panic!("{payload}"));
        tools.iter().filter_map(|t| t["name"].as_str().map(str::to_string)).collect()
    }
    async fn revision(&self, path: &str) -> String {
        let value = self.mcp_ok("get_vault_file", json!({"id": path})).await;
        value["revision"].as_str().expect("revision").to_string()
    }
    async fn upload(&self, path: &str, rev: Option<&str>) -> String {
        let mut args = json!({"path": path});
        if let Some(rev) = rev { args["expected_revision"] = json!(rev); }
        let value = self.mcp_ok("create_image_upload_url", args).await;
        value["upload_url"].as_str().expect("upload_url").to_string()
    }
    async fn put_upload(&self, url: &str, ct: Option<&str>, h: &[(&str, &str)], body: Body) -> Reply {
        let builder = Request::builder().method(Method::PUT).uri(upload_path(url));
        let builder = match ct { Some(ct) => builder.header("content-type", ct), None => builder };
        let request = h.iter().fold(builder, |b, (n, v)| b.header(*n, *v)).body(body).expect("upload request");
        self.send(request).await
    }
    async fn put_image(&self, url: &str, ct: &str, bytes: Vec<u8>) -> Reply {
        self.put_upload(url, Some(ct), &[], Body::from(bytes)).await
    }
    async fn create_is(&self, path: &str, bytes: &[u8], code: u16) { expect(&self.create_b64("admin", path, bytes).await, code); }
    async fn replace_is(&self, path: &str, bytes: &[u8], rev: &str, code: u16) { expect(&self.replace_b64("admin", path, bytes, Some(rev)).await, code); }
    async fn rename_is(&self, id: &str, name: &str, code: u16) {
        let body = json!({"id": id, "name": name});
        expect(&self.post("/api/v1/vault-files/rename", "admin", body).await, code);
    }
    async fn move_is(&self, id: &str, folder: &str, code: u16) {
        let body = json!({"id": id, "to_folder": folder});
        expect(&self.post("/api/v1/vault-files/move", "admin", body).await, code);
    }
    async fn delete_is(&self, id: &str, rev: String, code: u16) {
        let body = json!({"id": id, "expected_revision": rev});
        expect(&self.post("/api/v1/vault-files/delete", "admin", body).await, code);
    }
}

fn expect(reply: &Reply, status: u16) {
    assert_eq!(reply.status.as_u16(), status, "{}", reply.text());
}
fn ok(payload: &Value) -> Value {
    assert_eq!(payload["result"]["isError"], false, "{payload}");
    payload["result"]["structuredContent"].clone()
}
fn error(payload: &Value, status: u64) -> Value {
    assert_eq!(payload["result"]["isError"], true, "{payload}");
    let structured = &payload["result"]["structuredContent"];
    assert_eq!(structured["httpStatus"], status, "{payload}");
    structured.clone()
}
fn upload_path(url: &str) -> String {
    if let Some((_, rest)) = url.split_once("://") {
        let path = rest
            .find('/')
            .map(|i| rest[i..].to_string())
            .unwrap_or_else(|| "/".into());
        return path;
    }
    url.to_string()
}
fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn image_bytes(format: image::ImageFormat, w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
    let mut bytes = Vec::new();
    image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(w, h, image::Rgb(rgb)))
        .write_to(&mut Cursor::new(&mut bytes), format)
        .expect("encode image");
    bytes
}
fn encoded(ext: &str, rgb: [u8; 3]) -> Vec<u8> {
    let format = match ext {
        "png" => image::ImageFormat::Png,
        "jpg" | "jpeg" => image::ImageFormat::Jpeg,
        "gif" => image::ImageFormat::Gif,
        "webp" => image::ImageFormat::WebP,
        other => panic!("unknown extension {other}"),
    };
    image_bytes(format, 8, 8, rgb)
}
fn png(rgb: [u8; 3]) -> Vec<u8> {
    encoded("png", rgb)
}
fn paths(value: &Value) -> Vec<String> {
    let images = value["images"].as_array();
    images
        .map(|images| {
            images
                .iter()
                .filter_map(|i| i["path"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn rest_base64_image_writes_and_preconditions() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    for (i, ext) in ["png", "jpg", "jpeg", "gif", "webp"]
        .into_iter()
        .enumerate()
    {
        let path = format!("Attachments/rest-{ext}.{ext}");
        let first = encoded(ext, [10 + i as u8, 20, 30]);
        let second = encoded(ext, [40, 50 + i as u8, 60]);
        let created = fixture.create_ok(&path, &first).await;
        assert_eq!(created["status"], "created");
        let rev = created["revision"].as_str().expect("revision").to_string();
        assert_eq!(rev, image_revision(&first));
        assert_eq!(fixture.read(&path), first);
        assert_eq!(fixture.etag(&path).await, rev);
        let replaced = fixture
            .replace_b64("admin", &path, &second, Some(&rev))
            .await;
        expect(&replaced, OK);
        let replaced = replaced.json();
        assert_eq!(replaced["status"], "updated");
        assert_eq!(replaced["revision"], image_revision(&second));
        assert_eq!(fixture.read(&path), second);
        expect(
            &fixture.replace_b64("admin", &path, &first, None).await,
            NEED_REV,
        );
        let stale = fixture
            .replace_b64("admin", &path, &first, Some(&rev))
            .await;
        expect(&stale, STALE);
        assert_eq!(fixture.read(&path), second);
    }
}

#[tokio::test]
async fn mcp_file_tools_create_replace_move_rename_and_delete_an_image() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    fixture.mkdir("Archive");
    let first = png([1, 2, 3]);
    let second = png([4, 5, 6]);
    let args = json!({"title": "", "content": b64(&first), "path": "Attachments/Mcp.png", "content_encoding": "base64"});
    let created = fixture.mcp_ok("create_vault_file", args).await;
    assert_eq!(created["status"], "created");
    assert_eq!(fixture.read("Attachments/Mcp.png"), first);
    let rev = fixture.revision("Attachments/Mcp.png").await;
    assert_eq!(rev, image_revision(&first));
    let args = json!({"id": "Attachments/Mcp.png", "content": b64(&second), "content_encoding": "base64", "expected_revision": rev});
    assert_eq!(
        fixture.mcp_ok("edit_vault_file", args).await["status"],
        "updated"
    );
    assert_eq!(fixture.read("Attachments/Mcp.png"), second);
    let rev = fixture.revision("Attachments/Mcp.png").await;
    assert_eq!(rev, image_revision(&second));
    let args =
        json!({"id": "Attachments/Mcp.png", "to_folder": "Archive", "expected_revision": rev});
    fixture.mcp_ok("move_vault_file", args).await;
    assert!(!fixture.exists("Attachments/Mcp.png"));
    assert_eq!(fixture.read("Archive/Mcp.png"), second);
    let rev = fixture.revision("Archive/Mcp.png").await;
    let args = json!({"id": "Archive/Mcp.png", "name": "Renamed", "expected_revision": rev});
    fixture.mcp_ok("rename_vault_file", args).await;
    assert!(!fixture.exists("Archive/Mcp.png"));
    assert_eq!(fixture.read("Archive/Renamed.png"), second);
    let rev = fixture.revision("Archive/Renamed.png").await;
    let args = json!({"id": "Archive/Renamed.png", "expected_revision": rev});
    assert_eq!(
        fixture.mcp_ok("delete_vault_file", args).await["status"],
        "deleted"
    );
    assert!(!fixture.exists("Archive/Renamed.png"));
}

#[tokio::test]
async fn batch_applies_image_create_move_delete_and_refuses_invalid_batches() {
    let fixture = fixture().await;
    for dir in ["Dest", "Source"] {
        fixture.mkdir(dir);
    }
    let new_bytes = png([7, 8, 9]);
    let moved_bytes = png([10, 11, 12]);
    let deleted = png([13, 14, 15]);
    fixture.image("Source/MoveMe.png", &moved_bytes);
    fixture.image("Source/DeleteMe.png", &deleted);
    let items = json!([
        {"op": "create_folder", "path": "Fresh"},
        {"op": "write_file", "path": "Fresh/New.png", "content": b64(&new_bytes), "content_encoding": "base64"},
        {"op": "move_file", "id": "Source/MoveMe.png", "to_folder": "Dest"},
        {"op": "delete_file", "id": "Source/DeleteMe.png", "expected_revision": image_revision(&deleted)},
    ]);
    let dry = fixture
        .post_ok(
            "/api/v1/vault-changes",
            json!({"dry_run": true, "items": items}),
        )
        .await;
    assert_eq!(dry["dry_run"], true);
    assert_eq!(dry["items_applied"], 4);
    assert!(
        dry["summary"]["written_files"]
            .as_array()
            .unwrap()
            .contains(&json!("Fresh/New.png"))
    );
    assert!(
        dry["summary"]["deleted_files"]
            .as_array()
            .unwrap()
            .contains(&json!("Source/DeleteMe.png"))
    );
    assert!(
        dry["files_moved"]
            .as_array()
            .unwrap()
            .contains(&json!("Dest/MoveMe.png"))
    );
    for path in ["Fresh", "Fresh/New.png", "Dest/MoveMe.png"] {
        assert!(!fixture.exists(path), "{path}");
    }
    for path in ["Source/MoveMe.png", "Source/DeleteMe.png"] {
        assert!(fixture.exists(path), "{path}");
    }
    let reply = fixture
        .post("/api/v1/vault-changes", "admin", json!({"items": items}))
        .await;
    expect(&reply, ACCEPTED);
    let applied = reply.json();
    assert_eq!(applied["dry_run"], false);
    assert_eq!(applied["items_applied"], 4);
    assert_eq!(fixture.read("Fresh/New.png"), new_bytes);
    assert!(!fixture.exists("Source/MoveMe.png"));
    assert_eq!(fixture.read("Dest/MoveMe.png"), moved_bytes);
    assert!(!fixture.exists("Source/DeleteMe.png"));
    let body = json!({"items": [{"op": "write_file", "path": "Dest/MoveMe.png", "content": b64(&new_bytes), "content_encoding": "base64"}]});
    fixture
        .post_is("/api/v1/vault-changes", "admin", body, NEED_REV)
        .await;
    assert_eq!(fixture.read("Dest/MoveMe.png"), moved_bytes);
    let body = json!({"items": [{"op": "write_file", "path": "Dest/MoveMe.png", "content": b64(&moved_bytes), "content_encoding": "base64", "expected_revision": image_revision(&moved_bytes)}]});
    let reply = fixture.post("/api/v1/vault-changes", "admin", body).await;
    expect(&reply, ACCEPTED);
    let identical = reply.json();
    assert_eq!(identical["items_applied"], 1);
    assert!(
        identical["summary"]["written_files"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(fixture.read("Dest/MoveMe.png"), moved_bytes);
    let collide = png([16, 17, 18]);
    fixture.image("Source/Collide.png", &collide);
    let body = json!({"items": [
        {"op": "write_file", "path": "Dest/Collide.png", "content": b64(&new_bytes), "content_encoding": "base64"},
        {"op": "move_file", "id": "Source/Collide.png", "to_folder": "Dest"},
    ]});
    fixture
        .post_is("/api/v1/vault-changes", "admin", body, BAD)
        .await;
    assert_eq!(fixture.read("Source/Collide.png"), collide);
    assert!(!fixture.exists("Dest/Collide.png"));
    // Two names that are one file on a case-insensitive device.
    let body = json!({"items": [
        {"op": "write_file", "path": "Dest/COLLIDE.png", "content": b64(&new_bytes), "content_encoding": "base64"},
        {"op": "move_file", "id": "Source/Collide.png", "to_folder": "Dest"},
    ]});
    fixture
        .post_is("/api/v1/vault-changes", "admin", body, BAD)
        .await;
    assert!(!fixture.exists("Dest/COLLIDE.png"));
}

#[tokio::test]
async fn upload_url_origin_single_use_and_replacement() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let https = [("host", "bridge.example"), ("x-forwarded-proto", "https")];
    let created = fixture
        .mcp_ok_with(
            "create_image_upload_url",
            json!({"path": "Attachments/Upload.png"}),
            &https,
        )
        .await;
    let url = created["upload_url"]
        .as_str()
        .expect("upload_url")
        .to_string();
    assert!(
        url.starts_with("https://bridge.example/api/v1/image-uploads/"),
        "{url}"
    );
    assert_eq!(created["method"], "PUT");
    assert_eq!(created["content_type"], "image/png");
    assert_eq!(created["max_bytes"], 16 * 1024 * 1024);
    assert_eq!(created["expires_in_seconds"], 300);
    let http = [("host", "bridge.example")];
    let created = fixture
        .mcp_ok_with(
            "create_image_upload_url",
            json!({"path": "Attachments/Http.png"}),
            &http,
        )
        .await;
    assert!(
        created["upload_url"]
            .as_str()
            .unwrap()
            .starts_with("http://bridge.example/api/v1/image-uploads/")
    );
    let first = png([20, 21, 22]);
    let uploaded = fixture.put_image(&url, "image/png", first.clone()).await;
    expect(&uploaded, OK);
    let uploaded = uploaded.json();
    assert_eq!(uploaded["status"], "created");
    assert_eq!(uploaded["id"], "Attachments/Upload.png");
    assert_eq!(uploaded["revision"], image_revision(&first));
    assert_eq!(fixture.read("Attachments/Upload.png"), first);
    let second = png([23, 24, 25]);
    let spent = fixture.put_image(&url, "image/png", second.clone()).await;
    expect(&spent, NOT_FOUND);
    assert_eq!(fixture.read("Attachments/Upload.png"), first);
    let unknown = fixture
        .put_image("/api/v1/image-uploads/bad", "image/png", second.clone())
        .await;
    expect(&unknown, NOT_FOUND);
    let rev = fixture.etag("Attachments/Upload.png").await;
    let url = fixture.upload("Attachments/Upload.png", Some(&rev)).await;
    let replaced = fixture.put_image(&url, "image/png", second.clone()).await;
    expect(&replaced, OK);
    let replaced = replaced.json();
    assert_eq!(replaced["status"], "updated");
    assert_eq!(replaced["id"], "Attachments/Upload.png");
    assert_eq!(replaced["revision"], image_revision(&second));
    assert_eq!(fixture.read("Attachments/Upload.png"), second);
}

#[tokio::test]
async fn upload_refuses_bad_headers_and_keeps_the_url_usable() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let small = ImageConfig {
        max_write_bytes: 4096,
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(small).await;
    let url = fixture.upload("Attachments/Type.png", None).await;
    let bytes = png([30, 31, 32]);
    assert!(bytes.len() < 4096);
    expect(
        &fixture.put_image(&url, "image/jpeg", bytes.clone()).await,
        BAD,
    );
    expect(
        &fixture
            .put_upload(&url, None, &[], Body::from(bytes.clone()))
            .await,
        BAD,
    );
    assert!(!fixture.exists("Attachments/Type.png"));
    expect(
        &fixture.put_image(&url, "image/png", bytes.clone()).await,
        OK,
    );
    assert_eq!(fixture.read("Attachments/Type.png"), bytes);
    let url = fixture.upload("Attachments/Length.png", None).await;
    let over = [("content-length", "4097")];
    let reply = fixture
        .put_upload(&url, Some("image/png"), &over, Body::from(bytes.clone()))
        .await;
    expect(&reply, TOO_LARGE);
    assert!(!fixture.exists("Attachments/Length.png"));
    expect(
        &fixture.put_image(&url, "image/png", bytes.clone()).await,
        OK,
    );
    assert_eq!(fixture.read("Attachments/Length.png"), bytes);
}

#[tokio::test]
async fn upload_refuses_chunked_oversize_wrong_bytes_and_pixel_limit() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let small = ImageConfig {
        max_write_bytes: 64,
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(small).await;
    let url = fixture.upload("Attachments/Chunked.png", None).await;
    let chunks = vec![
        Ok::<_, std::io::Error>(Bytes::from(vec![0u8; 40])),
        Ok::<_, std::io::Error>(Bytes::from(vec![0u8; 40])),
    ];
    let stream = tokio_stream::iter(chunks);
    let reply = fixture
        .put_upload(&url, Some("image/png"), &[], Body::from_stream(stream))
        .await;
    expect(&reply, TOO_LARGE);
    assert!(!fixture.exists("Attachments/Chunked.png"));
    fixture
        .store
        .set_image_settings(ImageConfig::default())
        .await;
    let url = fixture.upload("Attachments/WrongBytes.png", None).await;
    let jpeg = encoded("jpg", [33, 34, 35]);
    expect(&fixture.put_image(&url, "image/png", jpeg).await, BAD);
    assert!(!fixture.exists("Attachments/WrongBytes.png"));
    let small = ImageConfig {
        max_long_side: 1,
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(small).await;
    let url = fixture.upload("Attachments/Huge.png", None).await;
    let huge = image_bytes(image::ImageFormat::Png, 1600, 1, [36, 37, 38]);
    expect(&fixture.put_image(&url, "image/png", huge).await, BAD);
    assert!(!fixture.exists("Attachments/Huge.png"));
}

#[tokio::test]
async fn upload_rechecks_policy_revision_and_create_race() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let url = fixture.upload("Attachments/Policy.png", None).await;
    let read_only = AccessPolicy {
        read: vec![allow_all()],
        ..AccessPolicy::default()
    };
    fixture.policy(read_only).await;
    expect(
        &fixture
            .put_image(&url, "image/png", png([40, 41, 42]))
            .await,
        FORBIDDEN,
    );
    assert!(!fixture.exists("Attachments/Policy.png"));
    fixture.policy(full_policy()).await;
    let original = png([43, 44, 45]);
    let changed = png([46, 47, 48]);
    fixture.image("Attachments/Replace.png", &original);
    let rev = image_revision(&original);
    let url = fixture.upload("Attachments/Replace.png", Some(&rev)).await;
    fixture.write("Attachments/Replace.png", &changed);
    let stale = fixture
        .put_image(&url, "image/png", png([49, 50, 51]))
        .await;
    expect(&stale, STALE);
    assert_eq!(fixture.read("Attachments/Replace.png"), changed);
    let url = fixture.upload("Attachments/Race.png", None).await;
    let appeared = png([55, 56, 57]);
    fixture.write("Attachments/Race.png", &appeared);
    let conflict = fixture
        .put_image(&url, "image/png", png([52, 53, 54]))
        .await;
    expect(&conflict, CONFLICT);
    assert_eq!(fixture.read("Attachments/Race.png"), appeared);
}

#[tokio::test]
async fn tool_refuses_bad_upload_targets_and_hides_the_tool_without_write_rights() {
    let fixture = fixture().await;
    let tools = fixture.mcp_tools("reader").await;
    assert!(
        !tools.contains(&"create_image_upload_url".into()),
        "{tools:?}"
    );
    assert!(!tools.contains(&"create_vault_file".into()), "{tools:?}");
    assert!(!tools.contains(&"edit_vault_file".into()), "{tools:?}");
    let admin_tools = fixture.mcp_tools("admin").await;
    assert!(
        admin_tools.contains(&"create_image_upload_url".into()),
        "{admin_tools:?}"
    );
    let path = |p: &str| json!({"path": p});
    let payload = fixture
        .mcp_tool("create_image_upload_url", path("Attachments/icon.svg"))
        .await;
    error(&payload, 400);
    error(
        &fixture
            .mcp_tool("create_image_upload_url", path("Attachments/Note.md"))
            .await,
        400,
    );
    let one = AccessMatcher {
        path_prefix: Some("Attachments/".into()),
        ..Default::default()
    };
    fixture
        .policy(policy_with("create", vec![AccessRule::allow(one)]))
        .await;
    error(
        &fixture
            .mcp_tool("create_image_upload_url", path("Elsewhere/Pic.png"))
            .await,
        403,
    );
    fixture.policy(full_policy()).await;
    error(
        &fixture
            .mcp_tool("create_image_upload_url", path("Missing/Pic.png"))
            .await,
        400,
    );
    fixture.mkdir("Attachments");
    fixture.image("Attachments/Exists.png", &png([60, 61, 62]));
    error(
        &fixture
            .mcp_tool("create_image_upload_url", path("Attachments/Exists.png"))
            .await,
        428,
    );
    let stale = json!({"path": "Attachments/Exists.png", "expected_revision": "v1:sha256:stale"});
    error(
        &fixture.mcp_tool("create_image_upload_url", stale).await,
        412,
    );
}

#[rustfmt::skip]
#[tokio::test]
async fn policy_rules_decide_image_create_edit_rename_delete_and_move() {
    let fixture = fixture().await;
    for dir in ["Attachments", "Rename", "Delete", "Move", "Dest"] { fixture.mkdir(dir); }
    let p = png([70, 71, 72]);
    let j = encoded("jpg", [73, 74, 75]);
    let rev = image_revision(&p);
    let jrev = image_revision(&j);
    let create = [
        (vec![ext_rule(&["md"])], "Attachments/CreateMd.png", &p, FORBIDDEN),
        (vec![ext_rule(&["png"])], "Attachments/CreatePng.png", &p, OK),
        (vec![ext_rule(&["png"])], "Attachments/CreateJpg.jpg", &j, FORBIDDEN),
        (vec![allow_all()], "Attachments/CreateAny.png", &p, OK),
    ];
    for (rules, path, bytes, code) in create { fixture.policy(policy_with("create", rules)).await; fixture.create_is(path, bytes, code).await; }
    assert!(!fixture.exists("Attachments/CreateMd.png"));
    assert!(!fixture.exists("Attachments/CreateJpg.jpg"));

    for path in ["Attachments/EditMd.png", "Attachments/EditPng.png", "Attachments/EditAny.png"] { fixture.image(path, &p); }
    fixture.image("Attachments/EditJpg.jpg", &j);
    let edit = [
        (vec![ext_rule(&["md"])], "Attachments/EditMd.png", png([76, 77, 78]), rev.clone(), FORBIDDEN),
        (vec![ext_rule(&["png"])], "Attachments/EditPng.png", png([79, 80, 81]), rev.clone(), OK),
        (vec![ext_rule(&["png"])], "Attachments/EditJpg.jpg", encoded("jpg", [82, 83, 84]), jrev.clone(), FORBIDDEN),
        (vec![allow_all()], "Attachments/EditAny.png", png([85, 86, 87]), rev.clone(), OK),
    ];
    for (rules, path, bytes, revision, code) in edit { fixture.policy(policy_with("edit", rules)).await; fixture.replace_is(path, &bytes, &revision, code).await; }
    assert_eq!(fixture.read("Attachments/EditMd.png"), p);

    fixture.image("Rename/FromMd.png", &p); fixture.image("Rename/PngFile.png", &p);
    fixture.image("Rename/JpgFile.jpg", &j); fixture.image("Rename/AnyFile.png", &p);
    let rename = [
        (vec![ext_rule(&["md"])], "Rename/FromMd.png", "Refused", FORBIDDEN),
        (vec![ext_rule(&["png"])], "Rename/PngFile.png", "PngRenamed", ACCEPTED),
        (vec![ext_rule(&["png"])], "Rename/JpgFile.jpg", "JpgRenamed", FORBIDDEN),
        (vec![allow_all()], "Rename/AnyFile.png", "AnyRenamed", ACCEPTED),
    ];
    for (rules, id, name, code) in rename { fixture.policy(policy_with("rename", rules)).await; fixture.rename_is(id, name, code).await; }
    assert!(fixture.exists("Rename/FromMd.png")); assert!(fixture.exists("Rename/PngRenamed.png"));
    assert!(fixture.exists("Rename/JpgFile.jpg")); assert!(fixture.exists("Rename/AnyRenamed.png"));

    for path in ["Delete/FromMd.png", "Delete/PngFile.png", "Delete/JpgFile.jpg", "Delete/AnyFile.png"] { fixture.image(path, &p); }
    let delete = [
        (vec![ext_rule(&["md"])], "Delete/FromMd.png", rev.clone(), FORBIDDEN),
        (vec![ext_rule(&["png"])], "Delete/PngFile.png", rev.clone(), OK),
        (vec![ext_rule(&["png"])], "Delete/JpgFile.jpg", jrev.clone(), FORBIDDEN),
        (vec![allow_all()], "Delete/AnyFile.png", rev.clone(), OK),
    ];
    for (rules, id, revision, code) in delete { fixture.policy(policy_with("delete", rules)).await; fixture.delete_is(id, revision, code).await; }
    assert!(fixture.exists("Delete/FromMd.png")); assert!(!fixture.exists("Delete/PngFile.png"));
    assert!(fixture.exists("Delete/JpgFile.jpg")); assert!(!fixture.exists("Delete/AnyFile.png"));

    fixture.image("Move/Photo.png", &p); fixture.image("Move/Denied.png", &p);
    let unconditional = AccessRule::allow(AccessMatcher::default());
    fixture.policy(policy_with("move", vec![unconditional])).await;
    fixture.move_is("Move/Photo.png", "Dest", ACCEPTED).await;
    assert!(fixture.exists("Dest/Photo.png"));
    let deny = AccessRule::deny(AccessMatcher { path_glob: Some("**/*.png".into()), ..Default::default() });
    fixture.policy(policy_with("move", vec![allow_all(), deny])).await;
    fixture.move_is("Move/Denied.png", "Dest", FORBIDDEN).await;
    assert!(fixture.exists("Move/Denied.png")); assert!(!fixture.exists("Dest/Denied.png"));

    let tag_only = [
        AccessMatcher { tags_any: vec!["project".into()], ..Default::default() },
        AccessMatcher { tags_all: vec!["project".into()], ..Default::default() },
        AccessMatcher { tag_patterns: vec!["project".into()], ..Default::default() },
    ];
    for (index, matcher) in tag_only.into_iter().enumerate() {
        fixture.policy(policy_with("create", vec![AccessRule::allow(matcher)])).await;
        let path = format!("Attachments/TagOnly{index}.png");
        fixture.create_is(&path, &p, FORBIDDEN).await;
        assert!(!fixture.exists(&path));
    }
}

#[rustfmt::skip]
#[tokio::test]
async fn hidden_embed_makes_image_writes_look_missing_and_blocks_hidden_names() {
    let fixture = fixture().await;
    for dir in ["Private", "Shared", "Public", "Dest"] { fixture.mkdir(dir); }
    fixture.project("Private/Secret.md", "# Secret\n\n![[Shared/Photo.png]]\n").await;
    let hidden = png([90, 91, 92]);
    let replacement = png([93, 94, 95]);
    let other = png([96, 97, 98]);
    fixture.image("Shared/Photo.png", &hidden);
    fixture.image("Public/Photo.png", &other);
    fixture.image("Shared/Other.png", &other);
    let rev = image_revision(&hidden);
    let path = "Shared/Photo.png";
    expect(&fixture.get("/api/v1/vault-files/Shared/Photo.png", "limited").await, NOT_FOUND);
    expect(&fixture.replace_b64("limited", path, &replacement, Some(&rev)).await, NOT_FOUND);
    assert_eq!(fixture.read(path), hidden);
    let del = json!({"id": path, "expected_revision": rev});
    fixture.post_is("/api/v1/vault-files/delete", "limited", del, NOT_FOUND).await;
    let mv = json!({"id": path, "to_folder": "Dest"});
    fixture.post_is("/api/v1/vault-files/move", "limited", mv, NOT_FOUND).await;
    let rn = json!({"id": path, "name": "Renamed"});
    fixture.post_is("/api/v1/vault-files/rename", "limited", rn, NOT_FOUND).await;
    assert_eq!(fixture.read(path), hidden);
    let replace = json!({"path": path, "expected_revision": rev});
    let reply = fixture.mcp_call("limited", "create_image_upload_url", replace, &[]).await;
    error(&reply.json(), 404);
    let mv = json!({"id": "Public/Photo.png", "to_folder": "Shared"});
    fixture.post_is("/api/v1/vault-files/move", "limited", mv, FORBIDDEN).await;
    assert_eq!(fixture.read("Public/Photo.png"), other);
    let rn = json!({"id": "Shared/Other.png", "name": "Photo"});
    fixture.post_is("/api/v1/vault-files/rename", "limited", rn, FORBIDDEN).await;
    assert_eq!(fixture.read("Shared/Other.png"), other);
    let folder = json!({"path": "Shared", "name": "MovedShared"});
    let reply = fixture.post("/api/v1/vault-folders/rename", "limited", folder).await;
    expect(&reply, FORBIDDEN);
    assert!(!reply.text().contains("Photo.png"), "{}", reply.text());
    assert!(!reply.text().contains("Other.png"), "{}", reply.text());
    assert_eq!(fixture.read(path), hidden);
    let create = || json!({"path": path});
    let reply = fixture.mcp_call("limited", "create_image_upload_url", create(), &[]).await;
    let existing_error = error(&reply.json(), 403);
    let existing_rest = fixture.create_b64("limited", path, &replacement).await;
    expect(&existing_rest, FORBIDDEN);
    let existing_rest = existing_rest.json();
    std::fs::remove_file(fixture.path(path)).unwrap();
    let reply = fixture.mcp_call("limited", "create_image_upload_url", create(), &[]).await;
    let absent_error = error(&reply.json(), 403);
    assert_eq!(existing_error, absent_error);
    let absent_rest = fixture.create_b64("limited", path, &replacement).await;
    expect(&absent_rest, FORBIDDEN);
    let absent_rest = absent_rest.json();
    assert_eq!(existing_rest, absent_rest);
}

#[tokio::test]
async fn moving_an_image_keeps_wikilink_markdown_canvas_and_relative_links_resolving() {
    let fixture = fixture().await;
    for dir in ["Attachments", "Archive"] {
        fixture.mkdir(dir);
    }
    let diagram = png([100, 101, 102]);
    fixture.image("Attachments/Diagram.png", &diagram);
    let note = "# Links\n\n![[Diagram.png]]\n\n![](Attachments/Diagram.png)\n\n![](../Attachments/Diagram.png)\n";
    fixture.project("Notes/Links.md", note).await;
    let canvas = json!({"nodes": [{"id": "n1", "type": "file", "file": "Attachments/Diagram.png", "x": 0, "y": 0, "width": 10, "height": 10}], "edges": []}).to_string();
    fixture.project("Boards/Links.canvas", &canvas).await;
    fixture
        .move_is("Attachments/Diagram.png", "Archive", ACCEPTED)
        .await;
    assert!(!fixture.exists("Attachments/Diagram.png"));
    assert_eq!(fixture.read("Archive/Diagram.png"), diagram);
    // The bytes on disk, because the image list below resolves links itself.
    assert_eq!(
        String::from_utf8(fixture.read("Notes/Links.md")).unwrap(),
        "# Links\n\n![[Diagram.png]]\n\n![](Archive/Diagram.png)\n\n![](../Archive/Diagram.png)\n"
    );
    let note = fixture.images("Notes/Links.md").await;
    assert_eq!(
        paths(&note),
        vec!["Archive/Diagram.png".to_string(); 3],
        "{note}"
    );
    let canvas = fixture.images("Boards/Links.canvas").await;
    assert_eq!(
        paths(&canvas),
        vec!["Archive/Diagram.png".to_string()],
        "{canvas}"
    );
}

#[tokio::test]
async fn moving_a_note_keeps_its_relative_image_embed_resolving() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    fixture.image("Attachments/Pic.png", &png([103, 104, 105]));
    fixture
        .project("Notes/Mover.md", "# Mover\n\n![](../Attachments/Pic.png)\n")
        .await;
    fixture.move_is("Notes/Mover.md", "", ACCEPTED).await;
    assert!(fixture.exists("Mover.md"));
    assert!(!fixture.exists("Notes/Mover.md"));
    let note = fixture.images("Mover.md").await;
    assert_eq!(
        paths(&note),
        vec!["Attachments/Pic.png".to_string()],
        "{note}"
    );
}

#[tokio::test]
async fn renamed_and_moved_folders_carry_images_and_their_notes_still_show_them() {
    let fixture = fixture().await;
    let topic_image = png([106, 107, 108]);
    let mobile_image = png([109, 110, 111]);
    fixture.image("Topic/TopicPhoto.png", &topic_image);
    fixture
        .project("Topic/Note.md", "# Topic\n\n![[Topic/TopicPhoto.png]]\n")
        .await;
    fixture.image("Mobile/MobilePhoto.png", &mobile_image);
    fixture
        .project(
            "Mobile/Note.md",
            "# Mobile\n\n![[Mobile/MobilePhoto.png]]\n",
        )
        .await;
    let rename = json!({"path": "Topic", "name": "Renamed"});
    let reply = fixture
        .post("/api/v1/vault-folders/rename", "admin", rename)
        .await;
    expect(&reply, ACCEPTED);
    assert!(!fixture.exists("Topic"));
    assert_eq!(fixture.read("Renamed/TopicPhoto.png"), topic_image);
    let note = fixture.images("Renamed/Note.md").await;
    assert_eq!(
        paths(&note),
        vec!["Renamed/TopicPhoto.png".to_string()],
        "{note}"
    );
    fixture.mkdir("Archive");
    let move_folder = json!({"path": "Mobile", "parent": "Archive"});
    let reply = fixture
        .post("/api/v1/vault-folders/move", "admin", move_folder)
        .await;
    expect(&reply, ACCEPTED);
    assert!(!fixture.exists("Mobile"));
    assert_eq!(fixture.read("Archive/Mobile/MobilePhoto.png"), mobile_image);
    let note = fixture.images("Archive/Mobile/Note.md").await;
    assert_eq!(
        paths(&note),
        vec!["Archive/Mobile/MobilePhoto.png".to_string()],
        "{note}"
    );
}

#[rustfmt::skip]
#[tokio::test]
async fn moving_a_folder_keeps_a_path_qualified_image_link_on_its_image() {
    let fixture = fixture().await;
    let moved = png([133, 134, 135]);
    let other = png([136, 137, 138]);
    fixture.image("Mobile/Photo.png", &moved);
    fixture.image("Other/Photo.png", &other);
    fixture.project("Mobile/Note.md", "# Mobile\n\n![[Mobile/Photo.png]]\n").await;
    fixture.mkdir("Archive");
    fixture.post_is("/api/v1/vault-folders/move", "admin", json!({"path": "Mobile", "parent": "Archive"}), ACCEPTED).await;
    assert_eq!(fixture.read("Archive/Mobile/Photo.png"), moved);
    let note = fixture.images("Archive/Mobile/Note.md").await;
    assert_eq!(paths(&note), vec!["Archive/Mobile/Photo.png".to_string()], "{note}");
}

#[tokio::test]
async fn rename_keeps_the_image_extension_and_refuses_other_ones() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let bytes = png([112, 113, 114]);
    fixture.image("Attachments/diagram.png", &bytes);
    fixture
        .rename_is("Attachments/diagram.png", "new name", ACCEPTED)
        .await;
    assert!(!fixture.exists("Attachments/diagram.png"));
    assert_eq!(fixture.read("Attachments/new name.png"), bytes);
    fixture
        .rename_is("Attachments/new name.png", "x.png", ACCEPTED)
        .await;
    assert_eq!(fixture.read("Attachments/x.png"), bytes);
    for name in ["x.jpg", "x.md"] {
        fixture.rename_is("Attachments/x.png", name, BAD).await;
        assert_eq!(fixture.read("Attachments/x.png"), bytes);
    }
}

#[tokio::test]
async fn an_image_can_be_created_at_the_vault_root() {
    let fixture = fixture().await;
    let bytes = png([115, 116, 117]);
    let created = fixture.create_ok("Photo.png", &bytes).await;
    assert_eq!(created["id"], "Photo.png");
    assert_eq!(created["revision"], image_revision(&bytes));
    assert_eq!(fixture.read("Photo.png"), bytes);
    assert_eq!(fixture.etag("Photo.png").await, created["revision"]);
}

#[tokio::test]
async fn image_settings_and_opaque_limit_refuse_writes() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let p = png([118, 119, 120]);
    let j = encoded("jpg", [121, 122, 123]);
    let disabled = ImageConfig {
        enabled: false,
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(disabled).await;
    fixture.create_is("Attachments/Disabled.png", &p, BAD).await;
    assert!(!fixture.exists("Attachments/Disabled.png"));
    let png_only = ImageConfig {
        types: vec!["png".into()],
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(png_only).await;
    fixture.create_is("Attachments/PngOnly.png", &p, OK).await;
    fixture.create_is("Attachments/JpgOnly.jpg", &j, BAD).await;
    assert!(!fixture.exists("Attachments/JpgOnly.jpg"));
    let small = ImageConfig {
        max_write_bytes: 10,
        ..ImageConfig::default()
    };
    fixture.store.set_image_settings(small).await;
    fixture
        .create_is("Attachments/TooLarge.png", &p, TOO_LARGE)
        .await;
    fixture
        .store
        .set_image_settings(ImageConfig::default())
        .await;
    let writes = WritesConfig {
        max_opaque_file_bytes: 4,
        ..WritesConfig::default()
    };
    fixture.store.set_writes_settings(writes).await;
    fixture
        .create_is("Attachments/opaque.bin", b"1234567890", TOO_LARGE)
        .await;
    assert!(!fixture.exists("Attachments/opaque.bin"));
}

#[tokio::test]
async fn tag_changes_on_an_image_are_refused_single_and_in_a_batch() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let bytes = png([124, 125, 126]);
    fixture.image("Attachments/Tagged.png", &bytes);
    let rev = image_revision(&bytes);
    let single =
        json!({"id": "Attachments/Tagged.png", "add": ["space/work"], "expected_revision": rev});
    expect(
        &fixture
            .post("/api/v1/vault-files/tags", "admin", single)
            .await,
        BAD,
    );
    assert_eq!(fixture.read("Attachments/Tagged.png"), bytes);
    let batch = json!({"items": [{"op": "update_tags", "id": "Attachments/Tagged.png", "add": ["space/work"], "expected_revision": rev}]});
    expect(
        &fixture.post("/api/v1/vault-changes", "admin", batch).await,
        BAD,
    );
    assert_eq!(fixture.read("Attachments/Tagged.png"), bytes);
}

#[tokio::test]
async fn bytes_that_are_not_the_declared_image_type_are_refused() {
    let fixture = fixture().await;
    fixture.mkdir("Attachments");
    let mut truncated = image_bytes(image::ImageFormat::Png, 64, 64, [127, 128, 129]);
    truncated.truncate(truncated.len() / 2);
    let cases = [
        (
            "Attachments/Text.png",
            b"this is plain text, not an image".to_vec(),
        ),
        (
            "Attachments/Svg.png",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec(),
        ),
        ("Attachments/Truncated.png", truncated),
        ("Attachments/GifAsPng.png", encoded("gif", [130, 131, 132])),
    ];
    for (path, bytes) in cases {
        expect(&fixture.create_b64("admin", path, &bytes).await, BAD);
        assert!(!fixture.exists(path), "{path} was written");
    }
}
