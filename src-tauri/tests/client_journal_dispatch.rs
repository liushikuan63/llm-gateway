//! R161: ordinary HTTP dispatch must commit its journal intent before POST and
//! link only its exact intent IDs in the eventual audit transaction.
//!
//! Every control owns a WAL database, a separate read-only observer, a gateway
//! listener and a loopback upstream. No account runtime, real key or service is
//! involved. Journal-only refusal leaves session/request storage writable;
//! whole-database read-only mode would fail too early to prove this contract.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use axum::body::{Body, Bytes};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::FutureExt;
use llm_gateway_lib::config::{AppConfig, AuthFailureMode, RoutingStrategy};
use llm_gateway_lib::db::repo::client_usage_journal;
use llm_gateway_lib::db::{repo, Db};
use llm_gateway_lib::domain::Provider;
use llm_gateway_lib::proxy::server::GatewayState;
use llm_gateway_lib::proxy_control::gateway::GatewayService;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;
use tokio::time::{timeout, Instant};

const KEY: &str = "r161-owned-loopback-key";
const MODEL: &str = "owned-physical";
// A shared valid trace also proves that concurrent owners are not linked by trace.
const TRACE: &str = "c31d28491bfa40109ead2f21dfdc3210";
const AUDIT_FAILED: &str = "网关审计写入失败，部分请求记录未保存";
const REFUSAL_TRIGGER: &str = "CREATE TRIGGER r161_journal_refusal BEFORE INSERT ON usage_attempt_journal_v2 BEGIN SELECT RAISE(ABORT, 'r161_owned_journal_refusal'); END";
const DEADLINE: Duration = Duration::from_secs(12);

#[derive(Clone, Debug, Serialize)]
struct Intent {
    id: String,
    scope: String,
    kind: String,
    audit: Option<i64>,
    known_not_sent: i64,
}

async fn intents(pool: &SqlitePool) -> Result<Vec<Intent>> {
    let rows = sqlx::query_as::<_, (String, String, String, Option<i64>, i64)>(
        "SELECT attempt_id,scope_id,kind,audit_request_id,known_not_sent FROM usage_attempt_journal_v2 ORDER BY attempt_id",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, scope, kind, audit, known_not_sent)| Intent {
            id,
            scope,
            kind,
            audit,
            known_not_sent,
        })
        .collect())
}

#[derive(Clone, Debug, Serialize)]
struct Audit {
    id: i64,
    session: String,
    status: i64,
    trace: Option<String>,
    attempts: Value,
}

async fn audits(pool: &SqlitePool, session: &str) -> Result<Vec<Audit>> {
    let rows = sqlx::query_as::<_, (i64, String, i64, Option<String>, Option<String>)>(
        "SELECT id,session_id,status,trace_id,attempts_json FROM requests WHERE session_id=? ORDER BY id",
    )
    .bind(session)
    .fetch_all(pool)
    .await?;
    rows.into_iter()
        .map(|(id, session, status, trace, attempts)| {
            Ok(Audit {
                id,
                session,
                status,
                trace,
                attempts: serde_json::from_str(attempts.as_deref().unwrap_or("[]"))?,
            })
        })
        .collect()
}

async fn sentinel(pool: &SqlitePool, session: &str) -> Result<i64> {
    Ok(sqlx::query(
        "INSERT INTO requests(ts,session_id,requested_model,status,trace_id) VALUES(?,?,?,?,?)",
    )
    .bind(chrono::Utc::now().timestamp())
    .bind(session)
    .bind("owned-sentinel")
    .bind(200_i64)
    .bind(format!("trace-{session}"))
    .execute(pool)
    .await?
    .last_insert_rowid())
}

#[derive(Clone, Copy, Debug)]
enum Behavior {
    Healthy,
    Fallback,
    AllFail,
    HeldStream,
    LinkConflict,
}

#[derive(Clone, Debug, Serialize)]
struct PostObservation {
    target: String,
    label: String,
    stream: bool,
    committed_before_post: Vec<Intent>,
}

#[derive(Clone)]
struct Mock {
    behavior: Behavior,
    db: Db,
    observer: SqlitePool,
    posts: Arc<tokio::sync::Mutex<Vec<PostObservation>>>,
    errors: Arc<Mutex<Vec<String>>>,
    gates: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    stream_drops: Arc<AtomicUsize>,
    conflict: Arc<Mutex<Option<(String, i64)>>>,
}

struct StreamLifetime(Arc<AtomicUsize>);
impl Drop for StreamLifetime {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

async fn upstream(
    Path(target): Path<String>,
    State(mock): State<Mock>,
    Json(body): Json<Value>,
) -> Response {
    match upstream_checked(&mock, &target, &body).await {
        Ok(response) => response,
        Err(error) => {
            mock.errors.lock().unwrap().push(format!("{error:#}"));
            (StatusCode::INTERNAL_SERVER_ERROR, "owned fixture error").into_response()
        }
    }
}

async fn upstream_checked(mock: &Mock, target: &str, body: &Value) -> Result<Response> {
    ensure!(
        body["model"] == MODEL,
        "fixture received unexpected physical model"
    );
    let label = body["messages"]
        .as_array()
        .and_then(|messages| messages.last())
        .and_then(|message| message["content"].as_str())
        .context("fixture expected final string user message")?
        .to_owned();
    let streaming = body["stream"] == true;
    // Serialize observation only, not gateway work. A distinct read-only pool
    // must see the committed rows before this handler answers the physical POST.
    let mut posts = mock.posts.lock().await;
    let seen: HashSet<String> = posts
        .iter()
        .flat_map(|post| post.committed_before_post.iter().map(|row| row.id.clone()))
        .collect();
    let fresh: Vec<Intent> = intents(&mock.observer)
        .await?
        .into_iter()
        .filter(|row| !seen.contains(&row.id))
        .collect();
    posts.push(PostObservation {
        target: target.into(),
        label: label.clone(),
        stream: streaming,
        committed_before_post: fresh.clone(),
    });
    drop(posts);

    if matches!(mock.behavior, Behavior::LinkConflict) && target == "second" {
        let unrelated = sentinel(mock.db.pool(), "r161-conflicting-owner").await?;
        if let [row] = fresh.as_slice() {
            client_usage_journal::link_audit(&mock.db, &row.id, unrelated).await?;
            *mock.conflict.lock().unwrap() = Some((row.id.clone(), unrelated));
        }
        // On the old production path fresh is empty. Do not invent an intent:
        // the missing pre-send row itself remains the effective red control.
    }
    if matches!(mock.behavior, Behavior::AllFail)
        || (target == "first"
            && matches!(mock.behavior, Behavior::Fallback | Behavior::LinkConflict))
    {
        return Ok((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error":{"message":"owned 500"}})),
        )
            .into_response());
    }
    if !streaming {
        return Ok(Json(json!({
            "id":"r161-buffered", "object":"chat.completion", "model":MODEL,
            "choices":[{"index":0,"message":{"role":"assistant","content":format!("reply-{label}")},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}
        })).into_response());
    }
    let first = format!(
        "data: {}\n\n",
        json!({"id":"r161-stream","model":MODEL,"choices":[{"index":0,"delta":{"content":format!("reply-{label}")},"finish_reason":null}]})
    );
    let terminal = format!(
        "data: {}\n\ndata: [DONE]\n\n",
        json!({"id":"r161-stream","model":MODEL,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})
    );
    if !matches!(mock.behavior, Behavior::HeldStream) {
        return Ok(([("content-type", "text/event-stream")], first + &terminal).into_response());
    }
    let gate = Arc::new(Semaphore::new(0));
    mock.gates.lock().unwrap().insert(label, gate.clone());
    let lifetime = StreamLifetime(mock.stream_drops.clone());
    let errors = mock.errors.clone();
    let stream = async_stream::stream! {
        let _lifetime = lifetime;
        yield Ok::<Bytes, Infallible>(Bytes::from(first));
        let until = Instant::now() + DEADLINE;
        loop {
            tokio::select! {
                permit = gate.acquire() => {
                    if let Ok(permit) = permit { permit.forget(); }
                    break;
                }
                _ = tokio::time::sleep_until(until) => {
                    errors.lock().unwrap().push("owned held stream deadline expired".into());
                    break;
                }
                _ = tokio::time::sleep(Duration::from_millis(20)) => {
                    // Heartbeats make downstream disconnect observable without
                    // completing the stream or manufacturing usage evidence.
                    yield Ok::<Bytes, Infallible>(Bytes::from_static(b": r161-owned-pending\n\n"));
                }
            }
        }
        yield Ok::<Bytes, Infallible>(Bytes::from(terminal));
    };
    Ok((
        [("content-type", "text/event-stream")],
        Body::from_stream(stream),
    )
        .into_response())
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Cleanup {
    gateway_stopped: bool,
    audit_drain_completed: bool,
    expected_audit_failure: bool,
    mock_stopped: bool,
    pools_closed: usize,
    pool_sizes: Vec<Value>,
    owned_dir_removed: bool,
    errors: Vec<String>,
}

struct Owned {
    dir: PathBuf,
    db: Db,
    observer: SqlitePool,
    state: Arc<GatewayState>,
    service: GatewayService,
    mock: Mock,
    upstream: Option<JoinHandle<()>>,
    base: String,
    client: reqwest::Client,
    stopped: Option<(bool, bool, bool, Option<String>)>,
}

impl Drop for Owned {
    fn drop(&mut self) {
        if let Some(task) = &self.upstream {
            task.abort();
        }
    }
}

impl Owned {
    async fn start(behavior: Behavior) -> Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(DEADLINE)
            .build()?;
        let dir = std::env::temp_dir().join(format!("llmgw-r161-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir)?;
        let path = dir.join("owned.sqlite");
        let db = match Db::connect_path(&path).await {
            Ok(db) => db,
            Err(error) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(error.context("owned WAL database creation"));
            }
        };
        let observer = match SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .read_only(true)
                    .create_if_missing(false)
                    .busy_timeout(Duration::from_secs(5)),
            )
            .await
        {
            Ok(pool) => pool,
            Err(error) => {
                db.pool().close().await;
                let _ = std::fs::remove_dir_all(&dir);
                return Err(error.into());
            }
        };
        let mock = Mock {
            behavior,
            db: db.clone(),
            observer: observer.clone(),
            posts: Default::default(),
            errors: Default::default(),
            gates: Default::default(),
            stream_drops: Default::default(),
            conflict: Default::default(),
        };
        let mut cfg = AppConfig {
            bind: "127.0.0.1".into(),
            port: 0,
            unified_key: KEY.into(),
            routing_strategy: RoutingStrategy::Priority,
            failover_enabled: true,
            max_fallback_attempts: 3,
            upstream_timeout_secs: 15,
            ..Default::default()
        };
        cfg.cache.enabled = false;
        cfg.dedup.mode = llm_gateway_lib::proxy::dedup::DedupMode::Off;
        cfg.smart_routing.enabled = false;
        cfg.smart_routing.prompt_refine.enabled = false;
        cfg.search.enabled = false;
        cfg.compact_threshold_tokens = u32::MAX;
        cfg.telemetry.otlp.endpoint.clear();
        cfg.auth_failure.mode = AuthFailureMode::SkipAndDisable;
        cfg.auth_failure.confirm_retries = 1;
        let state = Arc::new(GatewayState::new(db.clone(), cfg));
        let service = GatewayService::new(state.clone());
        let mut owned = Self {
            dir,
            db,
            observer,
            state,
            service,
            mock,
            upstream: None,
            base: String::new(),
            client,
            stopped: None,
        };
        let started = owned.start_listeners().await;
        if let Err(error) = started {
            let cleanup = owned.finish(false).await;
            return Err(anyhow!(
                "owned setup: {error:#}; cleanup={}",
                serde_json::to_string(&cleanup)?
            ));
        }
        Ok(owned)
    }

    async fn start_listeners(&mut self) -> Result<()> {
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(self.db.pool())
            .await?;
        ensure!(
            mode.eq_ignore_ascii_case("wal"),
            "fixture must own a WAL database"
        );
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        for (id, priority) in [("first", 0), ("second", 1)] {
            let provider: Provider = serde_json::from_value(json!({
                "id":id,"name":id,"base_url":format!("{origin}/{id}/v1"),
                "api_key_enc":"","dialect":"openai","enabled":true,"priority":priority,
                "rpm_limit":0,"intelligence":50,"runtime_id":null,
                "created_at":"2026-10-20T00:00:00Z","updated_at":"2026-10-20T00:00:00Z",
                "models":[{"alias":"owned-model","upstream":MODEL,"enabled":true,"context_window":32768,
                "supports_tools":false,"supports_vision":false,"supports_audio":false,"supports_video":false,
                "supports_thinking":false,"supports_stream":true,"model_type":"chat","price":null,"overrides":null}]
            }))?;
            repo::upsert_provider(self.db.pool(), &provider).await?;
        }
        self.state.reload_providers().await?;
        let app = Router::new()
            .route("/:target/v1/chat/completions", post(upstream))
            .with_state(self.mock.clone());
        let errors = self.mock.errors.clone();
        self.upstream = Some(tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app).await {
                errors
                    .lock()
                    .unwrap()
                    .push(format!("owned mock serve: {error}"));
            }
        }));
        let status = self
            .service
            .set_enabled(true)
            .await
            .map_err(anyhow::Error::msg)?;
        ensure!(
            status.running && status.last_error.is_none(),
            "owned listener not ready: {status:?}"
        );
        let address: std::net::SocketAddr =
            status.bound_addr.context("owned bound address")?.parse()?;
        ensure!(
            address.ip().is_loopback() && address.port() != 0,
            "owned listener address"
        );
        self.base = format!("http://{address}");
        Ok(())
    }

    async fn request(&self, session: &str, stream: bool) -> Result<reqwest::Response> {
        Ok(self.client.post(format!("{}/v1/chat/completions", self.base))
            .bearer_auth(KEY).header("x-session-id", session).header("x-trace-id", TRACE)
            .json(&json!({"model":"owned-model","messages":[{"role":"user","content":session}],"stream":stream,"max_tokens":16}))
            .send().await?)
    }

    fn release(&self, session: &str) -> Result<()> {
        let gates = self.mock.gates.lock().unwrap();
        gates
            .get(session)
            .context("owned stream gate not reached")?
            .add_permits(1);
        Ok(())
    }

    async fn stop(&mut self, allow_audit_failure: bool) {
        if self.stopped.is_some() {
            return;
        }
        let stopped = timeout(DEADLINE, self.service.set_enabled(false)).await;
        self.stopped = Some(match stopped {
            Ok(Ok(status)) => {
                let expected =
                    allow_audit_failure && status.last_error.as_deref() == Some(AUDIT_FAILED);
                let drained = status.last_error.is_none() || expected;
                (
                    !status.running,
                    drained,
                    expected,
                    if drained { None } else { status.last_error },
                )
            }
            other => (
                false,
                false,
                false,
                Some(format!("owned gateway stop/drain: {other:?}")),
            ),
        });
    }

    async fn finish(&mut self, allow_audit_failure: bool) -> Cleanup {
        // Release only owned mock gates, then stop gateway/audits before pools.
        for gate in self.mock.gates.lock().unwrap().values() {
            gate.add_permits(1);
        }
        self.stop(allow_audit_failure).await;
        let (gateway_stopped, audit_drain_completed, expected_audit_failure, error) =
            self.stopped.clone().unwrap();
        let mut cleanup = Cleanup {
            gateway_stopped,
            audit_drain_completed,
            expected_audit_failure,
            ..Default::default()
        };
        if let Some(error) = error {
            cleanup.errors.push(error);
        }
        if let Some(mut task) = self.upstream.take() {
            task.abort();
            cleanup.mock_stopped = matches!(timeout(Duration::from_secs(5), &mut task).await, Ok(Err(ref error)) if error.is_cancelled());
        } else {
            cleanup.mock_stopped = true;
        }
        for (name, pool) in [("observer", &self.observer), ("writer", self.db.pool())] {
            // Only this fixture's stopped listener/audits/mock may use the pools.
            // Hold every permit before any pool close, so SQLx's asynchronous
            // returns must settle even on the multi-thread test runtime. Explicit
            // connection close awaits each SQLite worker's shutdown confirmation.
            // This fixture-only barrier may open unused slots; min_connections=0
            // prevents replacement. Never retry close or delete after a failure.
            let initial_size = pool.size();
            let configured_max = pool.options().get_max_connections();
            let expected_max = if name == "writer" { 8 } else { 1 };
            let mut acquired_connections = 0_u32;
            let mut explicit_closed_connections = 0_u32;
            let mut acquire_barrier_reached = false;
            let mut first_size = None;
            let mut close_completed = false;
            let result = timeout(Duration::from_secs(10), async {
                ensure!(
                    gateway_stopped && audit_drain_completed && cleanup.mock_stopped,
                    "owned query producers have not all stopped"
                );
                ensure!(
                    !pool.is_closed(),
                    "owned pool closed before acquire barrier"
                );
                ensure!(
                    configured_max == expected_max,
                    "owned {name} pool max changed: expected={expected_max} actual={configured_max}"
                );
                ensure!(
                    pool.options().get_min_connections() == 0,
                    "owned pool must not replenish connections"
                );
                let mut connections = Vec::with_capacity(configured_max as usize);
                for _ in 0..configured_max {
                    connections.push(pool.acquire().await.context("owned acquire barrier")?);
                    acquired_connections += 1;
                }
                acquire_barrier_reached = true;
                for connection in connections {
                    connection
                        .close()
                        .await
                        .context("owned explicit connection close")?;
                    explicit_closed_connections += 1;
                }
                pool.close().await;
                first_size = Some(pool.size());
                close_completed = true;
                ensure!(
                    pool.is_closed() && pool.size() == 0,
                    "owned pool not empty after explicit closes"
                );
                Ok::<(), anyhow::Error>(())
            })
            .await;
            let completed = matches!(result, Ok(Ok(())));
            match result {
                Ok(Ok(())) => (),
                Ok(Err(error)) => cleanup
                    .errors
                    .push(format!("owned {name} pool acquire/close: {error:#}")),
                Err(_) => cleanup.errors.push(format!(
                    "owned {name} pool acquire/close exceeded 10 seconds"
                )),
            }
            let final_size = pool.size();
            let is_closed = pool.is_closed();
            cleanup.pool_sizes.push(json!({
                "pool":name,"firstSize":first_size,"finalSize":final_size,
                "secondClose":false,"closeCompleted":close_completed,"isClosed":is_closed,
                "initialSize":initial_size,"configuredMax":configured_max,
                "acquiredConnections":acquired_connections,"explicitClosedConnections":explicit_closed_connections,
                "acquireBarrierReached":acquire_barrier_reached
            }));
            if completed
                && acquire_barrier_reached
                && acquired_connections == configured_max
                && explicit_closed_connections == configured_max
                && close_completed
                && is_closed
                && final_size == 0
            {
                cleanup.pools_closed += 1;
            } else {
                cleanup.errors.push(format!(
                    "owned {name} pool close incomplete: completed={completed} acquired={acquired_connections}/{configured_max} explicit_closed={explicit_closed_connections} barrier_reached={acquire_barrier_reached} close_completed={close_completed} is_closed={is_closed} first_size={first_size:?} final_size={final_size}"
                ));
            }
        }
        cleanup
            .errors
            .extend(self.mock.errors.lock().unwrap().clone());
        if cleanup.pools_closed == 2 {
            match std::fs::remove_dir_all(&self.dir) {
                Ok(()) => cleanup.owned_dir_removed = !self.dir.exists(),
                Err(error) => cleanup
                    .errors
                    .push(format!("owned directory removal: {error}")),
            }
        }
        cleanup
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaseResult {
    label: String,
    observation: Value,
    target_failures: Vec<String>,
    fixture_error: Option<String>,
    cleanup: Cleanup,
}

type CaseFuture<'a> = Pin<Box<dyn Future<Output = Result<(Value, Vec<String>)>> + Send + 'a>>;

async fn run_case<F>(
    label: &str,
    behavior: Behavior,
    allow_audit_failure: bool,
    check: F,
) -> CaseResult
where
    F: for<'a> FnOnce(&'a mut Owned) -> CaseFuture<'a>,
{
    let mut owned = match Owned::start(behavior).await {
        Ok(owned) => owned,
        Err(error) => {
            return CaseResult {
                label: label.into(),
                observation: Value::Null,
                target_failures: vec![],
                fixture_error: Some(format!("{error:#}")),
                cleanup: Cleanup::default(),
            };
        }
    };
    let checked = std::panic::AssertUnwindSafe(check(&mut owned))
        .catch_unwind()
        .await;
    let (observation, target_failures, fixture_error) = match checked {
        Ok(Ok((observation, failures))) => (observation, failures, None),
        Ok(Err(error)) => (Value::Null, vec![], Some(format!("{error:#}"))),
        Err(panic) => {
            let message = panic
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| panic.downcast_ref::<&str>().map(|text| (*text).to_owned()))
                .unwrap_or_else(|| "non-string panic".into());
            (
                Value::Null,
                vec![],
                Some(format!("fixture panic: {message}")),
            )
        }
    };
    let cleanup = owned.finish(allow_audit_failure).await;
    CaseResult {
        label: label.into(),
        observation,
        target_failures,
        fixture_error,
        cleanup,
    }
}

fn require(failures: &mut Vec<String>, condition: bool, message: &str) {
    if !condition {
        failures.push(message.to_owned());
    }
}

fn finish_test(test: &str, cases: Vec<CaseResult>) {
    let target_failures: Vec<&str> = cases
        .iter()
        .flat_map(|case| case.target_failures.iter().map(String::as_str))
        .collect();
    let fixture_errors: Vec<String> = cases
        .iter()
        .flat_map(|case| {
            case.fixture_error
                .iter()
                .cloned()
                .chain(case.cleanup.errors.iter().cloned())
        })
        .collect();
    let fixtures = cases.len();
    let gateway_stopped = cases
        .iter()
        .filter(|case| case.cleanup.gateway_stopped)
        .count();
    let audit_drains_completed = cases
        .iter()
        .filter(|case| case.cleanup.audit_drain_completed)
        .count();
    let expected_audit_failures = cases
        .iter()
        .filter(|case| case.cleanup.expected_audit_failure)
        .count();
    let mocks_stopped = cases
        .iter()
        .filter(|case| case.cleanup.mock_stopped)
        .count();
    let pools_closed: usize = cases.iter().map(|case| case.cleanup.pools_closed).sum();
    let owned_dirs_removed = cases
        .iter()
        .filter(|case| case.cleanup.owned_dir_removed)
        .count();
    let all_completed = gateway_stopped == fixtures
        && audit_drains_completed == fixtures
        && mocks_stopped == fixtures
        && pools_closed == fixtures * 2
        && owned_dirs_removed == fixtures
        && fixture_errors.is_empty();
    let passed = target_failures.is_empty() && all_completed;
    eprintln!(
        "R161_CLIENT_JOURNAL {}",
        json!({
            "test":test,"assertionsPassed":passed,"observations":cases,
            "targetFailures":target_failures,"fixtureErrors":fixture_errors,
            "cleanup":{"fixtures":fixtures,"gatewayStopped":gateway_stopped,
                "auditDrainsCompleted":audit_drains_completed,"expectedAuditFailures":expected_audit_failures,
                "mocksStopped":mocks_stopped,"poolsClosed":pools_closed,"ownedDirsRemoved":owned_dirs_removed,
                "allCompleted":all_completed,"otlpFlushClaimed":false}
        })
    );
    assert!(passed, "R161 journal assertions after all owned cleanup: {} ; fixture errors: {:?}; cleanup complete: {}", target_failures.join(" | "), fixture_errors, all_completed);
}

fn precommit_matches(posts: &[PostObservation], kind: &str, count: usize) -> bool {
    posts.len() == count && posts.iter().all(|post| {
        matches!(post.committed_before_post.as_slice(), [row] if row.kind == kind && row.audit.is_none() && row.known_not_sent == 0 && uuid::Uuid::parse_str(&row.id).is_ok() && uuid::Uuid::parse_str(&row.scope).is_ok())
    })
}

fn exact_links(
    posts: &[PostObservation],
    final_rows: &[Intent],
    rows: &[Audit],
    expected: usize,
) -> bool {
    let ids: HashSet<&str> = posts
        .iter()
        .flat_map(|post| post.committed_before_post.iter().map(|row| row.id.as_str()))
        .collect();
    let scopes: HashSet<&str> = posts
        .iter()
        .flat_map(|post| {
            post.committed_before_post
                .iter()
                .map(|row| row.scope.as_str())
        })
        .collect();
    rows.len() == 1
        && ids.len() == expected
        && scopes.len() == 1
        && final_rows.len() == expected
        && final_rows.iter().all(|row| {
            ids.contains(row.id.as_str())
                && row.audit == Some(rows[0].id)
                && row.known_not_sent == 0
        })
}

async fn complete_response(response: reqwest::Response, streaming: bool) -> Result<(u16, String)> {
    let status = response.status().as_u16();
    let body = response.text().await?;
    if status == 200 {
        ensure!(
            body.contains("reply-r161-"),
            "owned response lost its content"
        );
        if streaming {
            ensure!(body.contains("[DONE]"), "owned stream did not complete");
        }
    }
    Ok((status, body))
}

async fn healthy(owned: &mut Owned, streaming: bool) -> Result<(Value, Vec<String>)> {
    let session = if streaming {
        "r161-stream-healthy"
    } else {
        "r161-buffered-healthy"
    };
    let before = sentinel(owned.db.pool(), "r161-before-request").await?;
    let response = owned.request(session, streaming).await?;
    let (status, _) = complete_response(response, streaming).await?;
    owned.stop(false).await;
    let after = sentinel(owned.db.pool(), "r161-after-request").await?;
    let posts = owned.mock.posts.lock().await.clone();
    let rows = audits(&owned.observer, session).await?;
    let journal = intents(&owned.observer).await?;
    let kind = if streaming { "stream" } else { "buffered" };
    let mut failures = vec![];
    require(
        &mut failures,
        status == 200 && posts.len() == 1,
        "R161 healthy: one successful physical POST is required",
    );
    require(
        &mut failures,
        precommit_matches(&posts, kind, 1),
        "R161 healthy: committed intent must be visible before the physical POST",
    );
    require(
        &mut failures,
        exact_links(&posts, &journal, &rows, 1),
        "R161 healthy: exact precommitted intent must link to its own audit ID",
    );
    require(
        &mut failures,
        rows.len() == 1 && rows[0].id != before && rows[0].id != after && rows[0].status == 200,
        "R161 healthy: request audit must remain distinct from both sentinel rows",
    );
    Ok((
        json!({"mode":kind,"status":status,"posts":posts,"journal":journal,"audits":rows,"sentinelIds":[before,after]}),
        failures,
    ))
}

async fn refusal(owned: &mut Owned, streaming: bool) -> Result<(Value, Vec<String>)> {
    let session = if streaming {
        "r161-stream-refused"
    } else {
        "r161-buffered-refused"
    };
    // The extra trigger deliberately violates only the journal prerequisite.
    // It is not labelled an actual failed INSERT, nor a read-only whole DB.
    sqlx::query(REFUSAL_TRIGGER)
        .execute(owned.db.pool())
        .await?;
    let health_before = json!([
        owned.state.health.get("first", MODEL),
        owned.state.health.get("second", MODEL)
    ]);
    let response = owned.request(session, streaming).await?;
    let (status, body) = complete_response(response, streaming).await?;
    sqlx::query("DROP TRIGGER r161_journal_refusal")
        .execute(owned.db.pool())
        .await?;
    owned.stop(false).await;
    let writable_audit = sentinel(owned.db.pool(), "r161-refusal-writable-control").await?;
    let sessions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM sessions WHERE id=?")
        .bind(session)
        .fetch_one(&owned.observer)
        .await?;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let health_after = json!([
        owned.state.health.get("first", MODEL),
        owned.state.health.get("second", MODEL)
    ]);
    let error: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let mut failures = vec![];
    require(
        &mut failures,
        status == 503 && error["error"]["code"] == "client_usage_journal_unavailable",
        "R161 refusal: journal-only unavailability must return the fixed local 503 code",
    );
    require(
        &mut failures,
        posts.is_empty(),
        "R161 refusal: no provider or fallback POST may follow journal refusal",
    );
    require(
        &mut failures,
        journal.is_empty(),
        "R161 refusal: no intent may be fabricated after journal rejection",
    );
    require(
        &mut failures,
        health_before == health_after,
        "R161 refusal: local journal failure must not penalize provider health",
    );
    ensure!(
        sessions == 1 && writable_audit > 0,
        "fixture refusal must leave session and audit storage writable"
    );
    Ok((
        json!({"stream":streaming,"status":status,"errorCode":error["error"]["code"],"posts":posts,"journal":journal,"sessions":sessions,"healthUnchanged":health_before==health_after,"unrelatedAuditWritable":true}),
        failures,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_buffered_journal_precedes_post_and_links_exact_audit() {
    let healthy = run_case("healthy", Behavior::Healthy, false, |owned| {
        Box::pin(healthy(owned, false))
    })
    .await;
    let refusal = run_case("journal-only-refusal", Behavior::Healthy, false, |owned| {
        Box::pin(refusal(owned, false))
    })
    .await;
    finish_test(
        "ordinary_buffered_journal_precedes_post_and_links_exact_audit",
        vec![healthy, refusal],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_stream_journal_precedes_post_and_links_exact_audit() {
    let healthy = run_case("healthy", Behavior::Healthy, false, |owned| {
        Box::pin(healthy(owned, true))
    })
    .await;
    let refusal = run_case("journal-only-refusal", Behavior::Healthy, false, |owned| {
        Box::pin(refusal(owned, true))
    })
    .await;
    finish_test(
        "ordinary_stream_journal_precedes_post_and_links_exact_audit",
        vec![healthy, refusal],
    );
}

async fn fallback(owned: &mut Owned, streaming: bool) -> Result<(Value, Vec<String>)> {
    let session = if streaming {
        "r161-stream-fallback"
    } else {
        "r161-buffered-fallback"
    };
    let response = owned.request(session, streaming).await?;
    let (status, _) = complete_response(response, streaming).await?;
    owned.stop(false).await;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let rows = audits(&owned.observer, session).await?;
    let kind = if streaming { "stream" } else { "buffered" };
    let mut failures = vec![];
    require(
        &mut failures,
        status == 200
            && posts
                .iter()
                .map(|post| post.target.as_str())
                .collect::<Vec<_>>()
                == ["first", "second"],
        "R161 fallback: real first failure must precede second-provider success",
    );
    require(
        &mut failures,
        precommit_matches(&posts, kind, 2),
        "R161 fallback: each physical attempt must have its own committed intent",
    );
    require(
        &mut failures,
        exact_links(&posts, &journal, &rows, 2),
        "R161 fallback: both explicit attempt IDs must link to one exact audit",
    );
    require(
        &mut failures,
        rows.len() == 1
            && rows[0]
                .attempts
                .as_array()
                .is_some_and(|attempts| attempts.len() == 2),
        "R161 fallback: the ordinary audit must retain both physical attempts",
    );
    Ok((
        json!({"mode":kind,"status":status,"posts":posts,"journal":journal,"audits":rows}),
        failures,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_fallback_links_each_explicit_attempt_in_one_audit() {
    let buffered = run_case("buffered-fallback", Behavior::Fallback, false, |owned| {
        Box::pin(fallback(owned, false))
    })
    .await;
    let stream = run_case("stream-fallback", Behavior::Fallback, false, |owned| {
        Box::pin(fallback(owned, true))
    })
    .await;
    finish_test(
        "ordinary_fallback_links_each_explicit_attempt_in_one_audit",
        vec![buffered, stream],
    );
}

async fn first_content(response: &mut reqwest::Response) -> Result<()> {
    ensure!(
        response.status() == 200,
        "owned delayed stream response status"
    );
    let mut seen = String::new();
    timeout(Duration::from_secs(5), async {
        while let Some(bytes) = response.chunk().await? {
            seen.push_str(&String::from_utf8_lossy(&bytes));
            if seen.contains("reply-r161-") {
                return Ok::<(), anyhow::Error>(());
            }
        }
        Err(anyhow!("owned delayed stream ended before first content"))
    })
    .await
    .context("owned first-content deadline")??;
    Ok(())
}

async fn wait_for_audit(pool: &SqlitePool, session: &str) -> Result<Vec<Audit>> {
    timeout(Duration::from_secs(5), async {
        loop {
            let rows = audits(pool, session).await?;
            if !rows.is_empty() {
                return Ok::<_, anyhow::Error>(rows);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("owned audit observation deadline")?
}

async fn concurrent_streams(owned: &mut Owned) -> Result<(Value, Vec<String>)> {
    let mut first = owned.request("r161-delayed-first", true).await?;
    first_content(&mut first).await?;
    let mut second = owned.request("r161-delayed-second", true).await?;
    first_content(&mut second).await?;
    // The second response finishes while the first body still owns its context.
    owned.release("r161-delayed-second")?;
    let second_tail = second.text().await?;
    ensure!(
        second_tail.contains("[DONE]"),
        "owned second stream completion"
    );
    let second_completed = wait_for_audit(&owned.observer, "r161-delayed-second").await?;
    let first_still_pending = audits(&owned.observer, "r161-delayed-first")
        .await?
        .is_empty();
    owned.release("r161-delayed-first")?;
    let first_tail = first.text().await?;
    ensure!(
        first_tail.contains("[DONE]"),
        "owned first stream completion"
    );
    owned.stop(false).await;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let first_rows = audits(&owned.observer, "r161-delayed-first").await?;
    let second_rows = audits(&owned.observer, "r161-delayed-second").await?;
    let mut failures = vec![];
    require(
        &mut failures,
        precommit_matches(&posts, "stream", 2),
        "R161 delayed: each concurrent body must start with its own committed intent",
    );
    let mut linked = first_still_pending && second_completed.len() == 1;
    let mut scopes = HashSet::new();
    for (label, rows) in [
        ("r161-delayed-first", &first_rows),
        ("r161-delayed-second", &second_rows),
    ] {
        let owned_posts: Vec<PostObservation> = posts
            .iter()
            .filter(|post| post.label == label)
            .cloned()
            .collect();
        let ids: HashSet<&str> = owned_posts
            .iter()
            .flat_map(|post| post.committed_before_post.iter().map(|row| row.id.as_str()))
            .collect();
        let owned_rows: Vec<Intent> = journal
            .iter()
            .filter(|row| ids.contains(row.id.as_str()))
            .cloned()
            .collect();
        scopes.extend(owned_rows.iter().map(|row| row.scope.clone()));
        linked &= exact_links(&owned_posts, &owned_rows, rows, 1);
    }
    require(&mut failures, linked && scopes.len() == 2 && journal.len() == 2, "R161 delayed: out-of-order body completion must preserve distinct owner and exact audit links");
    Ok((
        json!({"posts":posts,"journal":journal,"firstAudits":first_rows,"secondAudits":second_rows,"firstPendingWhenSecondCompleted":first_still_pending,"distinctScopes":scopes.len()}),
        failures,
    ))
}

async fn cancelled_stream(owned: &mut Owned) -> Result<(Value, Vec<String>)> {
    let session = "r161-cancelled-stream";
    let mut response = owned.request(session, true).await?;
    first_content(&mut response).await?;
    drop(response);
    timeout(Duration::from_secs(5), async {
        while owned.mock.stream_drops.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .context("owned cancelled upstream body did not drop")?;
    owned.stop(false).await;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let rows = audits(&owned.observer, session).await?;
    let dropped = owned.mock.stream_drops.load(Ordering::SeqCst);
    let mut failures = vec![];
    require(
        &mut failures,
        precommit_matches(&posts, "stream", 1),
        "R161 cancel: sent stream must retain its committed intent",
    );
    require(
        &mut failures,
        exact_links(&posts, &journal, &rows, 1) && rows[0].status == 499 && dropped == 1,
        "R161 cancel: one terminal audit must link the sent intent after body drop",
    );
    Ok((
        json!({"posts":posts,"journal":journal,"audits":rows,"ownedUpstreamBodyDrops":dropped}),
        failures,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_delayed_streams_and_cancel_preserve_owner() {
    let concurrent = run_case(
        "out-of-order-streams",
        Behavior::HeldStream,
        false,
        |owned| Box::pin(concurrent_streams(owned)),
    )
    .await;
    let cancelled = run_case(
        "cancel-after-first-content",
        Behavior::HeldStream,
        false,
        |owned| Box::pin(cancelled_stream(owned)),
    )
    .await;
    finish_test(
        "ordinary_delayed_streams_and_cancel_preserve_owner",
        vec![concurrent, cancelled],
    );
}

async fn link_conflict(owned: &mut Owned, streaming: bool) -> Result<(Value, Vec<String>)> {
    let session = if streaming {
        "r161-stream-conflict"
    } else {
        "r161-buffered-conflict"
    };
    let usage_before: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(requests),0) FROM usage_daily")
        .fetch_one(&owned.observer)
        .await?;
    let response = owned.request(session, streaming).await?;
    let (status, _) = complete_response(response, streaming).await?;
    owned.stop(true).await;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let rows = audits(&owned.observer, session).await?;
    let usage_after: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(requests),0) FROM usage_daily")
        .fetch_one(&owned.observer)
        .await?;
    let conflict = owned.mock.conflict.lock().unwrap().clone();
    let expected_audit_failure = owned.stopped.as_ref().is_some_and(|stopped| stopped.2);
    let kind = if streaming { "stream" } else { "buffered" };
    let mut failures = vec![];
    require(
        &mut failures,
        status == 200 && precommit_matches(&posts, kind, 2),
        "R161 conflict: both physical attempts must precommit before the second-link control",
    );
    let atomic = if let Some((conflicted_id, unrelated_audit)) = &conflict {
        let first_id = posts
            .first()
            .and_then(|post| post.committed_before_post.first())
            .map(|row| row.id.as_str());
        journal.len() == 2
            && journal
                .iter()
                .any(|row| Some(row.id.as_str()) == first_id && row.audit.is_none())
            && journal
                .iter()
                .any(|row| &row.id == conflicted_id && row.audit == Some(*unrelated_audit))
            && rows.is_empty()
            && usage_after == usage_before
            && expected_audit_failure
    } else {
        false
    };
    require(&mut failures, atomic, "R161 conflict: second exact-ID link conflict must roll back first link, new audit and usage together");
    Ok((
        json!({"mode":kind,"status":status,"posts":posts,"journal":journal,"audits":rows,"conflict":conflict,"usageBefore":usage_before,"usageAfter":usage_after,"expectedAuditFailureObserved":expected_audit_failure}),
        failures,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_second_link_conflict_rolls_back_the_entire_audit() {
    let buffered = run_case(
        "buffered-second-link-conflict",
        Behavior::LinkConflict,
        true,
        |owned| Box::pin(link_conflict(owned, false)),
    )
    .await;
    let stream = run_case(
        "stream-second-link-conflict",
        Behavior::LinkConflict,
        true,
        |owned| Box::pin(link_conflict(owned, true)),
    )
    .await;
    finish_test(
        "ordinary_second_link_conflict_rolls_back_the_entire_audit",
        vec![buffered, stream],
    );
}

async fn failed_before_first_event(owned: &mut Owned) -> Result<(Value, Vec<String>)> {
    let session = "r161-before-first-event";
    let response = owned.request(session, true).await?;
    let (status, _) = complete_response(response, true).await?;
    owned.stop(false).await;
    let posts = owned.mock.posts.lock().await.clone();
    let journal = intents(&owned.observer).await?;
    let rows = audits(&owned.observer, session).await?;
    let trace = TRACE.to_owned();
    let mut failures = vec![];
    require(
        &mut failures,
        status >= 500 && precommit_matches(&posts, "stream", 2),
        "R161 pre-event failure: both sent attempts must retain precommitted stream intents",
    );
    require(
        &mut failures,
        exact_links(&posts, &journal, &rows, 2),
        "R161 pre-event failure: asynchronous error audit must link both exact intent IDs",
    );
    let trace_preserved = rows.len() == 1
        && rows[0].trace.as_deref() == Some(trace.as_str())
        && rows[0].attempts.as_array().is_some_and(|attempts| {
            attempts.len() == 2
                && attempts.iter().enumerate().all(|(index, attempt)| {
                    attempt["trace_id"] == trace
                        && attempt["attempt"].as_u64() == Some(index as u64)
                })
        });
    require(&mut failures, trace_preserved, "R161 pre-event failure: existing R160 row and attempt trace correlation must remain intact");
    Ok((
        json!({"status":status,"posts":posts,"journal":journal,"audits":rows,"incomingTrace":trace}),
        failures,
    ))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ordinary_failed_stream_links_sent_attempts_before_first_event() {
    let failed = run_case("two-real-failures", Behavior::AllFail, false, |owned| {
        Box::pin(failed_before_first_event(owned))
    })
    .await;
    finish_test(
        "ordinary_failed_stream_links_sent_attempts_before_first_event",
        vec![failed],
    );
}
