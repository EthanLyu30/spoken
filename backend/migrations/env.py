"""Run Alembic inside the transaction and migration lock owned by app.migrate."""

from alembic import context


connection = context.config.attributes.get("connection")
if connection is None:
    raise RuntimeError("Use python -m app.migrate upgrade to acquire the migration lock.")

context.configure(connection=connection, transactional_ddl=True)
with context.begin_transaction():
    context.run_migrations()
