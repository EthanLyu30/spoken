"""Adopt the unversioned Spoken schema in place and initialize fresh databases."""

from alembic import op
import sqlalchemy as sa

from migrations import SchemaMismatch

revision = "20261226_01"
down_revision = None
branch_labels = None
depends_on = None

# Only columns added by earlier releases are recoverable on an existing table.
# A missing base column is an unknown schema, not permission to stamp it current.
_ADDITIONS = {
    "words": {
        "client_id", "box", "due_at", "last_reviewed", "topic", "familiarity", "source",
        "review_translation", "review_mask", "learning_pending",
    },
    "sessions": {"client_id", "client_session_id", "corrections", "custom", "scored"},
    "practice_records": {"client_id"},
    "users": {"display_name", "avatar_url", "auth_version", "email_verified_at"},
    "progress_owners": {"review_awards_window"},
    "word_retest_items": {"reinforcement_order", "reinforced"},
    "telemetry_records": {
        "error_type", "error_cause_type", "test_run_id", "guest_subject_hash", "received_at", "is_replay",
    },
    "product_feedback": {
        "guest_owner_digest", "ai_attempt_at", "verification_mail_attempt_at",
        "payout_recorded_at", "payout_recorded_by", "payout_reference",
        "owner_mail_started_at", "result_mail_started_at", "result_mail_ai_text",
    },
}
_LEGACY_DEFAULTS = {
    "client_id": "anon", "box": "0", "display_name": "", "avatar_url": "", "auth_version": "",
}


def _partial_indexes(table, indexes):
    conn = op.get_bind()
    if conn.dialect.name == "sqlite":
        # SQLite's catalog flag survives predicates the SQL text parser
        # cannot recover, such as WHERE(...) without a separating space.
        return set(conn.exec_driver_sql(
            "SELECT name FROM pragma_index_list(?) WHERE partial", (table.name,)
        ).scalars())
    return {index["name"] for index in indexes
            if index.get("dialect_options", {}).get("postgresql_where") is not None}


def _adopt(table, columns, indexes, primary_key, unique_constraints):
    existing = {col["name"]: col for col in columns}
    missing = set(table.c.keys()) - existing.keys()
    unsupported = missing - _ADDITIONS.get(table.name, set())
    if unsupported:
        raise SchemaMismatch(f"Unsupported baseline for {table.name}, missing {sorted(unsupported)}")
    if primary_key["constrained_columns"] != table.primary_key.columns.keys():
        raise SchemaMismatch(f"Incompatible primary key for {table.name}")
    if op.get_bind().dialect.name == "postgresql":
        # PostgreSQL needs SERIAL or IDENTITY for inserts that omit id.
        # The progress_migrations.version key is supplied explicitly.
        auto = table.autoincrement_column
        if auto is not None and auto.name == "id" and not existing["id"].get("autoincrement"):
            raise SchemaMismatch(f"Missing ID generator for {table.name}")

    # Unconditional upserts can use an equivalent full unique index. Its
    # name and column order may differ from the original table constraint.
    partial = _partial_indexes(table, indexes)
    unique_keys = {frozenset(key["column_names"]) for key in unique_constraints}
    unique_keys.update(frozenset(index["column_names"]) for index in indexes
                       if index["unique"] and index["name"] not in partial)
    for constraint in table.constraints:
        if isinstance(constraint, sa.UniqueConstraint) and frozenset(constraint.columns.keys()) not in unique_keys:
            raise SchemaMismatch(f"Missing unique key for {table.name} on {constraint.columns.keys()}")

    for col in table.c:
        if col.name in missing:
            default = col.server_default.arg if col.server_default is not None else _LEGACY_DEFAULTS.get(col.name)
            # Old SQLite records may have unknown dates. Keep them readable.
            op.add_column(table.name, sa.Column(col.name, col.type, server_default=default,
                                                nullable=col.nullable or col.name == "due_at"))

    if table.name == "words" and "due_at" in missing:
        op.execute("UPDATE words SET due_at = created_at WHERE due_at IS NULL")
    if op.get_bind().dialect.name == "postgresql":
        text_col = {"words": "text", "learning_events": "word_text"}.get(table.name)
        if text_col and getattr(existing[text_col]["type"], "length", None) == 128:
            op.alter_column(table.name, text_col, type_=sa.String(600))

    by_name = {index["name"]: index for index in indexes}
    for index in table.indexes:
        previous = by_name.get(index.name)
        if previous is None:
            index.create(op.get_bind())
        elif (index.name in partial or previous["column_names"] != index.columns.keys()
              or bool(previous["unique"]) != index.unique):
            raise SchemaMismatch(f"Incompatible existing index {index.name}")


def upgrade() -> None:
    conn = op.get_bind()
    inspector = sa.inspect(conn)
    snapshot = _schema()
    existing = set(inspector.get_table_names()) - {"alembic_version"}
    if existing and existing.isdisjoint(snapshot.tables):
        raise SchemaMismatch("No Spoken tables found in a nonempty database")
    tables = list(existing.intersection(snapshot.tables))
    columns = inspector.get_multi_columns(filter_names=tables) if tables else {}
    indexes = inspector.get_multi_indexes(filter_names=tables) if tables else {}
    primary_keys = inspector.get_multi_pk_constraint(filter_names=tables) if tables else {}
    unique_constraints = inspector.get_multi_unique_constraints(filter_names=tables) if tables else {}
    for table in snapshot.sorted_tables:
        if table.name in existing:
            key = (None, table.name)
            _adopt(table, columns[key], indexes[key], primary_keys[key], unique_constraints[key])
        else:
            table.create(conn)

    if "product_feedback" in existing:
        op.execute(
            "UPDATE product_feedback SET status = 'needs_reconciliation' "
            "WHERE status = 'ready_to_pay' AND removed_at IS NOT NULL AND wechat IS NULL"
        )
    if "words" in existing:
        from app.services.word_index import backfill_review_masks

        backfill_review_masks(conn)
    if not conn.exec_driver_sql("SELECT 1 FROM progress_migrations WHERE version = 1").scalar():
        from app.services.progress import backfill_progress

        backfill_progress(conn)


def downgrade() -> None:
    raise RuntimeError("The baseline preserves existing user data and cannot be dropped.")


def _schema() -> sa.MetaData:
    """Frozen baseline. Later model changes must go in new revisions."""
    metadata = sa.MetaData()
    sa.Table('admin_bootstraps', metadata,
        sa.Column('email_digest', sa.String(64), nullable=False),
        sa.Column('user_id', sa.Integer(), nullable=True),
        sa.PrimaryKeyConstraint('email_digest'),
    )
    sa.Table('earned_badges', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('badge_key', sa.String(40), nullable=False),
        sa.Column('earned_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('client_id', 'badge_key'),
    )
    sa.Table('feedback_pilots', metadata,
        sa.Column('id', sa.String(32), nullable=False),
        sa.Column('committed_amount', sa.Integer(), nullable=False),
        sa.CheckConstraint('committed_amount BETWEEN 0 AND 200'),
        sa.PrimaryKeyConstraint('id'),
    )
    sa.Table('guest_claims', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('owner_id', sa.String(64), nullable=False),
        sa.Column('claimed_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('client_id'),
        sa.Index('ix_guest_claims_owner_id', 'owner_id'),
    )
    sa.Table('learning_events', metadata,
        sa.Column('event_key', sa.String(80), nullable=False),
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('event_type', sa.String(24), nullable=False),
        sa.Column('source_id', sa.Integer(), nullable=True),
        sa.Column('client_session_id', sa.String(64), nullable=True),
        sa.Column('occurred_at', sa.DateTime(), nullable=True),
        sa.Column('scenario_id', sa.String(64), nullable=True),
        sa.Column('kind', sa.String(24), nullable=True),
        sa.Column('score', sa.Float(), nullable=True),
        sa.Column('word_text', sa.String(600), nullable=True),
        sa.PrimaryKeyConstraint('event_key'),
        sa.Index('ix_learning_events_client_id', 'client_id'),
        sa.Index('ix_learning_events_owner_type_source', 'client_id', 'event_type', 'source_id'),
        sa.Index('uq_learning_session_receipt', 'client_id', 'client_session_id', unique=True),
    )
    sa.Table('monitoring_state', metadata,
        sa.Column('key', sa.String(48), nullable=False),
        sa.Column('at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('key'),
    )
    sa.Table('practice_records', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('kind', sa.String(24), nullable=False),
        sa.Column('score', sa.Float(), nullable=False),
        sa.Column('title', sa.String(200), nullable=False),
        sa.Column('detail', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_practice_records_client_id', 'client_id'),
        sa.Index('ix_practice_records_created_at', 'created_at'),
        sa.Index('ix_practice_records_kind', 'kind'),
    )
    sa.Table('practice_rewards', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('reward_key', sa.String(40), nullable=False),
        sa.Column('coins', sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint('client_id', 'reward_key'),
    )
    sa.Table('product_feedback', metadata,
        sa.Column('id', sa.String(24), nullable=False),
        sa.Column('request_digest', sa.String(64), nullable=False),
        sa.Column('owner_id', sa.Integer(), nullable=True),
        sa.Column('guest_owner_digest', sa.String(64), nullable=True),
        sa.Column('pilot_id', sa.String(32), nullable=True),
        sa.Column('category', sa.String(24), nullable=False),
        sa.Column('description', sa.Text(), nullable=False),
        sa.Column('source', sa.String(24), nullable=False),
        sa.Column('supplement', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('status', sa.String(24), nullable=False),
        sa.Column('ai_status', sa.String(24), nullable=False),
        sa.Column('ai_result', sa.Text(), nullable=False),
        sa.Column('ai_attempt_at', sa.DateTime(), nullable=True),
        sa.Column('review_note', sa.Text(), nullable=False),
        sa.Column('amount', sa.Integer(), nullable=False),
        sa.Column('claim_until', sa.DateTime(), nullable=True),
        sa.Column('wechat', sa.String(32), nullable=True),
        sa.Column('paid_at', sa.DateTime(), nullable=True),
        sa.Column('payout_recorded_at', sa.DateTime(), nullable=True),
        sa.Column('payout_recorded_by', sa.Integer(), nullable=True),
        sa.Column('payout_reference', sa.String(120), nullable=True),
        sa.Column('reviewed_at', sa.DateTime(), nullable=True),
        sa.Column('reviewer_id', sa.Integer(), nullable=True),
        sa.Column('email', sa.String(255), nullable=True),
        sa.Column('email_verified', sa.Boolean(), nullable=False),
        sa.Column('removed_at', sa.DateTime(), nullable=True),
        sa.Column('verify_sent_at', sa.DateTime(), nullable=True),
        sa.Column('verification_mail_status', sa.String(20), nullable=False),
        sa.Column('verification_mail_attempt_at', sa.DateTime(), nullable=True),
        sa.Column('owner_mail_attempt_at', sa.DateTime(), nullable=True),
        sa.Column('owner_mail_started_at', sa.DateTime(), nullable=True),
        sa.Column('result_mail_attempt_at', sa.DateTime(), nullable=True),
        sa.Column('result_mail_started_at', sa.DateTime(), nullable=True),
        sa.Column('result_mail_ai_text', sa.Text(), nullable=True),
        sa.Column('owner_mail_status', sa.String(20), nullable=False),
        sa.Column('result_mail_status', sa.String(20), nullable=False),
        sa.CheckConstraint('amount IN (0, 10, 25, 50)'),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_product_feedback_created_at', 'created_at'),
        sa.Index('ix_product_feedback_owner_id', 'owner_id'),
        sa.Index('ix_product_feedback_pilot_id', 'pilot_id'),
    )
    sa.Table('progress_migrations', metadata,
        sa.Column('version', sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint('version'),
    )
    sa.Table('progress_owners', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('review_awards_window', sa.String(128), nullable=True),
        sa.PrimaryKeyConstraint('client_id'),
    )
    sa.Table('request_receipts', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('operation', sa.String(24), nullable=False),
        sa.Column('client_request_id', sa.String(80), nullable=False),
        sa.Column('payload_hash', sa.String(64), nullable=False),
        sa.Column('source_id', sa.Integer(), nullable=False),
        sa.Column('event_key', sa.String(80), nullable=False),
        sa.Column('response_metadata', sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint('client_id', 'operation', 'client_request_id'),
    )
    sa.Table('scene_preparations', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('scene_key', sa.String(80), nullable=False),
        sa.Column('title', sa.String(160), nullable=False),
        sa.Column('revision', sa.Integer(), nullable=False),
        sa.Column('cues', sa.JSON(), nullable=False),
        sa.PrimaryKeyConstraint('client_id', 'scene_key'),
    )
    sa.Table('sessions', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('client_session_id', sa.String(64), nullable=True),
        sa.Column('scenario_id', sa.String(64), nullable=False),
        sa.Column('overall', sa.Integer(), nullable=False),
        sa.Column('scored', sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column('summary', sa.Text(), nullable=False),
        sa.Column('tip', sa.Text(), nullable=False),
        sa.Column('corrections', sa.JSON(), server_default='[]', nullable=False),
        sa.Column('custom', sa.JSON(none_as_null=True), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_sessions_client_id', 'client_id'),
        sa.Index('ix_sessions_created_at', 'created_at'),
        sa.Index('ix_sessions_scenario_id', 'scenario_id'),
        sa.Index('uq_sessions_owner_practice', 'client_id', 'client_session_id', unique=True),
    )
    sa.Table('site_visits', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('kind', sa.String(12), nullable=False),
        sa.Column('subject_hash', sa.String(64), nullable=False),
        sa.Column('first_seen_at', sa.DateTime(), nullable=False),
        sa.Column('last_seen_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('day', 'kind', 'subject_hash', name='uq_site_visit_day_subject'),
        sa.Index('ix_site_visits_last_seen_at', 'last_seen_at'),
    )
    sa.Table('telemetry_records', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('trace_id', sa.String(32), nullable=False),
        sa.Column('interaction_id', sa.String(32), nullable=True),
        sa.Column('started_at', sa.DateTime(), nullable=False),
        sa.Column('received_at', sa.DateTime(), nullable=True),
        sa.Column('is_replay', sa.Boolean(), nullable=True),
        sa.Column('operation', sa.String(120), nullable=False),
        sa.Column('source', sa.String(12), nullable=False),
        sa.Column('outcome', sa.String(16), nullable=False),
        sa.Column('duration_ms', sa.Float(), nullable=False),
        sa.Column('http_status', sa.Integer(), nullable=True),
        sa.Column('error_type', sa.String(100), nullable=True),
        sa.Column('error_cause_type', sa.String(100), nullable=True),
        sa.Column('test_run_id', sa.String(64), nullable=True),
        sa.Column('guest_subject_hash', sa.String(64), nullable=True),
        sa.Column('ttft_ms', sa.Float(), nullable=True),
        sa.Column('model', sa.String(100), nullable=True),
        sa.Column('input_tokens', sa.Integer(), nullable=True),
        sa.Column('output_tokens', sa.Integer(), nullable=True),
        sa.Column('release', sa.String(80), nullable=False),
        sa.Column('spans_json', sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_telemetry_records_interaction_id', 'interaction_id'),
        sa.Index('ix_telemetry_records_operation', 'operation'),
        sa.Index('ix_telemetry_records_source', 'source'),
        sa.Index('ix_telemetry_records_started_at', 'started_at'),
        sa.Index('ix_telemetry_records_test_run_id', 'test_run_id'),
        sa.Index('ix_telemetry_records_trace_id', 'trace_id', unique=True),
    )
    sa.Table('users', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('email', sa.String(255), nullable=False),
        sa.Column('password_hash', sa.String(255), nullable=False),
        sa.Column('display_name', sa.String(40), nullable=False),
        sa.Column('avatar_url', sa.Text(), nullable=False),
        sa.Column('auth_version', sa.String(32), nullable=False),
        sa.Column('email_verified_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_users_email', 'email', unique=True),
    )
    sa.Table('word_retests', metadata,
        sa.Column('id', sa.String(36), nullable=False),
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('client_id'),
    )
    sa.Table('word_topics', metadata,
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('name', sa.String(48), nullable=False),
        sa.PrimaryKeyConstraint('client_id', 'name'),
    )
    sa.Table('words', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('client_id', sa.String(64), nullable=False),
        sa.Column('text', sa.String(600), nullable=False),
        sa.Column('meaning', sa.Text(), nullable=False),
        sa.Column('review_translation', sa.Text(), nullable=True),
        sa.Column('review_mask', sa.SmallInteger(), nullable=True),
        sa.Column('example', sa.Text(), nullable=False),
        sa.Column('scenario_id', sa.String(64), nullable=False),
        sa.Column('source', sa.JSON(none_as_null=True), nullable=True),
        sa.Column('topic', sa.String(48), nullable=True),
        sa.Column('familiarity', sa.String(16), nullable=True),
        sa.Column('kind', sa.String(16), nullable=False),
        sa.Column('mastered', sa.Boolean(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('learning_pending', sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column('box', sa.Integer(), nullable=False),
        sa.Column('due_at', sa.DateTime(), nullable=False),
        sa.Column('last_reviewed', sa.DateTime(), nullable=True),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_words_client_id', 'client_id'),
        sa.Index('ix_words_created_at', 'created_at'),
        sa.Index('ix_words_due_at', 'due_at'),
        sa.Index('ix_words_kind', 'kind'),
        sa.Index('ix_words_text', 'text'),
    )
    sa.Table('account_actions', metadata,
        sa.Column('user_id', sa.Integer(), nullable=False),
        sa.Column('kind', sa.String(16), nullable=False),
        sa.Column('digest', sa.String(64), nullable=False),
        sa.Column('issued_at', sa.DateTime(), nullable=False),
        sa.Column('expires_at', sa.DateTime(), nullable=False),
        sa.Column('consumed_at', sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(['user_id'], ['users.id']),
        sa.PrimaryKeyConstraint('user_id', 'kind'),
        sa.UniqueConstraint('digest'),
    )
    sa.Table('admin_accounts', metadata,
        sa.Column('user_id', sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(['user_id'], ['users.id']),
        sa.PrimaryKeyConstraint('user_id'),
    )
    sa.Table('scores', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('session_id', sa.Integer(), nullable=False),
        sa.Column('key', sa.String(32), nullable=False),
        sa.Column('label_en', sa.String(64), nullable=False),
        sa.Column('label_zh', sa.String(64), nullable=False),
        sa.Column('score', sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(['session_id'], ['sessions.id']),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_scores_session_id', 'session_id'),
    )
    sa.Table('turns', metadata,
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('session_id', sa.Integer(), nullable=False),
        sa.Column('idx', sa.Integer(), nullable=False),
        sa.Column('role', sa.String(16), nullable=False),
        sa.Column('content', sa.Text(), nullable=False),
        sa.ForeignKeyConstraint(['session_id'], ['sessions.id']),
        sa.PrimaryKeyConstraint('id'),
        sa.Index('ix_turns_session_id', 'session_id'),
    )
    sa.Table('word_retest_items', metadata,
        sa.Column('retest_id', sa.String(36), nullable=False),
        sa.Column('position', sa.Integer(), nullable=False),
        sa.Column('word_id', sa.Integer(), nullable=False),
        sa.Column('word_created_at', sa.DateTime(), nullable=False),
        sa.Column('kind', sa.String(16), nullable=False),
        sa.Column('rating', sa.String(16), nullable=True),
        sa.Column('reinforcement_order', sa.String(32), nullable=True),
        sa.Column('reinforced', sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.ForeignKeyConstraint(['retest_id'], ['word_retests.id']),
        sa.PrimaryKeyConstraint('retest_id', 'position'),
    )
    return metadata
