//! A fixed, representative pre-verdict WAL database, not every historical DB.
//! The input is reconstructed from R163 dd1b0d84a34e46a837214561f43d436d573afbcf:
//! db/migrations.rs SHA256 5BAF52AC39A48DCFC15689EB6FDF781CC44F4020F041E27A20E0BE8D0211ABFC
//! (six relevant table definitions plus its additive request columns), and
//! db/request_feedback_schema.rs SHA256 FACC46898F90D87A881128F3A636F00AB1EEB0C1FCE424C2637058D48A26B71E.
//! No current production migration is used to construct the old input, and no
//! future verdict Rust types, public stubs, formal profile or external services
//! are required. Only Db::connect_path is the migration entry under test.

use anyhow::{ensure, Context, Result};
use futures_util::FutureExt;
use llm_gateway_lib::db::Db;
use serde::Serialize;
use serde_json::{json, Value};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions},
    SqlitePool,
};
use std::{collections::BTreeMap, panic::AssertUnwindSafe, path::PathBuf, time::Duration};
use tokio::time::timeout;

const TEST: &str = "old_wal_verdict_migration_is_additive_and_reentrant";
type ColumnInfo = (i64, String, String, i64, Option<String>, i64);
type RawVerdict = (String, i64, String, i64, String, i64, String, String, i64);
const LEGACY_SQL: &str = r#"
CREATE TABLE sessions (
 id TEXT PRIMARY KEY, snapshot_id TEXT, title TEXT NOT NULL DEFAULT '',
 sticky_provider_id TEXT, sticky_model TEXT, sticky_expires_at INTEGER,
 total_tokens INTEGER NOT NULL DEFAULT 0, compact_count INTEGER NOT NULL DEFAULT 0,
 token_ratio REAL, summary TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_sessions_updated ON sessions(updated_at DESC);
CREATE TABLE session_messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 role TEXT NOT NULL, content TEXT NOT NULL, content_json TEXT, tool_calls TEXT,
 tool_call_id TEXT, name TEXT, routed_provider TEXT, routed_model TEXT,
 compacted INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0,
 completion_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE INDEX idx_msgs_session ON session_messages(session_id,id);
CREATE TABLE requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, session_id TEXT,
 client TEXT, requested_model TEXT NOT NULL, routed_provider TEXT, routed_model TEXT,
 status INTEGER, latency_ms INTEGER, prompt_tokens INTEGER NOT NULL DEFAULT 0,
 completion_tokens INTEGER NOT NULL DEFAULT 0, fallback_attempts INTEGER NOT NULL DEFAULT 0,
 error TEXT, cost REAL, currency TEXT, rate_label TEXT, estimated_prompt_tokens INTEGER,
 attempts_json TEXT, route_decision_json TEXT, route_intent TEXT, route_classifier TEXT,
 route_search TEXT, route_search_hits INTEGER, route_refined INTEGER, route_refine_note TEXT,
 access_key_id TEXT, refined_prompt TEXT, trace_id TEXT, user_pinned_model INTEGER DEFAULT 0,
 session_model_switches INTEGER DEFAULT 0, cascade_attempts INTEGER DEFAULT 0, cascade_stop TEXT
);
CREATE INDEX idx_req_ts ON requests(ts DESC);
CREATE INDEX idx_req_session ON requests(session_id,ts);
CREATE INDEX idx_req_trace ON requests(trace_id);
CREATE TABLE usage_daily (
 day TEXT NOT NULL, provider_id TEXT NOT NULL, model TEXT NOT NULL,
 currency TEXT NOT NULL DEFAULT '', requests INTEGER NOT NULL DEFAULT 0,
 prompt_tokens INTEGER NOT NULL DEFAULT 0, completion_tokens INTEGER NOT NULL DEFAULT 0,
 errors INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
 PRIMARY KEY(day,provider_id,model,currency)
);
CREATE TABLE meta (key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE request_feedback (
 request_id INTEGER PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
 confirmed_class TEXT CHECK(confirmed_class IS NULL OR confirmed_class IN ('simple','vision','reasoning')),
 outcome TEXT CHECK(outcome IS NULL OR outcome IN ('met_need','did_not_meet_need','unsure')),
 revision INTEGER NOT NULL CHECK(revision>=1),source TEXT NOT NULL CHECK(source='local_user'),
 created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
);
CREATE TABLE owned_unrelated (id INTEGER PRIMARY KEY,value BLOB NOT NULL);
CREATE INDEX owned_unrelated_value ON owned_unrelated(value);
INSERT INTO sessions VALUES('owned-old-session',NULL,'owned title','owned-provider','physical',NULL,39,1,1.25,'owned old summary','2026-11-28','2026-11-29');
INSERT INTO session_messages(id,session_id,role,content,content_json,prompt_tokens,completion_tokens,created_at)
 VALUES(7,'owned-old-session','user','owned old message','{"kind":"owned"}',34,5,'2026-11-28');
INSERT INTO requests(id,ts,session_id,client,requested_model,routed_provider,routed_model,status,prompt_tokens,completion_tokens,cost,currency,attempts_json,trace_id,route_intent,route_classifier)
 VALUES(41,1,'owned-old-session','desktop-chat','alias','owned-provider','physical',200,34,5,0.125,'USD','[{"attempt":1}]','11111111111111111111111111111111','simple','rule'),
       (42,2,'owned-old-session','desktop-chat','alias','owned-provider','physical',503,0,0,NULL,NULL,NULL,'22222222222222222222222222222222',NULL,NULL);
INSERT INTO request_feedback VALUES(41,'simple','met_need',1,'local_user',10,11);
INSERT INTO usage_daily VALUES('2026-11-28','owned-provider','physical','USD',2,34,5,1,0.125);
INSERT INTO meta VALUES('owned-r164-setting','{"keep":true,"zero":0}','2026-11-28');
INSERT INTO owned_unrelated VALUES(3,X'00017FFF');
"#;

const OLD_TABLES: [&str; 7] = [
    "sessions",
    "session_messages",
    "requests",
    "request_feedback",
    "usage_daily",
    "meta",
    "owned_unrelated",
];

#[derive(Debug, PartialEq, Eq, Serialize)]
struct Snapshot {
    rows: BTreeMap<String, Vec<String>>,
    schema: Vec<(String, String, String, Option<String>)>,
}

async fn snapshot(pool: &SqlitePool) -> Result<Snapshot> {
    let mut rows = BTreeMap::new();
    for table in OLD_TABLES {
        // quote() retains NULL/numeric/text/blob storage values without assuming
        // a future DTO. All identifiers come from this fixed fixture/schema.
        let columns: Vec<ColumnInfo> = sqlx::query_as(&format!("PRAGMA table_info({table})"))
            .fetch_all(pool)
            .await?;
        ensure!(!columns.is_empty(), "old fixture table missing: {table}");
        let projection = columns
            .iter()
            .map(|(_, name, ..)| format!("quote(\"{name}\")"))
            .collect::<Vec<_>>()
            .join(" || '|' || ");
        let values =
            sqlx::query_scalar(&format!("SELECT {projection} FROM {table} ORDER BY rowid"))
                .fetch_all(pool)
                .await?;
        rows.insert(table.into(), values);
    }
    let schema = sqlx::query_as(
        "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE tbl_name IN \
         ('sessions','session_messages','requests','request_feedback','usage_daily','meta','owned_unrelated') \
         ORDER BY type,name",
    )
    .fetch_all(pool)
    .await?;
    Ok(Snapshot { rows, schema })
}

async fn verdict_present(pool: &SqlitePool) -> Result<bool> {
    Ok(sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='conversation_verdict_revisions'",
    )
    .fetch_one(pool)
    .await?
        == 1)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PoolClose {
    pool: String,
    configured_max: u32,
    acquired_connections: u32,
    explicit_closed_connections: u32,
    acquire_barrier_reached: bool,
    close_completed: bool,
    is_closed: bool,
    final_size: u32,
    error: Option<String>,
}

async fn close_pool(pool: &SqlitePool, name: &str, expected_max: u32) -> PoolClose {
    let mut proof = PoolClose {
        pool: name.into(),
        configured_max: pool.options().get_max_connections(),
        acquired_connections: 0,
        explicit_closed_connections: 0,
        acquire_barrier_reached: false,
        close_completed: false,
        is_closed: pool.is_closed(),
        final_size: pool.size(),
        error: None,
    };
    let result = timeout(Duration::from_secs(10), async {
        ensure!(!pool.is_closed(), "pool closed before owned permit barrier");
        ensure!(
            proof.configured_max == expected_max,
            "unexpected owned pool maximum"
        );
        ensure!(
            pool.options().get_min_connections() == 0,
            "pool can replenish"
        );
        // No listeners, spawned queries or audit producers exist in this fixture.
        // All query futures have completed before this SQLx 0.8.6 close barrier.
        let mut held = Vec::new();
        for _ in 0..expected_max {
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
        ensure!(
            pool.is_closed() && pool.size() == 0,
            "pool not closed and empty"
        );
        Ok::<(), anyhow::Error>(())
    })
    .await;
    proof.error = match result {
        Ok(Ok(())) => None,
        Ok(Err(error)) => Some(format!("{error:#}")),
        Err(_) => Some("owned all-permit close exceeded total 10 seconds".into()),
    };
    proof.final_size = pool.size();
    proof.is_closed = pool.is_closed();
    proof
}

struct Owned {
    root: PathBuf,
    path: PathBuf,
    pools: Vec<(String, SqlitePool, u32)>,
    closed: Vec<PoolClose>,
    observations: Vec<Value>,
    targets: Vec<String>,
    errors: Vec<String>,
}

impl Owned {
    fn new() -> Result<Self> {
        let parent = std::env::temp_dir().canonicalize()?;
        let root = parent.join(format!("llmgw-r164-old-wal-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root)?;
        let root = root.canonicalize()?;
        ensure!(
            root.parent() == Some(parent.as_path()),
            "owned directory escaped temp parent"
        );
        Ok(Self {
            path: root.join("old.sqlite"),
            root,
            pools: Vec::new(),
            closed: Vec::new(),
            observations: Vec::new(),
            targets: Vec::new(),
            errors: Vec::new(),
        })
    }
    fn keep(&mut self, name: &str, pool: &SqlitePool, max: u32) {
        self.pools.push((name.into(), pool.clone(), max));
    }
    fn check(&mut self, condition: bool, message: &str) {
        if !condition {
            self.targets.push(message.into());
        }
    }
    async fn close_epoch(&mut self) -> Result<()> {
        for (name, pool, max) in self.pools.drain(..).rev() {
            let proof = close_pool(&pool, &name, max).await;
            if let Some(error) = &proof.error {
                self.errors.push(format!("{name}: {error}"));
            }
            self.closed.push(proof);
        }
        ensure!(
            self.errors.is_empty(),
            "owned epoch did not close completely"
        );
        Ok(())
    }
    async fn observer(&mut self, name: &str) -> Result<SqlitePool> {
        let observer = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                SqliteConnectOptions::new()
                    .filename(&self.path)
                    .read_only(true)
                    .busy_timeout(Duration::from_secs(5)),
            )
            .await?;
        self.keep(name, &observer, 1);
        Ok(observer)
    }
}

async fn exercise(owned: &mut Owned) -> Result<()> {
    let legacy = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(&owned.path)
                .create_if_missing(true)
                .journal_mode(SqliteJournalMode::Wal)
                .foreign_keys(true),
        )
        .await?;
    owned.keep("legacy-input", &legacy, 1);
    sqlx::raw_sql(LEGACY_SQL).execute(&legacy).await?;
    // Any migration DML against these existing facts must fail, not merely leave
    // coincidentally equal final values. The unrelated extension is also retained.
    for table in OLD_TABLES {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            sqlx::raw_sql(&format!(
                "CREATE TRIGGER owned_guard_{table}_{operation} BEFORE {operation} ON {table} \
                 BEGIN SELECT RAISE(ABORT,'owned legacy fact mutation'); END;"
            ))
            .execute(&legacy)
            .await?;
        }
    }
    ensure!(
        !verdict_present(&legacy).await?,
        "old input unexpectedly contains verdict table"
    );
    let before = snapshot(&legacy).await?;
    ensure!(
        before.rows["requests"].len() == 2 && before.rows["request_feedback"].len() == 1,
        "old input positive control is incomplete"
    );
    let journal: String = sqlx::query_scalar("PRAGMA journal_mode")
        .fetch_one(&legacy)
        .await?;
    ensure!(journal == "wal", "old input is not WAL");
    owned
        .observations
        .push(json!({"phase":"legacy_input","verdictTable":false,
        "journalMode":journal,"requests":2,"requestFeedback":1,"watchedTables":7,
        "mutationGuards":21,"sourceCommit":"dd1b0d84a34e46a837214561f43d436d573afbcf"}));
    drop(legacy);
    owned.close_epoch().await?;

    let mut inserted = false;
    let mut first_verdict_schema: Option<String> = None;
    for (index, phase) in ["first_open", "closed_reopen"].into_iter().enumerate() {
        let db = Db::connect_path(&owned.path)
            .await
            .context("public old-WAL open")?;
        owned.keep(&format!("{phase}-writer"), db.pool(), 8);
        let observer = owned.observer(&format!("{phase}-observer")).await?;
        let after = snapshot(&observer).await?;
        let facts_unchanged = after.rows == before.rows;
        let schema_unchanged = after.schema == before.schema;
        owned.check(
            facts_unchanged,
            "R164 additive migration preserves all seeded legacy facts",
        );
        owned.check(
            schema_unchanged,
            "R164 additive migration preserves watched legacy schema and guards",
        );
        let mode: String = sqlx::query_scalar("PRAGMA journal_mode")
            .fetch_one(&observer)
            .await?;
        let foreign_keys: i64 = sqlx::query_scalar("PRAGMA foreign_keys")
            .fetch_one(db.pool())
            .await?;
        let integrity: String = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_one(&observer)
            .await?;
        let fk_errors = sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&observer)
            .await?
            .len();
        owned.check(
            mode == "wal" && foreign_keys == 1 && integrity == "ok" && fk_errors == 0,
            "R164 migrated owned database retains WAL, integrity and foreign keys",
        );
        let present = verdict_present(&observer).await?;
        owned.check(
            present,
            &format!("R164 additive verdict migration creates table during {phase}"),
        );
        let mut count = None;
        let mut shape_checked = false;
        let mut persisted = None;
        if present {
            let actual_count: i64 =
                sqlx::query_scalar("SELECT COUNT(*) FROM conversation_verdict_revisions")
                    .fetch_one(&observer)
                    .await?;
            count = Some(actual_count);
            let columns: Vec<(String, String, i64, i64)> = sqlx::query_as(
                "SELECT name,type,\"notnull\",pk FROM pragma_table_info('conversation_verdict_revisions') ORDER BY cid")
                .fetch_all(&observer).await?;
            let expected: Vec<(String, String, i64, i64)> = [
                ("group_id", "TEXT", 1, 1),
                ("revision", "INTEGER", 1, 2),
                ("session_id", "TEXT", 1, 0),
                ("anchor_request_id", "INTEGER", 1, 0),
                ("membership", "TEXT", 1, 0),
                ("through_request_id", "INTEGER", 1, 0),
                ("outcome", "TEXT", 0, 0),
                ("source", "TEXT", 1, 0),
                ("recorded_at_ms", "INTEGER", 1, 0),
            ]
            .into_iter()
            .map(|(n, t, nn, pk)| (n.into(), t.into(), nn, pk))
            .collect();
            let foreign: Vec<(String, String, String, String)> = sqlx::query_as(
                "SELECT \"table\",\"from\",\"to\",on_delete FROM pragma_foreign_key_list('conversation_verdict_revisions')")
                .fetch_all(&observer).await?;
            owned.check(columns == expected && foreign == vec![("requests".into(),"anchor_request_id".into(),"id".into(),"CASCADE".into())],
                "R164 verdict schema retains approved columns, composite revision key and anchor cascade");
            shape_checked = true;
            let schema: String = sqlx::query_scalar("SELECT sql FROM sqlite_master WHERE type='table' AND name='conversation_verdict_revisions'")
                .fetch_one(&observer).await?;
            if index == 0 {
                owned.check(actual_count == 0, "R164 additive verdict migration never backfills a verdict from request feedback");
                first_verdict_schema = Some(schema);
                // This is an explicit fixture-owned human record, not inferred
                // from the old request feedback, nor a substitute for DAO/IPC QA.
                let result = sqlx::query("INSERT INTO conversation_verdict_revisions(group_id,revision,session_id,anchor_request_id,membership,through_request_id,outcome,source,recorded_at_ms) VALUES('owned-group',1,'owned-old-session',41,?,42,'unsure','local_user',123)")
                    .bind("a".repeat(64)).execute(db.pool()).await;
                inserted = result.is_ok();
                owned.check(
                    inserted,
                    "R164 approved raw verdict row can be stored after additive migration",
                );
            } else {
                let row: Option<RawVerdict> = sqlx::query_as(
                    "SELECT group_id,revision,session_id,anchor_request_id,membership,through_request_id,outcome,source,recorded_at_ms FROM conversation_verdict_revisions WHERE group_id='owned-group'")
                    .fetch_optional(&observer).await?;
                let unchanged = inserted
                    && actual_count == 1
                    && row
                        == Some((
                            "owned-group".into(),
                            1,
                            "owned-old-session".into(),
                            41,
                            "a".repeat(64),
                            42,
                            "unsure".into(),
                            "local_user".into(),
                            123,
                        ));
                persisted = Some(unchanged);
                owned.check(
                    unchanged,
                    "R164 complete close/reopen retains the exact explicit verdict row",
                );
                owned.check(
                    first_verdict_schema.as_ref() == Some(&schema),
                    "R164 reentrant migration preserves the existing verdict table definition",
                );
            }
        }
        owned
            .observations
            .push(json!({"phase":phase,"entry":"Db::connect_path",
            "verdictTable":present,"verdictCountBeforeFixtureWrite":count,
            "legacyFactsUnchanged":facts_unchanged,"legacySchemaUnchanged":schema_unchanged,
            "journalMode":mode,"foreignKeys":foreign_keys,"integrity":integrity,
            "foreignKeyErrors":fk_errors,"verdictShapeChecked":shape_checked,
            "explicitVerdictWritten":inserted,"explicitVerdictPreserved":persisted}));
        drop(observer);
        drop(db);
        owned.close_epoch().await?;
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_wal_verdict_migration_is_additive_and_reentrant() {
    let mut owned = Owned::new().expect("create R164 owned fixture directory");
    let mut exercise_finished = false;
    match timeout(
        Duration::from_secs(90),
        AssertUnwindSafe(exercise(&mut owned)).catch_unwind(),
    )
    .await
    {
        Ok(Ok(Ok(()))) => exercise_finished = true,
        Ok(Ok(Err(error))) => {
            exercise_finished = true;
            owned.errors.push(format!("exercise: {error:#}"));
        }
        Ok(Err(_)) => owned.errors.push("exercise panicked before cleanup".into()),
        Err(_) => owned
            .errors
            .push("exercise exceeded owned 90-second bound".into()),
    }
    if let Err(error) = owned.close_epoch().await {
        if !owned
            .errors
            .iter()
            .any(|s| s.contains("epoch did not close"))
        {
            owned.errors.push(format!("final cleanup: {error:#}"));
        }
    }
    let mut removed = false;
    // Never delete an owned directory after a failed close or a fixture error.
    if owned.errors.is_empty() {
        match std::fs::remove_dir_all(&owned.root) {
            Ok(()) => removed = true,
            Err(error) => owned
                .errors
                .push(format!("owned directory removal: {error}")),
        }
    }
    let clean = owned.errors.is_empty() && removed && owned.closed.len() == 5;
    let passed = clean && owned.targets.is_empty();
    eprintln!(
        "R164_CONVERSATION_VERDICT_MIGRATION {}",
        json!({
            "test":TEST,"assertionsPassed":passed,"targetFailures":owned.targets,
            "fixtureErrors":owned.errors,"observations":owned.observations,
        "cleanup":{"allQueryFuturesCompleted":exercise_finished,"pools":owned.closed,
                "expectedPools":5,"expectedExplicitConnections":19,"directoryRemoved":removed,
                "complete":clean},
            "scope":{"ownedWalOnly":true,"formalDatabase":false,"nativeIpcClaimed":false,
                "allHistoricalSchemasClaimed":false}
        })
    );
    assert!(
        clean,
        "R164 migration fixture cleanup must complete: {:?}",
        owned.errors
    );
    assert!(
        passed,
        "R164 migration target assertions failed: {:?}",
        owned.targets
    );
}
