//! Real owned HTTP controls for the existing public single-source search entry.
//! No future pause/recovery API, transport substitution, account or external source.
use anyhow::{anyhow, ensure, Context, Result};
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use futures_util::FutureExt;
use llm_gateway_lib::{
    config::{SearchBackendKind, SearchConfig},
    db::Db,
    search::{executor::execute_with_resources, resources::SearchResources, SearchQuery},
};
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions},
    SqlitePool,
};
use std::{
    collections::{BTreeMap, HashSet},
    future::Future,
    net::SocketAddr,
    panic::AssertUnwindSafe,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle, time::timeout};

const POOL_DEADLINE: Duration = Duration::from_secs(10);

#[derive(Clone, Copy)]
struct Reply {
    status: u16,
    retry_after: Option<&'static str>,
}

struct MockState {
    name: String,
    reply: Reply,
    calls: Mutex<Vec<BTreeMap<String, String>>>,
}

async fn search(
    State(state): State<Arc<MockState>>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    state.calls.lock().unwrap().push(query.clone());
    let body = if state.reply.status == 200 {
        json!({"results":[{"title":format!("owned {}",state.name),
            "url":format!("https://r163-result.invalid/{}",state.name),
            "content":query.get("q").cloned().unwrap_or_default(),"score":1.0}]})
    } else {
        json!({"error":"owned source refusal"})
    };
    let mut response = (
        StatusCode::from_u16(state.reply.status).unwrap(),
        Json(body),
    )
        .into_response();
    response
        .headers_mut()
        .insert(header::CONNECTION, "close".parse().unwrap());
    if let Some(value) = state.reply.retry_after {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, value.parse().unwrap());
    }
    response
}

struct Source {
    state: Arc<MockState>,
    address: SocketAddr,
    stop: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<std::io::Result<()>>>,
}

impl Source {
    async fn new(name: &str, reply: Reply) -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let address = listener.local_addr()?;
        let mut value = Self {
            state: Arc::new(MockState {
                name: name.into(),
                reply,
                calls: Mutex::new(Vec::new()),
            }),
            address,
            stop: None,
            task: None,
        };
        value.start(listener);
        Ok(value)
    }

    fn start(&mut self, listener: TcpListener) {
        let (tx, rx) = oneshot::channel();
        let app = Router::new()
            .route("/search", get(search))
            .with_state(self.state.clone());
        self.stop = Some(tx);
        self.task = Some(tokio::spawn(async move {
            axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = rx.await;
                })
                .await
        }));
    }

    async fn restart(&mut self) -> Result<()> {
        ensure!(
            self.task.is_none() && self.stop.is_none(),
            "owned source is still running"
        );
        // Same physical endpoint after a real stop; a failed rebind is a fixture
        // error, never evidence that admission blocked the third request.
        self.start(
            TcpListener::bind(self.address)
                .await
                .context("owned source rebind")?,
        );
        Ok(())
    }

    async fn stop(&mut self) -> Result<bool> {
        let Some(mut task) = self.task.take() else {
            return Ok(false);
        };
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        match timeout(Duration::from_secs(5), &mut task).await {
            Ok(result) => {
                result.context("owned source task")??;
                Ok(true)
            }
            Err(_) => {
                task.abort();
                let joined = timeout(Duration::from_secs(5), &mut task).await;
                Err(anyhow!(
                    "owned source graceful stop timed out; abort join={joined:?}"
                ))
            }
        }
    }

    fn calls(&self) -> Vec<BTreeMap<String, String>> {
        self.state.calls.lock().unwrap().clone()
    }
    fn origin(&self) -> String {
        format!("http://{}", self.address)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PoolClose {
    pool: String,
    initial_size: u32,
    configured_max: u32,
    acquired_connections: u32,
    explicit_closed_connections: u32,
    acquire_barrier_reached: bool,
    first_size: Option<u32>,
    final_size: u32,
    second_close: bool,
    close_completed: bool,
    is_closed: bool,
    error: Option<String>,
}

async fn close_pool(pool: &SqlitePool, name: &str, producers_stopped: bool) -> PoolClose {
    let mut proof = PoolClose {
        pool: name.into(),
        initial_size: pool.size(),
        configured_max: pool.options().get_max_connections(),
        acquired_connections: 0,
        explicit_closed_connections: 0,
        acquire_barrier_reached: false,
        first_size: None,
        final_size: pool.size(),
        second_close: false,
        close_completed: false,
        is_closed: pool.is_closed(),
        error: None,
    };
    let result = timeout(POOL_DEADLINE, async {
        ensure!(
            producers_stopped,
            "owned source/metadata producers have not stopped"
        );
        ensure!(
            !pool.is_closed(),
            "owned pool already closed before permit barrier"
        );
        ensure!(
            proof.configured_max == if name == "writer" { 8 } else { 1 },
            "unexpected owned max connections"
        );
        ensure!(
            pool.options().get_min_connections() == 0,
            "owned pool must not replenish connections"
        );
        // SQLx 0.8.6 can return from Pool::close while asynchronous returns are
        // pending. Hold all permits first, then await each SQLite worker close.
        // This is a bounded fixture barrier, not a production pool policy.
        let mut held = Vec::new();
        for _ in 0..proof.configured_max {
            held.push(pool.acquire().await?);
            proof.acquired_connections += 1;
        }
        proof.acquire_barrier_reached = true;
        for connection in held {
            connection.close().await?;
            proof.explicit_closed_connections += 1;
        }
        pool.close().await;
        proof.close_completed = true;
        proof.first_size = Some(pool.size());
        ensure!(
            pool.is_closed() && pool.size() == 0,
            "owned pool did not become closed and empty"
        );
        Ok::<(), anyhow::Error>(())
    })
    .await;
    proof.error = match result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(format!("{error:#}")),
        Err(_) => Some("owned pool permit/close exceeded total 10 seconds".into()),
    };
    proof.final_size = pool.size();
    proof.is_closed = pool.is_closed();
    proof
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct EpochClose {
    phase: String,
    source_writes_drained: bool,
    resource_owner_dropped: bool,
    http_client_dropped: bool,
    listeners_stopped: usize,
    pools: Vec<PoolClose>,
    errors: Vec<String>,
    all_completed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cleanup {
    epochs: Vec<EpochClose>,
    owned_dir_removed: bool,
    errors: Vec<String>,
    all_completed: bool,
}

struct Owned {
    dir: PathBuf,
    db_path: PathBuf,
    sources: Vec<Source>,
    db: Option<Db>,
    observer: Option<SqlitePool>,
    resources: Option<SearchResources>,
    http: Option<reqwest::Client>,
    epochs: Vec<EpochClose>,
    opens: Vec<Value>,
    steps: Vec<Value>,
    queries: HashSet<String>,
}

impl Owned {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("llmgw-r163-search-{}", uuid::Uuid::new_v4()));
        Self {
            db_path: dir.join("owned.sqlite"),
            dir,
            sources: Vec::new(),
            db: None,
            observer: None,
            resources: None,
            http: None,
            epochs: Vec::new(),
            opens: Vec::new(),
            steps: Vec::new(),
            queries: HashSet::new(),
        }
    }

    fn config(&self, source: usize) -> SearchConfig {
        SearchConfig {
            enabled: true,
            backend: SearchBackendKind::SearXng,
            searxng_url: Some(self.sources[source].origin()),
            max_results: 2,
            timeout_ms: 3000,
            query_cache_ttl_secs: 0,
            coalesce_queries: false,
            source_min_interval_ms: 0,
            free_proxy_url: None,
            page_text_enabled: false,
            ..Default::default()
        }
    }

    async fn open(&mut self, source: usize) -> Result<()> {
        ensure!(
            self.db.is_none() && self.observer.is_none() && self.resources.is_none(),
            "previous WAL epoch remains open"
        );
        std::fs::create_dir_all(&self.dir)?;
        self.db = Some(Db::connect_path(&self.db_path).await?);
        self.observer = Some(
            SqlitePoolOptions::new()
                .max_connections(1)
                .connect_with(
                    SqliteConnectOptions::new()
                        .filename(&self.db_path)
                        .create_if_missing(false)
                        .read_only(true)
                        .busy_timeout(Duration::from_secs(5)),
                )
                .await?,
        );
        let observer = self.observer.as_ref().unwrap();
        let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(observer)
            .await?;
        ensure!(
            journal.eq_ignore_ascii_case("wal"),
            "owned database is not WAL"
        );
        let cfg = self.config(source);
        self.resources = Some(SearchResources::with_database(
            cfg,
            self.db.as_ref().unwrap().clone(),
        ));
        self.http = Some(
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .pool_max_idle_per_host(0)
                .timeout(Duration::from_secs(5))
                .build()?,
        );
        self.opens
            .push(json!({"journalMode":journal,"databasePath":self.db_path,
            "writerMax":8,"observerMax":1,"reopened":!self.opens.is_empty()}));
        Ok(())
    }

    async fn metadata(&self) -> Result<Vec<(String, String)>> {
        Ok(
            sqlx::query_as("SELECT key,value FROM meta WHERE key LIKE 'search.%' ORDER BY key")
                .fetch_all(
                    self.observer
                        .as_ref()
                        .context("owned observer unavailable")?,
                )
                .await?,
        )
    }

    async fn execute(
        &mut self,
        source: usize,
        label: &str,
    ) -> Result<(usize, Value, Vec<(String, String)>)> {
        let query = format!("owned r163 {label} {}", uuid::Uuid::new_v4());
        ensure!(
            self.queries.insert(query.clone()),
            "queries must be distinct to exclude cache hits"
        );
        let cfg = self.config(source);
        let resources = self
            .resources
            .as_ref()
            .context("owned resources unavailable")?;
        resources.reconfigure(&cfg);
        let before = self.sources[source].calls().len();
        let outcome = timeout(
            Duration::from_secs(8),
            execute_with_resources(
                self.http
                    .as_ref()
                    .context("owned HTTP client unavailable")?,
                &cfg,
                None,
                &SearchQuery {
                    text: query.clone(),
                    max_results: 2,
                },
                resources,
            ),
        )
        .await
        .context("owned search exceeded outer deadline")?;
        resources
            .drain_source_writes(Duration::from_secs(5))
            .await
            .map_err(anyhow::Error::msg)?;
        let calls = self.sources[source].calls();
        ensure!(calls.len() >= before, "owned call log shrank");
        for call in &calls[before..] {
            ensure!(
                call.get("q") == Some(&query)
                    && call.get("format").map(String::as_str) == Some("json"),
                "owned mock method/path/query contract mismatch"
            );
        }
        let delta = calls.len() - before;
        let outcome = serde_json::to_value(outcome)?;
        let metadata = self.metadata().await?;
        self.steps.push(
            json!({"label":label,"source":self.sources[source].state.name,
            "query":query,"cacheTtlSeconds":0,"coalesceQueries":false,
            "physicalCallsBefore":before,"physicalCallsAfter":calls.len(),"physicalDelta":delta,
            "outcome":outcome,"metadata":metadata,"sourceWritesDrained":true}),
        );
        Ok((delta, outcome, metadata))
    }

    async fn close_epoch(&mut self, phase: &str) -> bool {
        let mut proof = EpochClose {
            phase: phase.into(),
            ..Default::default()
        };
        if let Some(resources) = self.resources.take() {
            match timeout(
                Duration::from_secs(6),
                resources.drain_source_writes(Duration::from_secs(5)),
            )
            .await
            {
                Ok(Ok(())) => proof.source_writes_drained = true,
                Ok(Err(error)) => proof.errors.push(format!("source metadata drain: {error}")),
                Err(_) => proof
                    .errors
                    .push("source metadata drain exceeded 6 seconds".into()),
            }
            drop(resources);
        } else {
            proof.source_writes_drained = true;
        }
        proof.resource_owner_dropped = self.resources.is_none();
        drop(self.http.take());
        proof.http_client_dropped = self.http.is_none();
        let mut listeners_ok = true;
        for source in &mut self.sources {
            match source.stop().await {
                Ok(stopped) => proof.listeners_stopped += usize::from(stopped),
                Err(error) => {
                    listeners_ok = false;
                    proof
                        .errors
                        .push(format!("{} stop: {error:#}", source.state.name));
                }
            }
        }
        let producers_stopped = proof.source_writes_drained
            && proof.resource_owner_dropped
            && proof.http_client_dropped
            && listeners_ok;
        if let Some(observer) = self.observer.take() {
            proof
                .pools
                .push(close_pool(&observer, "observer", producers_stopped).await);
        }
        if let Some(db) = self.db.take() {
            proof
                .pools
                .push(close_pool(db.pool(), "writer", producers_stopped).await);
        }
        for pool in &proof.pools {
            if let Some(error) = &pool.error {
                proof.errors.push(format!("{} pool: {error}", pool.pool));
            }
        }
        proof.all_completed = producers_stopped
            && proof.errors.is_empty()
            && proof.pools.iter().all(|pool| {
                pool.error.is_none()
                    && pool.acquire_barrier_reached
                    && pool.close_completed
                    && pool.is_closed
                    && pool.final_size == 0
                    && pool.acquired_connections == pool.configured_max
                    && pool.explicit_closed_connections == pool.configured_max
            });
        let completed = proof.all_completed;
        self.epochs.push(proof);
        completed
    }

    async fn reopen(&mut self) -> Result<()> {
        ensure!(
            self.close_epoch("before_wal_reopen").await,
            "owned WAL close barrier failed before reopen"
        );
        ensure!(
            self.epochs
                .last()
                .is_some_and(|epoch| epoch.pools.len() == 2),
            "both WAL pools must close before reopen"
        );
        ensure!(
            self.db_path.is_file(),
            "owned WAL database disappeared before reopen"
        );
        for source in &mut self.sources {
            source.restart().await?;
        }
        self.open(0).await
    }

    async fn finish(mut self) -> (Value, Cleanup) {
        self.close_epoch("final").await;
        let observation = json!({"steps":self.steps,"databaseOpens":self.opens,
            "distinctQueries":self.queries.len(),"sources":self.sources.iter().map(|source|
                json!({"name":source.state.name,"address":source.address.to_string(),"replyStatus":source.state.reply.status,
                    "retryAfter":source.state.reply.retry_after,"physicalCalls":source.calls()})).collect::<Vec<_>>()});
        let mut cleanup = Cleanup {
            epochs: self.epochs,
            owned_dir_removed: false,
            errors: Vec::new(),
            all_completed: false,
        };
        for epoch in &cleanup.epochs {
            cleanup.errors.extend(
                epoch
                    .errors
                    .iter()
                    .map(|error| format!("{}: {error}", epoch.phase)),
            );
        }
        if cleanup.epochs.iter().all(|epoch| epoch.all_completed) {
            let owned = self.dir.parent() == Some(std::env::temp_dir().as_path())
                && self
                    .dir
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with("llmgw-r163-search-"));
            if !owned {
                cleanup
                    .errors
                    .push("owned directory boundary mismatch".into());
            } else if self.dir.exists() {
                match std::fs::remove_dir_all(&self.dir) {
                    Ok(()) => cleanup.owned_dir_removed = !self.dir.exists(),
                    Err(error) => cleanup
                        .errors
                        .push(format!("owned directory removal: {error}")),
                }
            } else {
                cleanup.owned_dir_removed = true;
            }
        }
        cleanup.all_completed = cleanup.errors.is_empty()
            && cleanup.owned_dir_removed
            && cleanup.epochs.iter().all(|epoch| epoch.all_completed);
        (observation, cleanup)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    label: String,
    observation: Value,
    target_failures: Vec<String>,
    fixture_error: Option<String>,
    cleanup: Cleanup,
}

// Cases are awaited in this test task; only the owned HTTP server is spawned.
type CaseFuture<'a> = Pin<Box<dyn Future<Output = Result<Vec<String>>> + 'a>>;

async fn run_case<F>(label: &str, check: F) -> Case
where
    F: for<'a> FnOnce(&'a mut Owned) -> CaseFuture<'a>,
{
    let mut owned = Owned::new();
    let result = AssertUnwindSafe(check(&mut owned)).catch_unwind().await;
    let (target_failures, fixture_error) = match result {
        Ok(Ok(failures)) => (failures, None),
        Ok(Err(error)) => (Vec::new(), Some(format!("{error:#}"))),
        Err(_) => (
            Vec::new(),
            Some("owned control panicked before aggregate assertions".into()),
        ),
    };
    let (observation, cleanup) = owned.finish().await;
    Case {
        label: label.into(),
        observation,
        target_failures,
        fixture_error,
        cleanup,
    }
}

fn require(failures: &mut Vec<String>, condition: bool, assertion: &str) {
    if !condition {
        failures.push(assertion.into());
    }
}

fn paused(rows: &[(String, String)], reason: &str) -> usize {
    rows.iter()
        .filter(|(key, raw)| {
            key.ends_with(".pause.v1")
                && serde_json::from_str::<Value>(raw).is_ok_and(|value| {
                    value["schema_version"] == 1
                        && value["paused"] == true
                        && value["reason"] == reason
                })
        })
        .count()
}

fn blocked(outcome: &Value) -> bool {
    outcome["error"].is_string() && outcome["hits"] == 0
}

fn complete(
    test: &str,
    cases: Vec<Case>,
    expected_fixtures: usize,
    expected_queries: usize,
    expected_epochs: usize,
) {
    let targets: Vec<_> = cases
        .iter()
        .flat_map(|case| {
            case.target_failures
                .iter()
                .map(|failure| format!("{}: {failure}", case.label))
        })
        .collect();
    let mut errors: Vec<String> = cases
        .iter()
        .flat_map(|case| {
            case.fixture_error
                .iter()
                .chain(case.cleanup.errors.iter())
                .map(|error| format!("{}: {error}", case.label))
        })
        .collect();
    let epochs: Vec<_> = cases.iter().flat_map(|case| &case.cleanup.epochs).collect();
    let pools: Vec<_> = epochs.iter().flat_map(|epoch| &epoch.pools).collect();
    let queries: usize = cases
        .iter()
        .map(|case| case.observation["distinctQueries"].as_u64().unwrap_or(0) as usize)
        .sum();
    if cases.len() != expected_fixtures
        || queries != expected_queries
        || epochs.len() != expected_epochs
        || pools.len() != expected_epochs * 2
    {
        errors.push("owned fixture/query/epoch/pool roster did not fully execute".into());
    }
    let all_completed = cases.iter().all(|case| case.cleanup.all_completed);
    let assertions_passed = targets.is_empty() && errors.is_empty() && all_completed;
    let witness = json!({"test":test,"assertionsPassed":assertions_passed,"observations":cases,
        "targetFailures":targets,"fixtureErrors":errors,"cleanup":{
            "fixtures":cases.len(),"epochs":epochs.len(),"sourceDrainsCompleted":epochs.iter().filter(|epoch| epoch.source_writes_drained).count(),
            "listenersStopped":epochs.iter().map(|epoch| epoch.listeners_stopped).sum::<usize>(),
            "poolsClosed":pools.iter().filter(|pool| pool.close_completed && pool.is_closed && pool.final_size==0).count(),
            "explicitClosedConnections":pools.iter().map(|pool| pool.explicit_closed_connections).sum::<u32>(),
            "ownedDirsRemoved":cases.iter().filter(|case| case.cleanup.owned_dir_removed).count(),
            "allCompleted":all_completed,"realServiceAcceptance":false}});
    eprintln!("R163_SEARCH_SOURCE_PROTECTION {witness}");
    assert!(
        errors.is_empty() && all_completed,
        "R163 fixture cleanup or control error: {errors:?}"
    );
    assert!(targets.is_empty(), "R163 target assertions: {targets:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_source_unbounded_refusal_blocks_distinct_queries_after_wal_reopen() {
    let mut cases = Vec::new();
    for status in [429, 503] {
        cases.push(run_case(&format!("unbounded-{status}"), move |owned| Box::pin(async move {
            owned.sources.push(Source::new("source-a", Reply { status,retry_after:None }).await?);
            owned.open(0).await?;
            let mut failures = Vec::new();
            let (first, first_outcome, metadata) = owned.execute(0,"first-refusal").await?;
            ensure!(first == 1 && blocked(&first_outcome), "first owned refusal must physically reach the configured source");
            let reason = format!("http_{status}");
            require(&mut failures, paused(&metadata,&reason)==1, "R163 unbounded: refusal must persist one physical-source manual pause");
            let (second, outcome, _) = owned.execute(0,"different-before-reopen").await?;
            require(&mut failures, second==0 && blocked(&outcome), "R163 unbounded: distinct second query must be blocked before physical send");
            owned.reopen().await?;
            let reopened = owned.metadata().await?;
            require(&mut failures, reopened==metadata && paused(&reopened,&reason)==1,
                "R163 unbounded: manual pause must survive complete WAL close and reopen");
            let (third, outcome, _) = owned.execute(0,"different-after-reopen").await?;
            require(&mut failures, third==0 && blocked(&outcome), "R163 unbounded: reopened resources must block a distinct third physical send");
            Ok(failures)
        })).await);
    }
    complete(
        "single_source_unbounded_refusal_blocks_distinct_queries_after_wal_reopen",
        cases,
        2,
        6,
        4,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_source_reliable_wait_and_plain_success_keep_distinct_controls() {
    let wait = run_case("reliable-wait", |owned| Box::pin(async move {
        owned.sources.push(Source::new("reliable", Reply {status:429,retry_after:Some("3600")}).await?);
        owned.open(0).await?;
        let mut failures = Vec::new();
        let (first, outcome, metadata) = owned.execute(0,"reliable-first").await?;
        ensure!(first==1 && blocked(&outcome), "reliable-wait positive control must reach owned HTTP source");
        let future_wait = metadata.iter().any(|(key,raw)| !key.ends_with(".pause.v1") && serde_json::from_str::<Value>(raw)
            .is_ok_and(|value| value["not_before_ms"].as_i64().is_some_and(|until| until > chrono::Utc::now().timestamp_millis())));
        require(&mut failures, future_wait && !metadata.iter().any(|(key,_)| key.ends_with(".pause.v1")),
            "R163 reliable wait: acknowledged Retry-After must persist a wait without inventing a manual pause");
        let (second, outcome, _) = owned.execute(0,"reliable-distinct").await?;
        require(&mut failures, second==0 && blocked(&outcome), "R163 reliable wait: distinct query must not bypass the acknowledged wait");
        Ok(failures)
    })).await;
    let plain = run_case("plain-success", |owned| Box::pin(async move {
        owned.sources.push(Source::new("plain", Reply {status:200,retry_after:None}).await?);
        owned.open(0).await?;
        let mut failures = Vec::new();
        for label in ["plain-first","plain-distinct"] {
            let (delta, outcome, metadata) = owned.execute(0,label).await?;
            let expected_query = owned.steps.last().unwrap()["query"].clone();
            require(&mut failures, delta==1 && outcome["error"].is_null() && outcome["hits"]==1
                && outcome["results"][0]["url"]=="https://r163-result.invalid/plain"
                && outcome["results"][0]["snippet"]==expected_query && outcome["reuse"]=="fresh",
                "R163 plain: each distinct successful query must physically send and return its own result");
            require(&mut failures, !metadata.iter().any(|(key,_)| key.ends_with(".pause.v1")),
                "R163 plain: successful source must not acquire a manual pause");
        }
        Ok(failures)
    })).await;
    complete(
        "single_source_reliable_wait_and_plain_success_keep_distinct_controls",
        vec![wait, plain],
        2,
        4,
        2,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn single_source_failure_is_scoped_to_the_selected_physical_source() {
    let case = run_case("endpoint-isolation", |owned| {
        Box::pin(async move {
            owned.sources.push(
                Source::new(
                    "endpoint-a",
                    Reply {
                        status: 503,
                        retry_after: None,
                    },
                )
                .await?,
            );
            owned.sources.push(
                Source::new(
                    "endpoint-b",
                    Reply {
                        status: 200,
                        retry_after: None,
                    },
                )
                .await?,
            );
            ensure!(
                owned.sources[0].address != owned.sources[1].address,
                "owned endpoints must differ"
            );
            owned.open(0).await?;
            let mut failures = Vec::new();
            let (first, outcome, _) = owned.execute(0, "a-first").await?;
            ensure!(
                first == 1 && blocked(&outcome),
                "endpoint A refusal must physically arrive"
            );
            let (second, outcome, _) = owned.execute(0, "a-distinct").await?;
            require(
                &mut failures,
                second == 0 && blocked(&outcome),
                "R163 isolation: paused endpoint A must block its next distinct query",
            );
            let (b, outcome, _) = owned.execute(1, "b-distinct").await?;
            require(
                &mut failures,
                b == 1
                    && outcome["error"].is_null()
                    && outcome["hits"] == 1
                    && outcome["results"][0]["url"] == "https://r163-result.invalid/endpoint-b",
                "R163 isolation: endpoint A pause must not block independent endpoint B",
            );
            let (last, outcome, metadata) = owned.execute(0, "a-after-b").await?;
            require(
                &mut failures,
                last == 0 && blocked(&outcome) && paused(&metadata, "http_503") == 1,
                "R163 isolation: A to B to A reconfiguration must retain A's physical-source pause",
            );
            let a_calls = owned.sources[0].calls();
            let b_calls = owned.sources[1].calls();
            let b_query = owned.steps.iter().find(|step| step["label"] == "b-distinct")
                .and_then(|step| step["query"].as_str());
            require(
                &mut failures,
                a_calls.len() == 1 && b_calls.len() == 1
                    && b_calls[0].get("q").map(String::as_str) == b_query,
                "R163 isolation: only the initial A refusal and explicit B query may reach either physical source",
            );
            Ok(failures)
        })
    })
    .await;
    complete(
        "single_source_failure_is_scoped_to_the_selected_physical_source",
        vec![case],
        1,
        4,
        1,
    );
}
