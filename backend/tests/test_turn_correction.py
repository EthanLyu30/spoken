import json

import pytest
from fastapi.testclient import TestClient

from app.api.chat import get_client
from app.main import app
from app.services.deepseek import DeepSeekError

client = TestClient(app)


class _Stub:
    def __init__(self, payload: str) -> None:
        self.payload = payload
        self.calls: list[tuple[list[dict[str, str]], dict]] = []

    async def chat(self, messages, **kwargs):
        self.calls.append((messages, kwargs))
        return self.payload


def _body(**patch):
    body = {
        "scenario_id": "cafe",
        "text": "I very like this coffee",
        "previous_partner_message": "How do you like the coffee?",
    }
    body.update(patch)
    return body


def test_turn_correction_returns_structured_fix_and_context():
    stub = _Stub(
        json.dumps(
            {
                "natural": False,
                "suggestion": "I really like this coffee.",
                "issues": [
                    {
                        "kind": "grammar",
                        "original": "very like",
                        "replacement": "really like",
                        "note": "very 通常不直接修饰动词 like。",
                    }
                ],
                "explanation": "意思清楚，换一个副词会更自然。",
            }
        )
    )
    app.dependency_overrides[get_client] = lambda: stub
    try:
        response = client.post("/api/turn-correction", json=_body())
        assert response.status_code == 200
        body = response.json()
        assert body["original"] == "I very like this coffee"
        assert body["suggestion"] == "I really like this coffee."
        assert body["issues"][0]["kind"] == "grammar"
        prompt = stub.calls[0][0][1]["content"]
        assert "How do you like the coffee?" in prompt
        assert "Ordering at a Café" in prompt
        assert stub.calls[0][1]["response_format"] == {"type": "json_object"}
    finally:
        app.dependency_overrides.clear()


def test_correction_retries_without_partner_when_it_swaps_the_learners_item(monkeypatch):
    original = "I'm flying to the united state. Here is my boarding pass."
    expected = "I'm flying to the United States. Here is my boarding pass."
    safe = {"natural": False, "suggestion": expected, "issues": [], "explanation": "国名需要用复数。"}

    class CopiesRequest(_Stub):
        async def chat(self, messages, **kwargs):
            await super().chat(messages, **kwargs)
            if len(self.calls) == 1:
                return json.dumps({**safe, "suggestion": expected.replace("boarding pass", "passport")})
            return json.dumps(safe)

    stub = CopiesRequest("")
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    result = client.post("/api/turn-correction", json=_body(
        scenario_id="airport", text=original, previous_partner_message="May I see your passport, please?"))
    assert result.status_code == 200
    assert result.json()["suggestion"] == expected
    assert len(stub.calls) == 2
    retry = stub.calls[1][0][1]["content"]
    assert original in retry and "passport" not in retry


@pytest.mark.parametrize(("offered", "requested", "suggestion", "issue_only"), [
    ("membership card", "receipt", "Here is my receipt.", False),
    ("boarding pass", "passport", "Here is my passport for you.", False),
    ("pass", "passport", "Here is my passport.", False),
    ("boarding pass", "passport", "Here is my boarding pass.", True),
])
def test_correction_never_offers_a_repeated_partner_object_swap(monkeypatch, offered, requested, suggestion, issue_only):
    issues = [{"kind": "expression", "original": offered, "replacement": requested,
               "note": "换成对方要求的物品。"}] if issue_only else []
    stub = _Stub(json.dumps({"natural": not issue_only, "suggestion": suggestion,
                             "issues": issues, "explanation": "表达自然。"}))
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    result = client.post("/api/turn-correction", json=_body(
        text=f"Here is my {offered}.", previous_partner_message=f"Do you have your {requested}?"))
    assert result.status_code == 503
    assert len(stub.calls) == 2
    assert requested not in result.text


def test_correction_allows_fixing_spelling_of_the_requested_item(monkeypatch):
    stub = _Stub(json.dumps({"natural": False, "suggestion": "Here is my passport.",
                             "issues": [], "explanation": "注意拼写。"}))
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    result = client.post("/api/turn-correction", json=_body(
        scenario_id="airport", text="Here is my pasport.", previous_partner_message="Your passport, please."))
    assert result.status_code == 200
    assert result.json()["suggestion"] == "Here is my passport."
    assert len(stub.calls) == 1


def test_turn_correction_natural_sentence_has_no_issues():
    app.dependency_overrides[get_client] = lambda: _Stub(
        json.dumps(
            {
                "natural": True,
                "suggestion": "I'd like a latte, please.",
                "issues": [
                    {
                        "kind": "expression",
                        "original": "unused",
                        "replacement": "unused",
                        "note": "unused",
                    }
                ],
                "explanation": "表达自然，无需修改。",
            }
        )
    )
    try:
        response = client.post(
            "/api/turn-correction",
            json=_body(text="I'd like a latte, please."),
        )
        assert response.status_code == 200
        assert response.json()["natural"] is True
        assert response.json()["issues"] == []
    finally:
        app.dependency_overrides.clear()


def test_turn_correction_validates_text_and_scenario():
    assert client.post("/api/turn-correction", json=_body(text="   ")).status_code == 422
    assert client.post("/api/turn-correction", json=_body(text="x" * 601)).status_code == 422
    assert client.post(
        "/api/turn-correction",
        json=_body(scenario_id="missing"),
    ).status_code == 404


def test_old_custom_replay_does_not_assume_a_scene(monkeypatch):
    stub = _Stub(json.dumps({"natural": True, "suggestion": "How much is a repair?", "issues": [], "explanation": "原意保留。"}))
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    response = client.post("/api/turn-correction", json=_body(scenario_id="custom", text="How much is a repair?",
        replay_original="How much is repair?", previous_partner_message="What's broken?"))
    assert response.status_code == 200
    prompt = stub.calls[0][0][1]["content"]
    assert "What's broken?" in prompt and "How much is repair?" in prompt
    assert "Ordering at a Café" not in prompt


def test_exercise_checks_the_target_even_when_the_english_is_natural(monkeypatch):
    exercise = {"partner_line": "What would you like to borrow?", "task": "用 a 或 an 借一盏露营灯。",
                "hint": "Could I borrow ___?", "example": "Could I borrow a camping lantern?"}
    incomplete_grade = {"natural": True, "suggestion": "Could I borrow a camping lantern?", "issues": [],
                        "explanation": "对方听得懂。再试着用 a 加单数名词开口。"}

    class ChecksExercise(_Stub):
        async def chat(self, messages, **kwargs):
            await super().chat(messages, **kwargs)
            return json.dumps(incomplete_grade if len(self.calls) == 1 else {**incomplete_grade, "task_met": False})

    stub = ChecksExercise("")
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    response = client.post("/api/turn-correction", json=_body(text="I'd like to borrow one, please.", practice_exercise=exercise))
    assert response.status_code == 200
    assert response.json()["natural"] is True
    assert response.json()["task_met"] is False
    assert len(stub.calls) == 2
    prompt = json.loads(stub.calls[0][0][1]["content"])
    assert prompt["partner_line"] == exercise["partner_line"]
    assert prompt["task"] == exercise["task"]


def test_guided_past_tense_rejects_an_auxiliary_even_when_the_model_marks_it_complete(monkeypatch):
    exercise = {"partner_line": "What did you do yesterday?", "task": "告诉同事你昨天发了幻灯片。",
                "hint": "Yesterday I ___ the slides.", "example": "Yesterday I sent the slides.",
                "target": {"kind": "past", "form": "sent", "instruction": "用 send 的一般过去式说已经完成的事。"}}
    stub = _Stub(json.dumps({"natural": True, "task_met": True, "suggestion": "Yesterday I sent the slides.",
                            "issues": [], "explanation": "练到目标了。"}))
    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: stub)
    result = client.post("/api/turn-correction", json=_body(text="I have already sent the slides.", practice_exercise=exercise))
    assert result.status_code == 200
    assert result.json()["natural"] is True
    assert result.json()["task_met"] is False
    assert "一般过去式" in result.json()["explanation"]
    retry = client.post("/api/turn-correction", json=_body(text="I sent the slides yesterday.", practice_exercise=exercise))
    assert retry.json()["task_met"] is True


def test_turn_correction_bad_model_json_maps_to_503():
    stub = _Stub("not json")
    app.dependency_overrides[get_client] = lambda: stub
    try:
        response = client.post("/api/turn-correction", json=_body())
        assert response.status_code == 503
        assert response.json() == {"detail": "纠错分析暂时不可用，请稍后重试。"}
        assert len(stub.calls) == 2
    finally:
        app.dependency_overrides.clear()


def test_turn_correction_recovers_from_model_response_failing_schema_validation():
    valid = {
        "natural": False,
        "suggestion": "I really like this coffee.",
        "issues": [],
        "explanation": "用 really 修饰 like 更自然。",
    }

    class _InvalidFirst(_Stub):
        async def chat(self, messages, **kwargs):
            content = await super().chat(messages, **kwargs)
            return json.dumps({**valid, "issues": None}) if len(self.calls) == 1 else content

    stub = _InvalidFirst(json.dumps(valid))
    app.dependency_overrides[get_client] = lambda: stub
    try:
        response = client.post("/api/turn-correction", json=_body())
        assert response.status_code == 200
        assert response.json() == {"original": "I very like this coffee", **valid}
        assert len(stub.calls) == 2
    finally:
        app.dependency_overrides.clear()


def test_turn_correction_service_failure_maps_to_503():
    class _Boom:
        async def chat(self, messages, **kwargs):
            raise DeepSeekError("down")

    app.dependency_overrides[get_client] = lambda: _Boom()
    try:
        assert client.post("/api/turn-correction", json=_body()).status_code == 503
    finally:
        app.dependency_overrides.clear()

def test_turn_correction_timeout_returns_bounded_failure(monkeypatch):
    async def slow(*_args, **_kwargs):
        raise TimeoutError

    monkeypatch.setattr("app.api.turn_correction.generate_turn_correction", slow)
    app.dependency_overrides[get_client] = lambda: _Stub("{}")
    try:
        response = client.post("/api/turn-correction", json=_body())
        assert response.status_code == 503
        assert "超时" in response.json()["detail"]
    finally:
        app.dependency_overrides.clear()
