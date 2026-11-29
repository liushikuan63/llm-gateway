//! Request-scoped local source policy for the existing single adapters.
//! The scope contains no query, credential, response body or arbitrary tool.
use super::{
    backend::SearchError,
    cooldown::{Cooldowns, Target},
};
use crate::config::{SearchBackendKind as B, SearchConfig};
use std::sync::Arc;
#[derive(Clone)]
struct Context {
    store: Arc<Cooldowns>,
    target: Target,
}
tokio::task_local! {static ACTIVE:Context;}
fn failed() -> SearchError {
    SearchError::Malformed("search source protection unavailable or paused".into())
}
pub fn target(cfg: &SearchConfig) -> Result<Target, SearchError> {
    use super::backend::{BraveBackend, TavilyBackend};
    match cfg.backend {
        B::DuckDuckGo => Target::new(
            super::cooldown::Source::Duckduckgo,
            "https://lite.duckduckgo.com",
        )
        .map_err(|_| failed()),
        B::BingCn => Target::new(super::cooldown::Source::BingRss, "https://cn.bing.com")
            .map_err(|_| failed()),
        B::Tavily => Target::single("tavily", &TavilyBackend::default().base_url, "/search")
            .map_err(|_| failed()),
        B::Brave => Target::single(
            "brave",
            &BraveBackend::default().base_url,
            "/res/v1/web/search",
        )
        .map_err(|_| failed()),
        B::SearXng => Target::single(
            "sear_xng",
            cfg.searxng_url.as_deref().ok_or_else(failed)?,
            "/search",
        )
        .map_err(|_| failed()),
        _ => Err(failed()),
    }
}
pub async fn run<F: std::future::Future<Output = Result<T, SearchError>>, T>(
    cfg: &SearchConfig,
    store: Arc<Cooldowns>,
    future: F,
) -> Result<T, SearchError> {
    let target = target(cfg)?;
    if !store.allowed(&target).await.map_err(|_| failed())? {
        return Err(failed());
    }
    ACTIVE.scope(Context { store, target }, future).await
}
#[derive(Clone, Copy)]
pub struct Receipt {
    status: u16,
    wait: Option<i64>,
    observed: i64,
}
/// Called on actual response headers before any slow/failed body read.
pub async fn response(response: &reqwest::Response) -> Result<Receipt, SearchError> {
    let observed = chrono::Utc::now().timestamp_millis();
    let wait = super::retry_after_fields::single_value(
        response
            .headers()
            .get_all(reqwest::header::RETRY_AFTER)
            .iter()
            .map(|h| h.to_str().ok()),
    )
    .and_then(|v| super::cooldown::retry_after(v, observed));
    let receipt = Receipt {
        status: response.status().as_u16(),
        wait,
        observed,
    };
    if matches!(receipt.status, 429 | 503) {
        observe(receipt, false).await?;
    }
    Ok(receipt)
}
pub async fn challenge(receipt: Receipt) -> Result<(), SearchError> {
    observe(receipt, true).await
}
async fn observe(receipt: Receipt, challenge: bool) -> Result<(), SearchError> {
    if let Ok(context) = ACTIVE.try_with(Clone::clone) {
        context
            .store
            .observe_response(
                &context.target,
                receipt.status,
                receipt.wait,
                challenge,
                receipt.observed,
            )
            .await
            .map_err(|_| failed())?;
    }
    Ok(())
}
