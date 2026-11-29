use thiserror::Error;

pub type Result<T> = std::result::Result<T, GatewayError>;

#[derive(Debug, Error)]
pub enum GatewayError {
    #[error("客户端派发记录暂不可用，已停止后续发送")]
    LocalDispatchRejected,
    #[error("本机参考价预算拒绝：{reason}")]
    BudgetRejected {
        code: &'static str,
        reason: &'static str,
    },
    #[error("严格免费政策拒绝：{reason}")]
    FreePolicyRejected { reason: String },
    /// Account requests with an explicit single-attempt contract must not enter
    /// auth confirmation, failover or cascade replay after dispatch.
    #[error("{source}")]
    NoReplay {
        #[source]
        source: Box<GatewayError>,
    },
    #[error("未授权：网关 Key 无效 ({0})")]
    Unauthorized(String),

    #[error("上游错误 [{provider}/{model}] status={status}: {body}")]
    Upstream {
        provider: String,
        model: String,
        status: u16,
        body: String,
    },

    #[error("请求超时: {0}")]
    Timeout(String),

    #[error("所有候选 Provider 均不可用（尝试 {attempts} 次）")]
    AllProvidersFailed { attempts: usize },

    #[error("模型未找到: {0}")]
    ModelNotFound(String),

    #[error("请求上下文过长：需要至少 {required} tokens，可用上限为 {available} tokens")]
    ContextLengthExceeded { required: u32, available: u32 },

    #[error("没有可处理该请求的模型：需要 {kind}，请为相应模型勾选对应能力后重试")]
    CapabilityUnavailable { kind: String },

    #[error("请求控制参数无法在所选上游表达：{reason}")]
    RequestControlUnavailable { reason: &'static str },

    #[error("协议转换失败: {0}")]
    Protocol(String),

    #[error("密钥解密失败: {0}")]
    Crypto(String),

    #[error("数据库错误: {0}")]
    Db(#[from] sqlx::Error),

    #[error(transparent)]
    Other(#[from] anyhow::Error),
}

impl GatewayError {
    pub(crate) fn is_local_dispatch_rejection(&self) -> bool {
        match self {
            Self::LocalDispatchRejected => true,
            Self::NoReplay { source } => source.is_local_dispatch_rejection(),
            _ => false,
        }
    }
    pub(crate) fn is_budget_rejection(&self) -> bool {
        match self {
            Self::BudgetRejected { .. } => true,
            Self::NoReplay { source } => source.is_budget_rejection(),
            _ => false,
        }
    }
    pub fn no_replay(self) -> Self {
        match self {
            value @ Self::NoReplay { .. } => value,
            source => Self::NoReplay {
                source: Box::new(source),
            },
        }
    }
    pub fn upstream_status(&self) -> Option<u16> {
        match self {
            Self::Upstream { status, .. } => Some(*status),
            Self::NoReplay { source } => source.upstream_status(),
            _ => None,
        }
    }
    // Only a fixed code emitted by the WorkBuddy adapter may become a public hint.
    // Never expose arbitrary upstream messages, request ids, or response bodies.
    fn workbuddy_rejection_code(&self) -> Option<&'static str> {
        match self {
            Self::NoReplay { source } => source.workbuddy_rejection_code(),
            Self::Upstream {
                provider,
                status: 400,
                body,
                ..
            } if provider == "WorkBuddy"
                && body.starts_with("WorkBuddy 拒绝请求或返回无效响应; ")
                && body.split("; ").any(|part| part == "code=11128") =>
            {
                Some("workbuddy_11128")
            }
            _ => None,
        }
    }

    fn workbuddy_rejection_diagnostic(&self) -> Option<&'static str> {
        match self {
            Self::NoReplay { source } => source.workbuddy_rejection_diagnostic(),
            Self::Upstream { body, .. }
                if self.workbuddy_rejection_code().is_some()
                    && body
                        .split("; ")
                        .any(|part| part == "rejection=policy_denied") =>
            {
                Some("policy_denied")
            }
            _ => None,
        }
    }

    /// 判定该错误是否值得触发降级（换下一个 provider 重试）
    pub fn retryable(&self) -> bool {
        match self {
            Self::LocalDispatchRejected | Self::BudgetRejected { .. } => false,
            Self::FreePolicyRejected { .. } => false,
            GatewayError::NoReplay { .. } => false,
            GatewayError::Upstream { status, .. } => {
                // 这个列表筛的是「换一家**还有没有戏**」，不是「错误严不严重」。
                //
                // 404 是**上游说它这儿没有这个模型**（OpenRouter: "No endpoints
                // found for X"；sensenova: "model is not found"），不是「请求写错
                // 了」。候选链是**按别名**跨供应商组装的，同名模型常常另一家还有，
                // 判不可重试会让整条链在第一家就死掉 —— 而且失败原因看起来像
                // 模型不存在，指向完全错误的方向。
                // 2026-10-05 实测：openrouter/stealth/space-bunny-alpha 回 404 →
                // retryable=false → fallback_attempts=0，链上 commandcode 的
                // **同名模型一次都没被试**。
                // 注意与 `GatewayError::ModelNotFound` 区分：那个是「本地登记里
                // 就没有这个模型」，失败在组装候选链之前，与这里无关。
                //
                // 402 是**额度/计费**耗尽，不是凭据错。Key 本身还有效（401/403
                // 才是），只是这个池子没钱了 —— 换一家 provider 完全还有戏。
                // 实测：agentrouter 返回 402 "Budget pool quota has been
                // exhausted" 后曾判不可重试，请求没有回退到 sensenova / openrouter。
                *status == 402
                    || *status == 404
                    || *status == 408
                    || *status == 409
                    || *status == 429
                    || *status >= 500
            }
            GatewayError::Timeout(_) => true,
            GatewayError::Protocol(_) => false, // 转换失败换家也没用
            GatewayError::Unauthorized(_) => false,
            // 上下文超限**值得换一家**：候选链里往往还有窗口更大的模型。
            // 判 false 会让整条请求在第一个候选上就死掉，用户看到的现象是
            // 「自动切换完全没生效」。实测（2026-10-05）请求 258091 tokens
            // 打到 256000 上限的模型，正是因此没能回落到更大的窗口。
            GatewayError::ContextLengthExceeded { .. } => true,
            // 候选链已按模态过滤过，换家不会有别的结果。
            GatewayError::CapabilityUnavailable { .. } => false,
            GatewayError::RequestControlUnavailable { .. } => false,
            _ => true,
        }
    }

    /// 映射为对外 HTTP 状态码（统一成 OpenAI 风格的错误体）
    pub fn http_status(&self) -> axum::http::StatusCode {
        if let Self::BudgetRejected { code, .. } = self {
            return match *code {
                "budget_exceeded" => axum::http::StatusCode::TOO_MANY_REQUESTS,
                "budget_unavailable" => axum::http::StatusCode::SERVICE_UNAVAILABLE,
                _ => axum::http::StatusCode::CONFLICT,
            };
        }
        use axum::http::StatusCode;
        if crate::cost_policy::is_busy_error(self) {
            return StatusCode::SERVICE_UNAVAILABLE;
        }
        match self {
            Self::LocalDispatchRejected => StatusCode::SERVICE_UNAVAILABLE,
            Self::FreePolicyRejected { .. } => StatusCode::CONFLICT,
            GatewayError::NoReplay { source } => source.http_status(),
            GatewayError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            GatewayError::ModelNotFound(_) => StatusCode::NOT_FOUND,
            GatewayError::ContextLengthExceeded { .. } => StatusCode::BAD_REQUEST,
            // 请求本身无法被任何已配置模型处理，属于调用方需要调整的请求/配置问题。
            GatewayError::CapabilityUnavailable { .. } => StatusCode::BAD_REQUEST,
            GatewayError::RequestControlUnavailable { .. } => StatusCode::BAD_REQUEST,
            GatewayError::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
            GatewayError::AllProvidersFailed { .. } => StatusCode::SERVICE_UNAVAILABLE,
            GatewayError::Upstream { status, .. } => {
                StatusCode::from_u16(*status).unwrap_or(StatusCode::BAD_GATEWAY)
            }
            _ => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }

    /// 对外错误信息。上游响应体可能带有服务端堆栈、内部请求 ID 或供应商细节，
    /// 因此只在本地 tracing 日志中保留，绝不能原样回显给远程调用方。
    pub fn public_message(&self) -> String {
        match self {
            GatewayError::NoReplay { source } => source.public_message(),
            GatewayError::Upstream {
                provider,
                model,
                status,
                ..
            } => {
                let message = format!("上游服务 {provider}/{model} 返回 HTTP {status}");
                if self.workbuddy_rejection_diagnostic() == Some("policy_denied") {
                    format!("{message}（WorkBuddy 平台业务码 11128：上游明确返回策略拒绝，请核验当前账号允许的调用通道及接入协议；本请求不会自动重试）")
                } else if self.workbuddy_rejection_code().is_some() {
                    format!("{message}（WorkBuddy 平台业务码 11128：当前请求被平台拒绝，需要核对消息格式或调用通道；请查看客户端接入指引）")
                } else {
                    message
                }
            }
            GatewayError::Timeout(_) => "上游服务请求超时".into(),
            _ => self.to_string(),
        }
    }

    /// 转成 OpenAI 兼容错误体
    pub fn to_openai_error(&self) -> serde_json::Value {
        if self.is_local_dispatch_rejection() {
            return serde_json::json!({"error":{"message":self.public_message(),"type":"client_usage_journal_unavailable","code":"client_usage_journal_unavailable"}});
        }
        if let Self::BudgetRejected { code, reason } = self {
            return serde_json::json!({"error":{"message":self.public_message(),"type":code,"code":code,"reason":reason}});
        }
        if let Self::NoReplay { source } = self {
            return source.to_openai_error();
        }
        if let Self::FreePolicyRejected { reason } = self {
            return serde_json::json!({"error":{"message":self.public_message(),"type":"free_policy_rejected","code":"free_policy_rejected","reason":reason}});
        }
        let mut response = serde_json::json!({
            "error": {
                "message": self.public_message(),
                "type": match self {
                    GatewayError::Unauthorized(_) => "invalid_api_key",
                    GatewayError::ContextLengthExceeded { .. } => "context_length_exceeded",
                    GatewayError::CapabilityUnavailable { .. } => "model_capability_unavailable",
                    GatewayError::RequestControlUnavailable { .. } => "invalid_request_error",
                    GatewayError::Timeout(_) | GatewayError::AllProvidersFailed{..} => "server_error",
                    _ => "upstream_error",
                },
                "code": self.workbuddy_rejection_code()
            }
        });
        if let Some(diagnostic) = self.workbuddy_rejection_diagnostic() {
            response["error"]["diagnostic"] = serde_json::json!(diagnostic);
        }
        response
    }
}

#[cfg(test)]
mod no_replay_tests {
    use super::*;
    #[test]
    fn single_attempt_preserves_status_classification_and_masks_the_upstream_body() {
        for status in [401, 403, 429, 502] {
            let original = GatewayError::Upstream {
                provider: "Qoder".into(),
                model: "synthetic".into(),
                status,
                body: "synthetic-private-error".into(),
            };
            if status == 401 {
                assert!(crate::router::failover::is_fatal_auth(&original));
            }
            let protected = original.no_replay();
            assert_eq!(protected.http_status().as_u16(), status);
            assert_eq!(protected.upstream_status(), Some(status));
            assert!(!protected.retryable());
            assert!(!crate::router::failover::is_fatal_auth(&protected));
            assert!(!protected
                .public_message()
                .contains("synthetic-private-error"));
            assert!(!protected
                .to_openai_error()
                .to_string()
                .contains("synthetic-private-error"));
            assert_eq!(
                crate::router::failover::classify(&protected),
                if status <= 403 {
                    "auth_failed"
                } else if status == 429 {
                    "rate_limited"
                } else {
                    "upstream_5xx"
                }
            );
        }
    }
    #[test]
    fn timeout_and_repeated_wrapping_preserve_the_error_contract_without_replay() {
        let error = GatewayError::Timeout("synthetic timeout".into())
            .no_replay()
            .no_replay();
        assert_eq!(error.http_status().as_u16(), 504);
        assert!(!error.retryable());
        assert_eq!(error.to_openai_error()["error"]["type"], "server_error");
        assert_eq!(crate::router::failover::classify(&error), "timeout");
        assert!(error.upstream_status().is_none());
    }
    #[test]
    fn workbuddy_11128_is_actionable_but_never_exposes_upstream_body_or_request_id() {
        let error=GatewayError::Upstream {provider:"WorkBuddy".into(),model:"fixture".into(),status:400,
            body:"WorkBuddy 拒绝请求或返回无效响应; code=11128; request_id=fixture-private-request; unused=fixture-private-canary".into()}.no_replay();
        let public = error.to_openai_error();
        assert_eq!(public["error"]["code"], "workbuddy_11128");
        assert!(public["error"]["message"]
            .as_str()
            .unwrap()
            .contains("11128"));
        assert!(!public.to_string().contains("fixture-private"));
        assert_eq!(error.http_status().as_u16(), 400);
        assert!(!error.retryable());
        for (provider, status, body) in [
            ("Other", 400, "WorkBuddy 拒绝请求或返回无效响应; code=11128"),
            (
                "WorkBuddy",
                401,
                "WorkBuddy 拒绝请求或返回无效响应; code=11128",
            ),
            (
                "WorkBuddy",
                400,
                "WorkBuddy 拒绝请求或返回无效响应; code=111280",
            ),
            ("WorkBuddy", 400, "arbitrary upstream text; code=11128"),
        ] {
            let error = GatewayError::Upstream {
                provider: provider.into(),
                model: "fixture".into(),
                status,
                body: body.into(),
            };
            assert!(error.to_openai_error()["error"]["code"].is_null());
        }
    }
}
