//! 建表语句。版本号递增即可平滑升级，不做破坏性变更。

use sqlx::SqlitePool;

pub const SCHEMA: &[(&str, &str)] = &[
    (
        "providers",
        r#"
CREATE TABLE IF NOT EXISTS providers (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    dialect       TEXT NOT NULL DEFAULT 'openai',
    base_url      TEXT NOT NULL,
    api_key_enc   TEXT NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    priority      INTEGER NOT NULL DEFAULT 100,
    rpm_limit     INTEGER NOT NULL DEFAULT 0,
    intelligence  INTEGER NOT NULL DEFAULT 50,
    note          TEXT,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_providers_enabled ON providers(enabled, priority);
"#,
    ),
    (
        "models",
        r#"
CREATE TABLE IF NOT EXISTS models (
    id               TEXT PRIMARY KEY,
    provider_id      TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
    alias            TEXT NOT NULL,
    upstream         TEXT NOT NULL,
    context_window   INTEGER NOT NULL DEFAULT 8192,
    supports_tools   INTEGER NOT NULL DEFAULT 0,
    supports_vision  INTEGER NOT NULL DEFAULT 0,
    supports_audio   INTEGER NOT NULL DEFAULT 0,
    supports_video   INTEGER NOT NULL DEFAULT 0,
    supports_stream  INTEGER NOT NULL DEFAULT 1,
    model_type       TEXT NOT NULL DEFAULT 'chat',
    upstream_path    TEXT,
    enabled          INTEGER NOT NULL DEFAULT 1,
    price_json       TEXT,
    overrides_json   TEXT
);
CREATE INDEX IF NOT EXISTS idx_models_alias ON models(alias);
"#,
    ),
    (
        "sessions",
        r#"
CREATE TABLE IF NOT EXISTS sessions (
    id                 TEXT PRIMARY KEY,
    snapshot_id        TEXT,
    title              TEXT NOT NULL DEFAULT '',
    sticky_provider_id TEXT,
    sticky_model       TEXT,
    sticky_expires_at  INTEGER,
    total_tokens       INTEGER NOT NULL DEFAULT 0,
    compact_count      INTEGER NOT NULL DEFAULT 0,
    token_ratio        REAL,
    summary            TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
"#,
    ),
    (
        "session_messages",
        r#"
CREATE TABLE IF NOT EXISTS session_messages (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role              TEXT NOT NULL,
    content           TEXT NOT NULL,
    content_json      TEXT,
    tool_calls        TEXT,
    tool_call_id      TEXT,
    name              TEXT,
    routed_provider   TEXT,
    routed_model      TEXT,
    compacted         INTEGER NOT NULL DEFAULT 0,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msgs_session ON session_messages(session_id, id);
"#,
    ),
    (
        "requests",
        r#"
CREATE TABLE IF NOT EXISTS requests (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    ts                INTEGER NOT NULL,
    session_id        TEXT,
    client            TEXT,
    requested_model   TEXT NOT NULL,
    routed_provider   TEXT,
    routed_model      TEXT,
    status            INTEGER,
    latency_ms        INTEGER,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    fallback_attempts INTEGER NOT NULL DEFAULT 0,
    error             TEXT,
    cost              REAL,
    currency          TEXT,
    rate_label        TEXT,
    estimated_prompt_tokens INTEGER,
    attempts_json     TEXT
);
CREATE INDEX IF NOT EXISTS idx_req_ts ON requests(ts DESC);
"#,
    ),
    (
        "usage_daily",
        r#"
CREATE TABLE IF NOT EXISTS usage_daily (
    day               TEXT NOT NULL,
    provider_id       TEXT NOT NULL,
    model             TEXT NOT NULL,
    currency          TEXT NOT NULL DEFAULT '',
    requests          INTEGER NOT NULL DEFAULT 0,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    errors            INTEGER NOT NULL DEFAULT 0,
    cost              REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider_id, model, currency)
);
"#,
    ),
    (
        "snapshots",
        r#"
CREATE TABLE IF NOT EXISTS snapshots (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    created_at  TEXT NOT NULL
);
"#,
    ),
    (
        "remote_access_keys",
        r#"
CREATE TABLE IF NOT EXISTS remote_access_keys (
    id          TEXT PRIMARY KEY,
    label       TEXT NOT NULL,
    key_hash    TEXT NOT NULL UNIQUE,
    enabled     INTEGER NOT NULL DEFAULT 1,
    rpm_limit   INTEGER NOT NULL DEFAULT 60,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_remote_access_keys_enabled ON remote_access_keys(enabled);
"#,
    ),
    (
        "token_calibration",
        r#"
CREATE TABLE IF NOT EXISTS token_calibration (
    provider_id TEXT NOT NULL,
    model       TEXT NOT NULL,
    samples     INTEGER NOT NULL DEFAULT 0,
    ratio       REAL NOT NULL DEFAULT 1.0,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (provider_id, model)
);
"#,
    ),
    (
        // 任务卡二 A5：账号型上游的运行时定义。
        //
        // 单独一张表而不是塞进 providers 的 JSON 列：一个运行时会被
        // **多个** Provider 引用（同一个 Codex 登录可以挂几个不同的模型行），
        // 塞进 Provider 里会让「改一次登录配置要改 N 行」。
        "agent_runtimes",
        r#"
CREATE TABLE IF NOT EXISTS agent_runtimes (
    id         TEXT PRIMARY KEY,
    -- 适配器标识，对应 AdapterRegistry 里的 key（如 'codex' / 'fake'）。
    -- **不做外键**：适配器是代码里的东西，不是数据，
    -- 而「代码里有但库里没有」与「库里有但代码里没有」两种情况
    -- 都要能给出可读错误（后者见 AdapterRegistry::resolve）。
    kind       TEXT NOT NULL,
    label      TEXT NOT NULL,
    -- 运行时的附加配置（如可执行文件路径、模型别名表）。JSON 对象。
    options_json TEXT,
    enabled    INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"#,
    ),
    (
        "benefit_runs",
        r#"
CREATE TABLE IF NOT EXISTS benefit_runs (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id   TEXT NOT NULL,
    platform     TEXT NOT NULL,
    window_key   TEXT NOT NULL,
    campaign_key TEXT,
    verdict      TEXT NOT NULL,
    amount       REAL,
    message      TEXT,
    manual       INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_benefit_runs_account ON benefit_runs(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_benefit_runs_window ON benefit_runs(account_id, window_key, verdict);
"#,
    ),
    (
        "meta",
        r#"
CREATE TABLE IF NOT EXISTS meta (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"#,
    ),
    (
        "app_secrets",
        r#"
-- 应用级密钥（当前只有搜索后端 API Key）。值是 AES-256-GCM 密文：
-- config.toml 是明文落盘且会随项目快照传播，密钥绝不能进那里。
CREATE TABLE IF NOT EXISTS app_secrets (
    name       TEXT PRIMARY KEY,
    value_enc  TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
"#,
    ),
];

pub async fn run(pool: &SqlitePool) -> anyhow::Result<()> {
    // Reject an invalid V2 contract before starting any legacy schema writes.
    super::client_usage_journal_schema::preflight(pool).await?;
    super::budget_archive_schema::preflight(pool).await?;
    for (name, sql) in SCHEMA
        .iter()
        .chain(super::catalog_schema::SCHEMA.iter())
        .chain(super::entitlement_schema::SCHEMA.iter())
        .chain(super::benefit_principal_schema::SCHEMA.iter())
        .chain(super::request_feedback_schema::SCHEMA.iter())
        .chain(super::budget_schema::SCHEMA.iter())
        .chain(super::desktop_chat_receipt_schema::SCHEMA.iter())
        .chain(super::conversation_verdict_schema::SCHEMA.iter())
    {
        sqlx::raw_sql(sql)
            .execute(pool)
            .await
            .map_err(|e| anyhow::anyhow!("migration `{name}` failed: {e}"))?;
    }
    // `CREATE TABLE IF NOT EXISTS` 不会给已存在的用户数据库补列。以下迁移必须可重入：
    // 旧库补列、新库无操作，且不依赖任何一次性的版本标记。
    ensure_column(pool, "session_messages", "tool_call_id", "TEXT").await?;
    ensure_column(pool, "session_messages", "name", "TEXT").await?;
    ensure_column(pool, "session_messages", "content_json", "TEXT").await?;
    ensure_column(pool, "models", "price_json", "TEXT").await?;
    ensure_column(pool, "models", "overrides_json", "TEXT").await?;
    ensure_column(
        pool,
        "models",
        "supports_audio",
        "INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    ensure_column(
        pool,
        "models",
        "supports_video",
        "INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    ensure_column(pool, "models", "model_type", "TEXT NOT NULL DEFAULT 'chat'").await?;
    ensure_column(pool, "models", "upstream_path", "TEXT").await?;
    ensure_column(pool, "models", "local_json", "TEXT").await?;
    ensure_column(
        pool,
        "models",
        "supports_thinking",
        "INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    ensure_column(pool, "requests", "cost", "REAL").await?;
    ensure_column(pool, "requests", "currency", "TEXT").await?;
    ensure_column(pool, "requests", "rate_label", "TEXT").await?;
    ensure_column(pool, "requests", "estimated_prompt_tokens", "INTEGER").await?;
    ensure_column(pool, "requests", "attempts_json", "TEXT").await?;
    // Additive, no backfill. NULL means unobserved, not an empty plan.
    ensure_column(pool, "requests", "route_decision_json", "TEXT").await?;
    ensure_column(pool, "requests", "route_intent", "TEXT").await?;
    ensure_column(pool, "requests", "route_classifier", "TEXT").await?;
    ensure_column(pool, "requests", "route_search", "TEXT").await?;
    ensure_column(pool, "requests", "route_search_hits", "INTEGER").await?;
    ensure_column(pool, "requests", "route_refined", "INTEGER").await?;
    ensure_column(pool, "requests", "route_refine_note", "TEXT").await?;
    // B2 预算闸门：把一次消费归因到某个远程 Key。
    //
    // 历史行一律 NULL，语义是「这次消费不属于任何远程 Key，是本机统一 Key 发的」。
    // **不要按 client 字段猜着回填** —— client 是客户端自报的字符串
    // （`remote-key:<id>` 只是网关自己写的格式），不是 Key 身份；
    // 猜错了会把别人的钱算到这个 Key 头上，而且算错了没有任何报错。
    ensure_column(pool, "requests", "access_key_id", "TEXT").await?;
    // B3 审计存储：改写后的最终提示词。**默认不写** ——
    // 由 `audit.store_refined_prompt` 显式打开，且写入前必须脱敏。
    // 开这个列而不是建新表：它与一次请求一一对应，且审计查询要按行返回。
    ensure_column(pool, "requests", "refined_prompt", "TEXT").await?;
    ensure_column(
        pool,
        "remote_access_keys",
        "monthly_budget_micros",
        "INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    // 币种与额度必须成对：多币种的数字加在一起是没有意义的。
    ensure_column(
        pool,
        "remote_access_keys",
        "budget_currency",
        "TEXT NOT NULL DEFAULT ''",
    )
    .await?;
    // JSON 数组字符串。空 = 不限。存 TEXT 而不是关联表：
    // 一个 Key 的模型白名单只有几十条，建表反而要多一次 join 与一套增删改。
    ensure_column(
        pool,
        "remote_access_keys",
        "allowed_models",
        "TEXT NOT NULL DEFAULT ''",
    )
    .await?;
    ensure_column(pool, "sessions", "token_ratio", "REAL").await?;
    // D1 模型级能力分。**存 TEXT 而不是若干 INTEGER 列** ——
    // 能力是多维的（coding / reasoning / knowledge / math / 吞吐 / 首包 / 单价…），
    // 拆成定宽列会让「加一个维度」变成一次表结构迁移，
    // 而维度还会继续加（D2 就要接数据来源）。
    // 与 `models.local_json` 同构，读写方式照抄。
    ensure_column(pool, "models", "capabilities_json", "TEXT").await?;
    // D2：多来源账本。与 `capabilities_json` **两列并存，不是重复存储** ——
    // 它们回答不同的问题：
    //   `capabilities_json`       = 解析后的**定值**（路由实际用的那个数）
    //   `capability_sources_json` = 每一维**各来源各说过什么**（界面展示冲突用）
    // 只留前者则冲突信息丢失（「用户填的没生效」永远查不出来）；
    // 只留后者则每次路由都要现算，且 D1 之前写的旧行没有账本。
    ensure_column(pool, "models", "capability_sources_json", "TEXT").await?;
    // 任务卡二 A5：Provider 的第二种上游形态。
    //
    // **NULL 是默认且必须保持不变** —— 它表示「走原有的 HTTP 直连路径」，
    // 而那是绝大多数 Provider 的现状（铁律：模式隔离）。
    // 用 INTEGER 而不是布尔：这里放的是 `agent_runtimes.id`，是个引用。
    ensure_column(pool, "providers", "runtime_id", "TEXT").await?;
    // B4 traceId 贯穿。**本地永远要有** —— 即使 OTLP 导出关着，
    // traceId 也必须落库并在审计页可见，否则「导不出」会退化成「查不到」。
    ensure_column(pool, "requests", "trace_id", "TEXT").await?;
    // D4 ③：交互信号采集（**只采集不训练**）。
    //
    // 两类弱信号：用户显式点名模型（说明上次没选对）、同一会话内换过几次模型
    // （说明前面的结果不满足）。事实源 I.1 指出 RouteLLM 的强信号来自 LMSYS 的
    // 人类偏好对 —— 本地拿不到，这两类是能拿到的那部分。
    //
    // `DEFAULT 0` 让**历史行**自动落到「没有信号」：这些列不存在的时候，
    // 我们确实一次都没观测到。给它补一个猜测值才是真的撒谎。
    ensure_column(pool, "requests", "user_pinned_model", "INTEGER DEFAULT 0").await?;
    ensure_column(
        pool,
        "requests",
        "session_model_switches",
        "INTEGER DEFAULT 0",
    )
    .await?;
    // 换模型计数每次都要读「同会话最近一条」，没有索引时那是全表扫。
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_req_session ON requests(session_id, ts)")
        .execute(pool)
        .await?;
    // D4 级联：**为什么这次没升级**。此前只有 tracing 日志里有它，
    // 审计页看不到 —— 于是「级联到底有没有生效」只能靠猜。
    // 存 code 不存中文：中文措辞随时会改，而落库的值是数据字典的一部分。
    ensure_column(pool, "requests", "cascade_attempts", "INTEGER DEFAULT 0").await?;
    ensure_column(pool, "requests", "cascade_stop", "TEXT").await?;
    // 索引：审计页要「按 traceId 串联一次请求的全部尝试」，
    // 没有索引时那是全表扫。`CREATE INDEX IF NOT EXISTS` 是幂等的，
    // 对已有库重复执行安全。
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_req_trace ON requests(trace_id)")
        .execute(pool)
        .await?;
    migrate_usage_daily_currency(pool).await?;
    ensure_column(
        pool,
        "catalog_scan_state",
        "runtime_pending",
        "INTEGER NOT NULL DEFAULT 0",
    )
    .await?;
    super::catalog_schema::finish(pool).await?;
    super::budget_archive_schema::migrate(pool).await?;
    super::capability_declaration_schema::migrate(pool).await?;
    super::client_usage_journal_schema::migrate(pool).await?;
    Ok(())
}

async fn table_columns(pool: &SqlitePool, table: &str) -> anyhow::Result<Vec<String>> {
    let rows = sqlx::query(&format!("PRAGMA table_info({table})"))
        .fetch_all(pool)
        .await?;
    Ok(rows
        .iter()
        .map(|row| {
            use sqlx::Row;
            row.get::<String, _>("name")
        })
        .collect())
}

async fn ensure_column(
    pool: &SqlitePool,
    table: &str,
    column: &str,
    definition: &str,
) -> anyhow::Result<()> {
    if table_columns(pool, table)
        .await?
        .iter()
        .any(|c| c == column)
    {
        return Ok(());
    }
    sqlx::query(&format!(
        "ALTER TABLE {table} ADD COLUMN {column} {definition}"
    ))
    .execute(pool)
    .await?;
    Ok(())
}

/// `usage_daily` 的旧主键是 (day, provider_id, model)，不含币种。SQLite 不能直接
/// 修改主键，只能重建；旧行没有计价币种与花费，保留 token 计数并写明币种未知。
async fn migrate_usage_daily_currency(pool: &SqlitePool) -> anyhow::Result<()> {
    if table_columns(pool, "usage_daily")
        .await?
        .iter()
        .any(|c| c == "currency")
    {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    sqlx::raw_sql(
        r#"
ALTER TABLE usage_daily RENAME TO usage_daily_legacy;
CREATE TABLE usage_daily (
    day               TEXT NOT NULL,
    provider_id       TEXT NOT NULL,
    model             TEXT NOT NULL,
    currency          TEXT NOT NULL DEFAULT '',
    requests          INTEGER NOT NULL DEFAULT 0,
    prompt_tokens     INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    errors            INTEGER NOT NULL DEFAULT 0,
    cost              REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (day, provider_id, model, currency)
);
INSERT INTO usage_daily (day, provider_id, model, currency, requests, prompt_tokens, completion_tokens, errors, cost)
    SELECT day, provider_id, model, '', requests, prompt_tokens, completion_tokens, errors, 0
    FROM usage_daily_legacy;
DROP TABLE usage_daily_legacy;
"#,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}
