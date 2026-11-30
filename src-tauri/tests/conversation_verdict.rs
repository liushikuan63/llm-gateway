use llm_gateway_lib::{
    audit::RequestFilter,
    db::{
        repo::{conversation_feedback as tasks, request_feedback as feedback},
        Db,
    },
};
use serde_json::json;

// The owned matrix keeps identity, window and status coordinates independent.
#[allow(clippy::too_many_arguments)]
async fn insert(
    db: &Db,
    sid: Option<&str>,
    key: Option<&str>,
    account: &str,
    principal: &str,
    profile: &str,
    ts: i64,
    status: i64,
) -> i64 {
    let trace = "123456789abcdef0123456789abcdef01";
    let marker = json!([{"provider_id":"owned-provider","model":"configured-model","attempt":1,"trace_id":trace,
 "native_exact":{"version":1,"profile_id":profile,"account_id":account,"principal_hash":principal,
 "source_function":"chat_v3","attempt":1,"upstream_post_started":true,"usage_evidence":{"state":"missing"},"scalar_usage_placeholder":true,"price_status":"unknown","price_evidence":null}}]);
    let decision = json!({"schema_version":2,"kind":"exact_selection","phase":"native_exact_selected","captured_at_unix_ms":1,"configured_strategy":"priority","personal_test":false,"classifier":null,"intent":null,"sticky":null,"sticky_unavailable":false,"active_promoted":false,"free_selector":false,"cascade_order_applied":false,"total_candidates":1,"truncated":false,"omitted_candidates":0,"score_state":"not_applicable","candidates":[{"ordinal":0,"target":{"provider_id":"owned-provider","model_alias":"alias","configured_upstream":"configured-model","exact_match":true}}]});
    sqlx::query_scalar("INSERT INTO requests(ts,session_id,client,access_key_id,requested_model,routed_provider,routed_model,status,trace_id,route_intent,route_decision_json,attempts_json) VALUES(?,?,?,?,?,?,?,?,?,'native_exact',?,?) RETURNING id")
 .bind(ts).bind(sid).bind(key.map(|k|format!("remote-key:{k}")).unwrap_or_else(||"desktop-chat".into())).bind(key).bind("owned-provider:alias").bind("owned-provider").bind("configured-model").bind(status).bind(trace).bind(decision.to_string()).bind(marker.to_string()).fetch_one(db.pool()).await.unwrap()
}
async fn label(db: &Db, id: i64, outcome: Option<&str>, revision: i64) {
    feedback::set(
        db.pool(),
        feedback::FeedbackInput {
            request_id: id,
            expected_revision: revision,
            confirmed_class: None,
            outcome: outcome.map(str::to_owned),
        },
    )
    .await
    .unwrap();
}
fn principal(c: char) -> String {
    c.to_string().repeat(64)
}

#[tokio::test]
async fn manual_verdict_is_explicit_revisioned_and_membership_bound() {
    let db = Db::connect_in_memory().await.unwrap();
    let a = insert(
        &db,
        Some("owned-task"),
        None,
        "owned-slot",
        &principal('a'),
        "cn-web-raw-v1",
        100,
        200,
    )
    .await;
    label(&db, a, Some("met_need"), 0).await;
    let task = tasks::summary(db.pool(), &RequestFilter::default(), None)
        .await
        .unwrap()
        .tasks
        .remove(0)
        .task;
    let first = tasks::get_verdict(db.pool(), &task).await.unwrap();
    assert_eq!(first.revision, 0);
    assert_eq!(first.state, "unreviewed");
    assert!(first.outcome.is_none());
    let config_before: Vec<(String, String)> =
        sqlx::query_as("SELECT key,value FROM meta ORDER BY key")
            .fetch_all(db.pool())
            .await
            .unwrap();
    let save = tasks::VerdictInput {
        task: task.clone(),
        expected_revision: 0,
        membership: first.membership.clone(),
        outcome: Some(tasks::VerdictOutcome::DidNotMeetNeed),
    };
    let saved = tasks::set_verdict(db.pool(), save.clone()).await.unwrap();
    assert_eq!(saved.revision, 1);
    assert_eq!(saved.state, "reviewed");
    assert_eq!(saved.outcome, Some(tasks::VerdictOutcome::DidNotMeetNeed));
    assert!(matches!(
        tasks::set_verdict(db.pool(), save).await,
        Err(tasks::TaskError::TaskConflict)
    ));
    assert_eq!(
        feedback::get(db.pool(), a)
            .await
            .unwrap()
            .outcome
            .as_deref(),
        Some("met_need")
    );
    let b = insert(
        &db,
        Some("owned-task"),
        None,
        "owned-slot",
        &principal('a'),
        "cn-web-raw-v1",
        101,
        499,
    )
    .await;
    let continued = tasks::get_verdict(db.pool(), &task).await.unwrap();
    assert_eq!(continued.state, "continued");
    assert_eq!(continued.outcome, saved.outcome);
    assert_ne!(continued.membership, saved.membership);
    assert!(matches!(
        tasks::set_verdict(
            db.pool(),
            tasks::VerdictInput {
                task: task.clone(),
                expected_revision: 1,
                membership: saved.membership,
                outcome: None
            }
        )
        .await,
        Err(tasks::TaskError::TaskConflict)
    ));
    let clear = tasks::VerdictInput {
        task: task.clone(),
        expected_revision: 1,
        membership: continued.membership.clone(),
        outcome: None,
    };
    let (x, y) = tokio::join!(
        tasks::set_verdict(db.pool(), clear.clone()),
        tasks::set_verdict(db.pool(), clear)
    );
    assert_ne!(x.is_ok(), y.is_ok());
    let cleared = tasks::get_verdict(db.pool(), &task).await.unwrap();
    assert_eq!(cleared.revision, 2);
    assert_eq!(cleared.state, "unreviewed");
    assert!(cleared.outcome.is_none());
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM conversation_verdict_revisions")
        .fetch_one(db.pool())
        .await
        .unwrap();
    assert_eq!(n, 2);
    let other = insert(
        &db,
        Some("owned-task"),
        None,
        "other-slot",
        &principal('b'),
        "cn-web-raw-v1",
        102,
        200,
    )
    .await;
    let summary = tasks::summary(db.pool(), &RequestFilter::default(), None)
        .await
        .unwrap();
    let other_task = summary
        .tasks
        .iter()
        .find(|v| v.task != task)
        .unwrap()
        .task
        .clone();
    assert!(tasks::get_verdict(db.pool(), &other_task)
        .await
        .unwrap()
        .outcome
        .is_none());
    let mut wrong = task.clone();
    wrong.session_id = "another-session".into();
    assert!(tasks::get_verdict(db.pool(), &wrong).await.is_err());
    assert_eq!(
        config_before,
        sqlx::query_as::<_, (String, String)>("SELECT key,value FROM meta ORDER BY key")
            .fetch_all(db.pool())
            .await
            .unwrap(),
        "feedback cannot alter routing configuration or weights"
    );
    sqlx::query("DELETE FROM requests WHERE id=?")
        .bind(a)
        .execute(db.pool())
        .await
        .unwrap();
    assert_eq!(
        tasks::get_verdict(db.pool(), &task).await.unwrap().revision,
        0,
        "deleting the original anchor invalidates all attached verdicts"
    );
    let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM requests WHERE id IN (?,?)")
        .bind(b)
        .bind(other)
        .fetch_one(db.pool())
        .await
        .unwrap();
    assert_eq!(count, 2);
}

#[tokio::test]
async fn verdict_survives_owned_database_reopen_without_backfill() {
    let directory = std::env::temp_dir().join(format!(
        "llm-gateway-owned-verdict-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join(format!("{}.sqlite", uuid::Uuid::new_v4()));
    let db = Db::connect_path(&path).await.unwrap();
    insert(
        &db,
        Some("owned-reopen"),
        None,
        "owned-slot",
        &principal('a'),
        "cn-web-raw-v1",
        100,
        503,
    )
    .await;
    let task = tasks::summary(db.pool(), &RequestFilter::default(), None)
        .await
        .unwrap()
        .tasks
        .remove(0)
        .task;
    let v = tasks::get_verdict(db.pool(), &task).await.unwrap();
    let saved = tasks::set_verdict(
        db.pool(),
        tasks::VerdictInput {
            task: task.clone(),
            expected_revision: 0,
            membership: v.membership,
            outcome: Some(tasks::VerdictOutcome::Unsure),
        },
    )
    .await
    .unwrap();
    db.pool().close().await;
    drop(db);
    let reopened = Db::connect_path(&path).await.unwrap();
    let read = tasks::get_verdict(reopened.pool(), &task).await.unwrap();
    assert_eq!(read.revision, 1);
    assert_eq!(read.outcome, saved.outcome);
    assert_eq!(read.membership, saved.membership);
    assert!(serde_json::from_value::<tasks::VerdictInput>(json!({"task":task,"expected_revision":1,"membership":read.membership,"outcome":"met_need","source":"supplier_verified"})).is_err());
    assert!(serde_json::from_value::<tasks::VerdictInput>(
        json!({"task":task,"expected_revision":1,"membership":read.membership,"outcome":0})
    )
    .is_err());
    assert!(tasks::set_verdict(
        reopened.pool(),
        tasks::VerdictInput {
            task,
            expected_revision: -1,
            membership: read.membership,
            outcome: None
        }
    )
    .await
    .is_err());
    reopened.pool().close().await;
}

#[tokio::test]
async fn verdict_retention_cascade_does_not_rebind_after_wal_reopen() {
    let directory = std::env::temp_dir().join(format!(
        "llm-gateway-owned-verdict-retention-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir(&directory).unwrap();
    let path = directory.join("verdict.sqlite");
    let writer = Db::connect_path(&path).await.unwrap();
    let peer = Db::connect_path(&path).await.unwrap();
    let (a, b) = (principal('a'), principal('b'));
    let now = chrono::Utc::now().timestamp();
    let seed = |subject, ts| {
        insert(
            &writer,
            Some("owned-retention-session"),
            None,
            "owned-slot",
            subject,
            "cn-web-raw-v1",
            ts,
            200,
        )
    };
    let expired = seed(&a, now - 3 * 86400).await;
    let filter = RequestFilter::default();
    let task = tasks::summary(writer.pool(), &filter, None)
        .await
        .unwrap()
        .tasks
        .remove(0)
        .task;
    let reviewed = tasks::set_verdict(
        writer.pool(),
        tasks::VerdictInput {
            task: task.clone(),
            expected_revision: 0,
            membership: tasks::get_verdict(writer.pool(), &task)
                .await
                .unwrap()
                .membership,
            outcome: Some(tasks::VerdictOutcome::MetNeed),
        },
    )
    .await
    .unwrap();
    let retained = seed(&a, now - 3600).await;
    let foreign = seed(&b, now - 1800).await;
    label(&writer, retained, Some("unsure"), 0).await;
    let other = tasks::summary(peer.pool(), &filter, None)
        .await
        .unwrap()
        .tasks
        .into_iter()
        .find(|item| item.last_request_id == foreign)
        .unwrap()
        .task;
    assert_eq!(other.session_id, task.session_id);
    assert_ne!(other.group_id, task.group_id);
    let other_saved = tasks::set_verdict(
        peer.pool(),
        tasks::VerdictInput {
            task: other.clone(),
            expected_revision: 0,
            membership: tasks::get_verdict(peer.pool(), &other)
                .await
                .unwrap()
                .membership,
            outcome: Some(tasks::VerdictOutcome::DidNotMeetNeed),
        },
    )
    .await
    .unwrap();
    let continued = tasks::get_verdict(peer.pool(), &task).await.unwrap();
    assert_eq!(continued.state, "continued");
    assert_eq!(continued.evaluated_membership, Some(reviewed.membership));
    assert_eq!(continued.through_request_id, retained);
    let edit = tasks::VerdictInput {
        task: task.clone(),
        expected_revision: 1,
        membership: continued.membership,
        outcome: Some(tasks::VerdictOutcome::Unsure),
    };
    let (left, right) = tokio::join!(
        tasks::set_verdict(writer.pool(), edit.clone()),
        tasks::set_verdict(peer.pool(), edit.clone()),
    );
    let revised = match (left, right) {
        (Ok(v), Err(tasks::TaskError::TaskConflict))
        | (Err(tasks::TaskError::TaskConflict), Ok(v)) => v,
        results => panic!("one revision must commit and one must conflict: {results:?}"),
    };
    assert_eq!(revised.revision, 2);
    assert_eq!(revised.state, "reviewed");
    llm_gateway_lib::db::repo::purge_old_requests(peer.pool(), 1)
        .await
        .unwrap();
    writer.pool().close().await;
    peer.pool().close().await;
    drop((writer, peer));

    let reopened = Db::connect_path(&path).await.unwrap();
    let pool = reopened.pool();
    let retained_ids: Vec<i64> = sqlx::query_scalar("SELECT id FROM requests ORDER BY id")
        .fetch_all(pool)
        .await
        .unwrap();
    assert!(expired < retained);
    assert_eq!(retained_ids, [retained, foreign]);
    let remaining: Vec<(String, i64, i64)> = sqlx::query_as(
        "SELECT group_id,revision,anchor_request_id FROM conversation_verdict_revisions",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert_eq!(remaining, [(other.group_id.clone(), 1, foreign)]);
    let reset = tasks::get_verdict(pool, &task).await.unwrap();
    assert_eq!(
        (reset.revision, reset.state, reset.outcome),
        (0, "unreviewed", None)
    );
    assert_ne!(reset.membership, edit.membership);
    assert_eq!(reset.through_request_id, retained);
    assert_eq!(
        feedback::get(pool, retained)
            .await
            .unwrap()
            .outcome
            .as_deref(),
        Some("unsure")
    );
    let foreign_view = tasks::get_verdict(pool, &other).await.unwrap();
    assert_eq!(
        serde_json::to_value(&foreign_view).unwrap(),
        serde_json::to_value(&other_saved).unwrap()
    );
    let stale = tasks::VerdictInput {
        expected_revision: 0,
        ..edit
    };
    assert!(matches!(
        tasks::set_verdict(pool, stale.clone()).await,
        Err(tasks::TaskError::TaskConflict)
    ));
    let replacement = tasks::set_verdict(
        pool,
        tasks::VerdictInput {
            membership: reset.membership,
            ..stale
        },
    )
    .await
    .unwrap();
    assert_eq!(replacement.revision, 1);
    assert_eq!(replacement.state, "reviewed");
    assert_eq!(replacement.through_request_id, retained);
    let anchor: i64 = sqlx::query_scalar(
        "SELECT anchor_request_id FROM conversation_verdict_revisions WHERE group_id=?",
    )
    .bind(&task.group_id)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(anchor, retained);
    assert_eq!(
        sqlx::query_scalar::<_, String>("PRAGMA quick_check")
            .fetch_one(pool)
            .await
            .unwrap(),
        "ok"
    );
    pool.close().await;
}

#[tokio::test]
async fn stale_verdict_rejects_through_request_before_its_anchor() {
    let db = Db::connect_in_memory().await.unwrap();
    let earlier = insert(
        &db,
        Some("owned-earlier"),
        None,
        "slot",
        &principal('a'),
        "cn-web-raw-v1",
        100,
        200,
    )
    .await;
    let anchor = insert(
        &db,
        Some("owned-inverted"),
        None,
        "slot",
        &principal('a'),
        "cn-web-raw-v1",
        200,
        200,
    )
    .await;
    let task = tasks::summary(db.pool(), &RequestFilter::default(), None)
        .await
        .unwrap()
        .tasks
        .into_iter()
        .find(|task| task.task.session_id == "owned-inverted")
        .unwrap()
        .task;
    let current = tasks::get_verdict(db.pool(), &task).await.unwrap();
    assert_eq!(current.through_request_id, anchor);
    let saved = tasks::set_verdict(
        db.pool(),
        tasks::VerdictInput {
            task: task.clone(),
            expected_revision: 0,
            membership: current.membership,
            outcome: Some(tasks::VerdictOutcome::MetNeed),
        },
    )
    .await
    .unwrap();
    insert(
        &db,
        Some("owned-inverted"),
        None,
        "slot",
        &principal('a'),
        "cn-web-raw-v1",
        300,
        200,
    )
    .await;
    let continued = tasks::get_verdict(db.pool(), &task).await.unwrap();
    assert_ne!(continued.membership, saved.membership);
    assert_eq!(continued.state, "continued");
    assert!(earlier < anchor);

    let changed = sqlx::query(
        "UPDATE conversation_verdict_revisions SET through_request_id=? WHERE group_id=?",
    )
    .bind(earlier)
    .bind(&task.group_id)
    .execute(db.pool())
    .await
    .unwrap();
    assert_eq!(changed.rows_affected(), 1);
    assert!(matches!(
        tasks::get_verdict(db.pool(), &task).await,
        Err(tasks::TaskError::TaskStorageFailed)
    ));
}

#[tokio::test]
async fn corrupt_sqlite_values_are_closed_errors() {
    for (column, value) in [
        ("revision", "1.5"),
        ("revision", "X'01'"),
        ("recorded_at_ms", "1.5"),
        ("through_request_id", "1.5"),
        ("anchor_request_id", "1.5"),
        ("outcome", "X'01'"),
        ("source", "X'01'"),
        ("membership", "X'01'"),
    ] {
        let db = Db::connect_in_memory().await.unwrap();
        insert(
            &db,
            Some("owned-corrupt"),
            None,
            "slot",
            &principal('a'),
            "cn-web-raw-v1",
            100,
            200,
        )
        .await;
        let task = tasks::summary(db.pool(), &RequestFilter::default(), None)
            .await
            .unwrap()
            .tasks
            .remove(0)
            .task;
        let v = tasks::get_verdict(db.pool(), &task).await.unwrap();
        tasks::set_verdict(
            db.pool(),
            tasks::VerdictInput {
                task: task.clone(),
                expected_revision: 0,
                membership: v.membership,
                outcome: Some(tasks::VerdictOutcome::MetNeed),
            },
        )
        .await
        .unwrap();
        let bad = format!("UPDATE conversation_verdict_revisions SET {column}={value}");
        if [
            "revision",
            "recorded_at_ms",
            "through_request_id",
            "anchor_request_id",
        ]
        .contains(&column)
        {
            assert!(
                sqlx::query(&bad).execute(db.pool()).await.is_err(),
                "new schema rejects invalid numeric storage"
            );
        }
        sqlx::query("PRAGMA ignore_check_constraints=ON")
            .execute(db.pool())
            .await
            .unwrap();
        sqlx::query("PRAGMA foreign_keys=OFF")
            .execute(db.pool())
            .await
            .unwrap();
        sqlx::query(&bad).execute(db.pool()).await.unwrap();
        assert!(
            matches!(
                tasks::get_verdict(db.pool(), &task).await,
                Err(tasks::TaskError::TaskStorageFailed)
            ),
            "corrupt {column} must return a closed error, never panic/truncate"
        );
        db.pool().close().await;
    }
}
