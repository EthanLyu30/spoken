"""Database engine, session factory and FastAPI dependency.

SQLite by default (zero-config, easy for reviewers to reproduce). The URL can be
overridden with the ``DATABASE_URL`` env var (used by the test suite).
"""

from collections.abc import Iterator

from sqlalchemy import create_engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import get_settings
from app.core.performance import MeasuredSession, install_sql_timings


class Base(DeclarativeBase):
    pass


_url = get_settings().database_url
_connect_args = {"check_same_thread": False} if _url.startswith("sqlite") else {}
# Managed databases may terminate idle connections while the app stays alive.
# Check on checkout; never replay an application transaction after failure.
# Remote Postgres benefits from a slightly larger LIFO pool: the most recently
# used connection is already warm, and a bounded wait prevents an exhausted
# pool from hanging a request for SQLAlchemy's 30 s default.
_pool_options = {} if _url.startswith("sqlite") else {
    "pool_size": 10,
    "max_overflow": 20,
    "pool_recycle": 300,
    "pool_use_lifo": True,
    "pool_timeout": 10,
}
engine = create_engine(
    _url, connect_args=_connect_args, future=True, pool_pre_ping=True, **_pool_options
)
install_sql_timings()
SessionLocal = sessionmaker(
    bind=engine, autoflush=False, expire_on_commit=False, class_=MeasuredSession
)


def _migrate_sqlite() -> None:
    """Add columns introduced after a table first shipped (SQLite only).

    ``create_all`` never alters an existing table, so a dev database created
    before the spaced-repetition fields would be missing them. Add any missing
    columns in place so existing word bags keep working.
    """
    if not _url.startswith("sqlite"):
        return

    _CID = "ADD COLUMN client_id VARCHAR(64) NOT NULL DEFAULT 'anon'"
    additions = {
        "words": {
            "box": "ALTER TABLE words ADD COLUMN box INTEGER NOT NULL DEFAULT 0",
            "due_at": "ALTER TABLE words ADD COLUMN due_at DATETIME",
            "last_reviewed": "ALTER TABLE words ADD COLUMN last_reviewed DATETIME",
            "client_id": f"ALTER TABLE words {_CID}",
            "topic": "ALTER TABLE words ADD COLUMN topic VARCHAR(48)",
            "familiarity": "ALTER TABLE words ADD COLUMN familiarity VARCHAR(16)",
            "source": "ALTER TABLE words ADD COLUMN source JSON",
            "review_translation": "ALTER TABLE words ADD COLUMN review_translation TEXT",
            "review_mask": "ALTER TABLE words ADD COLUMN review_mask SMALLINT",
            "learning_pending": "ALTER TABLE words ADD COLUMN learning_pending BOOLEAN NOT NULL DEFAULT FALSE",
        },
        "sessions": {"client_id": f"ALTER TABLE sessions {_CID}"},
        "practice_records": {"client_id": f"ALTER TABLE practice_records {_CID}"},
    }
    with engine.begin() as conn:
        if not conn.connection.dbapi_connection.in_transaction:
            conn.exec_driver_sql("BEGIN IMMEDIATE")
        for table, cols in additions.items():
            existing = {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
            if not existing:
                continue  # table not created yet; create_all will handle it
            for col, ddl in cols.items():
                if col not in existing:
                    conn.exec_driver_sql(ddl)
            if "due_at" in cols and "due_at" not in existing:
                conn.exec_driver_sql("UPDATE words SET due_at = created_at WHERE due_at IS NULL")


def _migrate_users() -> None:
    """Add the editable-profile columns to an existing ``users`` table.

    ``create_all`` won't alter a table that already exists (shipped earlier with
    the account feature), so add ``display_name`` / ``avatar_url`` in place. Works
    on both SQLite (PRAGMA check) and Postgres (ADD COLUMN IF NOT EXISTS).
    """
    cols = {
        "display_name": "VARCHAR(40) NOT NULL DEFAULT ''",
        "avatar_url": "TEXT NOT NULL DEFAULT ''",
        "auth_version": "VARCHAR(32) NOT NULL DEFAULT ''",
        "email_verified_at": "TIMESTAMP",
    }
    with engine.begin() as conn:
        if _url.startswith("sqlite"):
            existing = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(users)")}
            if not existing:
                return  # table not created yet; create_all handles fresh DBs
            for col, ddl in cols.items():
                if col not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE users ADD COLUMN {col} {ddl}")
        else:
            for col, ddl in cols.items():
                conn.exec_driver_sql(f"ALTER TABLE users ADD COLUMN IF NOT EXISTS {col} {ddl}")


def init_db() -> None:
    """Create tables (idempotent). Importing models registers their mappers."""
    import app.models  # noqa: F401

    Base.metadata.create_all(bind=engine)
    _migrate_sqlite()
    _migrate_word_topics()
    _migrate_users()
    _migrate_session_identity()
    _migrate_telemetry_errors()
    _migrate_feedback_payouts()
    _migrate_retest_reinforcement()
    _migrate_review_awards()
    from app.services.progress import backfill_progress
    from app.services.word_index import backfill_review_masks

    backfill_review_masks(engine)
    backfill_progress(engine)


def _migrate_review_awards() -> None:
    """Existing tables need the checkpoint column and the owner-scoped source index."""
    from sqlalchemy import inspect
    from sqlalchemy.schema import CreateIndex
    from app.models.progress import review_source_index

    with engine.begin() as conn:
        if conn.dialect.name == "sqlite":
            # Serialize the column check with concurrent initializers.
            if not conn.connection.dbapi_connection.in_transaction:
                conn.exec_driver_sql("BEGIN IMMEDIATE")
            if "review_awards_window" not in {c["name"] for c in inspect(conn).get_columns("progress_owners")}:
                conn.exec_driver_sql("ALTER TABLE progress_owners ADD COLUMN review_awards_window VARCHAR(128)")
        else:
            conn.exec_driver_sql("ALTER TABLE progress_owners ADD COLUMN IF NOT EXISTS review_awards_window VARCHAR(128)")
        conn.execute(CreateIndex(review_source_index, if_not_exists=True))


def _migrate_word_topics() -> None:
    if engine.dialect.name != "postgresql":
        return
    from sqlalchemy import inspect

    with engine.begin() as conn:
        words = {col["name"]: col["type"] for col in inspect(conn).get_columns("words")}
        events = {col["name"]: col["type"] for col in inspect(conn).get_columns("learning_events")}
        if "topic" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS topic VARCHAR(48)")
        if "familiarity" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS familiarity VARCHAR(16)")
        if "source" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS source JSON")
        if "review_translation" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS review_translation TEXT")
        if "review_mask" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS review_mask SMALLINT")
        if "learning_pending" not in words:
            conn.exec_driver_sql("ALTER TABLE words ADD COLUMN IF NOT EXISTS learning_pending BOOLEAN NOT NULL DEFAULT FALSE")
        if getattr(words["text"], "length", None) == 128:
            conn.exec_driver_sql("ALTER TABLE words ALTER COLUMN text TYPE VARCHAR(600)")
        if getattr(events["word_text"], "length", None) == 128:
            conn.exec_driver_sql("ALTER TABLE learning_events ALTER COLUMN word_text TYPE VARCHAR(600)")


def _migrate_feedback_payouts() -> None:
    """Keep earlier feedback records and make removed claims reviewable."""
    columns = {
        "guest_owner_digest": "VARCHAR(64)",
        "ai_attempt_at": "TIMESTAMP",
        "verification_mail_attempt_at": "TIMESTAMP",
        "payout_recorded_at": "TIMESTAMP",
        "payout_recorded_by": "INTEGER",
        "payout_reference": "VARCHAR(120)",
        "owner_mail_started_at": "TIMESTAMP",
        "result_mail_started_at": "TIMESTAMP",
        "result_mail_ai_text": "TEXT",
    }
    with engine.begin() as conn:
        if _url.startswith("sqlite"):
            existing = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(product_feedback)")}
            for column, definition in columns.items():
                if column not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE product_feedback ADD COLUMN {column} {definition}")
        else:
            for column, definition in columns.items():
                conn.exec_driver_sql(f"ALTER TABLE product_feedback ADD COLUMN IF NOT EXISTS {column} {definition}")
        conn.exec_driver_sql(
            "UPDATE product_feedback SET status = 'needs_reconciliation' "
            "WHERE status = 'ready_to_pay' AND removed_at IS NOT NULL AND wechat IS NULL"
        )


def _migrate_telemetry_errors() -> None:
    """Add content-free diagnostics without changing historical records."""
    columns = {
        "error_type": "VARCHAR(100)", "error_cause_type": "VARCHAR(100)",
        "test_run_id": "VARCHAR(64)", "guest_subject_hash": "VARCHAR(64)", "received_at": "TIMESTAMP",
        "is_replay": "BOOLEAN",
    }
    with engine.begin() as conn:
        if _url.startswith("sqlite"):
            existing = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(telemetry_records)")}
            if not existing:
                return
            for column, ddl in columns.items():
                if column not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE telemetry_records ADD COLUMN {column} {ddl}")
        else:
            for column, ddl in columns.items():
                conn.exec_driver_sql(f"ALTER TABLE telemetry_records ADD COLUMN IF NOT EXISTS {column} {ddl}")


def _migrate_session_identity() -> None:
    """Keep legacy sessions readable as optional practice details are added."""
    with engine.begin() as conn:
        if _url.startswith("sqlite"):
            existing = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sessions)")}
            if "client_session_id" not in existing:
                conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN client_session_id VARCHAR(64)")
            if "corrections" not in existing:
                conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN corrections JSON NOT NULL DEFAULT '[]'")
            if "custom" not in existing:
                conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN custom JSON")
            if "scored" not in existing:
                conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN scored BOOLEAN NOT NULL DEFAULT TRUE")
        else:
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS client_session_id VARCHAR(64)")
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS corrections JSON NOT NULL DEFAULT '[]'")
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS custom JSON")
            conn.exec_driver_sql("ALTER TABLE sessions ADD COLUMN IF NOT EXISTS scored BOOLEAN NOT NULL DEFAULT TRUE")
        conn.exec_driver_sql("CREATE UNIQUE INDEX IF NOT EXISTS uq_sessions_owner_practice ON sessions (client_id, client_session_id)")


def _migrate_retest_reinforcement() -> None:
    columns = {
        "reinforcement_order": "VARCHAR(32)",
        "reinforced": "BOOLEAN NOT NULL DEFAULT FALSE",
    }
    with engine.begin() as conn:
        if engine.dialect.name == "sqlite":
            existing = {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(word_retest_items)")}
            for column, definition in columns.items():
                if column not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE word_retest_items ADD COLUMN {column} {definition}")
        else:
            for column, definition in columns.items():
                conn.exec_driver_sql(f"ALTER TABLE word_retest_items ADD COLUMN IF NOT EXISTS {column} {definition}")


def get_db() -> Iterator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
