//! Per-physical-source manual holds. Recovery never edits a wait/quota ledger.
use super::{Cooldowns, Failure, Target};
use serde::{Deserialize, Serialize};
use std::sync::{atomic::Ordering, Arc};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PauseReason {
    #[serde(rename = "http_429")]
    Http429,
    #[serde(rename = "http_503")]
    Http503,
    Challenge,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Record {
    schema_version: u8,
    revision: String,
    paused: bool,
    reason: PauseReason,
    observed_ms: i64,
}
#[derive(Debug, Clone, Serialize)]
pub struct PauseView {
    pub source: &'static str,
    pub state: &'static str,
    pub revision: Option<String>,
    pub reason: Option<PauseReason>,
    pub can_resume: bool,
}
fn key(target: &Target) -> String {
    format!("{}.pause.v1", target.key)
}
fn revision_valid(v: &str) -> bool {
    v.len() == 32 && v.bytes().all(|b| b.is_ascii_hexdigit())
}
/// Validate a bounded pause row read by another module.
///
/// Admission folds this row into the same pool turn as the slot row, so the
/// raw string is parsed here, where the record shape and its invariants live.
/// A resumed revision on disk is not a hold; corrupt rows fail closed.
pub(super) fn parse_paused(raw: &str) -> Result<bool, Failure> {
    if raw.len() > 1024 {
        return Err(Failure);
    }
    let r: Record = serde_json::from_str(raw).map_err(|_| Failure)?;
    if r.schema_version != 1
        || !revision_valid(&r.revision)
        || r.observed_ms < 0
        || chrono::DateTime::from_timestamp_millis(r.observed_ms).is_none()
    {
        return Err(Failure);
    }
    Ok(r.paused)
}
struct Completion {
    owner: Arc<Cooldowns>,
    key: String,
    settled: bool,
    _permit: tokio::sync::OwnedSemaphorePermit,
}
impl Drop for Completion {
    fn drop(&mut self) {
        if !self.settled {
            self.owner.pause_failures.lock().insert(self.key.clone());
        }
        self.owner.pending.fetch_sub(1, Ordering::AcqRel);
        self.owner.changed.notify_waiters();
    }
}
impl Cooldowns {
    async fn read_pause(&self, target: &Target) -> Result<Option<(String, Record)>, Failure> {
        let raw: Option<String> =
            sqlx::query_scalar("SELECT substr(value,1,1025) FROM meta WHERE key=?")
                .bind(key(target))
                .fetch_optional(self.db.pool())
                .await
                .map_err(|_| Failure)?;
        raw.map(|raw| {
            if raw.len() > 1024 {
                return Err(Failure);
            }
            let r: Record = serde_json::from_str(&raw).map_err(|_| Failure)?;
            if r.schema_version != 1
                || !revision_valid(&r.revision)
                || r.observed_ms < 0
                || chrono::DateTime::from_timestamp_millis(r.observed_ms).is_none()
            {
                return Err(Failure);
            }
            Ok((raw, r))
        })
        .transpose()
    }
    pub async fn is_paused(&self, target: &Target) -> Result<bool, Failure> {
        if self.pauses.lock().contains_key(&key(target)) {
            return Ok(true);
        }
        let stored = self.read_pause(target).await?;
        // A pending failure may have arrived while this read waited for DB.
        Ok(self.pauses.lock().contains_key(&key(target)) || stored.is_some_and(|(_, r)| r.paused))
    }
    async fn store_pause(
        &self,
        target: &Target,
        revision: &str,
        reason: PauseReason,
    ) -> Result<(), Failure> {
        for _ in 0..16 {
            // A later observed failure in this owner supersedes this pending write.
            if self.pauses.lock().get(&key(target)).map(String::as_str) != Some(revision) {
                return Ok(());
            }
            #[cfg(test)]
            tests::before_pause_read(self, target, revision).await;
            let old = self.read_pause(target).await?;
            // The read may have waited while a newer pause or resume committed.
            // Do not use that newer value as the CAS base for this stale writer.
            if self.pauses.lock().get(&key(target)).map(String::as_str) != Some(revision) {
                return Ok(());
            }
            let value = serde_json::to_string(&Record {
                schema_version: 1,
                revision: revision.into(),
                paused: true,
                reason,
                observed_ms: chrono::Utc::now().timestamp_millis(),
            })
            .map_err(|_| Failure)?;
            let changed = if let Some((old, _)) = old {
                sqlx::query("UPDATE meta SET value=?,updated_at=? WHERE key=? AND value=?")
                    .bind(value)
                    .bind(chrono::Utc::now())
                    .bind(key(target))
                    .bind(old)
                    .execute(self.db.pool())
                    .await
            } else {
                sqlx::query("INSERT OR IGNORE INTO meta(key,value,updated_at) VALUES(?,?,?)")
                    .bind(key(target))
                    .bind(value)
                    .bind(chrono::Utc::now())
                    .execute(self.db.pool())
                    .await
            }
            .map_err(|_| Failure)?
            .rows_affected();
            if changed == 1 {
                return Ok(());
            }
        }
        Err(Failure)
    }
    /// Only local metadata is supervised after cancellation; never detached HTTP.
    pub async fn pause(
        self: &Arc<Self>,
        target: Target,
        reason: PauseReason,
    ) -> Result<(), Failure> {
        if target.source == "result_page" {
            return Err(Failure);
        }
        let k = key(&target);
        let revision = uuid::Uuid::new_v4().simple().to_string();
        self.pauses.lock().insert(k.clone(), revision.clone());
        let permit = self.permits.clone().try_acquire_owned().map_err(|_| {
            self.pause_failures.lock().insert(k.clone());
            Failure
        })?;
        self.pending.fetch_add(1, Ordering::AcqRel);
        let mut completion = Completion {
            owner: self.clone(),
            key: k.clone(),
            settled: false,
            _permit: permit,
        };
        let owner = self.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let result = owner.store_pause(&target, &revision, reason).await;
            if result.is_err() {
                owner.pause_failures.lock().insert(k.clone());
            } else {
                let mut memory = owner.pauses.lock();
                if memory.get(&k) == Some(&revision) {
                    memory.remove(&k);
                }
            }
            completion.settled = true;
            drop(completion);
            let _ = tx.send(result);
        });
        rx.await.map_err(|_| Failure)?
    }
    pub async fn pause_view(&self, target: &Target) -> PauseView {
        let unavailable = || PauseView {
            source: target.source,
            state: "unavailable",
            revision: None,
            reason: None,
            can_resume: false,
        };
        if self.pause_failures.lock().contains(&key(target)) {
            return unavailable();
        }
        match self.read_pause(target).await {
            Err(_) => unavailable(),
            Ok(record) => {
                let memory = self.pauses.lock().get(&key(target)).cloned();
                if memory
                    .as_ref()
                    .is_some_and(|m| record.as_ref().map(|(_, r)| &r.revision) != Some(m))
                {
                    return PauseView {
                        source: target.source,
                        state: "pause_pending",
                        revision: None,
                        reason: None,
                        can_resume: false,
                    };
                }
                match record {
                    Some((_, r)) => PauseView {
                        source: target.source,
                        state: if r.paused { "paused" } else { "not_paused" },
                        revision: Some(r.revision),
                        reason: Some(r.reason),
                        can_resume: r.paused,
                    },
                    None => PauseView {
                        source: target.source,
                        state: "not_paused",
                        revision: None,
                        reason: None,
                        can_resume: false,
                    },
                }
            }
        }
    }
    /// CAS clears this hold only. Known Retry-After, reservations, unresolved
    /// transport outcomes and reported zero quota remain authoritative.
    pub async fn resume_pause(
        &self,
        target: &Target,
        expected: &str,
    ) -> Result<PauseView, Failure> {
        if !revision_valid(expected) || self.pause_failures.lock().contains(&key(target)) {
            return Err(Failure);
        }
        if self
            .pauses
            .lock()
            .get(&key(target))
            .is_some_and(|v| v != expected)
        {
            return Err(Failure);
        }
        let Some((old, mut record)) = self.read_pause(target).await? else {
            return Err(Failure);
        };
        if !record.paused || record.revision != expected {
            return Err(Failure);
        }
        record.paused = false;
        record.revision = uuid::Uuid::new_v4().simple().to_string();
        let value = serde_json::to_string(&record).map_err(|_| Failure)?;
        let changed = sqlx::query("UPDATE meta SET value=?,updated_at=? WHERE key=? AND value=?")
            .bind(value)
            .bind(chrono::Utc::now())
            .bind(key(target))
            .bind(old)
            .execute(self.db.pool())
            .await
            .map_err(|_| Failure)?
            .rows_affected();
        if changed != 1 {
            return Err(Failure);
        }
        {
            let mut memory = self.pauses.lock();
            if memory.get(&key(target)).is_some_and(|v| v == expected) {
                memory.remove(&key(target));
            }
        }
        Ok(self.pause_view(target).await)
    }
    /// Shared production response metadata decision; no guessed duration.
    pub async fn observe_response(
        self: &Arc<Self>,
        target: &Target,
        status: u16,
        retry_after: Option<i64>,
        challenge: bool,
        observed: i64,
    ) -> Result<(), Failure> {
        if observed < 0
            || chrono::DateTime::from_timestamp_millis(observed).is_none()
            || !(100..=599).contains(&status)
        {
            return Err(Failure);
        }
        let reliable =
            retry_after.filter(|until| chrono::DateTime::from_timestamp_millis(*until).is_some());
        if let Some(until) = reliable {
            self.remember(target.clone(), until, observed).await?;
        }
        if reliable.is_none() {
            let reason = if challenge {
                Some(PauseReason::Challenge)
            } else {
                match status {
                    429 => Some(PauseReason::Http429),
                    503 => Some(PauseReason::Http503),
                    _ => None,
                }
            };
            if let Some(reason) = reason {
                self.pause(target.clone(), reason).await?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::cooldown::Source;
    use std::time::Duration;

    struct BeforeReadGate {
        owner: std::sync::Weak<Cooldowns>,
        target: String,
        revision: String,
        entered: tokio::sync::Semaphore,
        release: tokio::sync::Semaphore,
        used: std::sync::atomic::AtomicBool,
    }
    tokio::task_local! { static BEFORE_READ: Arc<BeforeReadGate>; }
    pub(super) async fn before_pause_read(owner: &Cooldowns, target: &Target, revision: &str) {
        let gate = BEFORE_READ.try_with(Arc::clone).ok().filter(|gate| {
            std::ptr::eq(gate.owner.as_ptr(), owner)
                && gate.target == key(target)
                && gate.revision == revision
                && !gate.used.swap(true, Ordering::AcqRel)
        });
        if let Some(gate) = gate {
            gate.entered.add_permits(1);
            gate.release
                .acquire()
                .await
                .expect("owned gate closed")
                .forget();
        }
    }

    #[tokio::test]
    async fn stale_pause_writer_cannot_replace_newer_pause_or_resurrect_resume() {
        let mut targets = Vec::new();
        let mut fixtures = Vec::new();
        let mut controls = Vec::new();
        for resume_newer in [false, true] {
            let db = crate::db::Db::connect_in_memory()
                .await
                .expect("owned race database");
            let store = Cooldowns::new(db.clone());
            let target = Target::new(Source::Duckduckgo, "https://owned-pause-race.invalid")
                .expect("owned race target");
            let revision = uuid::Uuid::new_v4().simple().to_string();
            store.pauses.lock().insert(key(&target), revision.clone());
            let gate = Arc::new(BeforeReadGate {
                owner: Arc::downgrade(&store),
                target: key(&target),
                revision: revision.clone(),
                entered: tokio::sync::Semaphore::new(0),
                release: tokio::sync::Semaphore::new(0),
                used: std::sync::atomic::AtomicBool::new(false),
            });
            let old_store = store.clone();
            let old_target = target.clone();
            let old_gate = gate.clone();
            let mut old = tokio::spawn(async move {
                BEFORE_READ
                    .scope(
                        old_gate,
                        old_store.store_pause(&old_target, &revision, PauseReason::Http429),
                    )
                    .await
            });
            let result = tokio::time::timeout(Duration::from_secs(5), async {
                gate.entered.acquire().await.map_err(|e| e.to_string())?.forget();
                store.pause(target.clone(), PauseReason::Http503).await.map_err(|_| "new pause failed".to_string())?;
                store.drain(Duration::from_secs(2)).await?;
                let newer = store.pause_view(&target).await;
                if newer.state != "paused" { return Err("new pause did not persist".into()); }
                if resume_newer {
                    store.resume_pause(&target, newer.revision.as_deref().ok_or("new revision missing")?)
                        .await.map_err(|_| "public resume failed".to_string())?;
                }
                let expected: String = sqlx::query_scalar("SELECT value FROM meta WHERE key=?")
                    .bind(key(&target)).fetch_one(db.pool()).await.map_err(|e| e.to_string())?;
                gate.release.add_permits(1);
                (&mut old).await.map_err(|e| e.to_string())?.map_err(|_| "old writer failed".to_string())?;
                let actual: String = sqlx::query_scalar("SELECT value FROM meta WHERE key=?")
                    .bind(key(&target)).fetch_one(db.pool()).await.map_err(|e| e.to_string())?;
                let view = store.pause_view(&target).await;
                let expected_state = if resume_newer { "not_paused" } else { "paused" };
                if actual != expected { targets.push(format!("resume={resume_newer}: stale writer must preserve the exact newer pause record")); }
                if view.state != expected_state { targets.push(format!("resume={resume_newer}: stale writer must not resurrect a resumed pause")); }
                controls.push(serde_json::json!({"resumeNewer":resume_newer,"beforeReadGateReached":true,
                    "rawRecordPreserved":actual==expected,"expectedState":expected_state,"actualState":view.state,
                    "publicNewerPause":true,"publicNewerResume":resume_newer}));
                Ok::<(), String>(())
            }).await;
            match result {
                Ok(Ok(())) => {}
                Ok(Err(e)) => fixtures.push(e),
                Err(_) => fixtures.push("owned race deadline".into()),
            }
            if !old.is_finished() {
                old.abort();
                let _ = old.await;
            }
            if let Err(e) = store.drain(Duration::from_secs(2)).await {
                fixtures.push(e);
            }
            let closed = tokio::time::timeout(Duration::from_secs(10), async {
                let maximum = db.pool().options().get_max_connections();
                let mut held = Vec::new();
                for _ in 0..maximum {
                    held.push(db.pool().acquire().await.map_err(|e| e.to_string())?);
                }
                for connection in held {
                    connection.close().await.map_err(|e| e.to_string())?;
                }
                db.pool().close().await;
                if !db.pool().is_closed() || db.pool().size() != 0 {
                    return Err("owned race pool not closed".to_string());
                }
                Ok::<u32, String>(maximum)
            })
            .await;
            match closed { Ok(Ok(count)) => controls.push(serde_json::json!({"cleanup":true,"explicitClosedConnections":count,"finalSize":db.pool().size()})),
                Ok(Err(e)) => fixtures.push(e), Err(_) => fixtures.push("owned race cleanup deadline".into()) }
        }
        eprintln!(
            "R163_PAUSE_REVISION_RACE {}",
            serde_json::json!({"test":"stale_pause_writer_cannot_replace_newer_pause_or_resurrect_resume",
            "assertionsPassed":targets.is_empty()&&fixtures.is_empty(),"targetFailures":targets,"fixtureErrors":fixtures,"controls":controls})
        );
        assert!(
            fixtures.is_empty(),
            "R163 pause race fixture cleanup failed: {fixtures:?}"
        );
        assert!(
            targets.is_empty(),
            "R163 stale pause writer regression: {targets:?}"
        );
    }

    #[tokio::test]
    async fn exact_revision_resume_preserves_wait_other_target_and_corrupt_hold() {
        let db = crate::db::Db::connect_in_memory().await.unwrap();
        let store = Cooldowns::new(db.clone());
        let target = Target::new(Source::Duckduckgo, "https://owned-pause.invalid").unwrap();
        let other = Target::new(Source::Duckduckgo, "https://other-pause.invalid").unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        store
            .observe_response(&target, 429, Some(now + 60_000), false, now)
            .await
            .unwrap();
        assert_eq!(store.pause_view(&target).await.state, "not_paused");
        let wait: String = sqlx::query_scalar("SELECT value FROM meta WHERE key=?")
            .bind(&target.key)
            .fetch_one(db.pool())
            .await
            .unwrap();
        store
            .pause(target.clone(), PauseReason::Http503)
            .await
            .unwrap();
        store
            .pause(other.clone(), PauseReason::Challenge)
            .await
            .unwrap();
        let old = store.pause_view(&target).await.revision.unwrap();
        store
            .pause(target.clone(), PauseReason::Http429)
            .await
            .unwrap();
        assert!(store.resume_pause(&target, &old).await.is_err());
        let current = store.pause_view(&target).await.revision.unwrap();
        let resumed = store.resume_pause(&target, &current).await.unwrap();
        assert_eq!(resumed.state, "not_paused");
        assert!(!resumed.can_resume);
        assert_ne!(resumed.revision.as_deref(), Some(current.as_str()));
        assert!(store.resume_pause(&target, &current).await.is_err());
        assert!(
            !store.allowed(&target).await.unwrap(),
            "resume cannot clear known wait"
        );
        assert!(store.is_paused(&other).await.unwrap());
        let after: String = sqlx::query_scalar("SELECT value FROM meta WHERE key=?")
            .bind(&target.key)
            .fetch_one(db.pool())
            .await
            .unwrap();
        assert_eq!(after, wait);
        sqlx::query("UPDATE meta SET value='{}' WHERE key=?")
            .bind(key(&other))
            .execute(db.pool())
            .await
            .unwrap();
        assert!(Cooldowns::new(db.clone()).allowed(&other).await.is_err());
        store.drain(Duration::from_secs(2)).await.unwrap();
        db.pool().close().await;
    }
}
