"""Versioned releases of the Spoken database."""


class SchemaMismatch(RuntimeError):
    """A migration diagnostic safe to show without SQL, credentials or row data."""
