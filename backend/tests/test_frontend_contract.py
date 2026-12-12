"""Any new enum value or length limit needs to reach both clients in one revision."""
from pathlib import Path

from app.main import app


def test_frontend_contract_matches_live_openapi():
    from scripts.frontend_contract import render_contract

    target = Path(__file__).resolve().parents[2] / "frontend/src/lib/apiContract.ts"
    assert target.read_text(encoding="utf-8") == render_contract(app.openapi()), (
        "Run python -m scripts.frontend_contract from backend to refresh the shared types."
    )
