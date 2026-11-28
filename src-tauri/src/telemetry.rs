//! 网关 HTTP 尝试的 OTLP/gRPC 元数据导出。
//!
//! `telemetry.otlp.endpoint` 为空时，[`init`] 返回 `None`，不创建 exporter、
//! 后台处理器或 OTLP 连接。启用后由网关持有处理器，仅发布已有终态观测。
//! `scripts/otlp-wire-test.cjs` 使用自有 collector 计数连接和 span。
//!
//! 导出仅包含模型、用量、状态码、主机、provider、attempt 和 trace 等有限元数据。
//! 请求与响应正文、凭据、完整 URL 和任意错误文本不进入 span；
//! `audit.store_refined_prompt` 不会打开 OTLP 正文导出。
//! HTTP/SQL 的 trace 处理独立于此开关，错误响应是否带头仍由既有入口决定。

use std::{sync::OnceLock, time::Duration};

use opentelemetry::{
    trace::{SpanContext, SpanId, SpanKind, Status, TraceFlags, TraceId},
    InstrumentationScope, KeyValue,
};
use opentelemetry_otlp::WithExportConfig;
use opentelemetry_sdk::trace::{BatchSpanProcessor, SpanData, SpanProcessor};
use opentelemetry_sdk::Resource;
use sha2::{Digest, Sha256};

use crate::proxy::{control_modes::WireDialect, timing::TimingTerminal};
use crate::router::failover::AttemptRecord;
use crate::trace::{gen_ai, SpanRecord, TelemetryConfig};

/// 已经初始化过的 exporter 的地址。`None` 表示从未初始化。
///
/// 存下来是为了让「关闭时没有初始化」这条**可断言** ——
/// 没有这个可观测点，测试只能间接推断（比如等一个网络超时），
/// 那种判据既慢又不可靠。
static INITIALIZED_ENDPOINT: OnceLock<String> = OnceLock::new();

/// 本进程是否初始化过 exporter，以及指向哪里。
pub fn initialized_endpoint() -> Option<&'static str> {
    INITIALIZED_ENDPOINT.get().map(|s| s.as_str())
}

/// exporter 的存活守卫。
///
/// 网关持有同一个处理器，在最终退出时先等待监听器与审计排空，再尽力关闭。
pub struct TelemetryGuard {
    processor: BatchSpanProcessor,
    endpoint: String,
    service_name: String,
}

impl TelemetryGuard {
    pub(crate) fn matches_config(&self, cfg: &TelemetryConfig) -> bool {
        self.endpoint == cfg.otlp.endpoint.trim() && self.service_name == service_name(cfg)
    }

    pub(crate) fn shutdown(&self) {
        if self
            .processor
            .shutdown_with_timeout(Duration::from_secs(3))
            .is_err()
        {
            tracing::warn!("OTLP exporter did not finish draining");
        }
    }

    pub(crate) fn publish(&self, trace_id: &str, records: &[AttemptRecord]) {
        for (ordinal, attempt) in records.iter().enumerate() {
            if let Some(span) = finished_http_span(trace_id, ordinal, attempt) {
                self.processor.on_end(span);
            }
        }
    }
}

fn service_name(cfg: &TelemetryConfig) -> &str {
    let name = cfg.otlp.service_name.trim();
    if name.is_empty() {
        "llm-gateway"
    } else {
        name
    }
}

/// 按配置初始化 OTLP exporter。
///
/// **`endpoint` 为空时立即返回 `None`**，不构造任何 OTLP 类型、
/// 不起线程、不发包。这是默认路径。
pub fn init(cfg: &TelemetryConfig) -> Option<TelemetryGuard> {
    // 判据只有这一处（`TelemetryConfig::should_export`）。
    // 散着写 `if endpoint.is_empty()` 迟早漏一处，
    // 而漏掉的后果是「用户以为关了，其实在往某个地址发包」。
    if !cfg.should_export() {
        return None;
    }
    if tokio::runtime::Handle::try_current().is_err() {
        tracing::warn!("OTLP exporter requires the gateway runtime");
        return None;
    }

    let endpoint = cfg.otlp.endpoint.trim().to_string();

    // The configured URI is for OTLP/gRPC, including plaintext HTTP/2.
    let exporter = opentelemetry_otlp::SpanExporter::builder()
        .with_tonic()
        .with_endpoint(&endpoint)
        .with_timeout(Duration::from_secs(2))
        .build();

    let exporter = match exporter {
        Ok(e) => e,
        Err(_) => {
            // **不静默降级**：配置了地址却建不起来 exporter 是配置错误，
            // 要让人看见。但仍然不阻断启动 —— 遥测不该成为硬依赖。
            tracing::warn!("OTLP exporter 初始化失败，本次不导出");
            return None;
        }
    };

    let service_name = service_name(cfg).to_owned();
    let mut processor = BatchSpanProcessor::builder(exporter).build();
    processor.set_resource(
        &Resource::builder_empty()
            .with_service_name(service_name.clone())
            .build(),
    );

    // 记录可观测点（供「关闭时没初始化」的对照断言用）
    let _ = INITIALIZED_ENDPOINT.set(endpoint.clone());
    tracing::info!("OTLP 导出已启用");

    Some(TelemetryGuard {
        processor,
        endpoint,
        service_name,
    })
}

fn wire_trace_id(value: &str) -> TraceId {
    if value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        if let Ok(id) = TraceId::from_hex(value) {
            if id != TraceId::INVALID {
                return id;
            }
        }
    }
    // Legacy X-Trace-Id remains unchanged in HTTP and SQL.
    let hash = Sha256::digest(value.as_bytes());
    let mut id = [0; 16];
    id.copy_from_slice(&hash[..16]);
    if id == [0; 16] {
        id[15] = 1;
    }
    TraceId::from_bytes(id)
}

fn finished_http_span(trace_id: &str, ordinal: usize, attempt: &AttemptRecord) -> Option<SpanData> {
    let timing = attempt.timing.as_ref()?;
    let settled = timing.snapshot()?;
    let duration = Duration::from_millis(settled.finished_ms?);
    let observed = timing.export_metadata()?;
    let system = match timing.wire_modes()?.dialect {
        WireDialect::OpenAI | WireDialect::Responses => "openai",
        WireDialect::Anthropic => "anthropic",
        WireDialect::Gemini => "gemini",
        WireDialect::Ollama => "ollama",
    };
    let error = match settled.terminal? {
        TimingTerminal::Completed => None,
        TimingTerminal::Cancelled => Some("cancelled"),
        TimingTerminal::Incomplete => Some("incomplete"),
        TimingTerminal::Failed => Some(match observed.status {
            Some(401 | 403) => "auth_failed",
            Some(408) => "timeout",
            Some(429) => "rate_limited",
            Some(500..=599) => "upstream_5xx",
            Some(400..=499) => "upstream_error",
            _ => "upstream_failure",
        }),
    };
    let (input_tokens, output_tokens) = match (error, observed.usage) {
        (None, Some((input, output))) => (Some(input), Some(output)),
        _ => (None, None),
    };
    let record = SpanRecord {
        trace_id: trace_id.to_owned(),
        attempt: u32::try_from(ordinal).ok()?,
        system: system.into(),
        request_model: attempt.model.clone(),
        response_model: (error.is_none() && observed.response_model_matches)
            .then(|| attempt.model.clone()),
        input_tokens,
        output_tokens,
        server_address: observed.host,
        error_type: error.map(str::to_owned),
        latency_ms: settled.finished_ms,
        status: observed.status.map(i64::from),
    };
    let mut attributes = attempt_attributes(&record);
    attributes.push(KeyValue::new("llmgw.attempt", i64::from(record.attempt)));
    attributes.push(KeyValue::new(
        "llmgw.provider.id",
        attempt.provider_id.clone(),
    ));
    if let Some(status) = record.status {
        attributes.push(KeyValue::new("http.response.status_code", status));
    }
    let mut span_id = [0; 8];
    span_id.copy_from_slice(&uuid::Uuid::new_v4().as_bytes()[8..]);
    Some(SpanData {
        span_context: SpanContext::new(
            wire_trace_id(&record.trace_id),
            SpanId::from_bytes(span_id),
            TraceFlags::SAMPLED,
            false,
            Default::default(),
        ),
        parent_span_id: SpanId::INVALID,
        parent_span_is_remote: false,
        span_kind: SpanKind::Client,
        name: span_name().into(),
        start_time: observed.started_at,
        end_time: observed.started_at + duration,
        attributes,
        dropped_attributes_count: 0,
        events: Default::default(),
        links: Default::default(),
        status: error.map_or(Status::Ok, Status::error),
        instrumentation_scope: InstrumentationScope::builder("llm-gateway").build(),
    })
}

/// 把一条上游尝试的元数据转成 OTel 属性。
///
/// 这是**唯一**把网关内部结构映射到 GenAI 语义约定的地方 ——
/// 映射散成多份时，某一份漏了 `gen_ai.` 前缀，collector 那边就是
/// 「这个字段一直缺失」，而不是报错。
pub fn attempt_attributes(record: &SpanRecord) -> Vec<KeyValue> {
    record
        .attributes()
        .into_iter()
        .map(|(key, value)| match key {
            gen_ai::USAGE_INPUT_TOKENS => KeyValue::new(
                key,
                i64::from(record.input_tokens.expect("only present when observed")),
            ),
            gen_ai::USAGE_OUTPUT_TOKENS => KeyValue::new(
                key,
                i64::from(record.output_tokens.expect("only present when observed")),
            ),
            _ => KeyValue::new(key, value),
        })
        .collect()
}

/// 一次尝试的 span 名。
///
/// 用 `gen_ai.operation.name` 的值（`chat`）而不是自造一个名字：
/// OTel 的 GenAI 仪表盘按操作名聚合，自造名字会让本网关的 span
/// 在那些面板里归到「其他」。
pub fn span_name() -> &'static str {
    crate::trace::OPERATION_CHAT
}

/// 属性名清单，供测试逐个比对官方注册表。
pub fn attribute_names() -> [&'static str; 8] {
    [
        gen_ai::SYSTEM,
        gen_ai::OPERATION_NAME,
        gen_ai::REQUEST_MODEL,
        gen_ai::RESPONSE_MODEL,
        gen_ai::USAGE_INPUT_TOKENS,
        gen_ai::USAGE_OUTPUT_TOKENS,
        gen_ai::SERVER_ADDRESS,
        gen_ai::ERROR_TYPE,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trace::OtlpConfig;

    fn cfg_with(endpoint: &str) -> TelemetryConfig {
        TelemetryConfig {
            otlp: OtlpConfig {
                endpoint: endpoint.into(),
                service_name: "llm-gateway".into(),
            },
        }
    }

    #[test]
    fn 默认配置下_init_返回_none() {
        // 默认路径：一个 OTLP 类型都不实例化
        let guard = init(&TelemetryConfig::default());
        assert!(guard.is_none(), "空 endpoint 时不该初始化 exporter");
    }

    #[test]
    fn 空白_endpoint_也返回_none() {
        let guard = init(&cfg_with("   "));
        assert!(guard.is_none(), "空白字符串等于没填");
    }

    #[test]
    fn 属性名与注册表一致且无多余项() {
        // 逐个比对 `src/trace.rs` 里登记的名字；写错一个就红
        let names = attribute_names();
        assert!(names.contains(&"gen_ai.system"));
        assert!(names.contains(&"gen_ai.operation.name"));
        assert!(names.contains(&"gen_ai.request.model"));
        assert!(names.contains(&"gen_ai.response.model"));
        assert!(names.contains(&"gen_ai.usage.input_tokens"));
        assert!(names.contains(&"gen_ai.usage.output_tokens"));
        assert!(names.contains(&"server.address"));
        assert!(names.contains(&"error.type"));
        assert_eq!(names.len(), 8);
        // 全部带正确前缀或属于已登记的非 gen_ai 项
        for name in names {
            assert!(
                name.starts_with("gen_ai.") || name == "server.address" || name == "error.type",
                "属性名不在 GenAI 注册表里：{name}"
            );
        }
    }

    #[test]
    fn span_名用官方操作名而不是自造() {
        assert_eq!(span_name(), "chat");
    }

    #[test]
    fn 属性键值对与结构体映射一致() {
        let rec = SpanRecord {
            trace_id: "t".into(),
            attempt: 0,
            system: "anthropic".into(),
            request_model: "claude-3-5-sonnet".into(),
            response_model: None,
            input_tokens: Some(1200),
            output_tokens: Some(340),
            server_address: Some("api.anthropic.com".into()),
            error_type: None,
            latency_ms: Some(880),
            status: Some(200),
        };
        let attrs = attempt_attributes(&rec);
        let keys: Vec<String> = attrs.iter().map(|kv| kv.key.as_str().to_string()).collect();
        assert!(keys.contains(&"gen_ai.system".to_string()));
        assert!(keys.contains(&"gen_ai.usage.input_tokens".to_string()));
        // 缺的字段不该出现
        assert!(!keys.contains(&"gen_ai.response.model".to_string()));
        assert!(!keys.contains(&"error.type".to_string()));
        // 值也要对
        let get = |k: &str| {
            attrs
                .iter()
                .find(|kv| kv.key.as_str() == k)
                .map(|kv| kv.value.to_string())
        };
        assert_eq!(get("gen_ai.system").as_deref(), Some("anthropic"));
        assert_eq!(get("gen_ai.usage.input_tokens").as_deref(), Some("1200"));
    }
}
