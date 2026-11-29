//! 降级执行链。
//!
//! 与「重试同一个上游」不同，本链路每次换的是 **provider + model** 组合，
//! 因此能真正跨厂商容错：DeepSeek 限流 → GLM 顶上 → Kimi 兜底。
//!
//! 关键细节：
//!  1) 只在**请求体未发出前**或**上游未产出任何字节**时才安全重试。
//!     流式响应已经吐了一半再换家，客户端会收到两截拼起来的回答 —— 必须避免。
//!  2) 429 与 401 要区别对待：429 进冷却（会自愈），401 标记 Invalid（要人来处理）。
//!  3) 每次降级都记进 X-Fallback-Attempts 响应头，排查时一眼看到底换了几家。

use std::collections::HashSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;

use crate::config::AuthFailureMode;
use crate::domain::{Provider, ProviderHealth};
use crate::error::{GatewayError, Result};
use crate::router::score::Candidate;

/// 一次降级尝试的结果
pub struct AttemptOutcome<T> {
    pub value: T,
    pub provider_id: String,
    pub model: String,
    pub attempts: usize,
    pub latency_ms: u64,
}

/// 逐跳降级明细。只记录排查所需的最小信息：谁被尝试、结果、耗时与归类原因。
/// 上游响应体不进入该结构，避免把可能回显请求内容的数据写进审计。
#[derive(Debug, Clone, Serialize)]
pub struct AttemptRecord {
    pub provider_id: String,
    pub provider: String,
    pub model: String,
    /// 上游 HTTP 状态码；网络层失败时为 `None`。
    pub status: Option<u16>,
    /// 有界的可读失败诊断，可包含错误详情；成功时为 `None`。
    pub reason: Option<String>,
    pub latency_ms: u64,
    pub ok: bool,
    /// 该次失败是否允许继续降级；成功时为 `false`。
    pub retryable: bool,
    /// 任务卡二 A5/A6：这一跳走的是账号型上游时，它的运行时种类
    /// （`codex` / `qoder`…）。`None` = 普通 API 上游。
    ///
    /// 【为什么放在这里而不是给 `requests` 表加列】
    /// 卡片 A6 判据 1 要求审计能看出「这次走的是账号型上游」，
    /// 而逐跳明细经 `attempts_json` 列**已经**进审计了。
    /// 加一列要改 11 处 `RequestLog` 字面量（我连试两次都失败了，
    /// 失败轨迹见 `docs/D批接续-交接单.md`）；
    /// 而这里只需改 `AttemptRecord` 自己的构造点，**编译器会列全**。
    ///
    /// 更重要的是**粒度更对**：一次请求可能先撞账号型、再降级到 API 型，
    /// 「这次是什么上游」在请求级别本来就说不清 —— 逐跳才说得清。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_kind: Option<String>,
    /// 任务卡二 A6 判据 1：账号型上游**实际**走的传输（`L1` / `L3`）。
    ///
    /// 由适配器一路带上来（`AgentReply.transport` → `ChatResponse.transport`
    /// → 这里），**不是审计侧按配置推断的** —— 卡片要的是「实际走了哪条」，
    /// 而只有适配器自己知道（可能 L1 起不来、回落到了 L3）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    /// Actual HTTP observation, absent for legacy/unobserved or ambiguous attempts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<crate::proxy::timing::SharedTiming>,
    /// Fixed control tags from this same unambiguous actual HTTP invocation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wire_modes: Option<crate::proxy::control_modes::WireModeSnapshot>,
    /// Same actual Ollama HTTP invocation; no generation inference from latency.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<crate::proxy::generation::SharedGeneration>,
    /// Same immutable final HTTP input projection, never a model revision.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation_context: Option<crate::proxy::observation_context::Snapshot>,
    /// Memory-only captured identity; only the original audit projects scoped digests.
    #[serde(skip)]
    pub(crate) subject: Option<crate::proxy::subject_receipt::CapturedSubject>,
}

const MAX_ATTEMPT_ERROR_CHARS: usize = 300;

impl AttemptRecord {
    fn with_observations(
        mut self,
        timing: Option<crate::proxy::timing::SharedTiming>,
        subject: Option<crate::proxy::subject_receipt::CapturedSubject>,
    ) -> Self {
        self.subject = subject;
        self.wire_modes = timing.as_ref().and_then(|t| t.wire_modes());
        self.generation = timing.as_ref().and_then(|t| t.generation());
        self.observation_context = timing.as_ref().and_then(|t| t.observation_context());
        self.timing = timing;
        self
    }
    pub fn failure(
        provider: &Provider,
        model: &str,
        error: &GatewayError,
        latency_ms: u64,
    ) -> Self {
        Self {
            provider_id: provider.id.clone(),
            provider: provider.name.clone(),
            model: model.to_owned(),
            status: error.upstream_status(),
            reason: Some(truncate_reason(&error.to_string(), classify(error))),
            latency_ms,
            ok: false,
            retryable: error.retryable(),
            // 失败的一跳拿不到 transport —— 适配器没走完就报错了。
            // `None` 是**如实的空**，不是「不知道」：这一跳确实没有任何传输发生过。
            transport: None,
            timing: None,
            wire_modes: None,
            generation: None,
            observation_context: None,
            subject: None,
            // 账号型上游的一跳：记下它的运行时种类。
            // 从 `provider.runtime_id` 取 —— 那正是分派点用来选路的同一个值，
            // 不另存一份状态（两份状态迟早不一致）。
            runtime_kind: provider.runtime_id.clone(),
        }
    }

    /// ## 为什么 transport 不在这里传
    ///
    /// 失败转移链对**响应类型是泛型**的（`run_with_auth_policy<T>`），
    /// 所以链内部读不到 `ChatResponse.transport`。硬加 trait 约束会把
    /// 泛型复杂度传染给每个调用方。
    ///
    /// 做法改为：链返回后由**调用方回填**最后一条记录
    /// （见 `server.rs` 的非流式成功分支）。那里的响应是有具体类型的。
    pub fn success(provider: &Provider, model: &str, latency_ms: u64) -> Self {
        Self {
            provider_id: provider.id.clone(),
            provider: provider.name.clone(),
            model: model.to_owned(),
            status: None,
            reason: None,
            latency_ms,
            ok: true,
            retryable: false,
            runtime_kind: provider.runtime_id.clone(),
            // 由调用方在链返回后回填（见 `success` 的注释）。
            transport: None,
            timing: None,
            wire_modes: None,
            generation: None,
            observation_context: None,
            subject: None,
        }
    }

    /// 复测**成功**的记录。必须有标记：否则审计里只剩「一次失败 + 一次成功」，
    /// 看不出这次成功是复测得来的——而这正是「不凭一次失败就判死」的全部证据。
    pub fn confirm_success(provider: &Provider, model: &str, latency_ms: u64) -> Self {
        // 复测路径的 transport 留在 `None`：**这是已知缺口**，不是「没有传输」。
        // 复测同样走适配器，只是它的响应在鉴权重试逻辑里没有传到这里 ——
        // 要补它需要把响应一路带到这个函数，独立一笔。
        let mut record = Self::success(provider, model, latency_ms);
        record.reason = Some("确认复测：本次成功，此前那次鉴权失败判定为暂态".into());
        record
    }

    /// 复测记录。`reason` 带 `确认复测：` 前缀——排查时必须一眼看出
    /// 「这次失败是判定前的复测」，否则会误以为是两次独立的业务失败。
    pub fn confirm_failure(
        provider: &Provider,
        model: &str,
        error: &GatewayError,
        latency_ms: u64,
    ) -> Self {
        let mut record = Self::failure(provider, model, error, latency_ms);
        record.reason = Some(format!(
            "确认复测：{}",
            record.reason.unwrap_or_else(|| "unknown".into())
        ));
        record
    }
}

/// 记录原因时保留归类前缀，便于 UI 同时展示「哪一类」与「具体是什么」。
fn truncate_reason(message: &str, kind: &str) -> String {
    let text = message.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return kind.to_string();
    }
    if text.chars().count() <= MAX_ATTEMPT_ERROR_CHARS {
        return text;
    }
    let head: String = text.chars().take(MAX_ATTEMPT_ERROR_CHARS).collect();
    format!("{head}…")
}

/// Authentication boundaries belong to the whole request, including later cascade steps.
#[derive(Default)]
pub struct AuthIsolation {
    no_keyless_fallback: bool,
    refused: HashSet<String>,
}

/// 执行上下文：每个候选尝试一次，返回 Err 则换下一个
pub struct FailoverChain<'a> {
    candidates: &'a [Candidate],
    max_attempts: usize,
    /// 是否已经吐出过字节（流式）。一旦为 true，后续失败不再换家。
    stream_started: &'a AtomicFlag,
    /// 上游鉴权失败的处理策略。默认 `Strict`，即本文件引入该字段之前的行为。
    auth_mode: AuthFailureMode,
    /// 判定「真实不可用」之前的独立复测次数。
    auth_confirm_retries: u32,
    admission: Option<Arc<crate::router::Router>>,
    auth_isolation: Option<Arc<parking_lot::Mutex<AuthIsolation>>>,
    cancellation_records: Option<Arc<parking_lot::Mutex<Vec<AttemptRecord>>>>,
}

/// 轻量标志位：流式写出前向代理层汇报
pub struct AtomicFlag(AtomicUsize);

impl AtomicFlag {
    pub fn new() -> Self {
        Self(AtomicUsize::new(0))
    }
    pub fn set(&self) {
        self.0.store(1, Ordering::SeqCst);
    }
    pub fn get(&self) -> bool {
        self.0.load(Ordering::SeqCst) == 1
    }
}

impl Default for AtomicFlag {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a> FailoverChain<'a> {
    pub fn new(
        candidates: &'a [Candidate],
        max_attempts: usize,
        stream_started: &'a AtomicFlag,
    ) -> Self {
        Self {
            candidates,
            max_attempts,
            stream_started,
            auth_mode: AuthFailureMode::Strict,
            auth_confirm_retries: 0,
            admission: None,
            auth_isolation: None,
            cancellation_records: None,
        }
    }

    /// 套用鉴权失败策略。**不改这里的调用方保持旧行为**，因为默认档位是 `Strict`。
    pub fn with_auth_policy(mut self, mode: AuthFailureMode, confirm_retries: u32) -> Self {
        self.auth_mode = mode;
        self.auth_confirm_retries = confirm_retries.min(3);
        self
    }

    pub fn with_admission(mut self, router: Arc<crate::router::Router>) -> Self {
        self.admission = Some(router);
        self
    }

    /// Share only between chains handling the same request; separate requests stay independent.
    pub fn with_auth_isolation(
        mut self,
        isolation: Arc<parking_lot::Mutex<AuthIsolation>>,
    ) -> Self {
        self.auth_isolation = Some(isolation);
        self
    }

    /// Audit-only copy of invocations; it never participates in retry policy.
    pub(crate) fn with_cancellation_records(
        mut self,
        records: Arc<parking_lot::Mutex<Vec<AttemptRecord>>>,
    ) -> Self {
        self.cancellation_records = Some(records);
        self
    }
    fn record_attempt(&self, records: &mut Vec<AttemptRecord>, record: AttemptRecord) {
        if let Some(journal) = &self.cancellation_records {
            journal.lock().push(record.clone());
        }
        records.push(record);
    }
    async fn observed_send<T, F, Fut>(
        &self,
        candidate: &Candidate,
        started: Instant,
        confirm: bool,
        make: F,
    ) -> (
        Result<T>,
        Option<crate::proxy::timing::SharedTiming>,
        Option<crate::proxy::subject_receipt::CapturedSubject>,
    )
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        // Keep exact alias configuration separate from the full provider catalog:
        // cost admission must still see duplicate physical mappings and fail closed.
        let make = || {
            crate::proxy::dispatch_target::scope(
                candidate.provider.id.clone(),
                candidate.model.clone(),
                make,
            )
        };
        let subject = crate::proxy::subject_receipt::Observation::new(
            candidate.provider.id.clone(),
            candidate.model.upstream.clone(),
        );
        let cancelled_subject = subject.clone();
        let (result, timing) = subject
            .scope(async {
                match &self.cancellation_records {
                    None => crate::proxy::timing::observation::observe_attempt(make).await,
                    Some(journal) => {
                        let journal = journal.clone();
                        let mut record = AttemptRecord::success(
                            &candidate.provider,
                            &candidate.model.upstream,
                            0,
                        );
                        crate::proxy::timing::observation::observe_attempt_with_cancel(
                            make,
                            move |timing| {
                                record.ok = false;
                                record.reason = Some(
                                    if confirm {
                                        "确认复测：client_cancelled"
                                    } else {
                                        "client_cancelled"
                                    }
                                    .into(),
                                );
                                record.latency_ms =
                                    started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                                record =
                                    record.with_observations(timing, cancelled_subject.captured());
                                journal.lock().push(record);
                            },
                        )
                        .await
                    }
                }
            })
            .await;
        (result, timing, subject.captured())
    }

    fn admitted(&self, candidate: &Candidate) -> bool {
        self.admission
            .as_ref()
            .map_or(true, |r| r.try_reserve(candidate))
    }

    /// 逐个候选尝试。`f` 拿到 (provider, model)，返回业务结果。
    ///
    /// `on_failure` 用于让上层记录健康度/冷却，保持本结构不依赖 HealthRegistry。
    /// `records` 由调用方提供，函数把每次尝试追加进去供审计，成功与失败都记录。
    pub async fn run<T, F, Fut, E>(
        &self,
        records: &mut Vec<AttemptRecord>,
        f: F,
        on_failure: E,
    ) -> Result<AttemptOutcome<T>>
    where
        F: FnMut(Provider, String) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
        E: FnMut(&Provider, &str, &GatewayError),
    {
        // 默认策略是 `Strict`，因此这里等价于改动前的行为；既有调用方无需改动。
        self.run_with_auth_policy(records, f, on_failure, |_provider, _error| {})
            .await
    }

    /// 同 [`Self::run`]，但额外拿到「鉴权失败已复测确认」这个时机，
    /// 让上层按策略把该供应商自动停用。
    pub async fn run_with_auth_policy<T, F, Fut, E, C>(
        &self,
        records: &mut Vec<AttemptRecord>,
        mut f: F,
        mut on_failure: E,
        mut on_auth_confirmed: C,
    ) -> Result<AttemptOutcome<T>>
    where
        F: FnMut(Provider, String) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
        E: FnMut(&Provider, &str, &GatewayError),
        C: FnMut(&Provider, &GatewayError),
    {
        if self.candidates.is_empty() {
            return Err(GatewayError::ModelNotFound(
                "没有可用的 provider/model 候选".into(),
            ));
        }

        let limit = self.max_attempts;
        let mut attempts = 0usize;
        let mut last_err: Option<GatewayError> = None;
        // 一旦发生过鉴权失败，后续候选**不得落到免 Key 后端**（本地 Ollama、
        // 无鉴权的自建服务）。硬约束「401 不回落」：不能因为上游拒了 Key 就
        // 悄悄换一家不需要凭据的服务——那既可能泄露上下文，也让错误更难追。
        let isolation = self.auth_isolation.clone().unwrap_or_default();

        for c in self.candidates {
            let (refused, no_keyless_fallback) = {
                let auth = isolation.lock();
                (
                    auth.refused.contains(&c.provider.id),
                    auth.no_keyless_fallback,
                )
            };
            if refused {
                continue;
            }
            // 确认复测也占用尝试预算；按候选数量 take 会在复测之后继续多发一次。
            if attempts >= limit {
                break;
            }
            if no_keyless_fallback && c.provider.api_key_enc.trim().is_empty() {
                tracing::warn!(
                    "鉴权失败后跳过免 Key 后端 [{} / {}]",
                    c.provider.name,
                    c.model.upstream
                );
                continue;
            }
            // Only actual sends consume the attempt budget or affect upstream health.
            if !self.admitted(c) {
                continue;
            }
            attempts += 1;
            let started = Instant::now();

            let (result, timing, subject) = self
                .observed_send(c, started, false, || {
                    f(c.provider.clone(), c.model.upstream.clone())
                })
                .await;
            match result {
                Ok(v) => {
                    let latency_ms = started.elapsed().as_millis() as u64;
                    let _ = &v; // 响应类型是泛型，这里读不到它的字段
                    self.record_attempt(
                        records,
                        AttemptRecord::success(&c.provider, &c.model.upstream, latency_ms)
                            .with_observations(timing, subject),
                    );
                    return Ok(AttemptOutcome {
                        value: v,
                        provider_id: c.provider.id.clone(),
                        model: c.model.upstream.clone(),
                        attempts,
                        latency_ms,
                    });
                }
                Err(e) => {
                    if e.is_local_dispatch_rejection() {
                        return Err(e);
                    }
                    if matches!(e, GatewayError::FreePolicyRejected { .. }) {
                        attempts = attempts.saturating_sub(1);
                        last_err = Some(e);
                        continue;
                    }
                    tracing::warn!(
                        "尝试 {}/{} 失败 [{} / {}]: {}",
                        attempts,
                        limit,
                        c.provider.name,
                        c.model.upstream,
                        e
                    );
                    self.record_attempt(
                        records,
                        AttemptRecord::failure(
                            &c.provider,
                            &c.model.upstream,
                            &e,
                            started.elapsed().as_millis() as u64,
                        )
                        .with_observations(timing, subject),
                    );
                    on_failure(&c.provider, &c.model.upstream, &e);

                    // 已经吐出字节的流式请求，不能再换家
                    if self.stream_started.get() {
                        return Err(e);
                    }
                    if !e.retryable() {
                        // 上游鉴权失败：先确认「真实不可用」，再决定要不要放弃这家。
                        // 旧行为（Strict）是一次 401/403 立刻终止整条链，
                        // 于是一家中转站被拒就能让「自动分流」整体失败。
                        if !is_fatal_auth(&e) || self.auth_mode == AuthFailureMode::Strict {
                            return Err(e);
                        }
                        // 即使复测结果变成 429 等暂态故障，先前的鉴权拒绝也不能
                        // 成为发送到免 Key 服务的理由。
                        isolation.lock().no_keyless_fallback = true;
                        match self
                            .confirm_auth_failure(
                                c,
                                &mut f,
                                records,
                                &mut attempts,
                                &mut on_failure,
                            )
                            .await
                        {
                            ConfirmOutcome::Recovered(v) => {
                                let latency_ms = started.elapsed().as_millis() as u64;
                                return Ok(AttemptOutcome {
                                    value: v,
                                    provider_id: c.provider.id.clone(),
                                    model: c.model.upstream.clone(),
                                    attempts,
                                    latency_ms,
                                });
                            }
                            ConfirmOutcome::StillRefused => {
                                isolation.lock().refused.insert(c.provider.id.clone());
                                // 已确认不可用：上层按策略把这家供应商自动停用，这里换下一家继续。
                                on_auth_confirmed(&c.provider, &e);
                                last_err = Some(e);
                                continue;
                            }
                            ConfirmOutcome::Undecidable(Some(error))
                                if error.is_local_dispatch_rejection() =>
                            {
                                return Err(error);
                            }
                            ConfirmOutcome::Undecidable(seen) => {
                                last_err = Some(seen.unwrap_or(e));
                                continue;
                            }
                        }
                    }
                    last_err = Some(e);
                }
            }
        }

        Err(last_err.unwrap_or(GatewayError::AllProvidersFailed { attempts }))
    }

    /// 鉴权失败的确认复测。
    ///
    /// 为什么要有这一步：中转站的 401 未必等于「Key 永久失效」——可能是某个
    /// 路径被风控、或瞬时拒流。不复测就判死，会把**仍然可用**的供应商踢出路由；
    /// 而复测通过时直接把它当成功结果用，等于承认「这次能用」。
    ///
    /// 复测复用同一个闭包 `f`，因此发的是**同一个请求**，不是另造探针：
    /// 探针成功只能证明「探针能过」，证明不了「这个请求能过」。
    async fn confirm_auth_failure<T, F, Fut, E>(
        &self,
        c: &Candidate,
        f: &mut F,
        records: &mut Vec<AttemptRecord>,
        attempts: &mut usize,
        on_failure: &mut E,
    ) -> ConfirmOutcome<T>
    where
        F: FnMut(Provider, String) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
        E: FnMut(&Provider, &str, &GatewayError),
    {
        for _ in 0..self.auth_confirm_retries {
            if *attempts >= self.max_attempts {
                return ConfirmOutcome::Undecidable(None);
            }
            if !self.admitted(c) {
                return ConfirmOutcome::Undecidable(None);
            }
            *attempts += 1;
            let started = Instant::now();
            let (result, timing, subject) = self
                .observed_send(c, started, true, || {
                    f(c.provider.clone(), c.model.upstream.clone())
                })
                .await;
            match result {
                Ok(v) => {
                    self.record_attempt(
                        records,
                        AttemptRecord::confirm_success(
                            &c.provider,
                            &c.model.upstream,
                            started.elapsed().as_millis() as u64,
                        )
                        .with_observations(timing, subject),
                    );
                    return ConfirmOutcome::Recovered(v);
                }
                Err(e) => {
                    if e.is_local_dispatch_rejection() {
                        *attempts = attempts.saturating_sub(1);
                        return ConfirmOutcome::Undecidable(Some(e));
                    }
                    if matches!(e, GatewayError::FreePolicyRejected { .. }) {
                        *attempts = attempts.saturating_sub(1);
                        return ConfirmOutcome::Undecidable(Some(e));
                    }
                    let fatal = is_fatal_auth(&e);
                    self.record_attempt(
                        records,
                        AttemptRecord::confirm_failure(
                            &c.provider,
                            &c.model.upstream,
                            &e,
                            started.elapsed().as_millis() as u64,
                        )
                        .with_observations(timing, subject),
                    );
                    on_failure(&c.provider, &c.model.upstream, &e);
                    if !fatal {
                        return ConfirmOutcome::Undecidable(Some(e));
                    }
                }
            }
        }
        ConfirmOutcome::StillRefused
    }
}

enum ConfirmOutcome<T> {
    /// 复测通过：这家的模型其实能用，直接用它。
    Recovered(T),
    /// 复测仍然被拒：已确认真实不可用（原始错误由调用方保留）。
    StillRefused,
    /// 复测给出的是另一种错误（限流等），不足以判定凭据失效。
    Undecidable(Option<GatewayError>),
}

/// 把一次失败归类成人类可读的原因，写进请求日志的 error 字段
pub fn classify(err: &GatewayError) -> &'static str {
    match err {
        GatewayError::LocalDispatchRejected => "client_usage_journal_unavailable",
        GatewayError::FreePolicyRejected { .. } => "free_policy_rejected",
        GatewayError::NoReplay { source } => classify(source),
        GatewayError::Upstream { status, .. } => match *status {
            401 | 403 => "auth_failed",
            408 => "timeout",
            429 => "rate_limited",
            500..=599 => "upstream_5xx",
            _ => "upstream_error",
        },
        GatewayError::Timeout(_) => "timeout",
        GatewayError::Protocol(_) => "protocol",
        GatewayError::Unauthorized(_) => "bad_gateway_key",
        _ => "unknown",
    }
}

/// 是否应该把该 provider 直接标记为 Invalid（需要用户换 Key），而非临时冷却
pub fn is_fatal_auth(err: &GatewayError) -> bool {
    matches!(
        err,
        GatewayError::Upstream { status: 401, .. } | GatewayError::Upstream { status: 403, .. }
    )
}

/// 供 UI 展示：把候选链的排序结果渲染成一行文字
pub fn describe_chain(
    candidates: &[Candidate],
    health: &dyn Fn(&str, &str) -> Option<ProviderHealth>,
) -> String {
    candidates
        .iter()
        .take(5)
        .map(|c| {
            let h = health(&c.provider.id, &c.model.upstream)
                .map(|x| format!("{:?}", x.health))
                .unwrap_or_else(|| "Unknown".into());
            format!("{}:{} ({})", c.provider.name, c.model.upstream, h)
        })
        .collect::<Vec<_>>()
        .join(" → ")
}

#[cfg(test)]
mod journal_refusal_tests {
    use super::*;

    #[tokio::test]
    async fn local_journal_refusal_stops_initial_and_auth_confirmation_before_observers() {
        for confirm in [false, true] {
            for wrapped in [false, true] {
                let now = chrono::Utc::now();
                let candidates: Vec<Candidate> = ["first", "backup"].into_iter().map(|id| {
                    let provider: Provider = serde_json::from_value(serde_json::json!({
                        "id":id,"name":id,"dialect":"openai","base_url":"http://127.0.0.1:1",
                        "api_key_enc":"owned-synthetic-not-dispatched","enabled":true,"priority":0,
                        "models":[{"alias":"owned","upstream":"owned","context_window":32768,
                        "supports_tools":false,"supports_vision":false,"supports_audio":false,"supports_video":false,
                        "supports_thinking":false,"supports_stream":true,"model_type":"chat","enabled":true}],
                        "rpm_limit":0,"intelligence":0,"created_at":now,"updated_at":now
                    })).unwrap();
                    Candidate {model:provider.models[0].clone(),provider,requested_model:"owned".into(),exact_match:true,virtual_strategy:None}
                }).collect();
                let flag = AtomicFlag::new();
                let chain = FailoverChain::new(&candidates, 3, &flag)
                    .with_auth_policy(AuthFailureMode::SkipAndDisable, 1);
                let calls = std::cell::Cell::new(0usize);
                let health_calls = std::cell::Cell::new(0usize);
                let disables = std::cell::Cell::new(0usize);
                let mut records = Vec::new();
                let result = chain
                    .run_with_auth_policy(
                        &mut records,
                        |provider, model| {
                            assert_eq!(
                                provider.id, "first",
                                "local refusal must not reach the backup"
                            );
                            let call = calls.get();
                            calls.set(call + 1);
                            let error = if confirm && call == 0 {
                                GatewayError::Upstream {
                                    provider: provider.name,
                                    model,
                                    status: 401,
                                    body: "owned".into(),
                                }
                            } else if wrapped {
                                GatewayError::LocalDispatchRejected.no_replay()
                            } else {
                                GatewayError::LocalDispatchRejected
                            };
                            std::future::ready(Err::<(), _>(error))
                        },
                        |_, _, error| {
                            assert!(!error.is_local_dispatch_rejection());
                            health_calls.set(health_calls.get() + 1);
                        },
                        |_, _| {
                            disables.set(disables.get() + 1);
                        },
                    )
                    .await;
                let error = match result {
                    Err(error) => error,
                    Ok(_) => panic!("local rejection returned success"),
                };
                assert!(error.is_local_dispatch_rejection());
                assert_eq!(error.http_status().as_u16(), 503);
                assert_eq!(
                    error.to_openai_error()["error"]["code"],
                    "client_usage_journal_unavailable"
                );
                assert!(!error.retryable());
                assert_eq!(calls.get(), if confirm { 2 } else { 1 });
                assert_eq!(health_calls.get(), usize::from(confirm));
                assert_eq!(records.len(), usize::from(confirm));
                assert_eq!(disables.get(), 0);
            }
        }
    }
}
