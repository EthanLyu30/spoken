"""Refresh shared learning types with python -m scripts.frontend_contract."""
from pathlib import Path
import json
import os


def render_contract(spec: dict) -> str:
    schemas = spec["components"]["schemas"]

    def string_field(model: str, name: str):
        field = schemas[model]["properties"][name]
        return next(item for item in field.get("anyOf", [field]) if item["type"] == "string")

    lines = ["// Generated from FastAPI OpenAPI by backend/scripts/frontend_contract.py.", ""]
    for symbol, model, name in (
        ("MAX_MESSAGE_CHARS", "ChatMessage", "content"),
        ("MAX_INTERVIEW_CHARS", "InterviewItem", "answer"),
        ("MAX_EXPRESSION_CHARS", "ChatRequest", "practice_expression"),
        ("MAX_WORD_CHARS", "WordCreate", "text"),
    ):
        lines.append(f'export const {symbol} = {string_field(model, name)["maxLength"]};')
    lines.append("")
    for symbol, model, name in (
        ("ChatRole", "ChatMessage", "role"),
        ("CorrectionCategory", "Correction", "category"),
        ("WordReviewActivity", "WordReview", "activity"),
        ("WordRecall", "WordReview", "recall"),
        ("WordRetestRating", "RetestRating", "rating"),
    ):
        choices = string_field(model, name)["enum"]
        lines.append(f"export type {symbol} = {' | '.join(map(json.dumps, choices))};")
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    # Importing the ASGI app also initializes its database.
    os.environ["DATABASE_URL"] = "sqlite:///:memory:"
    from app.main import app

    target = Path(__file__).resolve().parents[2] / "frontend/src/lib/apiContract.ts"
    target.write_text(render_contract(app.openapi()), encoding="utf-8", newline="\n")
