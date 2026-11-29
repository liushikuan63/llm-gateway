//! R162 public preview and real HTTP admission/format controls. The fixtures own
//! WAL databases and loopback listeners; declarations are local user declarations,
//! not supplier evidence. No account/runtime or external OTLP endpoint is used.
//! Tests aggregate all controls, then assert only after bounded owned cleanup.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{anyhow, ensure, Context, Result};
use axum::body::Body;
use axum::extract::{Path, State as AxumState};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::FutureExt;
use llm_gateway_lib::capability_declarations::{
    self as declarations, Field, Patch, Patches, State,
};
use llm_gateway_lib::config::{AppConfig, RoutingStrategy, SmartClassifier};
use llm_gateway_lib::db::{repo, repo::catalog, Db};
use llm_gateway_lib::domain::Provider;
use llm_gateway_lib::model_catalog::observation::decode_openrouter;
use llm_gateway_lib::proxy::server::{GatewayState, RequestPreviewInput};
use llm_gateway_lib::proxy_control::gateway::GatewayService;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;
use tokio::time::timeout;

const KEY: &str = "owned-r162-key";
const REPLY: &str = "owned r162 reply";
const TEXT: &str = "把这段说明写清楚一些，并保留原来的请求要点";
const DEADLINE: Duration = Duration::from_secs(12);
const TABLES: [&str; 4] = ["sessions", "session_messages", "requests", "usage_daily"];

#[derive(Clone, Serialize)]
struct Call {
    target: String,
    protocol: &'static str,
    body: Value,
}

#[derive(Clone, Default)]
struct Mock {
    calls: Arc<Mutex<Vec<Call>>>,
    jev: Arc<Mutex<Vec<Value>>>,
    errors: Arc<Mutex<Vec<String>>>,
}

async fn chat(
    AxumState(mock): AxumState<Mock>,
    Path(target): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    mock.calls.lock().unwrap().push(Call {
        target,
        protocol: "openai",
        body: body.clone(),
    });
    let model = body["model"].as_str().unwrap_or("missing");
    if body["stream"] == true {
        let delta = json!({"model":model,"choices":[{"index":0,"delta":{"role":"assistant","content":REPLY}}]});
        let terminal =
            json!({"model":model,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]});
        let usage = json!({"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}});
        return Response::builder()
            .header("content-type", "text/event-stream")
            .body(Body::from(format!(
                "data: {delta}\n\ndata: {terminal}\n\ndata: {usage}\n\ndata: [DONE]\n\n"
            )))
            .unwrap();
    }
    Json(json!({"id":"owned-r162","object":"chat.completion","model":model,
        "choices":[{"index":0,"message":{"role":"assistant","content":REPLY},"finish_reason":"stop"}],
        "usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}})).into_response()
}

async fn responses(
    AxumState(mock): AxumState<Mock>,
    Path(target): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    mock.calls.lock().unwrap().push(Call {
        target,
        protocol: "responses",
        body: body.clone(),
    });
    Json(json!({"id":"resp-owned-r162","object":"response","status":"completed","model":body["model"],
        "output":[{"id":"msg-owned-r162","type":"message","role":"assistant","status":"completed",
            "content":[{"type":"output_text","text":REPLY,"annotations":[]}]}],
        "usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}})).into_response()
}

async fn jev(AxumState(mock): AxumState<Mock>, Json(body): Json<Value>) -> Json<Value> {
    if body["model"] != "owned-r162-decider"
        || body["questions"]["complexity"].is_null()
        || body["state"]["prompt"].is_null()
    {
        mock.errors
            .lock()
            .unwrap()
            .push("owned Jev request did not match its configured contract".into());
    }
    mock.jev.lock().unwrap().push(body);
    Json(json!({"answers":{
        "complexity":{"type":"choice","choice":"simple","probabilities":{"simple":0.98,"moderate":0.01,"complex":0.01},"confidence":0.99},
        "needs_web":{"type":"noul","noul":0.0},"clarity":{"type":"noul","noul":1.0}}}))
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
    origin: String,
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
    async fn start() -> Result<Self> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(DEADLINE)
            .build()?;
        let dir = std::env::temp_dir().join(format!("llmgw-r162-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir)?;
        let path = dir.join("owned.sqlite");
        let db = Db::connect_path(&path)
            .await
            .context("owned WAL database creation")?;
        let observer = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&path)
                    .read_only(true)
                    .create_if_missing(false)
                    .busy_timeout(Duration::from_secs(5)),
            )
            .await?;
        let mut cfg = AppConfig {
            bind: "127.0.0.1".into(),
            port: 0,
            unified_key: KEY.into(),
            routing_strategy: RoutingStrategy::Priority,
            failover_enabled: false,
            upstream_timeout_secs: 10,
            ..Default::default()
        };
        cfg.cache.enabled = false;
        cfg.dedup.mode = llm_gateway_lib::proxy::dedup::DedupMode::Off;
        cfg.smart_routing.enabled = false;
        cfg.smart_routing.prompt_refine.enabled = false;
        cfg.smart_routing.jev.auto_start.enabled = false;
        cfg.search.enabled = false;
        cfg.free_routing.enabled = false;
        cfg.budget.enabled = false;
        cfg.compact_threshold_tokens = u32::MAX;
        cfg.compact_keep_recent = 1_000;
        cfg.telemetry.otlp.endpoint.clear();
        let state = Arc::new(GatewayState::new(db.clone(), cfg));
        let service = GatewayService::new(state.clone());
        let mut owned = Self {
            dir,
            db,
            observer,
            state,
            service,
            mock: Mock::default(),
            upstream: None,
            origin: String::new(),
            base: String::new(),
            client,
            stopped: None,
        };
        if let Err(error) = owned.start_listeners().await {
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
        self.origin = format!("http://{}", listener.local_addr()?);
        for (id, priority) in [("first", 0), ("second", 1)] {
            let provider: Provider = serde_json::from_value(
                json!({"id":id,"name":id,"base_url":format!("{}/{id}/v1",self.origin),
                "api_key_enc":"","dialect":"openai","enabled":true,"priority":priority,"rpm_limit":0,"intelligence":50,"runtime_id":null,
                "created_at":"2026-10-20T00:00:00Z","updated_at":"2026-10-20T00:00:00Z",
                "models":[{"alias":"owned-model","upstream":format!("{id}-physical"),"enabled":true,"context_window":32768,
                    "supports_tools":false,"supports_vision":false,"supports_audio":false,"supports_video":false,
                    "supports_thinking":false,"supports_stream":true,"model_type":"chat","price":null,"overrides":null}]}),
            )?;
            repo::upsert_provider(self.db.pool(), &provider).await?;
        }
        self.state.reload_providers().await?;
        let app = Router::new()
            .route("/:target/v1/chat/completions", post(chat))
            .route("/:target/v1/responses", post(responses))
            .route("/v1/systemone", post(jev))
            .with_state(self.mock.clone());
        self.upstream = Some(tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        }));
        self.start_gateway().await
    }

    async fn start_gateway(&mut self) -> Result<()> {
        let status = timeout(DEADLINE, self.service.set_enabled(true))
            .await?
            .map_err(anyhow::Error::msg)?;
        ensure!(
            status.running && status.last_error.is_none(),
            "owned gateway not ready: {status:?}"
        );
        self.base = format!(
            "http://{}",
            status.bound_addr.context("owned bound address")?
        );
        self.stopped = None;
        Ok(())
    }

    async fn quiesce(&mut self) -> Result<()> {
        self.stop(false).await;
        let (stopped, drained, _, error) = self.stopped.as_ref().context("owned stop receipt")?;
        ensure!(
            *stopped && *drained && error.is_none(),
            "owned prior HTTP audit not drained: {error:?}"
        );
        Ok(())
    }

    async fn declare(&self, id: &str, alias: &str, state: State) -> Result<()> {
        let views = declarations::list_provider_views(self.db.pool()).await?;
        let (provider, models) = views
            .iter()
            .find(|(provider, _)| provider.id == id)
            .context("declaration provider")?;
        let view = models.get(alias).context("declaration alias")?;
        let patches: Patches = BTreeMap::from([(
            alias.to_owned(),
            Patch {
                binding: view.binding.clone(),
                revision: view.revision.clone(),
                fields: BTreeMap::from([(Field::StructuredOutput, state)]),
            },
        )]);
        repo::upsert_provider_config_with_declarations(self.db.pool(), provider, &patches).await?;
        self.state.reload_providers().await?;
        let after = declarations::list_provider_views(self.db.pool()).await?;
        let (_, models) = after
            .iter()
            .find(|(provider, _)| provider.id == id)
            .context("saved declaration provider")?;
        ensure!(
            models[alias].fields[&Field::StructuredOutput].state == state,
            "declaration round trip changed state"
        );
        Ok(())
    }

    async fn only_first(&self, dialect: Option<&str>, second_alias: bool) -> Result<()> {
        for mut provider in repo::list_providers(self.db.pool()).await? {
            provider.enabled = provider.id == "first";
            if provider.enabled {
                if let Some(dialect) = dialect {
                    provider.dialect = serde_json::from_value(json!(dialect))?;
                }
                if second_alias {
                    // Both overrides are allowed by FreeOnly and make the actual
                    // selected alias observable despite its shared physical ID.
                    provider.models[0].overrides =
                        Some(serde_json::from_value(json!({"temperature": 0.25}))?);
                    let mut other = provider.models[0].clone();
                    other.alias = "owned-other-alias".into();
                    other.overrides = Some(serde_json::from_value(json!({"temperature": 0.75}))?);
                    provider.models.push(other);
                }
            }
            repo::upsert_provider(self.db.pool(), &provider).await?;
        }
        self.state.reload_providers().await?;
        Ok(())
    }

    async fn qualify_first(&self) -> Result<()> {
        let p = repo::list_providers(self.db.pool())
            .await?
            .into_iter()
            .find(|p| p.id == "first")
            .context("free provider")?;
        let observed = decode_openrouter(
            &json!({"data":[{"id":p.models[0].upstream,"context_length":32768,
            "architecture":{"input_modalities":["text"],"output_modalities":["text"]},
            "pricing":{"prompt":"0","completion":"0","request":"0","image":"0","web_search":"0","internal_reasoning":"0","input_cache_read":"0","input_cache_write":"0"}}]}),
        )?;
        let entry = &observed.models[0];
        let now = chrono::Utc::now().timestamp_millis();
        sqlx::query("INSERT INTO catalog_inventory(provider_id,upstream_id,target_fingerprint,observation_generation,observed_at,source_contract,fee_status,fee_evidence_json,fee_expires_at,model_json,lifecycle,last_seen_run_id,last_complete_run_id) VALUES(?,?,?,1,?,'openrouter_full_v1','free',?,?,?,'active','owned','owned')")
            .bind(&p.id).bind(&entry.model.id).bind(catalog::target_fingerprint(&p)).bind(now)
            .bind(serde_json::to_string(&entry.fee_evidence)?).bind(now+catalog::DAY_MS).bind(serde_json::to_string(&entry.model)?).execute(self.db.pool()).await?;
        Ok(())
    }

    async fn guards(&self, enable: bool) -> Result<()> {
        for table in TABLES {
            for action in ["INSERT", "UPDATE", "DELETE"] {
                let name = format!("r162_readonly_{table}_{action}");
                let sql = if enable {
                    format!("CREATE TRIGGER {name} BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT,'r162 preview attempted write'); END;")
                } else {
                    format!("DROP TRIGGER {name}")
                };
                sqlx::raw_sql(&sql).execute(self.db.pool()).await?;
            }
        }
        Ok(())
    }

    async fn counts(&self) -> Result<Vec<i64>> {
        let mut result = Vec::new();
        for table in TABLES {
            result.push(
                sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
                    .fetch_one(&self.observer)
                    .await?,
            );
        }
        Ok(result)
    }

    async fn preview(&mut self, body: Value) -> Result<(Value, Value)> {
        self.quiesce().await?;
        self.guards(true).await?;
        let guard_count:i64=sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name LIKE 'r162_readonly_%'").fetch_one(&self.observer).await?;
        ensure!(guard_count == 12, "preview guards incomplete");
        let denied=sqlx::query("INSERT INTO sessions (id,created_at,updated_at) VALUES ('r162-forbidden','2026-10-20','2026-10-20')").execute(self.db.pool()).await;
        ensure!(
            matches!(denied,Err(ref error) if error.to_string().contains("r162 preview attempted write")),
            "preview guard negative control did not reject INSERT"
        );
        let before = self.counts().await?;
        let health_before = self.health()?;
        let calls_before = self.mock.calls.lock().unwrap().len();
        let jev_before = self.mock.jev.lock().unwrap().len();
        let input: RequestPreviewInput = serde_json::from_value(json!({"request":body}))?;
        let result = self.state.preview_routing_request(input).await;
        let after = self.counts().await?;
        let health_after = self.health()?;
        let calls_after = self.mock.calls.lock().unwrap().len();
        let jev_after = self.mock.jev.lock().unwrap().len();
        self.guards(false).await?;
        let preview = serde_json::to_value(result?)?;
        Ok((
            preview,
            json!({"guardedTables":4,"guards":guard_count,"countsBefore":before,"countsAfter":after,
            "targetHealthUnchanged":health_before==health_after,"upstreamPosts":calls_after-calls_before,"jevPosts":jev_after-jev_before,
            "unchanged":before==after && health_before==health_after && calls_before==calls_after && jev_before==jev_after}),
        ))
    }

    fn health(&self) -> Result<Value> {
        Ok(json!([
            serde_json::to_value(self.state.health.get("first", "first-physical"))?,
            serde_json::to_value(self.state.health.get("second", "second-physical"))?
        ]))
    }

    async fn observe(
        &mut self,
        label: &str,
        projection: Value,
        wire: Value,
        responses_ingress: bool,
    ) -> Result<Value> {
        let (preview, readonly) = self.preview(projection).await?;
        let call_start = self.mock.calls.lock().unwrap().len();
        let jev_start = self.mock.jev.lock().unwrap().len();
        self.start_gateway().await?;
        let session = format!("r162-{}", uuid::Uuid::new_v4());
        let path = if responses_ingress {
            "/v1/responses"
        } else {
            "/v1/chat/completions"
        };
        let response = self
            .client
            .post(format!("{}{path}", self.base))
            .bearer_auth(KEY)
            .header("x-session-id", &session)
            .json(&wire)
            .send()
            .await?;
        let status = response.status().as_u16();
        let classifier = response
            .headers()
            .get("x-route-classifier")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let raw = response.text().await?;
        self.quiesce().await?;
        let audit_classifiers: Vec<Option<String>> = sqlx::query_scalar(
            "SELECT route_classifier FROM requests WHERE session_id=? ORDER BY id",
        )
        .bind(&session)
        .fetch_all(&self.observer)
        .await?;
        let calls = self.mock.calls.lock().unwrap()[call_start..].to_vec();
        let jev_calls = self.mock.jev.lock().unwrap()[jev_start..].to_vec();
        Ok(
            json!({"label":label,"preview":preview,"previewReadOnly":readonly,"status":status,
            "response":serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null),"body":raw,
            "calls":calls,"jevCalls":jev_calls,"routeClassifier":classifier,"auditClassifiers":audit_classifiers}),
        )
    }
    async fn stop(&mut self, allow_audit_failure: bool) {
        if self.stopped.is_some() {
            return;
        }
        let stopped = timeout(DEADLINE, self.service.set_enabled(false)).await;
        self.stopped = Some(match stopped {
            Ok(Ok(status)) => {
                let expected = allow_audit_failure
                    && status.last_error.as_deref() == Some("r162-does-not-allow-audit-failure");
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
        // Stop the owned gateway/audits before acquiring every pool permit.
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

async fn run_case<F>(label: &str, check: F) -> CaseResult
where
    F: for<'a> FnOnce(&'a mut Owned) -> CaseFuture<'a>,
{
    let mut owned = match Owned::start().await {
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
    let cleanup = owned.finish(false).await;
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
        "R162_REQUIRED_OUTPUTS {}",
        json!({
            "test":test,"assertionsPassed":passed,"observations":cases,
            "targetFailures":target_failures,"fixtureErrors":fixture_errors,
            "cleanup":{"fixtures":fixtures,"gatewayStopped":gateway_stopped,
                "auditDrainsCompleted":audit_drains_completed,"expectedAuditFailures":expected_audit_failures,
                "mocksStopped":mocks_stopped,"poolsClosed":pools_closed,"ownedDirsRemoved":owned_dirs_removed,
                "allCompleted":all_completed,"otlpFlushClaimed":false}
        })
    );
    assert!(passed, "R162 required-output assertions after all owned cleanup: {} ; fixture errors: {:?}; cleanup complete: {}", target_failures.join(" | "), fixture_errors, all_completed);
}

fn request(model: &str, stream: bool, format: Option<Value>) -> Value {
    let mut body = json!({"model":model,"messages":[{"role":"user","content":TEXT}],"stream":stream,"max_tokens":16});
    if let Some(format) = format {
        body["response_format"] = format;
    }
    body
}

fn calls(observation: &Value) -> &[Value] {
    observation["calls"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn rows(observation: &Value) -> &[Value] {
    observation["preview"]["rows"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

fn check_readonly(failures: &mut Vec<String>, observation: &Value) {
    require(
        failures,
        observation["previewReadOnly"]["unchanged"] == true,
        "R162 preview: guarded tables, selected health and owned POST counts must remain unchanged",
    );
    require(
        failures,
        observation["preview"]["mode"] == "offline_supplied_messages",
        "R162 preview: supplied common-Chat projection must remain offline",
    );
}

fn check_refused(failures: &mut Vec<String>, observation: &Value, scope: &str) {
    check_readonly(failures, observation);
    require(failures,observation["status"]==400 && observation["response"]["error"]["type"]=="model_capability_unavailable",
        &format!("R162 {scope}: unknown or withdrawn required output must return model_capability_unavailable"));
    require(
        failures,
        calls(observation).is_empty(),
        &format!("R162 {scope}: unconfirmed required output must make zero main POSTs"),
    );
    require(
        failures,
        !rows(observation).is_empty()
            && rows(observation).iter().all(|row| {
                row["eligible"] == false
                    && row["exclusion_reason"] == "required_capability_unconfirmed"
            }),
        &format!("R162 {scope}: preview must exclude every unconfirmed required-output candidate"),
    );
}

fn check_chat_success(
    failures: &mut Vec<String>,
    observation: &Value,
    target: &str,
    stream: bool,
    format: Option<&Value>,
    scope: &str,
) {
    check_readonly(failures, observation);
    require(
        failures,
        observation["status"] == 200
            && observation["body"]
                .as_str()
                .is_some_and(|text| text.contains(REPLY)),
        &format!("R162 {scope}: admitted HTTP request must complete through its owned upstream"),
    );
    let posts = calls(observation);
    require(failures,posts.len()==1 && posts[0]["target"]==target && posts[0]["protocol"]=="openai"
        && posts[0]["body"]["model"]==format!("{target}-physical") && posts[0]["body"]["stream"]==stream
        && posts[0]["body"]["max_tokens"]==16,
        &format!("R162 {scope}: actual POST must match the required-output-selected target and request controls"));
    if let Some(post) = posts.first() {
        let preserved = match format {
            Some(value) => post["body"]["response_format"] == *value,
            None => post["body"].get("response_format").is_none(),
        };
        require(
            failures,
            preserved,
            &format!("R162 {scope}: OpenAI response_format must be preserved exactly"),
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn required_output_declaration_changes_match_preview_and_http() {
    let mut cases = Vec::new();
    for streaming in [false, true] {
        cases.push(run_case(if streaming {"stream-declaration-lifecycle"} else {"buffered-declaration-lifecycle"},move |owned|Box::pin(async move {
            let mut failures=Vec::new();let mut observations=Vec::new();
            let format=json!({"type":"json_object"});
            let strict=request("owned-model",streaming,Some(format.clone()));
            owned.declare("second","owned-model",State::Supported).await?;
            for (label,state) in [("both-supported",State::Supported),("first-unknown",State::Unknown),("first-withdrawn",State::Unsupported)] {
                owned.declare("first","owned-model",state).await?;
                let observed=owned.observe(label,strict.clone(),strict.clone(),false).await?;
                let selected=if state==State::Supported {"first"} else {"second"};
                check_chat_success(&mut failures,&observed,selected,streaming,Some(&format),"declaration");
                if state==State::Supported {
                    require(&mut failures,rows(&observed).len()==2 && rows(&observed).iter().all(|row|{
                        row["eligible"]==true && row["exclusion_reason"].is_null()
                            && if row["provider_id"]=="first" {row["ordinal"]==1} else {row["provider_id"]=="second" && row["ordinal"]==2}
                    }),"R162 declaration: both supported declarations must preserve the ordinary priority order");
                } else {
                    require(&mut failures,rows(&observed).len()==2 && rows(&observed).iter().all(|row|{
                        if row["provider_id"]=="second" {row["eligible"]==true && row["ordinal"]==1 && row["exclusion_reason"].is_null()}
                        else {row["provider_id"]=="first" && row["eligible"]==false && row["ordinal"].is_null() && row["exclusion_reason"]=="required_capability_unconfirmed"}
                    }),"R162 declaration: preview must choose supported declaration over higher-priority unknown or withdrawn");
                }
                observations.push(json!({"firstDeclarationState":state,"secondDeclarationState":"supported","selectedTarget":selected,"result":observed}));
            }
            let plain=request("owned-model",streaming,None);
            let observed=owned.observe("plain-after-withdrawal",plain.clone(),plain,false).await?;
            check_chat_success(&mut failures,&observed,"first",streaming,None,"plain");
            require(&mut failures,rows(&observed).len()==2 && rows(&observed).iter().all(|row|row["eligible"]==true),
                "R162 plain: absence of required output must preserve ordinary candidate eligibility");
            observations.push(json!({"declarationState":"withdrawn_plain_control","result":observed}));
            Ok((json!({"stream":streaming,"controls":observations}),failures))
        })).await);
    }
    finish_test(
        "required_output_declaration_changes_match_preview_and_http",
        cases,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn required_output_alias_filter_precedes_free_dedup() {
    let result=run_case("free-physical-alias-order",|owned|Box::pin(async move {
        owned.only_first(None,true).await?;
        owned.qualify_first().await?;
        let mut cfg=owned.state.cfg_snapshot();cfg.free_routing.enabled=true;owned.state.update_cfg(cfg);
        let mut failures=Vec::new();
        let plain=request("auto",false,None);
        let initial=owned.observe("plain-before-declarations",plain.clone(),plain.clone(),false).await?;
        check_chat_success(&mut failures,&initial,"first",false,None,"alias-plain");
        let initial_rows=rows(&initial);
        ensure!(initial_rows.len()==2 && initial_rows.iter().filter(|row|row["eligible"]==true).count()==1,"free alias fixture did not establish physical dedup");
        ensure!(initial["preview"]["cost_policy"]=="free_only","free alias fixture lacks qualified free policy");
        let first=initial_rows.iter().find(|row|row["eligible"]==true).unwrap()["model"].as_str().context("retained alias")?.to_owned();
        let second=initial_rows.iter().find(|row|row["eligible"]==false).unwrap()["model"].as_str().context("deduplicated alias")?.to_owned();
        ensure!(first!=second,"free alias fixture aliases must differ");
        let alias_temperature=|alias: &str|match alias {
            "owned-model"=>json!(0.25),"owned-other-alias"=>json!(0.75),_=>Value::Null,
        };
        ensure!(!alias_temperature(&first).is_null() && !alias_temperature(&second).is_null(),"free alias fixture has an unknown temperature binding");
        let initial_posts=calls(&initial);
        require(&mut failures,initial_posts.len()==1 && initial_posts[0]["body"]["temperature"]==alias_temperature(&first),
            "R162 alias: ordinary actual POST temperature must match the alias retained by preview");
        let format=json!({"type":"json_object"});let strict=request("auto",false,Some(format.clone()));
        let unknown=owned.observe("both-unknown",strict.clone(),strict.clone(),false).await?;
        check_refused(&mut failures,&unknown,"alias");
        owned.declare("first",&second,State::Supported).await?;
        let selected=owned.observe("only-formerly-deduplicated-alias-supported",strict.clone(),strict,false).await?;
        check_chat_success(&mut failures,&selected,"first",false,Some(&format),"alias");
        let selected_posts=calls(&selected);
        require(&mut failures,selected_posts.len()==1 && selected_posts[0]["body"]["temperature"]==alias_temperature(&second),
            "R162 alias: strict actual POST temperature must identify the supported alias selected by preview");
        require(&mut failures,rows(&selected).len()==2 && rows(&selected).iter().all(|row|{
            if row["model"]==second {row["eligible"]==true && row["exclusion_reason"].is_null()}
            else {row["model"]==first && row["eligible"]==false && row["exclusion_reason"]=="required_capability_unconfirmed"}
        }),"R162 alias: declaration filtering must precede physical alias deduplication");
        let plain_after=owned.observe("plain-after-other-alias-supported",plain.clone(),plain,false).await?;
        check_chat_success(&mut failures,&plain_after,"first",false,None,"alias-plain");
        let plain_after_posts=calls(&plain_after);
        require(&mut failures,plain_after_posts.len()==1 && plain_after_posts[0]["body"]["temperature"]==alias_temperature(&first),
            "R162 alias: post-declaration ordinary actual POST must retain the original preview alias temperature");
        require(&mut failures,rows(&plain_after).iter().filter(|row|row["eligible"]==true).map(|row|row["model"].as_str()).collect::<Vec<_>>()==vec![Some(first.as_str())],
            "R162 alias: declarations must not change ordinary free alias retention");
        Ok((json!({"originalRetainedAlias":first,"supportedAlias":second,"aliasTemperatures":{"owned-model":0.25,"owned-other-alias":0.75},"controls":[initial,unknown,selected,plain_after]}),failures))
    })).await;
    finish_test(
        "required_output_alias_filter_precedes_free_dedup",
        vec![result],
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn required_output_refusal_precedes_owned_auxiliary() {
    let mut cases = Vec::new();
    for strict in [false, true] {
        cases.push(run_case(if strict {"unknown-required-output"} else {"jev-positive-control"},move |owned|Box::pin(async move {
            owned.only_first(None,false).await?;
            let mut cfg=owned.state.cfg_snapshot();
            cfg.smart_routing.enabled=true;cfg.smart_routing.classifier=SmartClassifier::Jev;cfg.smart_routing.timeout_ms=3_000;
            cfg.smart_routing.jev.base_url=owned.origin.clone();cfg.smart_routing.jev.model="owned-r162-decider".into();
            cfg.smart_routing.jev.timeout_ms=3_000;cfg.smart_routing.jev.max_state_chars=2_000;cfg.smart_routing.jev.auto_start.enabled=false;
            owned.state.update_cfg(cfg);
            let format=if strict {Some(json!({"type":"json_object"}))} else {None};
            let body=request("smart",false,format);
            let observed=owned.observe(if strict {"unknown"} else {"plain"},body.clone(),body,false).await?;
            let mut failures=Vec::new();
            if strict {
                check_refused(&mut failures,&observed,"auxiliary");
                require(&mut failures,observed["jevCalls"].as_array().is_some_and(Vec::is_empty),
                    "R162 auxiliary: no required-output candidate must refuse before the first Jev POST");
            } else {
                check_chat_success(&mut failures,&observed,"first",false,None,"auxiliary-positive");
                require(&mut failures,observed["jevCalls"].as_array().is_some_and(|calls|calls.len()==1)
                    && observed["routeClassifier"]=="jev" && observed["auditClassifiers"]==json!(["jev"]),
                    "R162 auxiliary positive control: ordinary smart request must actually use the owned Jev result");
            }
            Ok((json!({"requiredOutput":strict,"controls":[observed]}),failures))
        })).await);
    }
    finish_test("required_output_refusal_precedes_owned_auxiliary", cases);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn responses_required_format_survives_http_and_preview_projection() {
    let mut cases = Vec::new();
    for dialect in ["openai", "responses"] {
        cases.push(run_case(dialect,move |owned|Box::pin(async move {
            owned.only_first(Some(dialect),false).await?;
            let schema=json!({"type":"object","properties":{"answer":{"type":"string"}},"required":["answer"],"additionalProperties":false});
            let wire_format=json!({"type":"json_schema","name":"owned_r162_schema","strict":true,"schema":schema});
            let common_format=json!({"type":"json_schema","json_schema":{"name":"owned_r162_schema","strict":true,"schema":schema}});
            // The preview API accepts common Chat IR, not native Responses JSON.
            // Send the original wire body through HTTP and compare captured output
            // to this explicit equivalent projection; do not call a private parser.
            let wire=json!({"model":"owned-model","input":TEXT,"stream":false,"max_output_tokens":16,"text":{"format":wire_format}});
            let projection=request("owned-model",false,Some(common_format.clone()));
            let mut failures=Vec::new();let mut observations=Vec::new();
            for (label,state) in [("supported",State::Supported),("withdrawn-to-unknown",State::Unknown)] {
                owned.declare("first","owned-model",state).await?;
                let observed=owned.observe(label,projection.clone(),wire.clone(),true).await?;
                if state==State::Supported {
                    check_readonly(&mut failures,&observed);
                    require(&mut failures,observed["status"]==200 && observed["response"]["object"]=="response"
                        && observed["response"]["status"]=="completed" && observed["body"].as_str().is_some_and(|body|body.contains(REPLY)),
                        "R162 Responses: admitted native request must return a completed Responses object");
                    require(&mut failures,rows(&observed).len()==1 && rows(&observed)[0]["eligible"]==true,
                        "R162 Responses: explicit common-Chat projection must admit the supported declaration");
                    let posts=calls(&observed);
                    require(&mut failures,posts.len()==1 && posts[0]["target"]=="first" && posts[0]["protocol"]==dialect && posts[0]["body"]["model"]=="first-physical",
                        "R162 Responses: actual HTTP must reach exactly the selected protocol target");
                    if let Some(post)=posts.first() {
                        let body=&post["body"];
                        let preserved=if dialect=="openai" {
                            body["response_format"]==common_format && body["max_tokens"]==16
                                && body["messages"]==json!([{"role":"user","content":TEXT}])
                        } else {
                            body["text"]["format"]==wire_format && body["max_output_tokens"]==16
                                && body["input"]==json!([{"role":"user","content":[{"type":"input_text","text":TEXT}]}])
                        };
                        require(&mut failures,preserved,
                            "R162 Responses: text.format schema and limits must survive actual ingress and target encoding exactly");
                    }
                } else {check_refused(&mut failures,&observed,"Responses");}
                observations.push(observed);
            }
            // With the declaration still Unknown, an ordinary native request
            // must remain routable and must not acquire either format field.
            let plain_wire=json!({"model":"owned-model","input":TEXT,"stream":false,"max_output_tokens":16});
            let plain_projection=request("owned-model",false,None);
            let plain=owned.observe("plain-after-withdrawal",plain_projection,plain_wire,true).await?;
            check_readonly(&mut failures,&plain);
            require(&mut failures,plain["status"]==200 && plain["response"]["object"]=="response"
                && plain["response"]["status"]=="completed" && plain["body"].as_str().is_some_and(|body|body.contains(REPLY)),
                "R162 Responses plain: a withdrawn declaration must not block an ordinary native request");
            require(&mut failures,rows(&plain).len()==1 && rows(&plain)[0]["eligible"]==true,
                "R162 Responses plain: the common-Chat projection must preserve ordinary eligibility after withdrawal");
            let plain_posts=calls(&plain);
            require(&mut failures,plain_posts.len()==1 && plain_posts[0]["target"]=="first" && plain_posts[0]["protocol"]==dialect
                && plain_posts[0]["body"]["model"]=="first-physical" && plain_posts[0]["body"]["stream"]==false,
                "R162 Responses plain: exactly one ordinary POST must reach the selected protocol target");
            if let Some(post)=plain_posts.first() {
                let body=&post["body"];
                let preserved=body.get("response_format").is_none() && body.get("text").and_then(|text|text.get("format")).is_none()
                    && if dialect=="openai" {
                        body["max_tokens"]==16 && body["messages"]==json!([{"role":"user","content":TEXT}])
                    } else {
                        body["max_output_tokens"]==16 && body["input"]==json!([{"role":"user","content":[{"type":"input_text","text":TEXT}]}])
                    };
                require(&mut failures,preserved,
                    "R162 Responses plain: messages and limits must survive without response_format or text.format");
            }
            observations.push(plain);
            Ok((json!({"upstreamDialect":dialect,"nativeFormat":wire_format,"commonChatProjectionFormat":common_format,"controls":observations}),failures))
        })).await);
    }
    finish_test(
        "responses_required_format_survives_http_and_preview_projection",
        cases,
    );
}
