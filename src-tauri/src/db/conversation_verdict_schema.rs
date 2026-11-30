//! Additive local human verdicts. No audit backfill, weights or request edits.
pub(crate) const SCHEMA: &[(&str, &str)] = &[(
    "conversation_verdict_revisions",
    r#"
CREATE TABLE IF NOT EXISTS conversation_verdict_revisions (
 group_id TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision BETWEEN 1 AND 9007199254740991),
 session_id TEXT NOT NULL,
 anchor_request_id INTEGER NOT NULL REFERENCES requests(id) ON DELETE CASCADE CHECK(typeof(anchor_request_id)='integer'),
 membership TEXT NOT NULL CHECK(length(membership)=64),
 through_request_id INTEGER NOT NULL CHECK(typeof(through_request_id)='integer' AND through_request_id BETWEEN 1 AND 9007199254740991),
 outcome TEXT CHECK(outcome IS NULL OR outcome IN ('met_need','did_not_meet_need','unsure')),
 source TEXT NOT NULL CHECK(source='local_user'),
 recorded_at_ms INTEGER NOT NULL CHECK(typeof(recorded_at_ms)='integer' AND recorded_at_ms BETWEEN 0 AND 9007199254740991),
 PRIMARY KEY(group_id,revision)
);
"#,
)];
