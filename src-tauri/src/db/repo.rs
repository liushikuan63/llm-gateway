//! 数据访问。所有 SQL 集中在此，便于后续替换存储后端。
pub mod audit_v2;
pub mod catalog;
pub mod client_usage_journal;
pub mod conversation_feedback;
pub(crate) mod native_usage;
pub mod price_observation;
pub mod request_feedback;
pub(crate) mod request_timing;
pub mod session_list;
pub(crate) mod trae_registration;

use chrono::Utc;
use serde::Serialize;
use sqlx::{Row, SqliteConnection, SqlitePool};

use crate::domain::*;
use crate::error::Result;

/* ------------------------------- Providers ------------------------------- */

fn desktop_bridge_name(kind: &str) -> Result<&'static str> {
    match kind {
        "qoder" => Ok("Qoder"),
        "workbuddy" => Ok("WorkBuddy"),
        "trae" => Ok("Trae CN"),
        _ => Err(crate::error::GatewayError::Protocol("未知客户端".into())),
    }
}

fn desktop_bridge_identity(kind: &str, id: &str, note: Option<&str>) -> bool {
    let prefix = format!("p-client-{kind}-");
    let owned_id = id.strip_prefix(&prefix).is_some_and(|suffix| {
        suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
    });
    owned_id || note == Some(format!("由客户端接入登记（{kind}）").as_str())
}

/// Move only addresses still managed by the bridge settings. The caller owns the
/// transaction so a settings-write failure can roll back the provider updates.
pub async fn migrate_desktop_bridge_port(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    kind: &str,
    old_port: u16,
    new_port: u16,
) -> Result<u64> {
    desktop_bridge_name(kind)?;
    if old_port == 0 || new_port == 0 {
        return Err(crate::error::GatewayError::Protocol("桥接端口无效".into()));
    }
    if old_port == new_port {
        return Ok(0);
    }
    let old_url = format!("http://127.0.0.1:{old_port}/v1");
    let new_url = format!("http://127.0.0.1:{new_port}/v1");
    let rows = sqlx::query("SELECT id,note FROM providers WHERE base_url=? AND runtime_id IS NULL AND dialect='openai'")
        .bind(&old_url).fetch_all(&mut **tx).await?;
    let mut changed = 0;
    for row in rows {
        let id: String = row.get("id");
        let note: Option<String> = row.get("note");
        if desktop_bridge_identity(kind, &id, note.as_deref()) {
            changed += sqlx::query(
                "UPDATE providers SET base_url=?,updated_at=? WHERE id=? AND base_url=?",
            )
            .bind(&new_url)
            .bind(Utc::now())
            .bind(&id)
            .bind(&old_url)
            .execute(&mut **tx)
            .await?
            .rows_affected();
        }
    }
    Ok(changed)
}

/// Reconnect adds newly discovered bridge models without overwriting any user settings.
pub async fn register_desktop_bridge(
    pool: &SqlitePool,
    kind: &str,
    port: u16,
    models: &[String],
) -> Result<String> {
    let name = desktop_bridge_name(kind)?;
    if port == 0
        || models.is_empty()
        || models.len() > 512
        || models
            .iter()
            .any(|m| m.trim().is_empty() || m.len() > 512 || m.chars().any(char::is_control))
    {
        return Err(crate::error::GatewayError::Protocol(
            "桥接模型目录无效".into(),
        ));
    }
    let marker = format!("由客户端接入登记（{kind}）");
    let url = format!("http://127.0.0.1:{port}/v1");
    let now = Utc::now();
    let mut tx = pool.begin().await?;
    let rows = sqlx::query("SELECT id,base_url,note FROM providers WHERE runtime_id IS NULL AND dialect='openai' ORDER BY created_at,id")
        .fetch_all(&mut *tx).await?;
    let owned: Vec<_> = rows
        .iter()
        .filter(|row| {
            desktop_bridge_identity(
                kind,
                &row.get::<String, _>("id"),
                row.get::<Option<String>, _>("note").as_deref(),
            )
        })
        .collect();
    let existing = owned
        .iter()
        .find(|row| row.get::<String, _>("base_url") == url);
    let id = if let Some(row) = existing {
        row.get::<String, _>("id")
    } else {
        if !owned.is_empty() {
            return Err(crate::error::GatewayError::Protocol(
                "该客户端已登记到其他地址，请在供应商页核对现有地址；原配置保留".into(),
            ));
        }
        let id = format!("p-client-{kind}-{}", uuid::Uuid::new_v4().simple());
        sqlx::query("INSERT INTO providers(id,name,dialect,base_url,api_key_enc,enabled,priority,rpm_limit,intelligence,note,created_at,updated_at) VALUES(?,?,'openai',?,'',1,30,?,60,?,?,?)")
            .bind(&id).bind(format!("{name} 桌面桥接")).bind(&url).bind(if kind == "trae" { 1_i64 } else { 0 })
            .bind(&marker).bind(now).bind(now).execute(&mut *tx).await?;
        id
    };
    for model in models {
        // Compare upstream too: renamed aliases must not create duplicate model entries.
        sqlx::query("INSERT INTO models(id,provider_id,alias,upstream,context_window,supports_tools,supports_vision,supports_audio,supports_video,supports_thinking,supports_stream,enabled) SELECT ?,?,?,?,32768,0,0,0,0,0,1,1 WHERE NOT EXISTS(SELECT 1 FROM models WHERE provider_id=? AND (upstream=? OR alias=?))")
            .bind(format!("m-{}", uuid::Uuid::new_v4().simple())).bind(&id).bind(format!("{kind}/{model}")).bind(model)
            .bind(&id).bind(model).bind(format!("{kind}/{model}")).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(id)
}

/// Single transaction for built-in Qoder onboarding; repeats preserve user edits.
pub async fn register_desktop_qoder(
    pool: &SqlitePool,
    executable: &str,
    base_url: &str,
) -> Result<String> {
    let stem = std::path::Path::new(executable)
        .file_stem()
        .and_then(|v| v.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let kind = if matches!(stem.as_str(), "qodercn" | "qoderclicn") {
        "qoder-cn"
    } else {
        "qoder"
    };
    let mut tx = pool.begin().await?;
    let runtime = sqlx::query(
        "SELECT kind, enabled, options_json FROM agent_runtimes WHERE id = 'desktop-qoder'",
    )
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = runtime {
        let options = row
            .get::<Option<String>, _>("options_json")
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
        if row.get::<String, _>("kind") != kind
            || row.get::<i64, _>("enabled") != 1
            || options.as_ref().and_then(|o| o["executable"].as_str()) != Some(executable)
        {
            return Err(crate::error::GatewayError::Other(anyhow::anyhow!(
                "desktop-qoder 运行时已有其他设置，请在供应商页核对；原设置保留"
            )));
        }
    } else {
        let now = Utc::now().to_rfc3339();
        sqlx::query("INSERT INTO agent_runtimes(id,kind,label,options_json,enabled,created_at,updated_at) VALUES('desktop-qoder',?,'Qoder 本机 CLI',?,1,?,?)")
            .bind(kind).bind(serde_json::json!({"executable":executable}).to_string()).bind(&now).bind(&now).execute(&mut *tx).await?;
    }
    let id = "p-desktop-qoder";
    let marker = "由客户端接入登记（qoder-cli）";
    if let Some(row) = sqlx::query("SELECT runtime_id FROM providers WHERE id = ?")
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    {
        if row.get::<Option<String>, _>("runtime_id").as_deref() != Some("desktop-qoder") {
            return Err(crate::error::GatewayError::Other(anyhow::anyhow!(
                "Qoder 登记标识已被其他供应商使用，请在供应商页核对；原配置保留"
            )));
        }
        tx.commit().await?;
        return Ok(id.into());
    }
    let now = Utc::now();
    sqlx::query("INSERT INTO providers(id,name,dialect,base_url,api_key_enc,enabled,priority,rpm_limit,intelligence,note,runtime_id,created_at,updated_at) VALUES(?,'Qoder 本机 CLI','openai',?,'',1,30,0,60,?,'desktop-qoder',?,?)")
        .bind(id).bind(base_url).bind(marker).bind(now).bind(now).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO models(id,provider_id,alias,upstream,context_window,supports_stream) VALUES('m-desktop-qoder-auto',?,'qoder-cli-auto','auto',32768,0)")
        .bind(id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(id.into())
}

pub async fn list_providers(pool: &SqlitePool) -> Result<Vec<Provider>> {
    let rows = sqlx::query(
        r#"SELECT id, name, dialect, base_url, api_key_enc, enabled, priority,
                  rpm_limit, intelligence, note, runtime_id, created_at, updated_at
           FROM providers ORDER BY priority ASC, name ASC"#,
    )
    .fetch_all(pool)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let pid: String = r.get("id");
        let models = list_models_of(pool, &pid).await?;
        out.push(read_provider(&r, models));
    }
    Ok(out)
}

pub(crate) fn read_provider(r: &sqlx::sqlite::SqliteRow, models: Vec<ModelRef>) -> Provider {
    Provider {
        id: r.get("id"),
        name: r.get("name"),
        dialect: parse_dialect(&r.get::<String, _>("dialect")),
        base_url: r.get("base_url"),
        api_key_enc: r.get("api_key_enc"),
        enabled: r.get::<i64, _>("enabled") == 1,
        priority: r.get("priority"),
        models,
        rpm_limit: r.get("rpm_limit"),
        intelligence: r.get("intelligence"),
        note: r.get("note"),
        // 任务卡二 A5：老行是 NULL ⇒ `None` ⇒ 走原有 HTTP 直连路径。
        runtime_id: r.get("runtime_id"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

fn parse_dialect(s: &str) -> Dialect {
    match s {
        "responses" => Dialect::Responses,
        "anthropic" => Dialect::Anthropic,
        "gemini" => Dialect::Gemini,
        "ollama" => Dialect::Ollama,
        _ => Dialect::OpenAI,
    }
}

fn dialect_str(d: Dialect) -> &'static str {
    match d {
        Dialect::OpenAI => "openai",
        Dialect::Anthropic => "anthropic",
        Dialect::Gemini => "gemini",
        Dialect::Ollama => "ollama",
        Dialect::Responses => "responses",
    }
}

pub async fn list_models_of(pool: &SqlitePool, provider_id: &str) -> Result<Vec<ModelRef>> {
    let mut connection = pool.acquire().await?;
    list_models_on(&mut connection, provider_id).await
}

pub(crate) async fn list_models_on(
    connection: &mut SqliteConnection,
    provider_id: &str,
) -> Result<Vec<ModelRef>> {
    let rows = sqlx::query(
        r#"SELECT alias, upstream, context_window, supports_tools, supports_vision,
                  supports_audio, supports_video, supports_thinking, supports_stream, model_type,
                  upstream_path, price_json, overrides_json, local_json, enabled,
                  capabilities_json
           FROM models WHERE provider_id = ?"#,
    )
    .bind(provider_id)
    .fetch_all(&mut *connection)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| ModelRef {
            alias: r.get("alias"),
            upstream: r.get("upstream"),
            context_window: r.get("context_window"),
            supports_tools: r.get::<i64, _>("supports_tools") == 1,
            supports_vision: r.get::<i64, _>("supports_vision") == 1,
            supports_audio: r.get::<i64, _>("supports_audio") == 1,
            supports_video: r.get::<i64, _>("supports_video") == 1,
            supports_thinking: r.get::<i64, _>("supports_thinking") == 1,
            supports_stream: r.get::<i64, _>("supports_stream") == 1,
            model_type: ModelType::parse(&r.get::<String, _>("model_type")).unwrap_or_default(),
            upstream_path: r.get::<Option<String>, _>("upstream_path"),
            price: read_model_price(&r),
            overrides: read_model_overrides(&r),
            local: read_local_meta(&r),
            // D1：模型级能力分。读不出来是 `None`，由 capability_score 走兜底。
            capabilities: read_capabilities(&r),
            enabled: r.get::<i64, _>("enabled") == 1,
        })
        .collect())
}

/// 价格整包存 JSON：档位与时段规则是可变结构，拆成定宽列会让两处定义漂移。
/// 解析失败或数值非法时返回 `None`，绝不让坏数据参与计价。
fn read_model_price(row: &sqlx::sqlite::SqliteRow) -> Option<ModelPrice> {
    let raw = row.get::<Option<String>, _>("price_json")?;
    let price: ModelPrice = serde_json::from_str(&raw).ok()?;
    price.is_valid().then_some(price)
}

/// 覆盖配置解析失败时返回 `None`，绝不让坏 JSON 影响请求路由；保存期已经拒绝过
/// 非法值，能到这里的大多是手工改库。
fn read_model_overrides(row: &sqlx::sqlite::SqliteRow) -> Option<ModelOverrides> {
    let raw = row.get::<Option<String>, _>("overrides_json")?;
    let parsed: ModelOverrides = serde_json::from_str(&raw).ok()?;
    (!parsed.is_empty()).then_some(parsed)
}

/// 本地元数据只用于界面展示与排查，坏 JSON 不该挡住一次正常路由，
/// 因此解析失败一律降级为 `None` 而不是报错。
fn read_local_meta(row: &sqlx::sqlite::SqliteRow) -> Option<LocalMeta> {
    let raw = row.get::<Option<String>, _>("local_json")?;
    let parsed: LocalMeta = serde_json::from_str(&raw).ok()?;
    (!parsed.runtime.trim().is_empty()).then_some(parsed)
}

/// Save the editable provider configuration without changing its runtime binding.
/// Runtime assignment is managed separately; new IDs start without a binding.
pub async fn upsert_provider_config(pool: &SqlitePool, p: &Provider) -> Result<()> {
    save_provider(pool, p, true).await
}

pub async fn upsert_provider(pool: &SqlitePool, p: &Provider) -> Result<()> {
    save_provider(pool, p, false).await
}

pub async fn upsert_provider_config_with_declarations(
    pool: &SqlitePool,
    p: &Provider,
    patches: &crate::capability_declarations::Patches,
) -> Result<()> {
    save_provider_with_declarations(pool, p, true, patches).await
}

async fn save_provider(pool: &SqlitePool, p: &Provider, preserve_runtime: bool) -> Result<()> {
    save_provider_with_declarations(pool, p, preserve_runtime, &Default::default()).await
}

async fn save_provider_with_declarations(
    pool: &SqlitePool,
    p: &Provider,
    preserve_runtime: bool,
    patches: &crate::capability_declarations::Patches,
) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    save_provider_on(&mut tx, p, preserve_runtime, patches).await?;
    tx.commit().await?;
    Ok(())
}

async fn save_provider_on(
    connection: &mut SqliteConnection,
    p: &Provider,
    preserve_runtime: bool,
    declarations: &crate::capability_declarations::Patches,
) -> Result<()> {
    trae_registration::guard_native_provider_on(connection, p, preserve_runtime).await?;
    let declaration_plan =
        crate::capability_declarations::prepare_on(connection, p, preserve_runtime, declarations)
            .await?;
    let price_before = price_observation::before_save_on(connection, &p.id).await?;
    let now = Utc::now();
    sqlx::query(
        r#"INSERT INTO providers
             (id, name, dialect, base_url, api_key_enc, enabled, priority, rpm_limit, intelligence, note, runtime_id, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             name=excluded.name, dialect=excluded.dialect, base_url=excluded.base_url,
             api_key_enc=excluded.api_key_enc, enabled=excluded.enabled, priority=excluded.priority,
             rpm_limit=excluded.rpm_limit, intelligence=excluded.intelligence, note=excluded.note,
             runtime_id=CASE WHEN ? THEN providers.runtime_id ELSE excluded.runtime_id END,
             updated_at=excluded.updated_at"#,
    )
    .bind(&p.id)
    .bind(&p.name)
    .bind(dialect_str(p.dialect))
    .bind(&p.base_url)
    .bind(&p.api_key_enc)
    .bind(p.enabled as i64)
    .bind(p.priority)
    .bind(p.rpm_limit)
    .bind(p.intelligence)
    .bind(&p.note)
    .bind(if preserve_runtime {
        None
    } else {
        p.runtime_id.as_deref()
    })
    .bind(now)
    .bind(now)
    .bind(preserve_runtime)
    .execute(&mut *connection)
    .await?;

    // The provider write above holds SQLite's writer reservation. Read sources
    // inside this transaction so a concurrent import is either already included
    // or waits until the whole settings save commits.
    let previous = sqlx::query(
        "SELECT alias,upstream,upstream_path,model_type,capability_sources_json,capabilities_json \
         FROM models WHERE provider_id=?",
    )
    .bind(&p.id)
    .fetch_all(&mut *connection)
    .await?;

    // 模型列表整体替换，简单且不会留下孤儿
    let previous_models = list_models_on(connection, &p.id).await?;
    catalog::reconcile_model_policies_on(connection, p, &previous_models).await?;
    sqlx::query("DELETE FROM models WHERE provider_id = ?")
        .bind(&p.id)
        .execute(&mut *connection)
        .await?;
    for m in &p.models {
        insert_model_on(connection, &p.id, m, true).await?;
        let same_target = |row: &&sqlx::sqlite::SqliteRow| {
            row.get::<String, _>("upstream") == m.upstream
                && row.get::<Option<String>, _>("upstream_path") == m.upstream_path
                && row.get::<String, _>("model_type") == m.model_type.code()
        };
        let matching: Vec<_> = previous.iter().filter(same_target).collect();
        let exact = matching
            .iter()
            .copied()
            .find(|row| row.get::<String, _>("alias") == m.alias);
        // A rename can carry the ledger only when both old and new lists have
        // exactly one entry for this target. Duplicate aliases never borrow a
        // different model entry's evidence.
        let source = exact.or_else(|| {
            let new_count = p
                .models
                .iter()
                .filter(|other| {
                    other.upstream == m.upstream
                        && other.upstream_path == m.upstream_path
                        && other.model_type == m.model_type
                })
                .count();
            (matching.len() == 1 && new_count == 1).then(|| matching[0])
        });
        if let Some(row) = source {
            if let Some(raw) = row.get::<Option<String>, _>("capability_sources_json") {
                // Preserve the raw ledger, including future fields and the
                // existing invalid-JSON read fallback. Its resolved values come
                // from the same database snapshot, not a stale editor payload.
                sqlx::query(
                    "UPDATE models SET capability_sources_json=?,capabilities_json=? \
                     WHERE provider_id=? AND alias=?",
                )
                .bind(raw)
                .bind(row.get::<Option<String>, _>("capabilities_json"))
                .bind(&p.id)
                .bind(&m.alias)
                .execute(&mut *connection)
                .await?;
            }
        } else if previous.iter().any(|row| {
            row.get::<Option<String>, _>("capability_sources_json")
                .is_some()
        }) {
            // Editor payloads also carry the old ledger's resolved scores.
            // When identity changed or a rename is ambiguous, neither column
            // can be attributed to the replacement. Even alias and upstream
            // may both have changed, and a concurrent import may have changed
            // the old scores. Do not guess ancestry from score equality.
            // New evidence belongs in the explicit capability import/write
            // path. Providers without an old ledger keep flat-only compatibility.
            sqlx::query("UPDATE models SET capabilities_json=NULL WHERE provider_id=? AND alias=?")
                .bind(&p.id)
                .bind(&m.alias)
                .execute(&mut *connection)
                .await?;
        }
    }
    crate::capability_declarations::finish_on(connection, p, declaration_plan, declarations)
        .await?;
    price_observation::after_save_on(connection, p, &previous_models, price_before).await?;
    Ok(())
}

async fn insert_model_on(
    connection: &mut SqliteConnection,
    provider_id: &str,
    m: &ModelRef,
    replace: bool,
) -> Result<()> {
    let price = m
        .price
        .as_ref()
        .filter(|price| price.is_valid())
        .and_then(|price| serde_json::to_string(price).ok());
    let overrides = m
        .overrides
        .as_ref()
        .filter(|overrides| !overrides.is_empty())
        .and_then(|overrides| serde_json::to_string(overrides).ok());
    let local = m
        .local
        .as_ref()
        .filter(|local| !local.runtime.trim().is_empty())
        .and_then(|local| serde_json::to_string(local).ok());
    // D1：**必须一起写**。`upsert_provider` 是 DELETE 后重插，
    // INSERT 不写这一列的话会落 NULL —— 于是「在编辑器里点一次保存，
    // 刚标定的模型能力就全没了」。`enabled` 字段的注释记着同款事故。
    let capabilities = m
        .capabilities
        .as_ref()
        .and_then(|c| serde_json::to_string(c).ok());
    let insert = if replace {
        "INSERT OR REPLACE"
    } else {
        "INSERT"
    };
    let statement = format!(
        r#"{insert} INTO models
                 (id, provider_id, alias, upstream, context_window, supports_tools, supports_vision,
                  supports_audio, supports_video, supports_thinking, supports_stream, model_type,
                   upstream_path, price_json, overrides_json, local_json, enabled,
                   capabilities_json)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"#,
    );
    sqlx::query(&statement)
        .bind(format!("{}:{}", provider_id, m.alias))
        .bind(provider_id)
        .bind(&m.alias)
        .bind(&m.upstream)
        .bind(m.context_window)
        .bind(m.supports_tools as i64)
        .bind(m.supports_vision as i64)
        .bind(m.supports_audio as i64)
        .bind(m.supports_video as i64)
        .bind(m.supports_thinking as i64)
        .bind(m.supports_stream as i64)
        .bind(m.model_type.code())
        .bind(&m.upstream_path)
        .bind(price)
        .bind(overrides)
        .bind(local)
        .bind(m.enabled as i64)
        .bind(capabilities)
        .execute(&mut *connection)
        .await?;
    Ok(())
}

/// Register an account's direct model provider atomically. Reconnecting only
/// appends unseen upstream IDs; existing configuration and model rows remain intact.
pub async fn register_workbuddy_provider(
    pool: &SqlitePool,
    proposed: &Provider,
    runtime: &AgentRuntime,
) -> Result<Provider> {
    let (region, _, _) =
        crate::agent_upstream::runtime::workbuddy_region_options(runtime.options.as_ref())
            .map_err(crate::error::GatewayError::Protocol)?;
    register_direct_account_provider(
        pool,
        proposed,
        runtime,
        "workbuddy-model",
        crate::workbuddy_auth::WorkBuddyAuth::issuer_for_region(region),
    )
    .await
}

pub async fn register_qoder_provider(
    pool: &SqlitePool,
    proposed: &Provider,
    runtime: &AgentRuntime,
    region: crate::qoder_auth::Region,
) -> Result<Provider> {
    let (bound, _, _) = crate::agent_upstream::runtime::qoder_options(runtime.options.as_ref())
        .map_err(crate::error::GatewayError::Protocol)?;
    if bound != region {
        return Err(crate::error::GatewayError::Protocol(
            "Qoder登记区域与账号运行时不一致".into(),
        ));
    }
    register_direct_account_provider(
        pool,
        proposed,
        runtime,
        "qoder-model",
        region.model_origin(),
    )
    .await
    .map_err(|e| match e {
        crate::error::GatewayError::Protocol(message) => {
            crate::error::GatewayError::Protocol(message.replace("WorkBuddy", "Qoder"))
        }
        error => error,
    })
}

fn direct_account_identity(kind: &str, options: Option<&serde_json::Value>) -> Result<String> {
    match kind {
        "workbuddy-model" => crate::agent_upstream::runtime::workbuddy_region_options(options)
            .map(|(region, account, _)| {
                if region == crate::workbuddy_auth::WorkBuddyRegion::Global {
                    account
                } else {
                    format!("cn\0{account}")
                }
            })
            .map_err(crate::error::GatewayError::Protocol),
        "qoder-model" => crate::agent_upstream::runtime::qoder_options(options)
            .map(|(region, account, _)| format!("{region:?}\0{account}"))
            .map_err(crate::error::GatewayError::Protocol),
        _ => Err(crate::error::GatewayError::Protocol(
            "不支持的独立账号运行时类型".into(),
        )),
    }
}

async fn register_direct_account_provider(
    pool: &SqlitePool,
    proposed: &Provider,
    runtime: &AgentRuntime,
    kind: &str,
    origin: &str,
) -> Result<Provider> {
    let invalid = |message: String| crate::error::GatewayError::Protocol(message);
    runtime.validate().map_err(invalid)?;
    if runtime.kind != kind {
        return Err(invalid(
            "WorkBuddy 登记只接受 workbuddy-model 运行时".into(),
        ));
    }
    let account_id = direct_account_identity(kind, runtime.options.as_ref())?;
    if proposed.id.trim().is_empty()
        || proposed.runtime_id.as_deref() != Some(runtime.id.as_str())
        || proposed.base_url != origin
        || proposed.dialect != Dialect::OpenAI
        || !proposed.api_key_enc.is_empty()
    {
        return Err(invalid(
            "WorkBuddy 供应商必须绑定对应账号运行时和固定直连地址，且不存 API Key".into(),
        ));
    }
    if proposed.models.is_empty()
        || proposed.models.len() > 512
        || proposed.models.iter().any(|model| {
            [&model.alias, &model.upstream].iter().any(|value| {
                value.trim().is_empty() || value.len() > 512 || value.chars().any(char::is_control)
            })
        })
    {
        return Err(invalid("WorkBuddy 模型目录无效".into()));
    }

    // Acquire the SQLite write reservation before reading, so concurrent edits
    // finish before the configuration snapshot used for collision checks.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing_runtime = sqlx::query(
        "SELECT id,kind,label,options_json,enabled,created_at,updated_at FROM agent_runtimes WHERE id=?",
    )
    .bind(&runtime.id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = &existing_runtime {
        let raw = row.get::<Option<String>, _>("options_json");
        let options = raw
            .as_deref()
            .map(serde_json::from_str::<serde_json::Value>)
            .transpose()
            .map_err(|_| invalid("WorkBuddy 运行时已有无效配置，原配置保留".into()))?;
        let existing_account = direct_account_identity(kind, options.as_ref())?;
        if row.get::<String, _>("kind") != runtime.kind || existing_account != account_id {
            return Err(invalid(
                "WorkBuddy 运行时标识已被其他账号或适配器使用，原配置保留".into(),
            ));
        }
    }
    let existing_provider = sqlx::query(
        "SELECT id,name,dialect,base_url,api_key_enc,enabled,priority,rpm_limit,intelligence,note,runtime_id,created_at,updated_at FROM providers WHERE id=?",
    )
    .bind(&proposed.id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(row) = &existing_provider {
        if row.get::<Option<String>, _>("runtime_id").as_deref() != Some(runtime.id.as_str())
            || row.get::<String, _>("base_url") != proposed.base_url
            || row.get::<String, _>("dialect") != "openai"
            || !row.get::<String, _>("api_key_enc").is_empty()
        {
            return Err(invalid(
                "WorkBuddy 供应商标识已被其他运行时或地址使用，原配置保留".into(),
            ));
        }
    }
    let models = list_models_on(&mut tx, &proposed.id).await?;
    if existing_runtime.is_none() {
        sqlx::query("INSERT INTO agent_runtimes(id,kind,label,options_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
            .bind(&runtime.id)
            .bind(&runtime.kind)
            .bind(&runtime.label)
            .bind(runtime.options.as_ref().map(serde_json::Value::to_string))
            .bind(runtime.enabled as i64)
            .bind(runtime.created_at.to_rfc3339())
            .bind(Utc::now().to_rfc3339())
            .execute(&mut *tx)
            .await?;
    }
    if kind == "qoder-model" {
        if let Some(row) = &existing_runtime {
            let incoming =
                crate::agent_upstream::runtime::model_display_names(runtime.options.as_ref());
            if !incoming.is_empty() {
                let mut options: serde_json::Value = row
                    .get::<Option<String>, _>("options_json")
                    .as_deref()
                    .map(serde_json::from_str)
                    .transpose()
                    .map_err(|_| invalid("Qoder显示名配置无效".into()))?
                    .unwrap_or(serde_json::json!({}));
                let mut names = crate::agent_upstream::runtime::model_display_names(Some(&options));
                names.extend(
                    incoming
                        .into_iter()
                        .filter(|(id, _)| proposed.models.iter().any(|m| &m.upstream == id)),
                );
                options["model_display_names"] = serde_json::to_value(names)
                    .map_err(|_| invalid("Qoder显示名编码失败".into()))?;
                sqlx::query("UPDATE agent_runtimes SET options_json=?,updated_at=? WHERE id=?")
                    .bind(options.to_string())
                    .bind(Utc::now().to_rfc3339())
                    .bind(&runtime.id)
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    if existing_provider.is_none() {
        let mut empty = proposed.clone();
        empty.models.clear();
        save_provider_on(&mut tx, &empty, false, &Default::default()).await?;
    }
    let mut upstreams: std::collections::HashSet<_> =
        models.iter().map(|model| model.upstream.clone()).collect();
    let mut aliases: std::collections::HashSet<_> =
        models.iter().map(|model| model.alias.clone()).collect();
    for proposed_model in &proposed.models {
        if !upstreams.insert(proposed_model.upstream.clone()) {
            continue;
        }
        let mut model = proposed_model.clone();
        let mut suffix = 2;
        while aliases.contains(&model.alias) {
            model.alias = format!("{}-{suffix}", proposed_model.alias);
            suffix += 1;
        }
        aliases.insert(model.alias.clone());
        // No REPLACE: even an unexpected global model-ID collision must fail
        // without removing another provider's model.
        insert_model_on(&mut tx, &proposed.id, &model, false).await?;
    }
    let row = sqlx::query(
        "SELECT id,name,dialect,base_url,api_key_enc,enabled,priority,rpm_limit,intelligence,note,runtime_id,created_at,updated_at FROM providers WHERE id=?",
    )
    .bind(&proposed.id)
    .fetch_one(&mut *tx)
    .await?;
    let actual = read_provider(&row, list_models_on(&mut tx, &proposed.id).await?);
    tx.commit().await?;
    Ok(actual)
}

/* ------------------------- D1 模型级能力分 ------------------------- */

/// 从一行里解出模型能力。**解析失败返回 `None`，绝不 panic。**
///
/// 与 `read_local_meta` / `read_model_price` 同一取向：
/// 一个坏 JSON 不该让整个模型列表读不出来 —— 那样用户看到的是
/// 「所有模型都没了」，而根因在一个字段上。
///
/// 返回的是**原样解析结果**，不在这里判 `has_any_quality`：
/// 只有价格、没有质量维度的能力数据是合法的（D2 会用到），
/// 要不要回落到 provider 级是调用方的判断，不该在这一层替它决定。
fn read_capabilities(row: &sqlx::sqlite::SqliteRow) -> Option<crate::domain::ModelCapabilities> {
    let raw = row.get::<Option<String>, _>("capabilities_json")?;
    serde_json::from_str::<crate::domain::ModelCapabilities>(&raw).ok()
}

/// 读某个模型的能力分。模型不存在或没有能力数据时返回 `None`。
pub async fn read_model_capabilities(
    pool: &SqlitePool,
    provider_id: &str,
    alias: &str,
) -> Result<Option<crate::domain::ModelCapabilities>> {
    let row =
        sqlx::query("SELECT capabilities_json FROM models WHERE provider_id = ? AND alias = ?")
            .bind(provider_id)
            .bind(alias)
            .fetch_optional(pool)
            .await?;
    Ok(row.as_ref().and_then(read_capabilities))
}

/// 写某个模型的能力分。返回是否命中了记录。
///
/// 写前 `clamp_scores`：来源数据（榜单、压测脚本）可能给出 1.5 或 -0.2，
/// 而不夹的话 `capability_score` 的乘积会大于 1 ——
/// 那种越界在排序里表现为「这个模型莫名其妙总是第一」，
/// 且没有任何报错。入口夹一次比在每个消费点夹更可靠。
pub async fn write_model_capabilities(
    pool: &SqlitePool,
    provider_id: &str,
    alias: &str,
    capabilities: &crate::domain::ModelCapabilities,
) -> Result<bool> {
    let mut sanitized = capabilities.clone();
    sanitized.clamp_scores();
    let encoded = serde_json::to_string(&sanitized)
        .map_err(|e| crate::error::GatewayError::Other(e.into()))?;
    let result =
        sqlx::query("UPDATE models SET capabilities_json = ? WHERE provider_id = ? AND alias = ?")
            .bind(encoded)
            .bind(provider_id)
            .bind(alias)
            .execute(pool)
            .await?;
    Ok(result.rows_affected() > 0)
}

/// A ledger row that could not be exported, and why.
///
/// Keep parser details out of the response: stored JSON can contain source
/// URLs or other sensitive payload, so only the error class and position are
/// returned.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct DiscardedLedger {
    pub key: String,
    pub reason: String,
}

/// One read snapshot plus rows that were discarded while parsing.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct CapabilityLedgerSnapshot {
    pub ledgers: std::collections::BTreeMap<String, crate::capability::CapabilitySet>,
    pub observed: usize,
    pub discarded: Vec<DiscardedLedger>,
}

fn ledger_parse_reason(error: &serde_json::Error) -> String {
    let class = match error.classify() {
        serde_json::error::Category::Io => "io",
        serde_json::error::Category::Syntax => "syntax",
        serde_json::error::Category::Data => "shape",
        serde_json::error::Category::Eof => "truncated",
    };
    format!("{class} at line {} column {}", error.line(), error.column())
}

/// Export the known providers' ledgers in one SQLite read statement. Separate
/// model-by-model reads can straddle an atomic import and export a mixed file.
/// Keep the existing malformed/null-ledger omission and sorted JSON contract.
pub async fn read_capability_ledgers_snapshot(
    pool: &SqlitePool,
) -> Result<std::collections::BTreeMap<String, crate::capability::CapabilitySet>> {
    Ok(read_capability_ledgers_snapshot_checked(pool)
        .await?
        .ledgers)
}

/// Same snapshot as [`read_capability_ledgers_snapshot`], while reporting rows
/// that could not be represented in the legacy bare map.
pub async fn read_capability_ledgers_snapshot_checked(
    pool: &SqlitePool,
) -> Result<CapabilityLedgerSnapshot> {
    let rows = sqlx::query("SELECT m.provider_id,m.alias,m.capability_sources_json FROM models m JOIN providers p ON p.id=m.provider_id ORDER BY p.priority ASC,p.name ASC,m.alias ASC")
        .fetch_all(pool).await?;
    let mut out = CapabilityLedgerSnapshot::default();
    for row in rows {
        out.observed += 1;
        let key = format!(
            "{}/{}",
            row.get::<String, _>("provider_id"),
            row.get::<String, _>("alias")
        );
        let Some(raw) = row.get::<Option<String>, _>("capability_sources_json") else {
            out.discarded.push(DiscardedLedger {
                key,
                reason: "null_ledger".to_string(),
            });
            continue;
        };
        match serde_json::from_str::<crate::capability::CapabilitySet>(&raw) {
            Ok(ledger) => {
                out.ledgers.insert(key, ledger);
            }
            Err(error) => out.discarded.push(DiscardedLedger {
                key,
                reason: ledger_parse_reason(&error),
            }),
        }
    }
    Ok(out)
}

/// 读某个模型的多来源账本。没有或坏 JSON 时返回 `None`（同 `read_capabilities`）。
pub async fn read_capability_ledger(
    pool: &SqlitePool,
    provider_id: &str,
    alias: &str,
) -> Result<Option<crate::capability::CapabilitySet>> {
    let row = sqlx::query(
        "SELECT capability_sources_json FROM models WHERE provider_id = ? AND alias = ?",
    )
    .bind(provider_id)
    .bind(alias)
    .fetch_optional(pool)
    .await?;
    // 坏 JSON 降级成 None，绝不 panic —— 与 read_capabilities 同一取向
    Ok(row
        .as_ref()
        .and_then(|r| r.get::<Option<String>, _>("capability_sources_json"))
        .and_then(|raw| serde_json::from_str::<crate::capability::CapabilitySet>(&raw).ok()))
}

/// 写多来源账本，并**同步**把解析后的定值写进 `capabilities_json`。
///
/// 两列必须一起更新：只写账本的话，路由读到的还是旧定值 ——
/// 表现为「界面显示改了、路由没变」，而用户看不出哪个是真的。
/// 一起写在这里而不是让调用方记得调两次，是同一个理由
/// （`audit::refined_prompt_to_store` 把「开关」与「脱敏」绑在一起也是这个考虑）。
///
/// 返回是否命中了记录。
pub async fn write_capability_ledger(
    pool: &SqlitePool,
    provider_id: &str,
    alias: &str,
    ledger: &crate::capability::CapabilitySet,
) -> Result<bool> {
    let mut connection = pool.acquire().await?;
    write_capability_ledger_on(&mut connection, provider_id, alias, ledger).await
}

/// A file import replaces all known-model ledgers in one transaction. Reuse
/// the single-model encoder/resolver so trust order, unknowns and rounding do
/// not diverge. Parsing is completed by the command before any write begins.
pub async fn write_capability_ledgers_atomic(
    pool: &SqlitePool,
    plan: &[(String, String, crate::capability::CapabilitySet)],
) -> Result<Vec<bool>> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut hits = Vec::with_capacity(plan.len());
    for (provider_id, alias, ledger) in plan {
        hits.push(write_capability_ledger_on(&mut tx, provider_id, alias, ledger).await?);
    }
    tx.commit().await?;
    Ok(hits)
}

async fn write_capability_ledger_on(
    connection: &mut sqlx::SqliteConnection,
    provider_id: &str,
    alias: &str,
    ledger: &crate::capability::CapabilitySet,
) -> Result<bool> {
    let encoded =
        serde_json::to_string(ledger).map_err(|e| crate::error::GatewayError::Other(e.into()))?;
    // 从账本推出定值：每维取信任度最高的那个来源。
    // **没有账本条目时该维是 None**，不是 0.0（D1 的核心约束）。
    let resolved = resolved_from_ledger(ledger);
    let resolved_json = serde_json::to_string(&resolved)
        .map_err(|e| crate::error::GatewayError::Other(e.into()))?;

    let result = sqlx::query(
        "UPDATE models SET capability_sources_json = ?, capabilities_json = ? \
         WHERE provider_id = ? AND alias = ?",
    )
    .bind(encoded)
    .bind(resolved_json)
    .bind(provider_id)
    .bind(alias)
    .execute(connection)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// 账本 → 扁平定值。**唯一的口径落点。**
///
/// 抽成函数而不是在两处各推一遍：D3 的实测写入、导出、界面预览都会用到它，
/// 各写一遍必然漂移，而漂移的表现是「界面显示 0.9、路由用 0.5」。
pub fn resolved_from_ledger(
    ledger: &crate::capability::CapabilitySet,
) -> crate::domain::ModelCapabilities {
    use crate::capability::Dimension;
    let get = |d: Dimension| ledger.resolve(d);
    crate::domain::ModelCapabilities {
        coding: get(Dimension::Coding).map(|v| v.value),
        reasoning: get(Dimension::Reasoning).map(|v| v.value),
        knowledge: get(Dimension::Knowledge).map(|v| v.value),
        math: get(Dimension::Math).map(|v| v.value),
        // 来源取**信任度最高的那个维度**的来源 —— 它代表这份数据整体
        // 最可信到什么程度。没有任何维度时留最不可信的那档（D1 默认）。
        source: [
            Dimension::Coding,
            Dimension::Reasoning,
            Dimension::Knowledge,
            Dimension::Math,
        ]
        .into_iter()
        .filter_map(|d| ledger.resolve(d))
        .max_by_key(|v| v.source.trust())
        .map(|v| v.source)
        .unwrap_or_default(),
        // D2 第 3 条：每次写入更新 updated_at。
        // 由**推定函数**盖时间戳而不是让每个调用方各盖一次 ——
        // 只表示本机定值写入时间，不代表来源观察时间或证据新鲜度；
        // 逐来源观察时间／样本数保留在账本，未知时不能借此补造。
        updated_at: Some(chrono::Utc::now()),
        // 其余维度（上下文窗口 / 吞吐 / 单价…）由各自的通道维护，不由账本推
        ..Default::default()
    }
}

/// Apply a pricing plan only while its supplier, model identity and old price
/// still match. This is an estimate update, never automatic free evidence.
pub async fn update_model_price(
    pool: &SqlitePool,
    expected_provider: &Provider,
    expected_model: &ModelRef,
    price: &ModelPrice,
) -> Result<bool> {
    update_model_price_observed(pool, expected_provider, expected_model, price, None).await
}

pub(crate) async fn update_model_price_observed(
    pool: &SqlitePool,
    expected_provider: &Provider,
    expected_model: &ModelRef,
    price: &ModelPrice,
    observation: Option<&price_observation::CatalogInput>,
) -> Result<bool> {
    if price.source != PriceSource::Catalog || !price.is_valid() {
        return Ok(false);
    }
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if catalog::current_target(&mut tx, &expected_provider.id)
        .await?
        .as_deref()
        != Some(catalog::target_fingerprint(expected_provider).as_str())
    {
        return Ok(false);
    }
    let current: Option<(String, String, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT upstream,model_type,upstream_path,price_json FROM models WHERE provider_id=? AND alias=?")
            .bind(&expected_provider.id)
            .bind(&expected_model.alias)
            .fetch_optional(&mut *tx)
            .await?;
    let Some((upstream, model_type, upstream_path, raw)) = current else {
        return Ok(false);
    };
    if upstream != expected_model.upstream
        || observation.is_some()
            && (model_type != expected_model.model_type.code()
                || upstream_path != expected_model.upstream_path)
    {
        return Ok(false);
    }
    let current_price = match raw {
        Some(raw) => match serde_json::from_str::<ModelPrice>(&raw) {
            Ok(price) => Some(price),
            Err(_) => return Ok(false),
        },
        None => None,
    };
    if current_price != expected_model.price
        || current_price
            .as_ref()
            .is_some_and(|p| p.source == PriceSource::Manual)
    {
        return Ok(false);
    }
    let encoded =
        serde_json::to_string(price).map_err(|e| crate::error::GatewayError::Other(e.into()))?;
    let result =
        sqlx::query("UPDATE models SET price_json = ? WHERE provider_id = ? AND alias = ?")
            .bind(&encoded)
            .bind(&expected_provider.id)
            .bind(&expected_model.alias)
            .execute(&mut *tx)
            .await?;
    if result.rows_affected() > 0 {
        price_observation::after_catalog_on(
            &mut tx,
            expected_provider,
            expected_model,
            &encoded,
            observation,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(result.rows_affected() > 0)
}

pub async fn delete_provider(pool: &SqlitePool, id: &str) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    price_observation::clear_provider_on(&mut tx, id).await?;
    sqlx::query("DELETE FROM providers WHERE id = ?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/* -------------------------- Remote access keys -------------------------- */

pub async fn list_remote_access_keys(pool: &SqlitePool) -> Result<Vec<RemoteAccessKey>> {
    let rows = sqlx::query(
        "SELECT id, label, key_hash, enabled, rpm_limit,
                monthly_budget_micros, budget_currency, allowed_models,
                created_at, updated_at
         FROM remote_access_keys ORDER BY created_at ASC",
    )
    .fetch_all(pool)
    .await?;

    Ok(rows
        .iter()
        .map(|row| RemoteAccessKey {
            id: row.get("id"),
            label: row.get("label"),
            key_hash: row.get("key_hash"),
            enabled: row.get::<i64, _>("enabled") == 1,
            rpm_limit: row.get::<i64, _>("rpm_limit").max(1) as u32,
            monthly_budget_micros: row.get::<i64, _>("monthly_budget_micros").max(0),
            budget_currency: row.get("budget_currency"),
            // 存的是 JSON 数组字符串，空串与坏 JSON 都当「不限」。
            // 判定口径与 `budget::parse_allowed_models` 同源，不在这里另写一套。
            allowed_models: crate::budget::parse_allowed_models(
                &row.get::<String, _>("allowed_models"),
            ),
            created_at: row.get("created_at"),
            updated_at: row.get("updated_at"),
        })
        .collect())
}

pub async fn create_remote_access_key(pool: &SqlitePool, key: &RemoteAccessKey) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    crate::budget::archive::contract(&mut tx).await?;
    sqlx::query(
        "INSERT INTO remote_access_keys
           (id, label, key_hash, enabled, rpm_limit,
            monthly_budget_micros, budget_currency, allowed_models,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&key.id)
    .bind(&key.label)
    .bind(&key.key_hash)
    .bind(key.enabled as i64)
    .bind(key.rpm_limit as i64)
    .bind(key.monthly_budget_micros)
    .bind(&key.budget_currency)
    .bind(crate::budget::serialize_allowed_models(&key.allowed_models))
    .bind(key.created_at)
    .bind(key.updated_at)
    .execute(&mut *tx)
    .await?;
    // Only normal creation establishes a new key origin; never overwrite an
    // existing watermark if an id is reused. Old migration keys remain fenced.
    sqlx::query("INSERT INTO budget_key_history(key_id,complete_from_month) VALUES(?,?) ON CONFLICT(key_id) DO NOTHING")
        .bind(&key.id).bind(crate::budget::month_start_secs(key.created_at.timestamp())).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// 更新一个远程 Key。`budget` 三件套一起传：拆成三个参数会让
/// 「改了额度忘了改币种」变成可能，而那种状态的判定是没有意义的
/// （拿 USD 的累计值去比 CNY 的上限）。
pub async fn update_remote_access_key(
    pool: &SqlitePool,
    id: &str,
    label: &str,
    enabled: bool,
    rpm_limit: u32,
    budget: (i64, &str, &[String]),
) -> Result<bool> {
    let (monthly_budget_micros, budget_currency, allowed_models) = budget;
    let changed = sqlx::query(
        "UPDATE remote_access_keys
         SET label = ?, enabled = ?, rpm_limit = ?,
             monthly_budget_micros = ?, budget_currency = ?, allowed_models = ?,
             updated_at = ?
         WHERE id = ?",
    )
    .bind(label)
    .bind(enabled as i64)
    .bind(rpm_limit as i64)
    .bind(monthly_budget_micros.max(0))
    .bind(budget_currency)
    .bind(crate::budget::serialize_allowed_models(allowed_models))
    .bind(Utc::now())
    .bind(id)
    .execute(pool)
    .await?
    .rows_affected()
        == 1;
    Ok(changed)
}

/// 组装一行审计记录。抽出来是因为 `query_requests` 与导出共用同一套映射，
/// 分两份写迟早会漂移（加一列只改一处，另一处静默少一个字段）。
fn audit_row_from(r: &sqlx::sqlite::SqliteRow) -> crate::audit::AuditRow {
    let usage = native_usage::RowUsage::from_row(r);
    crate::audit::AuditRow {
        route_decision: crate::audit::route_decision::project(
            r.get::<Option<String>, _>("route_decision_json").as_deref(),
        ),
        native_usage: usage.native,
        id: r.get::<i64, _>("id"),
        ts: r.get::<i64, _>("ts"),
        session_id: r.get::<Option<String>, _>("session_id"),
        client: r.get::<Option<String>, _>("client"),
        requested_model: r.get::<String, _>("requested_model"),
        routed_provider: r.get::<Option<String>, _>("routed_provider"),
        routed_model: r.get::<Option<String>, _>("routed_model"),
        status: r.get::<Option<i64>, _>("status"),
        latency_ms: r.get::<Option<i64>, _>("latency_ms"),
        prompt_tokens: usage.prompt,
        completion_tokens: usage.completion,
        fallback_attempts: r.get::<i64, _>("fallback_attempts"),
        error: r.get::<Option<String>, _>("error"),
        cost: usage.cost,
        currency: usage.currency,
        rate_label: usage.rate_label,
        estimated_prompt_tokens: r.get::<Option<i64>, _>("estimated_prompt_tokens"),
        // 解析成数组而不是留字符串 —— 导出的目的是给人看和给脚本读。
        // Usage was projected from raw text first; this legacy attempts display
        // fallback cannot turn malformed authoritative usage into legacy scalars.
        attempts: r
            .get::<Option<String>, _>("attempts_json")
            .and_then(|raw| serde_json::from_str::<Vec<serde_json::Value>>(&raw).ok())
            .map(|mut attempts| {
                request_timing::normalize_generation_reports(&mut attempts);
                attempts
            })
            .unwrap_or_default(),
        route_intent: r.get::<Option<String>, _>("route_intent"),
        route_classifier: r.get::<Option<String>, _>("route_classifier"),
        route_search: r.get::<Option<String>, _>("route_search"),
        route_search_hits: r.get::<Option<i64>, _>("route_search_hits"),
        route_refined: r.get::<Option<i64>, _>("route_refined").map(|v| v != 0),
        route_refine_note: r.get::<Option<String>, _>("route_refine_note"),
        access_key_id: r.get::<Option<String>, _>("access_key_id"),
        refined_prompt: r.get::<Option<String>, _>("refined_prompt"),
        trace_id: r.get::<Option<String>, _>("trace_id"),
    }
}

/// 审计查询用到的全部列。与 `audit_row_from` 必须同步 ——
/// 少一列会在 `r.get("列名")` 处 panic，不是静默。
const AUDIT_COLUMNS: &str = "id, ts, session_id, client, requested_model, routed_provider, \
     routed_model, status, latency_ms, prompt_tokens, completion_tokens, fallback_attempts, \
     error, cost, currency, rate_label, estimated_prompt_tokens, attempts_json, \
     route_intent, route_classifier, route_search, route_search_hits, route_refined, \
     route_refine_note, access_key_id, refined_prompt, trace_id, route_decision_json";

/// 把一串绑定值贴到查询上。
///
/// 用宏而不是函数：sqlx 的 `Query` 类型带生命周期参数，写成泛型函数
/// 要把三个类型参数都摊开，读起来比这里麻烦得多。
macro_rules! bind_all {
    ($q:expr, $binds:expr) => {{
        let mut q = $q;
        for b in $binds {
            q = match b {
                crate::audit::Bind::I64(v) => q.bind(*v),
                crate::audit::Bind::F64(v) => q.bind(*v),
                crate::audit::Bind::Text(v) => q.bind(v.clone()),
            };
        }
        q
    }};
}

/// 按条件检索审计记录。返回 `(本页行, 命中总数)`。
///
/// **总数单独查一次**，不是「把全部行读出来数一遍」：这是桌面应用，
/// 用户可能已经跑了几个月，读全表会随数据量线性变慢。
/// 两条语句共用同一份 WHERE，所以计数与行必然同源。
///
/// 排序是 `ts DESC, id DESC`。**`id` 那一级不能省**：同一秒内可能有多条
/// （并发请求），只按 `ts` 排序时它们的相对顺序由 SQLite 决定，
/// 翻页会重复或漏掉 —— 正是「分页不重复不遗漏」那条用例要挡的。
pub async fn query_requests(
    pool: &SqlitePool,
    f: &crate::audit::RequestFilter,
) -> Result<(Vec<crate::audit::AuditRow>, u64)> {
    let (where_sql, binds) = crate::audit::build_where(f);

    // `format!` 的结果必须先落到变量：直接写 `&format!(..)` 会在语句结束
    // 时把临时 String 释放掉，而查询还借着它。
    let count_sql = format!("SELECT COUNT(*) FROM requests{where_sql}");
    let total = bind_all!(sqlx::query_scalar::<_, i64>(&count_sql), &binds)
        .fetch_one(pool)
        .await? as u64;

    let sql = format!(
        "SELECT {AUDIT_COLUMNS} FROM requests{where_sql} \
         ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?"
    );
    let rows = bind_all!(sqlx::query(&sql), &binds)
        .bind(i64::from(f.page_size()))
        .bind(i64::from(f.page_offset()))
        .fetch_all(pool)
        .await?;

    Ok((rows.iter().map(audit_row_from).collect(), total))
}

/// 一页审计记录。与 `commands::AuditPage` 字段同形，但要留在数据层 ——
/// 「还有没有下一页」是分页逻辑的一部分，不该让命令层自己算。
#[derive(Debug, Clone, serde::Serialize)]
pub struct AuditPage {
    pub rows: Vec<crate::audit::AuditRow>,
    pub total: u64,
    pub truncated: bool,
}

/// 查一页，并算出「还有没有更多」。
pub async fn query_page(pool: &SqlitePool, f: &crate::audit::RequestFilter) -> Result<AuditPage> {
    let (rows, total) = query_requests(pool, f).await?;
    // 括号不能省：`rows.len() as u64 < total` 会被解析成泛型实参
    let truncated = u64::from(f.page_offset()) + (rows.len() as u64) < total;
    Ok(AuditPage {
        rows,
        total,
        truncated,
    })
}

/// 按条件取出**全部**命中的行，供导出使用。
///
/// 导出确实需要全量，所以这里没有 LIMIT。但加了硬上限
/// [`crate::audit::EXPORT_MAX_ROWS`]：一次导出几十万行会让进程内存和
/// 用户等待时间都失控，而超限时**如实报错**比静默截断好 ——
/// 截断的导出看起来是成功的，用户拿去对账才发现少了。
pub async fn query_requests_for_export(
    pool: &SqlitePool,
    f: &crate::audit::RequestFilter,
) -> Result<Vec<crate::audit::AuditRow>> {
    let (where_sql, binds) = crate::audit::build_where(f);
    // `format!` 的结果必须先落到变量：直接写 `&format!(..)` 会在语句结束
    // 时把临时 String 释放掉，而查询还借着它。
    let count_sql = format!("SELECT COUNT(*) FROM requests{where_sql}");
    let total = bind_all!(sqlx::query_scalar::<_, i64>(&count_sql), &binds)
        .fetch_one(pool)
        .await? as u64;
    // 判定逻辑在 `audit::check_export_size` 里（纯函数、可单测）；
    // 这里只把它转成 GatewayError。用 `Protocol` 而不是 `Other(anyhow!)`：
    // 这是一条**给用户看的**、可操作的提示，不是内部错误。
    crate::audit::check_export_size(total).map_err(crate::error::GatewayError::Protocol)?;

    let sql = format!("SELECT {AUDIT_COLUMNS} FROM requests{where_sql} ORDER BY ts DESC, id DESC");
    let rows = bind_all!(sqlx::query(&sql), &binds).fetch_all(pool).await?;
    Ok(rows.iter().map(audit_row_from).collect())
}

/// 某个远程 Key 从 `since_ts` 起的消费，**按币种分组**。
///
/// 返回 `(currency, cost)` 的列表而不是一个总数：多币种的数字加在一起
/// 是没有意义的（USD 100 + CNY 100 ≠ 200）。判定方按 Key 自己的
/// `budget_currency` 去取对应那一组，见 `budget::spent_in_currency`。
///
/// 统计已知费用，包括级联中前序成功、最终失败的请求所产生的消费。
/// `cost IS NOT NULL` 排除未知金额；未知不代表免费，也不能凭空计入金额。
pub async fn sum_cost_by_currency_for_key(
    pool: &SqlitePool,
    key_id: &str,
    since_ts: i64,
) -> Result<Vec<(String, f64)>> {
    let rows = sqlx::query(
        "SELECT COALESCE(currency, '') AS currency, COALESCE(SUM(cost), 0.0) AS total
         FROM requests
         WHERE access_key_id = ? AND ts >= ? AND cost IS NOT NULL
         GROUP BY COALESCE(currency, '')",
    )
    .bind(key_id)
    .bind(since_ts)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|row| (row.get::<String, _>("currency"), row.get::<f64, _>("total")))
        .collect())
}

/// 统计某个 Key 在 `since_ts` 之后的请求条数。给测试与排查用。
pub async fn count_requests_for_key(pool: &SqlitePool, key_id: &str, since_ts: i64) -> Result<i64> {
    Ok(
        sqlx::query_scalar("SELECT COUNT(*) FROM requests WHERE access_key_id = ? AND ts >= ?")
            .bind(key_id)
            .bind(since_ts)
            .fetch_one(pool)
            .await?,
    )
}
pub async fn delete_remote_access_key(pool: &SqlitePool, id: &str) -> Result<bool> {
    Ok(sqlx::query("DELETE FROM remote_access_keys WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?
        .rows_affected()
        == 1)
}

pub async fn enabled_remote_access_key_count(pool: &SqlitePool) -> Result<i64> {
    sqlx::query_scalar("SELECT COUNT(*) FROM remote_access_keys WHERE enabled = 1")
        .fetch_one(pool)
        .await
        .map_err(Into::into)
}

/// 列出所有已启用模型，聚合成对外 /v1/models 的视图
pub async fn list_public_models(pool: &SqlitePool) -> Result<Vec<PublicModel>> {
    #[derive(sqlx::FromRow)]
    struct Row1 {
        alias: String,
        upstream: String,
        context_window: i32,
        supports_tools: i64,
        supports_vision: i64,
        model_type: String,
        pname: String,
    }
    let rows = sqlx::query_as::<_, Row1>(
        r#"SELECT m.alias, m.upstream, m.context_window, m.supports_tools, m.supports_vision,
                  m.model_type, p.name AS pname
           FROM models m JOIN providers p ON p.id = m.provider_id
           WHERE p.enabled = 1 AND m.enabled = 1
           ORDER BY m.alias"#,
    )
    .fetch_all(pool)
    .await?;

    let mut map: std::collections::BTreeMap<String, PublicModel> =
        std::collections::BTreeMap::new();
    for r in rows {
        let e = map.entry(r.alias.clone()).or_insert_with(|| PublicModel {
            id: r.alias.clone(),
            object: "model".into(),
            owned_by: r.pname.clone(),
            model_type: ModelType::parse(&r.model_type).unwrap_or_default(),
            context_window: r.context_window,
            supports_tools: r.supports_tools == 1,
            supports_vision: r.supports_vision == 1,
            backed_by: 0,
        });
        e.backed_by += 1;
        e.context_window = e.context_window.max(r.context_window);
        e.supports_tools |= r.supports_tools == 1;
        e.supports_vision |= r.supports_vision == 1;
        let _ = &r.upstream;
    }
    Ok(map.into_values().collect())
}

/* -------------------------------- Sessions ------------------------------- */

fn row_to_session(r: &sqlx::sqlite::SqliteRow) -> Session {
    Session {
        id: r.get("id"),
        snapshot_id: r.get("snapshot_id"),
        title: r.get("title"),
        sticky_provider_id: r.get("sticky_provider_id"),
        sticky_model: r.get("sticky_model"),
        sticky_expires_at: r.get("sticky_expires_at"),
        total_tokens: r.get("total_tokens"),
        compact_count: r.get("compact_count"),
        token_ratio: r.get("token_ratio"),
        summary: r.get("summary"),
        created_at: r.get("created_at"),
        updated_at: r.get("updated_at"),
    }
}

const SESSION_READ_SQL: &str =
    "SELECT id, snapshot_id, title, sticky_provider_id, sticky_model, sticky_expires_at,
                total_tokens, compact_count, token_ratio, summary, created_at, updated_at
         FROM sessions WHERE id = ?";

pub async fn get_or_create_session(pool: &SqlitePool, id: &str) -> Result<Session> {
    // 使用 INSERT OR IGNORE 避免同一无显式 ID 的会话并发首请求时出现唯一键竞态。
    let now = Utc::now();
    sqlx::query(
        "INSERT OR IGNORE INTO sessions (id, title, created_at, updated_at) VALUES (?, '', ?, ?)",
    )
    .bind(id)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;

    let row = sqlx::query(SESSION_READ_SQL)
        .bind(id)
        .fetch_one(pool)
        .await?;
    Ok(row_to_session(&row))
}

/// 仅在会话还没有标题时写入首条用户消息生成的标题。
pub async fn set_session_title_if_empty(
    pool: &SqlitePool,
    session_id: &str,
    title: &str,
) -> Result<Option<chrono::DateTime<Utc>>> {
    let now = Utc::now();
    let result = sqlx::query(
        "UPDATE sessions SET title = ?, updated_at = ?
         WHERE id = ? AND (title IS NULL OR title = '')",
    )
    .bind(title)
    .bind(now)
    .bind(session_id)
    .execute(pool)
    .await?;

    Ok((result.rows_affected() == 1).then_some(now))
}

#[derive(Debug, Serialize)]
pub struct SessionMessagesPage {
    pub rows: Vec<SessionMessage>,
    pub has_more: bool,
    pub next_cursor: Option<i64>,
}

/// Management history includes compacted messages. The exclusive ID cursor is stable across appends.
pub async fn session_messages_page(
    pool: &SqlitePool,
    session_id: &str,
    after_id: Option<i64>,
    limit: i64,
) -> Result<SessionMessagesPage> {
    let after_id = after_id.unwrap_or(0);
    if after_id < 0 {
        return Err(crate::error::GatewayError::Protocol(
            "消息游标不能为负数".into(),
        ));
    }
    let limit = limit.clamp(1, 500);
    let mut rows: Vec<_> = sqlx::query(
        r#"SELECT id, session_id, role, content, tool_calls, tool_call_id, name,
                  routed_provider, routed_model, compacted, prompt_tokens, completion_tokens, created_at
           FROM session_messages WHERE session_id = ? AND id > ? ORDER BY id ASC LIMIT ?"#,
    )
    .bind(session_id)
    .bind(after_id)
    .bind(limit + 1)
    .fetch_all(pool)
    .await?
    .iter()
    .map(row_to_msg)
    .collect();
    let has_more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    let next_cursor = if has_more {
        rows.last().map(|row| row.id)
    } else {
        None
    };
    Ok(SessionMessagesPage {
        rows,
        has_more,
        next_cursor,
    })
}

/// 取最近 N 条未被压缩的消息（按 id 升序），用于拼装上游请求
pub async fn recent_messages(
    pool: &SqlitePool,
    session_id: &str,
    limit: i64,
) -> Result<Vec<SessionMessage>> {
    let rows = sqlx::query(
        r#"SELECT * FROM (
                SELECT id, session_id, role, content, tool_calls, tool_call_id, name,
                       routed_provider, routed_model,
                       compacted, prompt_tokens, completion_tokens, created_at
                FROM session_messages
                WHERE session_id = ? AND compacted = 0
                ORDER BY id DESC LIMIT ?
             ) ORDER BY id ASC"#,
    )
    .bind(session_id)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(row_to_msg).collect())
}

/// 读取最近消息并优先还原完整的多模态内容。
///
/// 旧数据库在列级迁移后，历史行的 `content_json` 为 NULL；损坏的序列化内容
/// 也不能阻断会话恢复，因此两种情况都退回既有文本投影。
pub async fn recent_messages_with_content(
    pool: &SqlitePool,
    session_id: &str,
    limit: i64,
) -> Result<Vec<RehydratedSessionMessage>> {
    recent_messages_with_content_by_compaction(pool, session_id, limit, true).await
}

/// 读取最近 N 条消息（包括已压缩记录），只用于识别客户端重放历史中的真实新增
/// 尾部。压缩后的消息不会进入上游上下文，但仍需要参与去重，避免重复落库。
pub async fn recent_all_messages_with_content(
    pool: &SqlitePool,
    session_id: &str,
    limit: i64,
) -> Result<Vec<RehydratedSessionMessage>> {
    recent_messages_with_content_by_compaction(pool, session_id, limit, false).await
}

const CONTEXT_MESSAGE_READ_SQL: &str = r#"SELECT * FROM (
                SELECT id, session_id, role, content, content_json, tool_calls, tool_call_id, name,
                       routed_provider, routed_model,
                       compacted, prompt_tokens, completion_tokens, created_at
                FROM session_messages
                WHERE session_id = ? AND (? = 0 OR compacted = 0)
                ORDER BY id DESC LIMIT ?
             ) ORDER BY id ASC"#;

pub(crate) struct ContextReadSnapshot {
    pub session: Session,
    pub history: Vec<RehydratedSessionMessage>,
    pub persisted: Vec<RehydratedSessionMessage>,
    pub capped: bool,
}

/// SELECT-only snapshot, sharing the production row/content decoders. Never
/// creates/touches a session or falls back to another namespace.
pub(crate) async fn context_read_snapshot(
    pool: &SqlitePool,
    id: &str,
    limit: i64,
) -> Result<Option<ContextReadSnapshot>> {
    let limit = limit.clamp(1, i64::MAX - 1);
    let mut tx = pool.begin().await?;
    let Some(row) = sqlx::query(SESSION_READ_SQL)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
    else {
        tx.commit().await?;
        return Ok(None);
    };
    let mut history = sqlx::query(CONTEXT_MESSAGE_READ_SQL)
        .bind(id)
        .bind(1_i64)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
    let mut persisted = sqlx::query(CONTEXT_MESSAGE_READ_SQL)
        .bind(id)
        .bind(0_i64)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
    let capped = history.len() > limit as usize || persisted.len() > limit as usize;
    history.drain(..history.len().saturating_sub(limit as usize));
    persisted.drain(..persisted.len().saturating_sub(limit as usize));
    let snapshot = ContextReadSnapshot {
        session: row_to_session(&row),
        history: history.iter().map(row_to_rehydrated_msg).collect(),
        persisted: persisted.iter().map(row_to_rehydrated_msg).collect(),
        capped,
    };
    tx.commit().await?;
    Ok(Some(snapshot))
}

async fn recent_messages_with_content_by_compaction(
    pool: &SqlitePool,
    session_id: &str,
    limit: i64,
    only_uncompacted: bool,
) -> Result<Vec<RehydratedSessionMessage>> {
    let rows = sqlx::query(CONTEXT_MESSAGE_READ_SQL)
        .bind(session_id)
        .bind(only_uncompacted as i64)
        .bind(limit)
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(row_to_rehydrated_msg).collect())
}

fn row_to_msg(r: &sqlx::sqlite::SqliteRow) -> SessionMessage {
    SessionMessage {
        id: r.get("id"),
        session_id: r.get("session_id"),
        role: r.get("role"),
        content: r.get("content"),
        tool_calls: r.get("tool_calls"),
        tool_call_id: r.get("tool_call_id"),
        name: r.get("name"),
        routed_provider: r.get("routed_provider"),
        routed_model: r.get("routed_model"),
        compacted: r.get::<i64, _>("compacted") == 1,
        prompt_tokens: r.get("prompt_tokens"),
        completion_tokens: r.get("completion_tokens"),
        created_at: r.get("created_at"),
    }
}

fn row_to_rehydrated_msg(r: &sqlx::sqlite::SqliteRow) -> RehydratedSessionMessage {
    let message = row_to_msg(r);
    let serialized_content: Option<String> = r.get("content_json");
    let content = serialized_content
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_else(|| Content::Text(message.content.clone()));
    RehydratedSessionMessage { message, content }
}

#[allow(clippy::too_many_arguments)]
pub async fn append_message(
    pool: &SqlitePool,
    session_id: &str,
    role: &str,
    content: &str,
    tool_calls: Option<&str>,
    routed_provider: Option<&str>,
    routed_model: Option<&str>,
    prompt_tokens: i64,
    completion_tokens: i64,
) -> Result<()> {
    sqlx::query(
        r#"INSERT INTO session_messages
             (session_id, role, content, tool_calls, tool_call_id, name, routed_provider,
              routed_model, compacted, prompt_tokens, completion_tokens, created_at)
           VALUES (?,?,?,?,?,?,?,?,0,?,?,?)"#,
    )
    .bind(session_id)
    .bind(role)
    .bind(content)
    .bind(tool_calls)
    .bind(None::<&str>)
    .bind(None::<&str>)
    .bind(routed_provider)
    .bind(routed_model)
    .bind(prompt_tokens)
    .bind(completion_tokens)
    .bind(Utc::now())
    .execute(pool)
    .await?;

    sqlx::query("UPDATE sessions SET updated_at = ?, total_tokens = total_tokens + ? WHERE id = ?")
        .bind(Utc::now())
        .bind(prompt_tokens + completion_tokens)
        .bind(session_id)
        .execute(pool)
        .await?;

    // 标题用首条 user 消息自动生成，方便 UI 列出会话
    if role == "user" {
        let _ = set_session_title_if_empty(
            pool,
            session_id,
            &content.chars().take(40).collect::<String>(),
        )
        .await;
    }
    Ok(())
}

/// 原子写入一轮对话（用户消息 + 助手响应）。
///
/// 流式响应的所有 chunk 先在内存聚合，结束后仅调用本函数一次；事务保证进程
/// 在两条消息之间退出时，不会留下无法重建上下文的半轮记录。
#[allow(clippy::too_many_arguments)]
pub async fn append_turn(
    pool: &SqlitePool,
    session_id: &str,
    user_content: &str,
    assistant_content: &str,
    assistant_tool_calls: Option<&str>,
    routed_provider: Option<&str>,
    routed_model: Option<&str>,
    prompt_tokens: i64,
    completion_tokens: i64,
) -> Result<()> {
    let now = Utc::now();
    let mut tx = pool.begin().await?;
    let messages = [
        ("user", user_content, None, None, None, prompt_tokens, 0),
        (
            "assistant",
            assistant_content,
            assistant_tool_calls,
            routed_provider,
            routed_model,
            0,
            completion_tokens,
        ),
    ];

    for (role, content, tool_calls, provider, model, prompt, completion) in messages {
        sqlx::query(
            r#"INSERT INTO session_messages
                 (session_id, role, content, tool_calls, routed_provider, routed_model, compacted,
                  prompt_tokens, completion_tokens, created_at)
               VALUES (?,?,?,?,?,?,0,?,?,?)"#,
        )
        .bind(session_id)
        .bind(role)
        .bind(content)
        .bind(tool_calls)
        .bind(provider)
        .bind(model)
        .bind(prompt)
        .bind(completion)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }

    sqlx::query("UPDATE sessions SET updated_at = ?, total_tokens = total_tokens + ? WHERE id = ?")
        .bind(now)
        .bind(prompt_tokens + completion_tokens)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;

    let title: String = user_content.trim().chars().take(40).collect();
    if !title.is_empty() {
        if looks_like_encoding_loss(&title) {
            tracing::warn!(
                session = %session_id,
                "会话标题疑似编码丢失（连续问号）：{title:?}"
            );
        }
        sqlx::query("UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')")
            .bind(title)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;
    Ok(())
}

/// 原子保存一整次网关交互。
///
/// 不能把一次输入假定为“最后一条 user 消息”：工具续轮的输入通常是
/// assistant(tool_calls) + tool(tool_call_id)，两者都必须完整落库，才能在
/// 进程重启后继续组成合法的上游请求。`assistant` 是本次上游实际生成的响应。
#[allow(clippy::too_many_arguments)]
pub async fn append_exchange(
    pool: &SqlitePool,
    session_id: &str,
    incoming: &[Message],
    assistant: &Message,
    routed_provider: Option<&str>,
    routed_model: Option<&str>,
    prompt_tokens: i64,
    completion_tokens: i64,
) -> Result<()> {
    let now = Utc::now();
    let mut tx = pool.begin().await?;

    for (index, message) in incoming.iter().enumerate() {
        insert_message_in_transaction(
            &mut tx,
            MessageInsert {
                session_id,
                message,
                routed_provider: None,
                routed_model: None,
                prompt_tokens: if index == 0 { prompt_tokens } else { 0 },
                completion_tokens: 0,
                created_at: now,
            },
        )
        .await?;
    }
    insert_message_in_transaction(
        &mut tx,
        MessageInsert {
            session_id,
            message: assistant,
            routed_provider,
            routed_model,
            prompt_tokens: 0,
            completion_tokens,
            created_at: now,
        },
    )
    .await?;

    sqlx::query("UPDATE sessions SET updated_at = ?, total_tokens = total_tokens + ? WHERE id = ?")
        .bind(now)
        .bind(prompt_tokens + completion_tokens)
        .bind(session_id)
        .execute(&mut *tx)
        .await?;

    if let Some(title_source) = incoming
        .iter()
        .find(|message| message.role == Role::User)
        .map(Message::content_text)
    {
        let title: String = title_source.trim().chars().take(40).collect();
        if !title.is_empty() {
            // 标题若是「连续问号」，说明**客户端在发过来之前就已把非 ASCII 字符
            // 替换成了 `?`**（GBK/Latin-1 客户端常见）。库里存下去就永久是问号，
            // 界面上只看到 `???????,???`，完全无从判断是编码问题还是用户真输入的问号。
            //
            // 刻意**不改写标题**：擅自猜回原文比留问号更危险。
            // 只记一条警告，让它可被检索到。
            if looks_like_encoding_loss(&title) {
                tracing::warn!(
                    session = %session_id,
                    "会话标题疑似编码丢失（连续问号）：{:?}",
                    title
                );
            }
            sqlx::query(
                "UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')",
            )
            .bind(title)
            .bind(session_id)
            .execute(&mut *tx)
            .await?;
        }
    }

    tx.commit().await?;
    Ok(())
}

struct MessageInsert<'a> {
    session_id: &'a str,
    message: &'a Message,
    routed_provider: Option<&'a str>,
    routed_model: Option<&'a str>,
    prompt_tokens: i64,
    completion_tokens: i64,
    created_at: chrono::DateTime<Utc>,
}

async fn insert_message_in_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    insert: MessageInsert<'_>,
) -> Result<()> {
    let MessageInsert {
        session_id,
        message,
        routed_provider,
        routed_model,
        prompt_tokens,
        completion_tokens,
        created_at,
    } = insert;
    let tool_calls = message
        .tool_calls
        .as_ref()
        .map(|calls| {
            serde_json::to_string(calls)
                .map_err(|error| crate::error::GatewayError::Protocol(error.to_string()))
        })
        .transpose()?;
    let content_json = serde_json::to_string(&message.content)
        .map_err(|error| crate::error::GatewayError::Protocol(error.to_string()))?;
    sqlx::query(
        r#"INSERT INTO session_messages
             (session_id, role, content, content_json, tool_calls, tool_call_id, name, routed_provider,
              routed_model, compacted, prompt_tokens, completion_tokens, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?)"#,
    )
    .bind(session_id)
    .bind(role_str(message.role))
    .bind(message.content_text())
    .bind(content_json)
    .bind(tool_calls.as_deref())
    .bind(message.tool_call_id.as_deref())
    .bind(message.name.as_deref())
    .bind(routed_provider)
    .bind(routed_model)
    .bind(prompt_tokens)
    .bind(completion_tokens)
    .bind(created_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// 文本是否疑似**编码丢失**（非 ASCII 字符在到达网关前已被替换成 `?`）。
///
/// 判据是**连续 3 个以上**的 `?`：
/// - 单个问号极可能是用户真的在提问（"为什么报错?"），不能误报；
/// - `???????,???` 这种成片出现，只可能来自编码转换（GBK/Latin-1 客户端、
///   或某些 HTTP 库在序列化时用了 ASCII 编码）。
///
/// 只用于**告警与诊断**，绝不用来改写内容：擅自猜回原文比留问号更危险。
pub fn looks_like_encoding_loss(text: &str) -> bool {
    let mut run = 0usize;
    for ch in text.chars() {
        if ch == '?' {
            run += 1;
            if run >= 3 {
                return true;
            }
        } else {
            run = 0;
        }
    }
    false
}

fn role_str(role: Role) -> &'static str {
    match role {
        Role::System => "system",
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::Tool => "tool",
    }
}

pub async fn update_sticky(
    pool: &SqlitePool,
    session_id: &str,
    provider_id: &str,
    model: &str,
    expires_at: i64,
) -> Result<()> {
    let now = Utc::now();
    sqlx::query(
        "UPDATE sessions SET sticky_provider_id = ?, sticky_model = ?, sticky_expires_at = ?, updated_at = ? WHERE id = ?",
    )
    .bind(provider_id)
    .bind(model)
    .bind(expires_at)
    .bind(now)
    .bind(session_id)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn apply_compaction(
    pool: &SqlitePool,
    session_id: &str,
    upto_msg_id: i64,
    summary: &str,
) -> Result<()> {
    let now = Utc::now();
    let mut tx = pool.begin().await?;
    sqlx::query("UPDATE session_messages SET compacted = 1 WHERE session_id = ? AND id <= ?")
        .bind(session_id)
        .bind(upto_msg_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE sessions SET summary = ?, compact_count = compact_count + 1, updated_at = ? WHERE id = ?",
    )
    .bind(summary)
    .bind(now)
    .bind(session_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

pub async fn list_sessions(pool: &SqlitePool, limit: i64) -> Result<Vec<Session>> {
    let rows = sqlx::query(
        "SELECT id, snapshot_id, title, sticky_provider_id, sticky_model, sticky_expires_at,
                total_tokens, compact_count, token_ratio, summary, created_at, updated_at
         FROM sessions ORDER BY updated_at DESC LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows.iter().map(row_to_session).collect())
}

/// 会话列表 + 每条会话的消息数（管理页用）。查询集中在这里而不是命令层，
/// 是为了让它落进真实数据库的集成测试覆盖范围：本进程 `panic = "abort"`，
/// 一旦 SELECT 与结构体的字段不同步，应用会直接退出而不是返回错误。
pub async fn list_sessions_with_counts(
    pool: &SqlitePool,
    limit: i64,
) -> Result<Vec<(Session, i64)>> {
    let rows = sqlx::query(
        r#"SELECT s.id, s.snapshot_id, s.title, s.sticky_provider_id, s.sticky_model,
                  s.sticky_expires_at, s.total_tokens, s.compact_count, s.token_ratio, s.summary,
                  s.created_at, s.updated_at, COUNT(m.id) AS message_count
           FROM sessions s
           LEFT JOIN session_messages m ON m.session_id = s.id
           GROUP BY s.id
           ORDER BY s.updated_at DESC
           LIMIT ?"#,
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|row| (row_to_session(row), row.get("message_count")))
        .collect())
}

/// 记录该会话最近一次「实际 / 估算」token 比值，供压缩阈值按真实口径换算。
pub async fn update_session_token_ratio(
    pool: &SqlitePool,
    session_id: &str,
    ratio: f64,
) -> Result<()> {
    sqlx::query("UPDATE sessions SET token_ratio = ? WHERE id = ?")
        .bind(ratio)
        .bind(session_id)
        .execute(pool)
        .await?;
    Ok(())
}

pub async fn delete_session(pool: &SqlitePool, id: &str) -> Result<()> {
    sqlx::query("DELETE FROM sessions WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/* ---------------------------- Requests / Stats ---------------------------- */

pub struct RequestLog<'a> {
    pub session_id: Option<&'a str>,
    pub client: Option<&'a str>,
    pub requested_model: &'a str,
    pub routed_provider: Option<&'a str>,
    pub routed_model: Option<&'a str>,
    pub status: Option<i64>,
    pub latency_ms: i64,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub fallback_attempts: i64,
    pub error: Option<&'a str>,
    /// 按模型价格估算的花费；未配置价格时为 `None`。
    pub cost: Option<f64>,
    pub currency: Option<&'a str>,
    /// 生效的计价档位说明（时段价 / 输入长度分档）；全是默认档时为 `None`。
    pub rate_label: Option<&'a str>,
    /// 本地估算的输入 token；用于与上游实际用量对照做校准。
    pub estimated_prompt_tokens: Option<i64>,
    /// 逐跳降级明细（JSON 数组）。没有尝试明细时为 `None`。
    pub attempts_json: Option<&'a str>,
    /// 智能模式与联网搜索的可观测信息。未启用时整块为默认值。
    pub route: RouteTrace,
    /// 这次消费归属的远程 Key。本机统一 Key 发的请求是 `None`。
    ///
    /// 回填口径：历史行一律 NULL。**不按 `client` 猜** ——
    /// client 是客户端自报的字符串，不是 Key 身份。
    pub access_key_id: Option<&'a str>,
    /// 改写后的最终提示词。**默认不写**。
    ///
    /// 只应由 `crate::audit::refined_prompt_to_store` 的返回值填进来 ——
    /// 那个函数把「开关判断」与「脱敏」绑在一起，绕过它就会把未脱敏的
    /// 用户内容写进库。
    pub refined_prompt: Option<&'a str>,
    /// B4 贯穿全链路的 traceId。**永远有值**（不是 Option）：
    /// 即使 OTLP 导出关着，traceId 也必须落库并在审计页可见。
    pub trace_id: &'a str,
}

/// 智能模式 + 联网搜索在审计里的落点。
///
/// 合成一个子结构而不是往 `RequestLog` 上再摊四个字段：审计写入点有八九处，
/// 每处多四行既难读也容易漏。默认全空代表「这两项功能没开」。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RouteTrace {
    /// Backend request identity for budget association, never exported or read
    /// from client trace ids. Owned by the same request/audit lifecycle.
    #[doc(hidden)]
    pub budget_admission: Option<(String, i64, String)>,
    /// Internal bounded plan observation; never accepted from ingress headers/JSON.
    pub decision: Option<crate::audit::route_decision::Snapshot>,
    /// simple / vision / reasoning
    pub intent: Option<String>,
    /// rule / jev / heuristic
    pub classifier: Option<String>,
    /// 实际生效的搜索后端；`failed` 表示所有后端都不可用。
    pub search: Option<String>,
    /// 注入上下文的检索结果条数。
    pub search_hits: Option<i64>,
    /// 提示词是否被改写过。`Some(true)` 才表示真的替换了提示词；
    /// `Some(false)` 表示触发了但用原文（失败、过短、超限等）。
    pub refined: Option<bool>,
    /// 改写前后的字符数，写成 `原文→新文` 的形式便于人工核对改写幅度。
    pub refine_note: Option<String>,
    /// D4 级联：这次请求**实际发出几次**（含被升级丢掉的）。
    /// `0` = 没走级联（关着，或不是 cascade 档）。
    pub cascade_attempts: i64,
    /// D4 级联：停止升级的原因 code（见 `router::cascade::stop_code`）。
    /// `None` = 没走级联。
    ///
    /// 存 code 不存中文：中文措辞随时可能改，而落库的值一旦写进历史行
    /// 就成了数据字典的一部分。
    pub cascade_stop: Option<String>,
}

pub async fn log_request(pool: &SqlitePool, log: RequestLog<'_>) -> Result<()> {
    log_request_at(pool, Utc::now().timestamp(), log).await
}

#[derive(Clone)]
pub struct UsageEntry {
    pub provider_id: String,
    pub model: String,
    pub prompt_tokens: i64,
    pub completion_tokens: i64,
    pub cost: Option<f64>,
    pub currency: Option<String>,
    pub errors: i64,
}

/// One gateway request, with separately attributed upstream calls for daily usage.
pub async fn log_request_with_usage(
    pool: &SqlitePool,
    log: RequestLog<'_>,
    usage: &[UsageEntry],
) -> Result<()> {
    log_request_internal(pool, Utc::now().timestamp(), log, Some(usage), None).await
}

// The two domains cannot be requested together, and native keeps its own predicate.
enum JournalLink<'a> {
    NativeExact {
        scope_id: &'a str,
        attempt_id: &'a str,
    },
    Ordinary {
        scope_id: &'a str,
        attempt_ids: &'a [String],
    },
}

/// The request owner and all explicit attempts join this exact INSERT transaction.
pub(crate) async fn log_request_with_client(
    db: &crate::db::Db,
    log: RequestLog<'_>,
    usage: Option<&[UsageEntry]>,
) -> Result<()> {
    let context = crate::proxy::client_journal::current();
    // A foreign owner is invalid even if no dispatch ID has been committed yet.
    if context.as_ref().is_some_and(|owner| !owner.belongs_to(db)) {
        return Err(crate::error::GatewayError::LocalDispatchRejected);
    }
    let ids = context
        .as_ref()
        .map(|owner| owner.attempt_ids())
        .unwrap_or_default();
    let link = context
        .as_ref()
        .filter(|_| !ids.is_empty())
        .map(|owner| JournalLink::Ordinary {
            scope_id: owner.scope_id(),
            attempt_ids: &ids,
        });
    log_request_internal(db.pool(), Utc::now().timestamp(), log, usage, link).await
}

/// Persist the native audit, daily usage, and dispatch link in one transaction.
pub(crate) async fn log_native_request_with_journal(
    pool: &SqlitePool,
    log: RequestLog<'_>,
    usage: &[UsageEntry],
    scope_id: &str,
    attempt_id: &str,
) -> Result<()> {
    log_request_internal(
        pool,
        Utc::now().timestamp(),
        log,
        Some(usage),
        Some(JournalLink::NativeExact {
            scope_id,
            attempt_id,
        }),
    )
    .await
}

/// 与 [`log_request`] 相同，但**时间戳由调用方给**。
///
/// 存在的理由：审计的时间区间过滤、月份切换、分页顺序都要靠不同的 `ts`
/// 才能测到。用 `Utc::now()` 的话测试只能 `sleep` 等着跨秒 ——
/// 那既慢又不稳（CLAUDE.md 第 11 条的同款教训：时间夹具不能靠等）。
/// 生产路径仍然走 [`log_request`]。
pub async fn log_request_at(pool: &SqlitePool, ts: i64, log: RequestLog<'_>) -> Result<()> {
    log_request_internal(pool, ts, log, None, None).await
}

async fn log_request_internal(
    pool: &SqlitePool,
    ts: i64,
    log: RequestLog<'_>,
    usage: Option<&[UsageEntry]>,
    journal_link: Option<JournalLink<'_>>,
) -> Result<()> {
    let mut log = log;
    if log.route.budget_admission.is_none() {
        log.route.budget_admission = crate::budget::holds::audit_context();
    }
    let mut tx = pool.begin().await?;
    // D4 ③：这次请求有没有**点名**具体模型（`auto` / `smart` 这类虚拟名不算）。
    //
    // 在这里算而不是让 9 个调用点各传一个布尔：那个值完全由
    // `requested_model` 决定，而它本来就在 `log` 里 ——
    // 让每处各判一遍等于把一个纯函数复制九份，还没有任何好处。
    let user_pinned_model = crate::config::is_explicit_model_name(log.requested_model);
    let inserted_request = sqlx::query(
        r#"INSERT INTO requests
             (ts, session_id, client, requested_model, routed_provider, routed_model, status,
              latency_ms, prompt_tokens, completion_tokens, fallback_attempts, error,
              cost, currency, rate_label, estimated_prompt_tokens, attempts_json,
              route_intent, route_classifier, route_search, route_search_hits,
              route_refined, route_refine_note, access_key_id, refined_prompt, trace_id,
              user_pinned_model, session_model_switches, cascade_attempts, cascade_stop, route_decision_json)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,
             COALESCE((SELECT CASE WHEN routed_model IS ?
                                   THEN session_model_switches
                                   ELSE session_model_switches + 1 END
                         FROM requests
                        WHERE session_id = ?
                        ORDER BY ts DESC, rowid DESC
                        LIMIT 1), 0),
             ?, ?, ?)"#,
    )
    .bind(ts)
    .bind(log.session_id)
    .bind(log.client)
    .bind(log.requested_model)
    .bind(log.routed_provider)
    .bind(log.routed_model)
    .bind(log.status)
    .bind(log.latency_ms)
    .bind(log.prompt_tokens)
    .bind(log.completion_tokens)
    .bind(log.fallback_attempts)
    .bind(log.error)
    .bind(log.cost)
    .bind(log.currency)
    .bind(log.rate_label)
    .bind(log.estimated_prompt_tokens)
    .bind(log.attempts_json)
    .bind(log.route.intent.as_deref())
    .bind(log.route.classifier.as_deref())
    .bind(log.route.search.as_deref())
    .bind(log.route.search_hits)
    .bind(log.route.refined)
    .bind(log.route.refine_note.as_deref())
    // 最后一位：绑定顺序必须与列顺序一致，`access_key_id` 是第 24 列。
    // 第一版把它跟在 `rate_label` 后面，于是 24 个绑定对 23 个占位符 +
    // 错位 —— 症状是「失败请求也应记录尝试链」这类断言红，而错误里
    // 看不出是顺序问题。
    .bind(log.access_key_id)
    // 最后两位：绑定顺序必须与列顺序一致。
    // `refined_prompt` 是第 25 列、`trace_id` 是第 26 列。
    .bind(log.refined_prompt)
    .bind(log.trace_id)
    // D4 ③ 的最后两位：**绑定顺序必须与列顺序一致**。
    // 第 27 列 `user_pinned_model` 由调用方给，第 28 列 `session_model_switches`
    // 在下面现算 —— 它要读「同会话最近一条」，而那是本函数之内才有的上下文。
    .bind(user_pinned_model as i64)
    // D4 ③：同一会话内**累计**换过几次模型，**在 INSERT 里一次算完**。
    //
    // 【为什么不先 SELECT 再 INSERT】审计写入在异步路径上，调用方
    // （包括 `tests/budget_gate.rs` 那几条）在请求返回后立刻查计数。
    // 多一次 round-trip 会让写入慢一拍，于是「查的时候还没写完」——
    // 症状是一堆与本次改动毫无关系的断言变红。实测踩到过。
    //
    // 语义：`IS` 而不是 `=` —— 两边都是 NULL（第一次请求、或没取到模型名）
    // 也要算「没换」；用 `=` 的话 NULL 永不相等，每一行都会被记成换过。
    .bind(log.routed_model)
    .bind(log.session_id)
    // D4 级联的最后两位：第 29 / 30 列。由调用方经 `route` 传进来 ——
    // 级联信息只有 `normal_dispatch` 知道，算不出来。
    .bind(log.route.cascade_attempts)
    .bind(log.route.cascade_stop.as_deref())
    .bind(log.route.decision.as_ref().and_then(|v| v.to_storage()))
    .execute(&mut *tx)
    .await?;

    if let Some((uuid, month, currency)) = &log.route.budget_admission {
        // No final-wire permit means no budget-controlled dispatch occurred.
        // Keep an explicit zero-dispatch marker so a cache hit/local rejection
        // is not later mistaken for unknown legacy consumption. Same txn.
        sqlx::query("INSERT INTO budget_holds (hold_id,gateway_request_uuid,call_ordinal,key_id,admission_month,currency,state,reserved_micros,reported_reference_micros,target_price_json,created_at,updated_at) SELECT ?,?,0,?,?,?,'settled',0,0,'{\"kind\":\"no_budget_dispatch\"}',?,? WHERE NOT EXISTS (SELECT 1 FROM budget_holds WHERE gateway_request_uuid=?)")
            .bind(uuid::Uuid::new_v4().to_string()).bind(uuid).bind(log.access_key_id).bind(month).bind(currency).bind(ts).bind(ts).bind(uuid)
            .execute(&mut *tx).await?;
        sqlx::query("UPDATE budget_holds SET audit_request_id=? WHERE gateway_request_uuid=? AND key_id=? AND audit_request_id IS NULL")
            .bind(inserted_request.last_insert_rowid()).bind(uuid).bind(log.access_key_id).execute(&mut *tx).await?;
    }

    // 日粒度聚合，供用量看板直接查，不用每次扫全表。
    // `day` 从**同一个 ts** 推，不另取一次 now()：补写历史数据时
    // 否则会出现「行落在旧日期、聚合落在今天」两个口径对不上。
    let day = chrono::DateTime::from_timestamp(ts, 0)
        .unwrap_or_else(Utc::now)
        .format("%Y-%m-%d")
        .to_string();
    let default_usage = [UsageEntry {
        provider_id: log.routed_provider.unwrap_or("unknown").into(),
        model: log.routed_model.unwrap_or("unknown").into(),
        prompt_tokens: log.prompt_tokens,
        completion_tokens: log.completion_tokens,
        cost: log.cost,
        currency: log.currency.map(str::to_owned),
        errors: if log.status.unwrap_or(200) >= 400 {
            1
        } else {
            0
        },
    }];
    for entry in usage.unwrap_or(&default_usage) {
        sqlx::query(
        r#"INSERT INTO usage_daily (day, provider_id, model, currency, requests, prompt_tokens, completion_tokens, errors, cost)
           VALUES (?,?,?,?,1,?,?,?,?)
           ON CONFLICT(day, provider_id, model, currency) DO UPDATE SET
             requests = requests + 1,
             prompt_tokens = prompt_tokens + excluded.prompt_tokens,
             completion_tokens = completion_tokens + excluded.completion_tokens,
             errors = errors + excluded.errors,
             cost = cost + excluded.cost"#,
    )
    .bind(&day)
    .bind(&entry.provider_id)
    .bind(&entry.model)
    .bind(entry.currency.as_deref().unwrap_or(""))
    .bind(entry.prompt_tokens)
    .bind(entry.completion_tokens)
    .bind(entry.errors)
    .bind(entry.cost.unwrap_or(0.0))
    .execute(&mut *tx)
    .await?;
    }
    if let Some(link) = journal_link {
        let request_id = inserted_request.last_insert_rowid();
        let result = match link {
            JournalLink::NativeExact {
                scope_id,
                attempt_id,
            } => {
                client_usage_journal::link_native_audit_in_conn(
                    &mut tx, scope_id, attempt_id, request_id,
                )
                .await
            }
            JournalLink::Ordinary {
                scope_id,
                attempt_ids,
            } => {
                client_usage_journal::link_ordinary_audits_in_conn(
                    &mut tx,
                    scope_id,
                    attempt_ids,
                    request_id,
                )
                .await
            }
        };
        if let Err(error) = result {
            tx.rollback().await?;
            return Err(error.into());
        }
    }
    tx.commit().await?;
    Ok(())
}

pub async fn stats_overview(pool: &SqlitePool) -> Result<serde_json::Value> {
    let since = Utc::now().timestamp() - 24 * 3600;
    let r = sqlx::query(
        r#"SELECT COUNT(*) AS total,
                  SUM(CASE WHEN status >= 200 AND status < 400 THEN 1 ELSE 0 END) AS ok,
                  AVG(latency_ms) AS avg_latency,
                  SUM(fallback_attempts) AS fb
           FROM requests WHERE ts >= ?"#,
    )
    .bind(since)
    .fetch_one(pool)
    .await?;

    let usage = native_usage::rolling_usage(pool, since).await?;
    let mut value = serde_json::json!({
        "window": "24h",
        "total": r.get::<i64, _>("total"),
        "success": r.get::<Option<i64>, _>("ok").unwrap_or(0),
        "avg_latency_ms": r.get::<Option<f64>, _>("avg_latency").unwrap_or(0.0).round() as i64,
        "prompt_tokens": usage.totals.prompt,
        "completion_tokens": usage.totals.completion,
        "fallback_attempts": r.get::<Option<i64>, _>("fb").unwrap_or(0),
    });
    let timing = request_timing::rolling(pool, since).await?;
    if timing.has_timing_metadata() {
        value["request_timings"] = serde_json::json!(timing);
    }
    if let Some(native) = usage.totals.native_json() {
        value["native_usage"] = native;
        value["native_usage_by_model"] = usage.models_json().unwrap_or_default();
    }
    Ok(value)
}

pub async fn recent_requests(pool: &SqlitePool, limit: i64) -> Result<Vec<serde_json::Value>> {
    let rows = sqlx::query(
        r#"SELECT ts, client, requested_model, routed_provider, routed_model, status, latency_ms,
                  prompt_tokens, completion_tokens, fallback_attempts, error,
                  cost, currency, rate_label, estimated_prompt_tokens, attempts_json,
                  route_intent, route_classifier, route_search, route_search_hits,
                  route_refined, route_refine_note
           FROM requests ORDER BY id DESC LIMIT ?"#,
    )
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            let usage = native_usage::RowUsage::from_row(r);
            let mut value = serde_json::json!({
                "ts": r.get::<i64, _>("ts"),
                "client": r.get::<Option<String>, _>("client"),
                "requested_model": r.get::<String, _>("requested_model"),
                "routed_provider": r.get::<Option<String>, _>("routed_provider"),
                "routed_model": r.get::<Option<String>, _>("routed_model"),
                "status": r.get::<Option<i64>, _>("status"),
                "latency_ms": r.get::<Option<i64>, _>("latency_ms"),
                "prompt_tokens": usage.prompt,
                "completion_tokens": usage.completion,
                "fallback_attempts": r.get::<i64, _>("fallback_attempts"),
                "error": r.get::<Option<String>, _>("error"),
                "cost": usage.cost,
                "currency": usage.currency,
                "rate_label": usage.rate_label,
                "estimated_prompt_tokens": r.get::<Option<i64>, _>("estimated_prompt_tokens"),
                "attempts": r
                    .get::<Option<String>, _>("attempts_json")
                    .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                    .map(|mut value| {
                        if let Some(attempts) = value.as_array_mut() {
                            request_timing::normalize_generation_reports(attempts);
                        }
                        value
                    }),
                "route_intent": r.get::<Option<String>, _>("route_intent"),
                "route_classifier": r.get::<Option<String>, _>("route_classifier"),
                "route_search": r.get::<Option<String>, _>("route_search"),
                "route_search_hits": r.get::<Option<i64>, _>("route_search_hits"),
                "route_refined": r.get::<Option<i64>, _>("route_refined").map(|v| v != 0),
                "route_refine_note": r.get::<Option<String>, _>("route_refine_note"),
            });
            if let Some(native) = usage.native {
                value["native_usage"] = native;
            }
            value
        })
        .collect())
}

/// 分币种花费汇总。`currency = ''` 表示没有配置价格，这些请求只计 token 不计花费。
pub async fn spend_buckets(pool: &SqlitePool, since_day: &str) -> Result<Vec<SpendBucket>> {
    let rows = sqlx::query(
        r#"SELECT currency, SUM(cost) AS cost, SUM(requests) AS requests
           FROM usage_daily WHERE day >= ? AND currency <> ''
           GROUP BY currency ORDER BY cost DESC, currency ASC"#,
    )
    .bind(since_day)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| SpendBucket {
            currency: r.get("currency"),
            cost: r.get::<Option<f64>, _>("cost").unwrap_or(0.0),
            requests: r.get::<Option<i64>, _>("requests").unwrap_or(0),
        })
        .collect())
}

/// 有 token 消耗但没有价格的请求数。没有 token 的失败请求不计入，避免把
/// 「没花钱」误报成「价格缺失」。
pub async fn unpriced_request_count(pool: &SqlitePool, since_day: &str) -> Result<i64> {
    let row = sqlx::query(
        r#"SELECT COALESCE(SUM(requests), 0) AS total FROM usage_daily
           WHERE day >= ? AND currency = '' AND (prompt_tokens + completion_tokens) > 0"#,
    )
    .bind(since_day)
    .fetch_one(pool)
    .await?;
    Ok(row.get::<Option<i64>, _>("total").unwrap_or(0))
}

/// 近 N 天按天分币种花费，供趋势表使用。
pub async fn spend_daily(pool: &SqlitePool, since_day: &str) -> Result<Vec<serde_json::Value>> {
    let rows = sqlx::query(
        r#"SELECT day, currency, SUM(cost) AS cost, SUM(requests) AS requests
           FROM usage_daily WHERE day >= ? AND currency <> ''
           GROUP BY day, currency ORDER BY day DESC, currency ASC"#,
    )
    .bind(since_day)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "day": r.get::<String, _>("day"),
                "currency": r.get::<String, _>("currency"),
                "cost": r.get::<Option<f64>, _>("cost").unwrap_or(0.0),
                "requests": r.get::<Option<i64>, _>("requests").unwrap_or(0),
            })
        })
        .collect())
}

/// 近 N 天按供应商 / 模型分币种花费。`dimension` 只接受内部固定的两个值。
pub async fn spend_by_dimension(
    pool: &SqlitePool,
    since_day: &str,
    by_model: bool,
) -> Result<Vec<serde_json::Value>> {
    let dimension = if by_model { "u.model" } else { "u.provider_id" };
    let rows = sqlx::query(&format!(
        r#"SELECT u.provider_id,
                  COALESCE(p.name, u.provider_id) AS provider,
                  {dimension} AS dimension,
                  u.currency AS currency,
                  SUM(u.cost) AS cost,
                  SUM(u.requests) AS requests,
                  SUM(u.prompt_tokens) AS prompt_tokens,
                  SUM(u.completion_tokens) AS completion_tokens
           FROM usage_daily u
           LEFT JOIN providers p ON p.id = u.provider_id
           WHERE u.day >= ? AND u.currency <> ''
           GROUP BY u.provider_id, provider, dimension, u.currency
           ORDER BY cost DESC, requests DESC"#
    ))
    .bind(since_day)
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "provider_id": r.get::<String, _>("provider_id"),
                "provider": r.get::<String, _>("provider"),
                "model": r.get::<Option<String>, _>("dimension"),
                "currency": r.get::<String, _>("currency"),
                "cost": r.get::<Option<f64>, _>("cost").unwrap_or(0.0),
                "requests": r.get::<Option<i64>, _>("requests").unwrap_or(0),
                "prompt_tokens": r.get::<Option<i64>, _>("prompt_tokens").unwrap_or(0),
                "completion_tokens": r.get::<Option<i64>, _>("completion_tokens").unwrap_or(0),
            })
        })
        .collect())
}

#[derive(Debug, Clone, Serialize)]
pub struct SpendBucket {
    pub currency: String,
    pub cost: f64,
    pub requests: i64,
}

pub async fn purge_old_requests(pool: &SqlitePool, retention_days: i64) -> Result<()> {
    purge_old_requests_at(pool, retention_days, Utc::now().timestamp()).await
}

// B: archive only financial facts and delete expired content in one transaction.
async fn purge_old_requests_at(pool: &SqlitePool, retention_days: i64, now: i64) -> Result<()> {
    let cutoff = now - retention_days * 86400;
    crate::budget::archive::purge(pool, cutoff).await
}

/* -------------------------------- Snapshots ------------------------------- */

#[cfg(test)]
#[path = "repo/request_retention_tests.rs"]
mod request_retention_tests;

pub async fn list_snapshots(pool: &SqlitePool) -> Result<Vec<Snapshot>> {
    let rows =
        sqlx::query("SELECT id, name, payload, created_at FROM snapshots ORDER BY created_at DESC")
            .fetch_all(pool)
            .await?;
    Ok(rows
        .iter()
        .map(|r| Snapshot {
            id: r.get("id"),
            name: r.get("name"),
            payload: serde_json::from_str(r.get::<String, _>("payload").as_str())
                .unwrap_or(serde_json::Value::Null),
            created_at: r.get("created_at"),
        })
        .collect())
}

pub async fn create_snapshot(
    pool: &SqlitePool,
    name: &str,
    payload: &serde_json::Value,
) -> Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO snapshots (id, name, payload, created_at) VALUES (?,?,?,?)")
        .bind(&id)
        .bind(name)
        .bind(payload.to_string())
        .bind(Utc::now())
        .execute(pool)
        .await?;
    Ok(id)
}

pub async fn get_snapshot(pool: &SqlitePool, id: &str) -> Result<Option<Snapshot>> {
    let r = sqlx::query("SELECT id, name, payload, created_at FROM snapshots WHERE id = ?")
        .bind(id)
        .fetch_optional(pool)
        .await?;
    Ok(r.map(|r| Snapshot {
        id: r.get("id"),
        name: r.get("name"),
        payload: serde_json::from_str(r.get::<String, _>("payload").as_str())
            .unwrap_or(serde_json::Value::Null),
        created_at: r.get("created_at"),
    }))
}

/* ---------------------- Token calibration / Meta KV ---------------------- */

/// 每个 provider+model 的估算校准记录。比值 = 上游实际 prompt token / 本地估算。
#[derive(Debug, Clone, Serialize)]
pub struct Calibration {
    pub provider_id: String,
    pub model: String,
    pub samples: i64,
    pub ratio: f64,
    pub updated_at: chrono::DateTime<Utc>,
}

/// 单次观测的权重：样本越多越稳定，避免一次异常请求把系数带偏。
const CALIBRATION_MIN_RATIO: f64 = 0.5;
const CALIBRATION_MAX_RATIO: f64 = 3.0;

/// 用一次「实际 / 估算」观测更新 EWMA 校准系数，并返回更新后的记录。
/// 比值超出合理区间时按边界截断；样本数为 0 时直接采用首个观测值。
pub async fn record_token_calibration(
    pool: &SqlitePool,
    provider_id: &str,
    model: &str,
    estimated_prompt_tokens: i64,
    actual_prompt_tokens: i64,
) -> Result<Calibration> {
    // 估算或实际任一侧为 0 都说明这次观测不可用于校准（例如上游未回传用量）。
    let observed = if estimated_prompt_tokens <= 0 || actual_prompt_tokens <= 0 {
        None
    } else {
        Some(
            (actual_prompt_tokens as f64 / estimated_prompt_tokens as f64)
                .clamp(CALIBRATION_MIN_RATIO, CALIBRATION_MAX_RATIO),
        )
    };

    let existing = sqlx::query(
        "SELECT samples, ratio FROM token_calibration WHERE provider_id = ? AND model = ?",
    )
    .bind(provider_id)
    .bind(model)
    .fetch_optional(pool)
    .await?;

    let (samples, ratio) = match (&existing, observed) {
        (Some(row), Some(observed)) => {
            let samples: i64 = row.get("samples");
            let previous: f64 = row.get("ratio");
            let weight = 1.0 / (samples as f64 + 1.0).min(20.0);
            (samples + 1, previous * (1.0 - weight) + observed * weight)
        }
        (Some(row), None) => (row.get("samples"), row.get("ratio")),
        (None, Some(observed)) => (1, observed),
        (None, None) => (0, 1.0),
    };

    let now = Utc::now();
    sqlx::query(
        r#"INSERT INTO token_calibration (provider_id, model, samples, ratio, updated_at)
           VALUES (?,?,?,?,?)
           ON CONFLICT(provider_id, model) DO UPDATE SET
             samples = excluded.samples, ratio = excluded.ratio, updated_at = excluded.updated_at"#,
    )
    .bind(provider_id)
    .bind(model)
    .bind(samples)
    .bind(ratio)
    .bind(now)
    .execute(pool)
    .await?;

    Ok(Calibration {
        provider_id: provider_id.to_owned(),
        model: model.to_owned(),
        samples,
        ratio,
        updated_at: now,
    })
}

pub async fn list_calibrations(pool: &SqlitePool) -> Result<Vec<Calibration>> {
    let rows = sqlx::query(
        "SELECT provider_id, model, samples, ratio, updated_at FROM token_calibration
         ORDER BY samples DESC, provider_id ASC, model ASC",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .iter()
        .map(|row| Calibration {
            provider_id: row.get("provider_id"),
            model: row.get("model"),
            samples: row.get("samples"),
            ratio: row.get("ratio"),
            updated_at: row.get("updated_at"),
        })
        .collect())
}

/// 清空校准样本，回到未校准状态。只影响本机统计口径，不影响任何请求数据。
pub async fn clear_calibrations(pool: &SqlitePool) -> Result<u64> {
    let result = sqlx::query("DELETE FROM token_calibration")
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

pub async fn meta_get(pool: &SqlitePool, key: &str) -> Result<Option<String>> {
    let row = sqlx::query("SELECT value FROM meta WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|row| row.get("value")))
}

pub async fn meta_set(pool: &SqlitePool, key: &str, value: &str) -> Result<()> {
    sqlx::query(
        r#"INSERT INTO meta (key, value, updated_at) VALUES (?,?,?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"#,
    )
    .bind(key)
    .bind(value)
    .bind(Utc::now())
    .execute(pool)
    .await?;
    Ok(())
}

/* ----------------------------- App secrets ----------------------------- */

/// 搜索后端 API Key 的存放位置。集中成一个常量，避免各处硬编码字符串写错。
pub const SECRET_SEARCH_API_KEY: &str = "search.api_key";

/// 读取应用级密钥的**密文**。解密由调用方用 `crypto.rs` 完成 ——
/// 存储层不碰密钥学，出错面越小越好。
pub async fn get_secret(pool: &SqlitePool, name: &str) -> Result<Option<String>> {
    let row = sqlx::query("SELECT value_enc FROM app_secrets WHERE name = ?")
        .bind(name)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|row| row.get("value_enc")))
}

pub async fn set_secret(pool: &SqlitePool, name: &str, value_enc: &str) -> Result<()> {
    let now = Utc::now();
    sqlx::query(
        r#"INSERT INTO app_secrets (name, value_enc, created_at, updated_at) VALUES (?,?,?,?)
           ON CONFLICT(name) DO UPDATE SET value_enc = excluded.value_enc,
                                           updated_at = excluded.updated_at"#,
    )
    .bind(name)
    .bind(value_enc)
    .bind(now)
    .bind(now)
    .execute(pool)
    .await?;
    Ok(())
}

/// 返回是否真的删掉了一行，供调用方区分「本来就没有」与「删掉了」。
pub async fn delete_secret(pool: &SqlitePool, name: &str) -> Result<bool> {
    let result = sqlx::query("DELETE FROM app_secrets WHERE name = ?")
        .bind(name)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// 取**只有已启用模型**的供应商列表，供路由打分使用。
///
/// 为什么不能直接在 SQL 里 `WHERE enabled = 1`：`list_providers` 同时喂给
/// 前端（要看到已禁用的模型才能重新勾上）和路由（只该看已启用的）。两边
/// 需求相反，所以拆成两个入口—— SQL 层过滤会把「已禁用」这个状态对前端
/// 藏起来，用户就没法在界面上把它改回来了。
pub async fn list_routable_providers(pool: &SqlitePool) -> Result<Vec<Provider>> {
    let mut out = Vec::new();
    let now = Utc::now().timestamp_millis();
    for mut p in list_providers(pool).await? {
        let had_models = !p.models.is_empty();
        let target = catalog::target_fingerprint(&p);
        p.models = catalog::filter_routable_models(
            pool,
            &p.id,
            Some(&target),
            std::mem::take(&mut p.models),
            now,
        )
        .await?;
        // A truly empty legacy provider keeps its old default. Filtering every
        // configured model must never revive that provider as a default route.
        if !had_models || !p.models.is_empty() {
            out.push(p);
        }
    }
    Ok(out)
}

/// Enabled models plus current automatic-management facts for exact selection.
pub async fn list_routable_models_of(
    pool: &SqlitePool,
    provider_id: &str,
) -> Result<Vec<ModelRef>> {
    Ok(catalog::filter_routable_models(
        pool,
        provider_id,
        None,
        list_models_of(pool, provider_id).await?,
        Utc::now().timestamp_millis(),
    )
    .await?)
}

/* ------------------- 任务卡二 A5：账号型上游运行时 ------------------- */

/// 读全部运行时，按 id 字典序。
///
/// 坏 JSON 的 `options_json` 降级成 `None` 而**不报错** ——
/// 与 `read_local_meta` / `read_capabilities` 同一取向：
/// 一个运行时的附加配置坏了不该让整张列表读不出来，
/// 那样用户看到的是「所有账号型上游都没了」，而根因在一个字段上。
pub async fn list_agent_runtimes(pool: &SqlitePool) -> Result<Vec<AgentRuntime>> {
    let rows = sqlx::query(
        "SELECT id, kind, label, options_json, enabled, created_at, updated_at \
         FROM agent_runtimes ORDER BY id",
    )
    .fetch_all(pool)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(read_agent_runtime(&row)?);
    }
    Ok(out)
}

/// 执行前严格读取运行时；坏 options 不得回落默认 CLI。列表保留可读降级。
pub async fn get_agent_runtime(pool: &SqlitePool, id: &str) -> Result<Option<AgentRuntime>> {
    let row = sqlx::query(
        "SELECT id, kind, label, options_json, enabled, created_at, updated_at \
         FROM agent_runtimes WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?;
    row.as_ref().map(read_agent_runtime_strict).transpose()
}

fn read_agent_runtime_strict(row: &sqlx::sqlite::SqliteRow) -> Result<AgentRuntime> {
    let options = match row.get::<Option<String>, _>("options_json") {
        Some(raw) => {
            let parsed: serde_json::Value = serde_json::from_str(&raw).map_err(|_| {
                crate::error::GatewayError::Other(anyhow::anyhow!(
                    "账号运行时 options_json 无效，请重新保存运行时配置"
                ))
            })?;
            if !parsed.is_object() {
                return Err(crate::error::GatewayError::Other(anyhow::anyhow!(
                    "账号运行时 options_json 必须是对象"
                )));
            }
            Some(parsed)
        }
        None => None,
    };
    let mut runtime = read_agent_runtime(row)?;
    runtime.options = options;
    runtime
        .validate()
        .map_err(|error| crate::error::GatewayError::Other(anyhow::anyhow!(error)))?;
    Ok(runtime)
}

/// 从一行解出运行时。
///
/// 时间戳解析失败**回落到 `Utc::now()` 而不是报错**：与坏 options 同理 ——
/// 「这行是什么时候建的」不是关键信息，为一个时间戳让整张列表读不出来不值。
/// 但 `id` / `kind` / `label` 是**关键列**，它们坏了必须报错，
/// 否则会得到一个 id 为空串的运行时，而它会被 `provider.runtime_id`
/// 以各种意想不到的方式匹配上。
fn read_agent_runtime(row: &sqlx::sqlite::SqliteRow) -> Result<AgentRuntime> {
    let options = row
        .get::<Option<String>, _>("options_json")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok());
    let parse_time = |value: String| {
        chrono::DateTime::parse_from_rfc3339(&value)
            .map(|t| t.with_timezone(&Utc))
            .unwrap_or_else(|_| Utc::now())
    };
    Ok(AgentRuntime {
        id: row.get("id"),
        kind: row.get("kind"),
        label: row.get("label"),
        options,
        enabled: row.get::<i64, _>("enabled") == 1,
        created_at: parse_time(row.get("created_at")),
        updated_at: parse_time(row.get("updated_at")),
    })
}

/// 写入（存在则更新）。**先 `validate`** —— 把能拦的错拦在写库之前。
///
/// `created_at` 在更新时**保持原值**：它是「这行什么时候建的」，
/// 覆盖它会让界面上的「创建于」每次保存都变成今天。
pub async fn upsert_agent_runtime(pool: &SqlitePool, runtime: &AgentRuntime) -> Result<()> {
    runtime
        .validate()
        .map_err(|e| crate::error::GatewayError::Other(anyhow::anyhow!(e)))?;
    let options = runtime
        .options
        .as_ref()
        .and_then(|v| serde_json::to_string(v).ok());
    let now = Utc::now();
    // Cache publication is asynchronous. Protect the actual persisted kind
    // under SQLite's writer reservation, including the commit-to-reload gap.
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing=sqlx::query("SELECT id,kind,label,options_json,enabled,created_at,updated_at FROM agent_runtimes WHERE id=?")
        .bind(&runtime.id).fetch_optional(&mut *tx).await?;
    if existing
        .as_ref()
        .is_some_and(|row| row.get::<String, _>("kind") == "trae-model")
    {
        return Err(crate::error::GatewayError::Protocol(
            "native_runtime_identity_edit_denied".into(),
        ));
    }
    let created = existing
        .as_ref()
        .map(read_agent_runtime_strict)
        .transpose()?
        .map(|r| r.created_at)
        .unwrap_or(runtime.created_at);
    sqlx::query(
        r#"INSERT OR REPLACE INTO agent_runtimes
             (id, kind, label, options_json, enabled, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?)"#,
    )
    .bind(&runtime.id)
    .bind(&runtime.kind)
    .bind(&runtime.label)
    .bind(options)
    .bind(runtime.enabled as i64)
    .bind(created.to_rfc3339())
    .bind(now.to_rfc3339())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Delete only an unreferenced runtime. The final reference check and delete
/// share one writer transaction; a command's friendly precheck is only a hint.
pub async fn delete_agent_runtime(pool: &SqlitePool, id: &str) -> Result<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let referenced: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM providers WHERE runtime_id=?)")
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
    if referenced {
        return Err(crate::error::GatewayError::Protocol(
            "运行时仍被供应商引用，请刷新后重试".into(),
        ));
    }
    let result = sqlx::query("DELETE FROM agent_runtimes WHERE id=?")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(result.rows_affected() > 0)
}

/// 有哪些 Provider 引用这个运行时。供删除前的检查用。
pub async fn providers_using_runtime(pool: &SqlitePool, runtime_id: &str) -> Result<Vec<String>> {
    let rows = sqlx::query("SELECT id FROM providers WHERE runtime_id = ? ORDER BY id")
        .bind(runtime_id)
        .fetch_all(pool)
        .await?;
    Ok(rows.iter().map(|r| r.get::<String, _>("id")).collect())
}

/// Bind an existing enabled runtime row without changing any other provider/model settings.
pub async fn set_provider_runtime(
    pool: &SqlitePool,
    provider_id: &str,
    runtime_id: Option<&str>,
) -> Result<bool> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let native: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM providers p JOIN agent_runtimes r ON r.id=p.runtime_id WHERE p.id=? AND r.kind='trae-model') OR EXISTS(SELECT 1 FROM agent_runtimes WHERE id=? AND kind='trae-model')")
        .bind(provider_id).bind(runtime_id).fetch_one(&mut *tx).await?;
    if native {
        let existing: Option<Option<String>> =
            sqlx::query_scalar("SELECT runtime_id FROM providers WHERE id=?")
                .bind(provider_id)
                .fetch_optional(&mut *tx)
                .await?;
        if existing.as_ref().map(|v| v.as_deref()) == Some(runtime_id) {
            tx.commit().await?;
            return Ok(true);
        }
        return Err(crate::error::GatewayError::Protocol(
            "native_binding_requires_explicit_registration".into(),
        ));
    }
    let result = sqlx::query(
        "UPDATE providers SET runtime_id=?,updated_at=? WHERE id=? AND (? IS NULL OR EXISTS (SELECT 1 FROM agent_runtimes WHERE id=? AND enabled=1))",
    )
    .bind(runtime_id)
    .bind(Utc::now())
    .bind(provider_id)
    .bind(runtime_id)
    .bind(runtime_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(result.rows_affected() > 0)
}

/* ---------------------------- Campaign benefits ---------------------------- */

pub async fn insert_benefit_run(
    pool: &SqlitePool,
    run: &crate::benefits::BenefitRunRecord,
) -> Result<i64> {
    let mut conn = pool.acquire().await?;
    insert_benefit_run_on(&mut conn, run).await
}

pub(crate) async fn insert_benefit_run_on(
    conn: &mut sqlx::SqliteConnection,
    run: &crate::benefits::BenefitRunRecord,
) -> Result<i64> {
    let result = sqlx::query(
        "INSERT INTO benefit_runs (account_id,platform,window_key,campaign_key,verdict,amount,message,manual,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .bind(&run.account_id)
    .bind(&run.platform)
    .bind(&run.window_key)
    .bind(&run.campaign_key)
    .bind(run.verdict.as_str())
    .bind(run.amount)
    .bind(&run.message)
    .bind(run.manual)
    .bind(&run.created_at)
    .execute(conn)
    .await?;
    Ok(result.last_insert_rowid())
}

pub async fn benefit_window_settled(
    pool: &SqlitePool,
    account_id: &str,
    window_key: &str,
) -> Result<bool> {
    let count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM benefit_runs WHERE account_id=? AND window_key=? AND verdict IN ('granted','replayed')",
    )
    .bind(account_id)
    .bind(window_key)
    .fetch_one(pool)
    .await?;
    Ok(count > 0)
}

pub async fn list_benefit_runs(
    pool: &SqlitePool,
    account_id: Option<&str>,
    limit: u32,
) -> Result<Vec<crate::benefits::BenefitRunRecord>> {
    use crate::benefits::{BenefitRunRecord, BenefitVerdict};
    let rows = sqlx::query(
        "SELECT id,account_id,platform,window_key,campaign_key,verdict,amount,message,manual,created_at FROM benefit_runs WHERE (? IS NULL OR account_id=?) ORDER BY id DESC LIMIT ?",
    )
    .bind(account_id)
    .bind(account_id)
    .bind(limit.min(200))
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| BenefitRunRecord {
            id: row.get("id"),
            account_id: row.get("account_id"),
            platform: row.get("platform"),
            window_key: row.get("window_key"),
            campaign_key: row.get("campaign_key"),
            verdict: BenefitVerdict::parse(row.get::<String, _>("verdict").as_str())
                .unwrap_or(BenefitVerdict::Error),
            amount: row.get("amount"),
            message: row
                .get::<Option<String>, _>("message")
                .unwrap_or_else(|| "执行记录未提供详情".into()),
            manual: row.get::<i64, _>("manual") != 0,
            created_at: row.get("created_at"),
        })
        .collect())
}
