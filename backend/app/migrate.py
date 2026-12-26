"""Release-time migrations. Run from backend with python -m app.migrate upgrade."""

import argparse
from pathlib import Path
import sys
from urllib.parse import urlsplit
from urllib.request import url2pathname

from alembic import command
from alembic.config import Config
from alembic.runtime.migration import MigrationContext
from alembic.script import ScriptDirectory
from sqlalchemy.engine import Connection, Engine

from migrations import SchemaMismatch

_CONFIG = Path(__file__).resolve().parents[1] / "alembic.ini"
_PENDING = "Database schema is out of date. Run python -m app.migrate upgrade before starting the API."


def _revision(conn: Connection, config: Config) -> tuple[str | None, str]:
    scripts = ScriptDirectory.from_config(config)
    head = scripts.get_current_head()
    if head is None:
        raise SchemaMismatch("No migration head found. Check that the release contains migrations.")
    current = MigrationContext.configure(conn).get_current_heads()
    if current and current != (head,) and (
        len(current) != 1 or current[0] not in {r.revision for r in scripts.walk_revisions()}
    ):
        raise SchemaMismatch("Unrecognized database revision. Check the database and deployed release.")
    return (current[0] if current else None), head


def check(engine: Engine) -> str:
    """Check the expected revision without creating a database or any tables."""
    if engine.dialect.name == "sqlite":
        database = engine.url.database
        if database and database.startswith("file:"):
            database = url2pathname(urlsplit(database).path)
        if (database and database != ":memory:" and engine.url.query.get("mode") != "memory"
                and not Path(database).is_file()):
            raise SchemaMismatch(_PENDING)
    with engine.connect() as conn:
        current, head = _revision(conn, Config(str(_CONFIG)))
        if current != head:
            raise SchemaMismatch(_PENDING)
        return head


def upgrade(engine: Engine) -> str:
    """Serialize before reading Alembic state, including on an unversioned DB."""
    config = Config(str(_CONFIG))
    with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            conn.exec_driver_sql("SET LOCAL lock_timeout = '15s'")
            # Separate namespace from progress (902) and trace retention (903).
            conn.exec_driver_sql("SELECT pg_advisory_xact_lock(783461904)")
        elif conn.dialect.name == "sqlite":
            # The sqlite3 driver's legacy transaction mode otherwise auto-commits
            # DDL before the first DML, leaving partial upgrades on failure.
            if not conn.connection.dbapi_connection.in_transaction:
                conn.exec_driver_sql("BEGIN IMMEDIATE")
        else:
            raise SchemaMismatch("Only SQLite and PostgreSQL migrations are supported.")
        current, head = _revision(conn, config)
        if current == head:
            return head
        config.attributes["connection"] = conn
        command.upgrade(config, "head")
        if MigrationContext.configure(conn).get_current_heads() != (head,):
            raise SchemaMismatch(_PENDING)
        return head


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("upgrade", "check"))
    args = parser.parse_args()
    try:
        from app.db import engine

        revision = upgrade(engine) if args.action == "upgrade" else check(engine)
    except SchemaMismatch as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except Exception as exc:
        # Driver errors can contain credentials, SQL parameters or learner data.
        print(f"Database {args.action} failed ({type(exc).__name__}). Check the connection, "
              "locks and schema on a private copy before retrying.", file=sys.stderr)
        return 1
    print(f"Database schema is current at revision {revision}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
