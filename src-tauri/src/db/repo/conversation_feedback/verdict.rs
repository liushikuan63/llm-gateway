//! Human final judgement on an observed conversation membership, never inferred.
use super::{scope, InputRow, TaskError, TaskRef, COLUMNS, JOIN, MAX_ROWS, MAX_SAFE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{Row, SqliteConnection, SqlitePool};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VerdictOutcome {
    MetNeed,
    DidNotMeetNeed,
    Unsure,
}
impl VerdictOutcome {
    fn code(&self) -> &'static str {
        match self {
            Self::MetNeed => "met_need",
            Self::DidNotMeetNeed => "did_not_meet_need",
            Self::Unsure => "unsure",
        }
    }
}
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VerdictInput {
    pub task: TaskRef,
    pub expected_revision: i64,
    pub membership: String,
    pub outcome: Option<VerdictOutcome>,
}
#[derive(Debug, Clone, Serialize)]
pub struct VerdictView {
    pub task: TaskRef,
    pub revision: i64,
    pub outcome: Option<VerdictOutcome>,
    pub source: Option<&'static str>,
    pub recorded_at_ms: Option<i64>,
    pub evaluated_membership: Option<String>,
    pub membership: String,
    pub through_request_id: i64,
    pub state: &'static str,
}
struct Identity {
    membership: String,
    anchor: i64,
    through: i64,
    members: Vec<i64>,
}
async fn identity(conn: &mut SqliteConnection, task: &TaskRef) -> Result<Identity, TaskError> {
    scope::validate_task(task)?;
    let rows = sqlx::query(&format!(
        "SELECT {COLUMNS} {JOIN} WHERE r.session_id=? ORDER BY r.id LIMIT {}",
        MAX_ROWS + 1
    ))
    .bind(&task.session_id)
    .fetch_all(&mut *conn)
    .await
    .map_err(|_| TaskError::TaskStorageFailed)?;
    if rows.len() > MAX_ROWS {
        return Err(TaskError::TaskSummaryLimitExceeded);
    }
    let mut ids = Vec::new();
    for row in rows {
        let row = InputRow::read(&row)?;
        if scope::extract(&row).is_ok_and(|key| key.task_ref() == *task) {
            ids.push(row.id);
        }
    }
    let (Some(anchor), Some(through)) = (ids.first(), ids.last()) else {
        return Err(TaskError::TaskUnavailable);
    };
    let bytes = serde_json::to_vec(&("conversation-verdict-membership-v1", task, &ids))
        .map_err(|_| TaskError::TaskInvalidInput)?;
    let (anchor, through) = (*anchor, *through);
    Ok(Identity {
        membership: format!("{:x}", Sha256::digest(bytes)),
        anchor,
        through,
        members: ids,
    })
}
async fn read_on(
    conn: &mut SqliteConnection,
    task: &TaskRef,
    id: &Identity,
) -> Result<VerdictView, TaskError> {
    let row=sqlx::query("SELECT revision,session_id,membership,anchor_request_id,through_request_id,outcome,source,recorded_at_ms,typeof(revision) AS revision_type,typeof(anchor_request_id) AS anchor_type,typeof(through_request_id) AS through_type,typeof(recorded_at_ms) AS recorded_type FROM conversation_verdict_revisions WHERE group_id=? ORDER BY revision DESC LIMIT 1")
        .bind(&task.group_id).fetch_optional(&mut *conn).await.map_err(|_|TaskError::TaskStorageFailed)?;
    let mut view = VerdictView {
        task: task.clone(),
        revision: 0,
        outcome: None,
        source: None,
        recorded_at_ms: None,
        evaluated_membership: None,
        membership: id.membership.clone(),
        through_request_id: id.through,
        state: "unreviewed",
    };
    if let Some(r) = row {
        for field in [
            "revision_type",
            "anchor_type",
            "through_type",
            "recorded_type",
        ] {
            if r.try_get::<String, _>(field)
                .map_err(|_| TaskError::TaskStorageFailed)?
                != "integer"
            {
                return Err(TaskError::TaskStorageFailed);
            }
        }
        let revision: i64 = r
            .try_get("revision")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let session: String = r
            .try_get("session_id")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let membership: String = r
            .try_get("membership")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let anchor: i64 = r
            .try_get("anchor_request_id")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let recorded: i64 = r
            .try_get("recorded_at_ms")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let through: i64 = r
            .try_get("through_request_id")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let source: String = r
            .try_get("source")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let raw: Option<String> = r
            .try_get("outcome")
            .map_err(|_| TaskError::TaskStorageFailed)?;
        let outcome = match raw.as_deref() {
            None => None,
            Some("met_need") => Some(VerdictOutcome::MetNeed),
            Some("did_not_meet_need") => Some(VerdictOutcome::DidNotMeetNeed),
            Some("unsure") => Some(VerdictOutcome::Unsure),
            _ => return Err(TaskError::TaskStorageFailed),
        };
        if session != task.session_id
            || !(1..=MAX_SAFE).contains(&revision)
            || !(0..=MAX_SAFE).contains(&recorded)
            || !(1..=MAX_SAFE).contains(&through)
            || source != "local_user"
            || !scope::hex(&membership, 64)
            || !id.members.contains(&anchor)
            || through < anchor
            || membership == id.membership && through != id.through
        {
            return Err(TaskError::TaskStorageFailed);
        }
        view.revision = revision;
        view.source = Some("local_user");
        view.recorded_at_ms = Some(recorded);
        view.evaluated_membership = Some(membership.clone());
        view.outcome = outcome;
        view.state = if membership != id.membership {
            "continued"
        } else if view.outcome.is_none() {
            "unreviewed"
        } else {
            "reviewed"
        };
    }
    Ok(view)
}
pub async fn get_verdict(pool: &SqlitePool, task: &TaskRef) -> Result<VerdictView, TaskError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| TaskError::TaskStorageFailed)?;
    let id = identity(&mut tx, task).await?;
    let view = read_on(&mut tx, task, &id).await?;
    tx.commit()
        .await
        .map_err(|_| TaskError::TaskStorageFailed)?;
    Ok(view)
}
pub async fn set_verdict(pool: &SqlitePool, input: VerdictInput) -> Result<VerdictView, TaskError> {
    if !(0..MAX_SAFE).contains(&input.expected_revision) || !scope::hex(&input.membership, 64) {
        return Err(TaskError::TaskInvalidInput);
    }
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| TaskError::TaskStorageFailed)?;
    let id = identity(&mut tx, &input.task).await?;
    if id.membership != input.membership {
        return Err(TaskError::TaskConflict);
    }
    let current = read_on(&mut tx, &input.task, &id).await?;
    if current.revision != input.expected_revision {
        return Err(TaskError::TaskConflict);
    }
    let anchor:i64=sqlx::query_scalar("SELECT anchor_request_id FROM conversation_verdict_revisions WHERE group_id=? ORDER BY revision DESC LIMIT 1")
        .bind(&input.task.group_id).fetch_optional(&mut *tx).await.map_err(|_|TaskError::TaskStorageFailed)?.unwrap_or(id.anchor);
    let recorded = chrono::Utc::now().timestamp_millis();
    let result=sqlx::query("INSERT INTO conversation_verdict_revisions(group_id,revision,session_id,anchor_request_id,membership,through_request_id,outcome,source,recorded_at_ms) SELECT ?,?,?,?,?,?,?,'local_user',? WHERE COALESCE((SELECT MAX(revision) FROM conversation_verdict_revisions WHERE group_id=?),0)=?")
        .bind(&input.task.group_id).bind(input.expected_revision+1).bind(&input.task.session_id).bind(anchor).bind(&id.membership).bind(id.through).bind(input.outcome.as_ref().map(VerdictOutcome::code)).bind(recorded).bind(&input.task.group_id).bind(input.expected_revision).execute(&mut *tx).await
        .map_err(|e| match e.as_database_error().and_then(|e|e.code()).as_deref(){Some("5"|"517"|"SQLITE_BUSY")=>TaskError::TaskConflict,_=>TaskError::TaskStorageFailed})?;
    if result.rows_affected() != 1 {
        return Err(TaskError::TaskConflict);
    }
    let view = read_on(&mut tx, &input.task, &id).await?;
    tx.commit()
        .await
        .map_err(|_| TaskError::TaskStorageFailed)?;
    Ok(view)
}
