//! Ordinary dispatch identity is independent of caller traces and budget identity.
//! Only a confirmed commit enters its owner; cancellation never proves "not sent".
use crate::db::{repo::client_usage_journal, Db};
use crate::error::{GatewayError, Result};
use axum::response::{IntoResponse, Response};
use futures_util::StreamExt;
use parking_lot::Mutex;
use std::{future::Future, sync::Arc};

pub(crate) struct RequestContext {
    db: Db,
    scope_id: String,
    attempts: Mutex<Vec<String>>,
}
impl RequestContext {
    pub(crate) fn new(db: &Db) -> Arc<Self> {
        Arc::new(Self {
            db: db.clone(),
            scope_id: uuid::Uuid::new_v4().to_string(),
            attempts: Mutex::new(Vec::new()),
        })
    }
    pub(crate) fn belongs_to(&self, db: &Db) -> bool {
        db.same_client_usage_runtime(&self.db)
    }
    pub(crate) fn scope_id(&self) -> &str {
        &self.scope_id
    }
    pub(crate) fn attempt_ids(&self) -> Vec<String> {
        self.attempts.lock().clone()
    }
}

tokio::task_local! { static CURRENT: Option<Arc<RequestContext>>; }
pub(crate) fn current() -> Option<Arc<RequestContext>> {
    CURRENT.try_with(Clone::clone).ok().flatten()
}
// Explicit None masks an ambient owner; detached audit tasks must not borrow it.
pub(crate) async fn scope<F: Future>(context: Option<Arc<RequestContext>>, future: F) -> F::Output {
    CURRENT.scope(context, future).await
}
pub(crate) async fn response_scope<F: Future<Output = Response>>(db: &Db, future: F) -> Response {
    let owner = current().unwrap_or_else(|| RequestContext::new(db));
    if !owner.belongs_to(db) {
        let error = GatewayError::LocalDispatchRejected;
        return (error.http_status(), axum::Json(error.to_openai_error())).into_response();
    }
    let response = scope(Some(owner.clone()), future).await;
    let (parts, body) = response.into_parts();
    let mut body = body.into_data_stream();
    let stream = async_stream::stream! {
        while let Some(chunk) = scope(Some(owner.clone()), body.next()).await { yield chunk; }
    };
    Response::from_parts(parts, axum::body::Body::from_stream(stream))
}

/// Low-level helpers also serve summaries/compaction. Only an ordinary request
/// owner may opt them into this slice; no owner must leave those paths unchanged.
pub(crate) async fn record_if_owned(
    db: &Db,
    kind: client_usage_journal::AttemptKind,
) -> Result<Option<String>> {
    let Some(owner) = current() else {
        return Ok(None);
    };
    if !owner.belongs_to(db)
        || !matches!(
            kind,
            client_usage_journal::AttemptKind::Buffered | client_usage_journal::AttemptKind::Stream
        )
    {
        return Err(GatewayError::LocalDispatchRejected);
    }
    let id = client_usage_journal::record_intent(db, owner.scope_id(), kind)
        .await
        .map_err(|_| GatewayError::LocalDispatchRejected)?;
    // No await or held mutex separates the confirmed commit from owner capture.
    owner.attempts.lock().push(id.clone());
    Ok(Some(id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::repo;
    use client_usage_journal::AttemptKind;

    fn log() -> repo::RequestLog<'static> {
        repo::RequestLog {
            session_id: None,
            client: None,
            requested_model: "owned-client-journal",
            routed_provider: None,
            routed_model: None,
            status: Some(200),
            latency_ms: 0,
            prompt_tokens: 0,
            completion_tokens: 0,
            fallback_attempts: 0,
            error: None,
            cost: None,
            currency: None,
            rate_label: None,
            estimated_prompt_tokens: None,
            attempts_json: None,
            route: Default::default(),
            access_key_id: None,
            refined_prompt: None,
            trace_id: "owned-journal-unit",
        }
    }
    async fn close(db: &Db) {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            // One-connection memory pools: consume the permit, explicitly close it,
            // then close the pool. No disk handle or directory cleanup is involved.
            db.pool().acquire().await.unwrap().close().await.unwrap();
            db.pool().close().await;
            assert_eq!(db.pool().size(), 0);
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn unowned_and_explicit_none_scope_do_not_create_intents() {
        let db = Db::connect_in_memory().await.unwrap();
        assert!(record_if_owned(&db, AttemptKind::Buffered)
            .await
            .unwrap()
            .is_none());
        let owner = RequestContext::new(&db);
        scope(Some(owner.clone()), async {
            scope(None, async {
                assert!(current().is_none());
                assert!(record_if_owned(&db, AttemptKind::Stream)
                    .await
                    .unwrap()
                    .is_none());
            })
            .await;
            assert!(Arc::ptr_eq(&current().unwrap(), &owner));
        })
        .await;
        assert!(owner.attempt_ids().is_empty());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM usage_attempt_journal_v2")
                .fetch_one(db.pool())
                .await
                .unwrap(),
            0
        );
        close(&db).await;
    }

    #[tokio::test]
    async fn foreign_empty_owner_and_native_kind_cannot_enter_ordinary_audit() {
        let db = Db::connect_in_memory().await.unwrap();
        let foreign = Db::connect_in_memory().await.unwrap();
        let owner = RequestContext::new(&db);
        scope(Some(owner.clone()), async {
            assert!(owner.attempt_ids().is_empty());
            assert!(matches!(
                record_if_owned(&foreign, AttemptKind::Buffered).await,
                Err(GatewayError::LocalDispatchRejected)
            ));
            assert!(matches!(
                repo::log_request_with_client(&foreign, log(), None).await,
                Err(GatewayError::LocalDispatchRejected)
            ));
            assert!(matches!(
                record_if_owned(&db, AttemptKind::NativeExact).await,
                Err(GatewayError::LocalDispatchRejected)
            ));
        })
        .await;
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM requests")
                .fetch_one(foreign.pool())
                .await
                .unwrap(),
            0
        );
        let native =
            client_usage_journal::record_intent(&db, owner.scope_id(), AttemptKind::NativeExact)
                .await
                .unwrap();
        owner.attempts.lock().push(native.clone());
        assert!(scope(
            Some(owner.clone()),
            repo::log_request_with_client(&db, log(), None)
        )
        .await
        .is_err());
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM requests")
                .fetch_one(db.pool())
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM usage_daily")
                .fetch_one(db.pool())
                .await
                .unwrap(),
            0
        );
        assert!(sqlx::query_scalar::<_, Option<i64>>(
            "SELECT audit_request_id FROM usage_attempt_journal_v2 WHERE attempt_id=?"
        )
        .bind(native)
        .fetch_one(db.pool())
        .await
        .unwrap()
        .is_none());
        close(&foreign).await;
        close(&db).await;
    }
}
