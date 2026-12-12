import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from app.api.chat import get_client
from app.core.security import create_token
from app.db import SessionLocal, engine, get_db
from app.main import app
from app.models.progress import LearningEvent
from app.models.user import User
from app.models.word import WordEntry
from app.services import progress, words

client = TestClient(app, headers={"X-Client-Id": "test-word-device"})


class _StubDefine:
    async def chat(self, messages, **_kwargs):
        return json.dumps({"meaning": "测试释义", "example": "This is a test."})


class _WordProvider:
    def __init__(self, during_request):
        self.during_request = during_request

    async def chat(self, messages, **_kwargs):
        self.during_request()
        exercise = json.loads(messages[-1]["content"])
        if "expression" in exercise:
            return '{"meaning":"换乘","example":"Where should I transfer?"}'
        if "answer" in exercise:
            return '{"verdict":"equivalent","feedback":"意思一致。"}'
        if "translation" in exercise:
            return '{"equivalent":true}'
        return '{"translation":"换乘"}'


def _word_request(route, headers):
    if route == "add":
        return "/api/words", {"text": "transfer"}
    saved = client.post("/api/words", headers=headers, json={
        "text": "transfer", "meaning": "换乘", "defer_definition": True,
    }).json()
    payload = {"created_at": saved["created_at"]}
    if route == "translation":
        payload["answer"] = "change trains"
    return f"/api/words/{saved['id']}/{route}", payload


@pytest.mark.parametrize("route", ["add", "definition", "translation-prompt", "translation"])
def test_word_provider_waits_without_a_transaction_and_sql_runs_off_the_event_loop(monkeypatch, route):
    headers = {"X-Client-Id": uuid4().hex}
    path, payload = _word_request(route, headers)
    transactions = []
    blocking_sql = []

    def record_database_work(*_args):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        blocking_sql.append(True)

    with SessionLocal() as db:
        monkeypatch.setitem(app.dependency_overrides, get_db, lambda: db)
        provider = _WordProvider(lambda: transactions.append(db.in_transaction()))
        monkeypatch.setitem(app.dependency_overrides, get_client, lambda: provider)
        events = ("before_cursor_execute", "commit", "rollback")
        for name in events:
            event.listen(engine, name, record_database_work)
        try:
            response = client.post(path, headers=headers, json=payload)
        finally:
            for name in events:
                event.remove(engine, name, record_database_work)
    assert response.is_success
    assert transactions and not any(transactions)
    assert not blocking_sql


@pytest.mark.parametrize("route", ["add", "definition", "translation-prompt", "translation"])
def test_revoked_login_discards_the_word_provider_result(monkeypatch, route):
    with SessionLocal() as db:
        user = User(email=f"{uuid4().hex}@example.test", password_hash="unused")
        db.add(user)
        db.commit()
        token = create_token(user.id, user.auth_version)
    headers = {"Authorization": f"Bearer {token}"}
    path, payload = _word_request(route, headers)
    before = client.get("/api/words", headers=headers).json()

    def revoke_login():
        with SessionLocal() as other:
            progress.lock_owner(other, f"u:{user.id}")
            other.get(User, user.id).auth_version = uuid4().hex
            other.commit()

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: _WordProvider(revoke_login))
    response = client.post(path, headers=headers, json=payload)
    assert response.status_code == 401
    with SessionLocal() as db:
        current = db.get(User, user.id)
        valid = {"Authorization": f"Bearer {create_token(current.id, current.auth_version)}"}
    assert client.get("/api/words", headers=valid).json() == before


def test_add_list_master_delete():
    r = client.post(
        "/api/words",
        json={"text": "brew", "scenario_id": "cafe", "meaning": "冲泡", "example": "Let me brew coffee."},
    )
    assert r.status_code == 201
    body = r.json()
    wid = body["id"]
    assert body["text"] == "brew" and body["meaning"] == "冲泡" and body["mastered"] is False

    assert any(w["id"] == wid for w in client.get("/api/words").json())

    p = client.patch(f"/api/words/{wid}", json={"mastered": True})
    assert p.status_code == 200 and p.json()["mastered"] is True

    assert client.delete(f"/api/words/{wid}").status_code == 204
    assert not any(w["id"] == wid for w in client.get("/api/words").json())


def test_add_auto_defines_when_missing():
    app.dependency_overrides[get_client] = lambda: _StubDefine()
    try:
        r = client.post("/api/words", json={"text": "to go"})
        assert r.status_code == 201
        assert r.json()["meaning"] == "测试释义"
        assert r.json()["example"] == "This is a test."
    finally:
        app.dependency_overrides.clear()


def test_manual_collection_is_saved_before_definition_and_definition_is_retryable(monkeypatch):
    owner = {"X-Client-Id": uuid4().hex}
    calls = []

    async def define(text, _client):
        calls.append(text)
        return "", ""

    monkeypatch.setattr(words, "define_word", define)
    result = client.post("/api/words", headers=owner, json={
        "text": "Could you check me in, please?", "kind": "sentence", "defer_definition": True,
    })
    assert result.status_code == 201
    saved = result.json()
    assert saved["meaning"] == "" and not calls
    definition = f"/api/words/{saved['id']}/definition"
    identity = {"created_at": saved["created_at"]}
    assert client.post(definition, json=identity).status_code == 404
    assert client.post(definition, headers=owner, json=identity).status_code == 503
    assert client.get("/api/words", headers=owner).json() == [saved]

    async def ready(_text, _client):
        return "请问可以帮我办理值机吗？", "Could you check me in for my flight?"

    monkeypatch.setattr(words, "define_word", ready)
    result = client.post(definition, headers=owner, json=identity)
    assert result.status_code == 200
    assert result.json() == {
        **saved, "meaning": "请问可以帮我办理值机吗？", "example": "Could you check me in for my flight?",
    }


def test_manual_definition_edit_keeps_the_word_identity_source_and_review_schedule():
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "layover", "meaning": "", "example": "We have a short layover.",
        "scenario_id": "airport", "topic": "旅行", "previous_partner_message": "Is this a direct flight?",
        "defer_definition": True,
    }).json()
    path = f"/api/words/{saved['id']}"
    reviewed = client.post(path + "/review", headers=owner, json={
        "remembered": True, "created_at": saved["created_at"],
    }).json()
    edit = {"created_at": saved["created_at"], "meaning": " 转机停留 "}
    assert client.patch(path, json=edit).status_code == 404
    assert client.patch(path, headers=owner, json={"meaning": "缺少收藏身份"}).status_code == 422
    assert client.patch(path, headers=owner, json={
        **edit, "created_at": "2020-01-01T00:00:00",
    }).status_code == 409
    changed = client.patch(path, headers=owner, json=edit)
    assert changed.status_code == 200
    assert changed.json() == {**reviewed, "meaning": "转机停留"}
    assert client.get("/api/words", headers=owner).json() == [changed.json()]


def test_automatic_definition_respects_meaning_cleared_during_its_request(monkeypatch):
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "layover", "meaning": "旧释义", "defer_definition": True,
    }).json()

    async def define(_text, _client):
        with SessionLocal() as editor:
            entry = words.get_word(editor, owner["X-Client-Id"], saved["id"])
            words.update_word(editor, entry, {"meaning": "", "created_at": saved["created_at"]})
        return "自动释义", "We have a short layover."

    monkeypatch.setattr(words, "define_word", define)
    result = client.post(f"/api/words/{saved['id']}/definition", headers=owner, json={"created_at": saved["created_at"]})
    assert result.status_code == 200
    assert result.json() == {**saved, "meaning": "", "example": "We have a short layover."}


def test_definition_cannot_attach_to_changed_english_text(monkeypatch):
    headers = {"X-Client-Id": uuid4().hex}
    path, payload = _word_request("definition", headers)

    def change_expression():
        with SessionLocal() as db:
            entry, = words.list_words(db, headers["X-Client-Id"])
            entry.text = "change jobs"
            db.commit()

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: _WordProvider(change_expression))
    assert client.post(path, headers=headers, json=payload).status_code == 404
    current, = client.get("/api/words", headers=headers).json()
    assert current["text"] == "change jobs" and current["example"] == ""


def test_custom_topic_lifecycle_keeps_collection_ids_and_review_data():
    owner = {"X-Client-Id": uuid4().hex}
    other = {"X-Client-Id": uuid4().hex}
    path = "/api/words/topics"
    for name in ("旅行备用", "出差"):
        assert client.post(path, headers=owner, json={"name": name}).is_success
    assert client.post(path, headers=owner, json={"name": " 旅行备用 "}).is_success
    assert set(client.get(path, headers=owner).json()) == {"旅行备用", "出差"}
    assert client.get(path, headers=other).json() == []

    saved = client.post("/api/words", headers=owner, json={
        "text": "Where is the gate?", "kind": "sentence", "meaning": "登机口在哪里？",
        "example": "Where is the gate?", "scenario_id": "airport", "topic": "旅行备用",
        "previous_partner_message": "You're checked in.",
    }).json()
    reviewed = client.post(f"/api/words/{saved['id']}/review", headers=owner, json={
        "remembered": True, "created_at": saved["created_at"],
    }).json()
    rename = {"source": "旅行备用", "target": "机场常用"}
    assert client.patch(path, headers=owner, json=rename).is_success
    assert set(client.get(path, headers=owner).json()) == {"机场常用", "出差"}
    assert client.request("DELETE", path, headers=owner, json={
        "source": "机场常用", "target": None,
    }).status_code == 409
    moved = client.request("DELETE", path, headers=owner, json={
        "source": "机场常用", "target": "未分类",
    })
    assert moved.is_success
    assert client.get(path, headers=owner).json() == ["出差"]
    assert client.get("/api/words", headers=owner).json() == [{**reviewed, "topic": "未分类"}]


def test_register_claims_empty_topics_alongside_existing_collections():
    guest = {"X-Client-Id": uuid4().hex}
    assert client.post("/api/words/topics", headers=guest, json={"name": "Travel"}).is_success
    created = client.post("/api/words", headers=guest, json={
        "text": "At the airport", "topic": "Existing", "meaning": "在机场", "example": "We're at the airport.",
    }).json()
    registered = client.post("/api/auth/register", headers=guest, json={
        "email": f"{uuid4().hex}@example.test", "password": "topic-claim-example",
    })
    assert registered.status_code == 201
    account = {"Authorization": f"Bearer {registered.json()['token']}"}
    assert client.get("/api/words/topics", headers=account).json() == ["Travel"]
    assert client.get("/api/words", headers=account).json() == [created]
    assert client.get("/api/words/topics", headers=guest).json() == []


def test_move_and_remove_legacy_topic_prevents_a_stale_save_from_reviving_it():
    owner = {"X-Client-Id": uuid4().hex}
    body = {"text": "take off", "kind": "phrase", "topic": "旧自定义话题", "defer_definition": True}
    saved = client.post("/api/words", headers=owner, json=body).json()
    assert client.get("/api/words/topics", headers=owner).json() == []
    assert client.patch(f"/api/words/{saved['id']}", headers=owner, json={"topic": " 全部收藏 "}).status_code == 422
    assert client.patch("/api/words/topics", headers=owner, json={
        "source": "旧自定义话题", "target": "全部收藏",
    }).status_code == 422
    assert client.request("DELETE", "/api/words/topics", headers=owner, json={
        "source": "旧自定义话题", "target": "未分类",
    }).json() == [{**saved, "topic": "未分类"}]

    stale = client.post("/api/words", headers=owner, json={
        **body, "text": "land safely", "require_topic": True,
    })
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "word_topic_changed"
    assert client.get("/api/words", headers=owner).json() == [{**saved, "topic": "未分类"}]


def test_patch_missing_404():
    assert client.patch("/api/words/999999", json={"mastered": True}).status_code == 404


def test_word_topic_and_uncertain_review_keep_existing_mastery():
    owner = {"X-Client-Id": "topic-review-test"}
    word = client.post("/api/words", headers=owner, json={
        "text": "meet in the middle", "meaning": "各退一步", "example": "Let's meet in the middle.",
        "scenario_id": "negotiation", "kind": "phrase",
    }).json()
    path = f"/api/words/{word['id']}"
    assert client.patch(path, json={"topic": "报价"}).status_code == 404
    edited = client.patch(path, headers=owner, json={"topic": " 报价 "})
    assert edited.status_code == 200 and edited.json()["topic"] == "报价"
    review = {"remembered": False, "uncertain": True, "client_request_id": "uncertain-1"}
    first = client.post(path + "/review", headers=owner, json=review).json()
    second = client.post(path + "/review", headers=owner, json=review).json()
    assert first == second and first["familiarity"] == "uncertain" and first["topic"] == "报价"


def test_delete_missing_404():
    assert client.delete("/api/words/999999").status_code == 404


def test_word_source_stays_with_the_original_scene_after_topic_merge_and_retries():
    owner = {"X-Client-Id": uuid4().hex}
    scene = {"title": "Planning a handover", "title_zh": "交接会议", "partner_role": "Client",
             "goal": "确认第一天的工作安排", "persona": "Project lead", "opening_line": "When can you start?"}
    item = {"text": "We could begin within a week of signing.", "meaning": "我们可以在签署后一周内开始。",
            "example": "We could begin within a week of signing.", "kind": "sentence", "scenario_id": "custom",
            "topic": "旧话题", "custom_scene": scene, "previous_partner_message": "How soon can you start?"}
    one = client.post("/api/words", headers=owner, json=item).json()
    other_scene = {**scene, "goal": "确认钥匙的交接地点"}
    two = client.post("/api/words", headers=owner, json={**item, "text": "Let's meet at the front desk.",
                      "custom_scene": other_scene, "previous_partner_message": "Where should we meet?"}).json()
    assert one["source"]["title"] == two["source"]["title"] == "交接会议"
    assert one["source"]["key"] != two["source"]["key"]
    assert one["source"]["previous_partner_message"] == "How soon can you start?"
    repeated = client.post("/api/words", headers=owner, json={**item, "custom_scene": other_scene}).json()
    assert repeated["id"] == one["id"] and repeated["source"] == one["source"]
    assert client.patch("/api/words/topics", headers=owner, json={"source": "旧话题", "target": "新话题"}).is_success
    updated = {row["id"]: row for row in client.get("/api/words", headers=owner).json()}
    assert len(updated) == 2
    for row in (one, two):
        assert updated[row["id"]]["topic"] == "新话题"
        assert updated[row["id"]]["source"] == row["source"]
    assert client.get("/api/words", headers={"X-Client-Id": uuid4().hex}).json() == []


def test_rename_topic_moves_all_kinds_including_builtin_default_for_owner_only():
    for owner in ("topic-rename-alice", "topic-rename-bob"):
        for text, kind in (("quote", "word"), ("Can we lower the price?", "sentence")):
            assert client.post("/api/words", headers={"X-Client-Id": owner}, json={
                "text": text, "kind": kind, "meaning": "报价", "example": "Can we lower the price?",
                "scenario_id": "negotiation",
            }).status_code == 201
    headers = {"X-Client-Id": "topic-rename-alice"}
    body = {"source": "商务谈判", "target": "谈价格"}
    result = client.patch("/api/words/topics", headers=headers, json=body)
    assert result.status_code == 200
    assert {row["kind"] for row in result.json()} == {"word", "sentence"}
    assert {row["topic"] for row in client.get("/api/words", headers=headers).json()} == {"谈价格"}
    assert {row["topic"] for row in client.get("/api/words", headers={"X-Client-Id": "topic-rename-bob"}).json()} == {None}
    assert client.patch("/api/words/topics", headers=headers, json=body).json() == []


def test_topic_merge_uses_bearer_owner_even_with_another_devices_header():
    guest = f"topic-foreign-{uuid4().hex}"
    signed_in = []
    for _ in range(2):
        reply = client.post("/api/auth/register", headers={"X-Client-Id": uuid4().hex}, json={
            "email": f"{uuid4().hex}@example.test", "password": "whole-topic-owner-test",
        })
        assert reply.status_code == 201
        signed_in.append({"Authorization": f"Bearer {reply.json()['token']}", "X-Client-Id": guest})
    for headers in (*signed_in, {"X-Client-Id": guest}):
        assert client.post("/api/words", headers=headers, json={
            "text": "Delivery window", "meaning": "交付时间段", "example": "Can we change the delivery window?", "topic": "时间",
        }).status_code == 201
    assert client.patch("/api/words/topics", headers=signed_in[0], json={"source": "时间", "target": "订单"}).json()[0]["topic"] == "订单"
    assert [row["topic"] for row in client.get("/api/words", headers=signed_in[1]).json()] == ["时间"]
    assert [row["topic"] for row in client.get("/api/words", headers={"X-Client-Id": guest}).json()] == ["时间"]
    bad = {"Authorization": "Bearer invalid", "X-Client-Id": guest}
    assert client.patch("/api/words/topics", headers=bad, json={"source": "时间", "target": "错账号"}).status_code == 401


@pytest.mark.parametrize("protocol", ["0", "1"])
def test_late_guest_group_edit_cannot_rename_account_words_after_registration(monkeypatch, protocol):
    monkeypatch.setenv("GUEST_CLAIM_PROTOCOL", protocol)
    guest = {"X-Client-Id": uuid4().hex}
    word = {"text": "Original expression", "meaning": "表达", "example": "An example.", "topic": "旧话题"}
    assert client.post("/api/words", headers=guest, json=word).status_code == 201
    registration = guest
    if protocol == "1":
        transition = {**guest, "X-Claim-Transition": uuid4().hex}
        ticket = client.get("/api/auth/guest-capabilities", headers=transition).json()["ticket"]
        registration = {**transition, "X-Claim-Protocol": "1", "X-Claim-Ticket": ticket}
    account = client.post("/api/auth/register", headers=registration, json={
        "email": f"{uuid4().hex}@example.test", "password": "topic-late-edit-test",
    })
    assert account.status_code == 201
    auth = {**guest, "Authorization": f"Bearer {account.json()['token']}"}
    assert client.post("/api/words", headers=guest, json={**word, "text": "Guest only expression"}).status_code == 201
    late = client.patch("/api/words/topics", headers={**guest, "X-Claim-Protocol": "1"}, json={
        "source": "旧话题", "target": "迟到的改名",
    })
    assert late.status_code == (409 if protocol == "1" else 200)
    if protocol == "1":
        assert late.json()["detail"] == "guest_data_claimed"
    assert [(row["text"], row["topic"]) for row in client.get("/api/words", headers=auth).json()] == [
        ("Original expression", "旧话题"),
    ]
    [guest_row] = client.get("/api/words", headers=guest).json()
    assert guest_row["text"] == "Guest only expression"
    assert guest_row["topic"] == ("旧话题" if protocol == "1" else "迟到的改名")


def test_translation_only_sends_owned_prompt_and_accepts_paraphrases(monkeypatch):
    calls = []

    class Judge:
        async def chat(self, messages, **_kwargs):
            calls.append(json.loads(messages[-1]["content"]))
            return json.dumps({"verdict": "equivalent", "feedback": "保留了调整交期才能调整价格的条件。"})

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: Judge())
    headers = {"X-Client-Id": "translation-grade-owner"}
    word = client.post("/api/words", headers=headers, json={
        "text": "We can adjust the price if we change the timeline.", "meaning": "如果调整时间安排，我们可以改价格。",
        "example": "We can adjust the price if we change the timeline.", "kind": "sentence",
    }).json()
    path = f"/api/words/{word['id']}/translation"
    answer = {"answer": "If we revise the schedule, we can change the price."}
    assert client.post(path, json=answer).status_code == 404
    assert not calls
    result = client.post(path, headers=headers, json=answer)
    assert result.status_code == 200 and result.json()["verdict"] == "equivalent"
    assert calls[0]["meaning"] == word["meaning"] and calls[0]["reference"] == word["text"]

    question = "You are coming?"
    question_word = client.post("/api/words", headers=headers, json={
        "text": question, "meaning": "你会来吗？", "example": question, "kind": "sentence",
    }).json()
    exact = client.post(f"/api/words/{question_word['id']}/translation", headers=headers, json={"answer": "You are coming？"})
    assert exact.status_code == 200 and exact.json()["verdict"] == "equivalent"
    assert len(calls) == 1


@pytest.mark.parametrize(("reference", "note", "translation", "answer", "kind"), [
    ("I've been in sales for three years.", "简洁说明工作年限。", "我做销售已经三年了。",
     "I have worked in sales for three years.", "sentence"),
    ("I'll have the draft ready by Friday.", "用于承诺截止日期（use it to promise a deadline）。", "我最迟会在周五准备好草稿。",
     "I'll get the draft ready by Friday.", "word"),
])
def test_prepared_translation_preserves_the_note_and_drives_grading(monkeypatch, reference, note, translation, answer, kind):
    calls = []

    class Translator:
        async def chat(self, messages, **_kwargs):
            exercise = json.loads(messages[-1]["content"])
            calls.append(exercise)
            if "answer" in exercise:
                assert exercise == {"meaning": translation, "reference": reference, "answer": answer}
                return '{"verdict":"equivalent","feedback":"意思一致。"}'
            if "translation" in exercise:
                assert exercise == {"reference": reference, "translation": translation}
                return '{"equivalent":true}'
            assert exercise == {"reference": reference, "saved_meaning": note}
            return json.dumps({"translation": translation})

    monkeypatch.setitem(app.dependency_overrides, get_client, Translator)
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": reference, "meaning": note, "example": reference, "kind": kind,
    }).json()
    path = f"/api/words/{saved['id']}"
    identity = {"created_at": saved["created_at"]}
    prepared = client.post(path + "/translation-prompt", headers=owner, json=identity)
    assert prepared.status_code == 200
    assert prepared.headers["cache-control"] == "private, no-store"
    assert prepared.json() == {"translation": translation}
    assert client.post(path + "/translation-prompt", headers=owner, json=identity).json() == prepared.json()
    assert len(calls) == 2
    [stored] = client.get("/api/words", headers=owner).json()
    assert (stored["meaning"], stored["review_translation"]) == (note, translation)
    grade = client.post(path + "/translation", headers=owner, json={**identity, "answer": answer})
    assert grade.status_code == 200 and grade.json()["verdict"] == "equivalent"


@pytest.mark.parametrize("unavailable_at", ["generation", "verification", "rejected", "malformed"])
def test_unavailable_translation_returns_null_without_changing_the_word(monkeypatch, unavailable_at):
    from app.services.deepseek import DeepSeekError

    class Translator:
        async def chat(self, messages, **_kwargs):
            exercise = json.loads(messages[-1]["content"])
            if "translation" in exercise:
                if unavailable_at == "verification":
                    raise DeepSeekError("unavailable")
                if unavailable_at == "malformed":
                    return '{"equivalent":"yes"}'
                return '{"equivalent":false}'
            if unavailable_at == "generation":
                raise DeepSeekError("unavailable")
            return '{"translation":"用于表达工作经历。"}'

    monkeypatch.setitem(app.dependency_overrides, get_client, Translator)
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "I've been in sales for three years.", "meaning": "简洁说明工作年限。",
        "example": "I've been in sales for three years.", "kind": "sentence",
    }).json()
    result = client.post(f"/api/words/{saved['id']}/translation-prompt", headers=owner,
                         json={"created_at": saved["created_at"]})
    assert result.status_code == 200 and result.json() == {"translation": None}
    assert client.get("/api/words", headers=owner).json() == [saved]


def test_translation_prompt_checks_owner_and_creation_before_calling_provider(monkeypatch):
    class UnexpectedProvider:
        async def chat(self, **_kwargs):
            pytest.fail("The provider received an exercise for an absent word identity")

    monkeypatch.setitem(app.dependency_overrides, get_client, UnexpectedProvider)
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "See you next week.", "meaning": "用于道别。", "example": "See you next week.", "kind": "sentence",
    }).json()
    path = f"/api/words/{saved['id']}"
    for headers, timestamp in [(owner, "2000-01-01T00:00:00"), ({"X-Client-Id": uuid4().hex}, saved["created_at"])]:
        identity = {"created_at": timestamp}
        result = client.post(path + "/translation-prompt", headers=headers, json=identity)
        assert result.status_code == 200 and result.json() == {"translation": None}
        assert client.post(path + "/translation", headers=headers, json={**identity, "answer": "Bye"}).status_code == 404


@pytest.mark.parametrize("change", ["moved", "recycled", "meaning"])
def test_translation_preparation_cannot_write_after_the_identity_changes(monkeypatch, change):
    owner, other_owner = uuid4().hex, uuid4().hex
    headers = {"X-Client-Id": owner}
    saved = client.post("/api/words", headers=headers, json={
        "text": "See you next week.", "meaning": "用于道别。", "example": "See you next week.", "kind": "sentence",
    }).json()

    class Translator:
        async def chat(self, messages, **_kwargs):
            exercise = json.loads(messages[-1]["content"])
            if "translation" not in exercise:
                return '{"translation":"下周见。"}'
            with SessionLocal() as other_session:
                progress.lock_owner(other_session, owner)
                original = other_session.get(WordEntry, saved["id"])
                if change == "moved":
                    original.client_id = other_owner
                elif change == "meaning":
                    original.meaning = "下周再见。"
                else:
                    later = original.created_at + timedelta(microseconds=1)
                    other_session.delete(original)
                    other_session.flush()
                    other_session.add(WordEntry(id=saved["id"], client_id=owner, text="See you next week.",
                                                meaning="用于道别。", kind="sentence", created_at=later))
                other_session.commit()
            return '{"equivalent":true}'

    monkeypatch.setitem(app.dependency_overrides, get_client, Translator)
    result = client.post(f"/api/words/{saved['id']}/translation-prompt", headers=headers,
                         json={"created_at": saved["created_at"]})
    assert result.status_code == 200 and result.json() == {"translation": None}
    with SessionLocal() as db:
        assert db.get(WordEntry, saved["id"]).review_translation is None


@pytest.mark.parametrize("auto_define", [False, True])
def test_review_translation_is_invalidated_only_when_the_meaning_changes(monkeypatch, auto_define):
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "transfer", "meaning": "" if auto_define else "调动", "defer_definition": True,
    }).json()
    path = f"/api/words/{saved['id']}"
    identity = {"created_at": saved["created_at"]}
    with SessionLocal() as db:
        db.get(WordEntry, saved["id"]).review_translation = "旧题面"
        db.commit()
    unchanged = client.patch(path, headers=owner, json={
        **identity, "example": "Where should I transfer?", "meaning": f" {saved['meaning']} ",
    })
    assert unchanged.json()["review_translation"] == "旧题面"
    if auto_define:
        monkeypatch.setitem(app.dependency_overrides, get_client, _StubDefine)
        changed = client.post(path + "/definition", headers=owner, json=identity)
    else:
        changed = client.patch(path, headers=owner, json={**identity, "meaning": "换乘"})
    assert changed.is_success and changed.json()["meaning"] != saved["meaning"]
    assert changed.json()["review_translation"] is None
    assert client.get("/api/words", headers=owner).json() == [changed.json()]


@pytest.mark.parametrize("meaning", ["换乘", "长" * 1199 + " 旧释义"], ids=["normal", "legacy-long"])
def test_grading_requires_the_prompt_the_learner_saw_when_provided(meaning):
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "transfer", "meaning": meaning, "defer_definition": True,
    }).json()
    path = f"/api/words/{saved['id']}/translation"
    body = {"answer": "transfer", "created_at": saved["created_at"]}
    stale = client.post(path, headers=owner, json={**body, "expected_prompt": "调动"})
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "word_changed"
    current = client.post(path, headers=owner, json={**body, "expected_prompt": meaning[:1200]})
    assert current.status_code == 200 and current.json()["verdict"] == "equivalent"


@pytest.mark.parametrize("change", ["meaning", "review_translation", "text"])
def test_grading_discards_a_verdict_if_the_exercise_changes_during_inference(monkeypatch, change):
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "transfer", "meaning": "换乘", "defer_definition": True,
    }).json()

    def edit_word():
        with SessionLocal() as db:
            progress.lock_owner(db, owner["X-Client-Id"])
            entry = db.get(WordEntry, saved["id"])
            setattr(entry, change, "switch roles" if change == "text" else "调动")
            db.commit()

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: _WordProvider(edit_word))
    grade = client.post(f"/api/words/{saved['id']}/translation", headers=owner, json={
        "created_at": saved["created_at"], "expected_prompt": "换乘", "answer": "change trains",
    })
    assert grade.status_code == 409 and grade.json()["detail"]["code"] == "word_changed"


@pytest.mark.parametrize(("meaning", "reference", "answer"), [
    ("如果我们调整交期，就可以调整价格。", "We can adjust the price if we change the delivery date.",
     "We can adjust the price due to changing the delivery date."),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "The match will be cancelled because it rains."),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "Because it rains, the match will be cancelled."),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "The match will be cancelled due to rain."),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "Owing to rain, the match will be cancelled."),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "The match will be cancelled as a result of rain."),
])
def test_translation_rejects_clear_replacement_of_condition_with_cause(monkeypatch, meaning, reference, answer):
    class Judge:
        async def chat(self, _messages, **_kwargs):
            pytest.fail("A clear condition-to-cause substitution should not reach the model")

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: Judge())
    headers = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=headers, json={
        "text": reference, "meaning": meaning, "example": reference, "kind": "sentence",
    })
    assert saved.status_code == 201
    result = client.post(f"/api/words/{saved.json()['id']}/translation", headers=headers, json={"answer": answer})
    assert result.status_code == 200 and result.json()["verdict"] == "different"
    assert "条件" in result.json()["feedback"] and "原因" in result.json()["feedback"]


@pytest.mark.parametrize(("meaning", "reference", "answer", "verdict"), [
    ("如果改交期，就能调价。", "We can adjust the price if we change the delivery date.",
     "We could change the price as long as we reschedule delivery.", "equivalent"),
    ("只要体育场没有因为下雨而关闭，比赛就继续。", "As long as the stadium doesn't close because of rain, the match continues.",
     "The match will go ahead provided the stadium doesn't shut due to rain.", "equivalent"),
    ("比赛因为下雨被取消了。", "The match was cancelled because of rain.",
     "Owing to rain, the match was called off.", "equivalent"),
    ("从我们改了交期以来，价格一直没变。", "The price has stayed the same since we changed the delivery date.",
     "Since we moved the delivery date, the price hasn't changed.", "equivalent"),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "Since it rains, the match will be cancelled.", "different"),
    ("如果下雨，比赛就取消。", "If it rains, the match will be cancelled.",
     "In the event of rain, the match will be called off.", "equivalent"),
    ("如果下一场比赛取消，本场比赛安排在明天开赛。", "If the next match is called off, this one is due to start tomorrow.",
     "This match is due to start tomorrow, subject to the next match being cancelled.", "equivalent"),
    ("如果修改交货日期，我们就可以给你更低的价格。", "If we move the delivery date, we can offer you a lower price.",
     "Move the delivery date and we can offer a lower price because our costs will fall.", "equivalent"),
])
def test_translation_keeps_conditions_causes_and_temporal_since_in_semantic_grading(monkeypatch, meaning, reference, answer, verdict):
    calls = []

    class Judge:
        async def chat(self, messages, **_kwargs):
            calls.append(json.loads(messages[-1]["content"]))
            return json.dumps({"verdict": verdict, "feedback": "对照原意。"})

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: Judge())
    headers = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=headers, json={"text": reference, "meaning": meaning, "example": reference})
    assert saved.status_code == 201
    result = client.post(f"/api/words/{saved.json()['id']}/translation", headers=headers, json={"answer": answer})
    assert result.status_code == 200 and result.json()["verdict"] == verdict
    assert calls == [{"meaning": meaning, "reference": reference, "answer": answer}]


@pytest.mark.parametrize(("answer", "checks", "expected"), [
    ("We could change the price as long as we reschedule delivery.", (True, True, True), "equivalent"),
    ("We can move the delivery date if we change the price.", (False, False, True), "different"),
    ("Even if we move the delivery date, we can't change the price.", (True, False, True), "different"),
])
def test_rechecks_rejected_conditionals_without_waiving_meaning_changes(monkeypatch, answer, checks, expected):
    calls = []

    class Judge:
        async def chat(self, messages, **_kwargs):
            calls.append(json.loads(messages[-1]["content"]))
            if len(calls) == 1:
                return json.dumps({"verdict": "different", "feedback": "条件或结果可能不同。"})
            condition, outcome, details = checks
            return json.dumps({"same_condition": condition, "same_outcome": outcome, "same_other_details": details})

    monkeypatch.setitem(app.dependency_overrides, get_client, lambda: Judge())
    headers = {"X-Client-Id": uuid4().hex}
    reference = "We can adjust the price if we change the delivery date."
    saved = client.post("/api/words", headers=headers, json={
        "text": reference, "meaning": "如果我们调整交期，就可以调整价格。", "example": reference, "kind": "sentence",
    })
    assert saved.status_code == 201
    result = client.post(f"/api/words/{saved.json()['id']}/translation", headers=headers, json={"answer": answer})
    assert result.status_code == 200 and result.json()["verdict"] == expected
    assert len(calls) == 2 and calls[0] == calls[1]


@pytest.mark.parametrize("failed_check", ["provider", "invalid_json", "invalid_fields"])
def test_conditional_verifier_failure_allows_retry_without_a_verdict(monkeypatch, failed_check):
    from app.services.deepseek import DeepSeekError

    provisional = '{"verdict":"different","feedback":"Provider-only diagnostic."}'
    accepted = '{"same_condition":true,"same_outcome":true,"same_other_details":true}'
    failure = {
        "provider": DeepSeekError("Provider-only diagnostic."),
        "invalid_json": "Provider-only diagnostic.",
        "invalid_fields": '{"same_condition":"true","internal":"Provider-only diagnostic."}',
    }[failed_check]
    replies = iter((provisional, failure, provisional, accepted))

    class Judge:
        async def chat(self, _messages, **_kwargs):
            reply = next(replies)
            if isinstance(reply, DeepSeekError):
                raise reply
            return reply

    monkeypatch.setitem(app.dependency_overrides, get_client, Judge)
    owner = {"X-Client-Id": uuid4().hex}
    reference = "We can adjust the price if we change the delivery date."
    saved = client.post("/api/words", headers=owner, json={
        "text": reference, "meaning": "如果我们调整交期，就可以调整价格。", "example": reference, "kind": "sentence",
    })
    assert saved.status_code == 201
    path = f"/api/words/{saved.json()['id']}/translation"
    payload = {"answer": "We could change the price as long as we reschedule delivery."}

    failed = client.post(path, headers=owner, json=payload)
    assert failed.status_code == 503
    assert set(failed.json()) == {"detail"}
    assert "Provider-only diagnostic." not in failed.text

    retried = client.post(path, headers=owner, json=payload)
    assert retried.status_code == 200
    assert retried.json()["verdict"] == "equivalent"


def test_srs_review_updates_box_and_due():
    r = client.post(
        "/api/words",
        json={"text": "srs-demo-word", "meaning": "m", "example": "e", "kind": "word"},
    )
    wid = r.json()["id"]
    assert r.json()["box"] == 0  # new word starts in box 0

    # A saved expression joins scheduled review only after its first rating.
    due = client.get("/api/words/due?kind=word").json()
    assert not any(w["id"] == wid for w in due)

    # Remembering it bumps the box and pushes the due date out (no longer due).
    rv = client.post(f"/api/words/{wid}/review", json={"remembered": True})
    assert rv.status_code == 200 and rv.json()["box"] == 1
    assert not any(w["id"] == wid for w in client.get("/api/words/due?kind=word").json())

    # Forgetting resets it to box 0 and makes it due again.
    rv2 = client.post(f"/api/words/{wid}/review", json={"remembered": False})
    assert rv2.json()["box"] == 0
    assert any(w["id"] == wid for w in client.get("/api/words/due?kind=word").json())

    client.delete(f"/api/words/{wid}")


@pytest.mark.parametrize(("choice", "familiarity", "box", "interval"), [
    ({"remembered": True}, "familiar", 1, timedelta(days=1)),
    ({"remembered": False, "uncertain": True}, "uncertain", 0, timedelta(hours=12)),
    ({"remembered": False}, "forgot", 0, timedelta()),
])
def test_recall_after_forgetting_has_one_progress_item_and_preserves_saved_due_date(choice, familiarity, box, interval):
    owner = f"srs-in-session-recall-{familiarity}"
    headers = {"X-Client-Id": owner}
    word = client.post("/api/words", headers=headers, json={
        "text": "I can look into it.", "meaning": "我可以调查这件事。", "example": "I can look into it.",
    }).json()
    path = f"/api/words/{word['id']}/review"
    first = {"remembered": False, "client_request_id": "first"}
    repeat = {**choice, "client_request_id": "repeat"}
    forgotten = client.post(path, headers=headers, json=first).json()
    assert forgotten["box"] == 0 and forgotten["last_reviewed"] == forgotten["due_at"]
    latest = client.post(path, headers=headers, json=repeat).json()
    assert latest["box"] == box and latest["familiarity"] == familiarity
    assert datetime.fromisoformat(latest["due_at"]) - datetime.fromisoformat(latest["last_reviewed"]) == interval
    assert client.post(path, headers=headers, json=repeat).json() == latest
    assert client.post(path, headers=headers, json=first).json() == latest
    assert client.get("/api/words", headers=headers).json()[0]["due_at"] == latest["due_at"]
    with SessionLocal() as db:
        rows = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed")).all()
        assert len(rows) == 2  # Two spaced-repetition decisions, one distinct expression for progress.
        assert progress._sql_activity(db, owner, "Asia/Shanghai", date.today()).reviewed == 1


def test_spaced_first_pass_promotes_only_when_due_and_serializes_concurrent_reviews():
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "in due course", "meaning": "在适当的时候", "example": "I will let you know in due course.",
    }).json()
    path = f"/api/words/{saved['id']}/review"
    first_pass = {"remembered": True, "created_at": saved["created_at"]}
    learned = client.post(path, headers=owner, json={**first_pass, "activity": "learn"}).json()
    assert learned["box"] == 1
    assert datetime.fromisoformat(learned["due_at"]) - datetime.fromisoformat(learned["last_reviewed"]) == timedelta(days=1)

    due_pass = {**first_pass, "activity": "due"}
    too_early = client.post(path, headers=owner, json=due_pass).json()
    assert (too_early["box"], too_early["due_at"]) == (1, learned["due_at"])

    def make_due():
        with SessionLocal() as db:
            db.get(WordEntry, saved["id"]).due_at = datetime(2020, 1, 1)
            db.commit()

    make_due()
    early = client.post(path, headers=owner, json={**first_pass, "activity": "early"}).json()
    assert early["box"] == 1
    assert datetime.fromisoformat(early["due_at"]) - datetime.fromisoformat(early["last_reviewed"]) == timedelta(days=1)

    make_due()
    with ThreadPoolExecutor(max_workers=2) as workers:
        responses = list(workers.map(lambda key: client.post(path, headers=owner,
            json={**due_pass, "client_request_id": key}), ("first-tab", "second-tab")))
    assert [response.status_code for response in responses] == [200, 200]
    one, two = (response.json() for response in responses)
    assert one["box"] == two["box"] == 2
    assert one["due_at"] == two["due_at"]
    assert datetime.fromisoformat(one["due_at"]) - min(
        datetime.fromisoformat(row["last_reviewed"]) for row in (one, two)
    ) == timedelta(days=2)
    replay = client.post(path, headers=owner, json={**due_pass, "client_request_id": "first-tab"})
    assert replay.json() == client.get("/api/words", headers=owner).json()[0]
    assert client.post(path, headers=owner, json={
        **first_pass, "activity": "early", "client_request_id": "first-tab",
    }).status_code == 409


@pytest.mark.parametrize("recall", ["first", "second", "guided", "missed", "skipped"])
def test_review_records_one_recall_outcome_across_retries_and_registration(recall):
    guest = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=guest, json={"text": "invoice", "defer_definition": True}).json()
    path = f"/api/words/{saved['id']}/review"
    body = {"remembered": recall in ("first", "second"), "activity": "learn", "recall": recall,
            "client_request_id": "one-review", "created_at": saved["created_at"]}
    result = client.post(path, headers=guest, json=body)
    assert result.is_success
    registration = client.post("/api/auth/register", headers=guest, json={
        "email": f"{uuid4().hex}@example.test", "password": "review-recall-claim",
    }).json()
    account = {"Authorization": f"Bearer {registration['token']}"}
    assert client.post(path, headers=account, json=body).json() == result.json()
    with SessionLocal() as db:
        events = db.execute(select(LearningEvent.event_type, LearningEvent.kind).where(
            LearningEvent.client_id == f"u:{registration['user']['id']}",
        ).order_by(LearningEvent.event_type)).all()
        assert events == [("word_collected", None), ("word_reviewed", recall)]
    changed = {**body, "recall": "second" if recall == "first" else "first"}
    assert client.post(path, headers=account, json=changed).status_code == 409


def test_review_rejects_unknown_recall_and_keeps_legacy_receipts_unclassified():
    guest = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=guest, json={"text": "receipt", "defer_definition": True}).json()
    path = f"/api/words/{saved['id']}/review"
    body = {"remembered": True, "activity": "learn_confirm", "created_at": saved["created_at"],
            "client_request_id": "older-server"}
    assert client.post(path, headers=guest, json={**body, "recall": "unverified"}).status_code == 422
    original = client.post(path, headers=guest, json=body)
    assert original.status_code == 200
    assert client.post(path, headers=guest, json={**body, "recall": "first"}).json() == original.json()
    with SessionLocal() as db:
        assert db.scalars(select(LearningEvent.kind).where(
            LearningEvent.client_id == guest["X-Client-Id"], LearningEvent.event_type == "word_reviewed",
        )).all() == [None]


@pytest.mark.parametrize(("activity", "remembered", "uncertain"), [
    ("learn", True, False),
    ("due", False, False),
    ("early", False, True),
])
def test_spaced_review_replays_a_legacy_receipt_without_changing_the_schedule(activity, remembered, uncertain):
    owner = uuid4().hex
    headers = {"X-Client-Id": owner}
    saved = client.post("/api/words", headers=headers, json={
        "text": "for the time being", "meaning": "暂时", "example": "That will do for the time being.",
    }).json()
    path = f"/api/words/{saved['id']}/review"
    legacy_payload = {"remembered": remembered, "uncertain": uncertain, "client_request_id": "queued-review"}
    # An older server accepted these fields and ignored activity and created_at.
    assert client.post(path, headers=headers, json=legacy_payload).status_code == 200
    replay_payload = {**legacy_payload, "activity": activity, "created_at": saved["created_at"]}
    latest = client.post(path, headers=headers, json={
        **replay_payload, "remembered": True, "uncertain": False, "client_request_id": "later-review",
    })
    assert latest.status_code == 200

    replay = client.post(path, headers=headers, json=replay_payload)
    assert replay.status_code == 200
    assert replay.json() == latest.json()
    assert client.post(path, headers=headers, json=legacy_payload).json() == latest.json()
    for changed_input in ({"remembered": not remembered}, {"uncertain": not uncertain}):
        conflict = client.post(path, headers=headers, json={**replay_payload, **changed_input})
        assert conflict.status_code == 409

    assert client.get("/api/words", headers=headers).json() == [latest.json()]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(
            LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed",
        )).all()
        assert len(events) == 2


def test_spaced_wrong_and_uncertain_keep_box_zero_on_early_recall():
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "get back to you", "meaning": "回复你", "example": "I will get back to you.",
    }).json()
    path = f"/api/words/{saved['id']}/review"
    first_pass = {"remembered": True, "created_at": saved["created_at"]}
    wrong = client.post(path, headers=owner, json={**first_pass, "remembered": False, "activity": "learn"}).json()
    assert (wrong["box"], wrong["familiarity"]) == (0, "forgot")
    assert datetime.fromisoformat(wrong["due_at"]) - datetime.fromisoformat(wrong["last_reviewed"]) == timedelta(minutes=30)

    seen_too_early = client.post(path, headers=owner, json={**first_pass, "activity": "due"}).json()
    assert (seen_too_early["box"], seen_too_early["familiarity"], seen_too_early["due_at"]) == (0, "familiar", wrong["due_at"])

    uncertain = {**first_pass, "activity": "early", "uncertain": True}
    second_pass = client.post(path, headers=owner, json=uncertain).json()
    assert (second_pass["box"], second_pass["familiarity"], second_pass["due_at"]) == (0, "uncertain", wrong["due_at"])
    with SessionLocal() as db:
        db.get(WordEntry, saved["id"]).due_at = datetime(2020, 1, 1)
        db.commit()
    delayed = client.post(path, headers=owner, json={**uncertain, "activity": "due"}).json()
    assert delayed["box"] == 0
    assert datetime.fromisoformat(delayed["due_at"]) - datetime.fromisoformat(delayed["last_reviewed"]) == timedelta(hours=12)


@pytest.mark.parametrize(("uncertain", "familiarity"), [(False, "forgot"), (True, "uncertain")])
def test_manual_learning_keeps_unfamiliar_cards_out_of_due_until_familiar(uncertain, familiarity):
    owner = uuid4().hex
    headers = {"X-Client-Id": owner}
    saved = client.post("/api/words", headers=headers, json={
        "text": "on the same page", "meaning": "达成共识", "example": "We're on the same page.",
    }).json()
    path = f"/api/words/{saved['id']}/review"
    failed = {"activity": "learn_confirm", "remembered": False, "uncertain": uncertain,
              "created_at": saved["created_at"], "client_request_id": "first"}
    response = client.post(path, headers=headers, json=failed)
    assert response.status_code == 200
    pending = response.json()
    assert saved["learning_pending"] is False
    assert (pending["familiarity"], pending["learning_pending"], pending["box"], pending["due_at"]) == (
        familiarity, True, 0, None,
    )
    assert client.get("/api/words/due", headers=headers).json() == []
    assert client.post(path, headers=headers, json=failed).json() == pending
    assert client.post(path, headers={"X-Client-Id": uuid4().hex}, json=failed).status_code == 404

    # An old client can still rate, but its rating cannot graduate a pending card.
    legacy = client.post(path, headers=headers, json={"remembered": True}).json()
    assert legacy == {**pending, "familiarity": None, "last_reviewed": None}
    aware = client.get("/api/words", headers={**headers, "X-Word-Learning": "1"}).json()
    assert aware == [{**pending, "familiarity": "familiar"}]
    assert client.get("/api/words/due", headers=headers).json() == []

    confirmation = {**failed, "remembered": True, "uncertain": False, "client_request_id": "second"}
    confirmed = client.post(path, headers=headers, json=confirmation).json()
    assert (confirmed["familiarity"], confirmed["learning_pending"], confirmed["box"]) == ("familiar", False, 1)
    assert datetime.fromisoformat(confirmed["due_at"]) - datetime.fromisoformat(confirmed["last_reviewed"]) == timedelta(days=1)
    assert client.post(path, headers=headers, json=confirmation).json() == confirmed
    assert client.post(path, headers=headers, json=failed).json() == confirmed
    stale = client.post(path, headers=headers, json={**failed, "client_request_id": "stale"})
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "word_changed"
    assert client.get("/api/words", headers=headers).json() == [confirmed]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(
            LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed",
        )).all()
        assert len(events) == 3


def test_pending_learning_word_view_preserves_legacy_queue_fields_and_stored_ratings():
    headers = {"X-Client-Id": uuid4().hex}
    aware = {**headers, "X-Word-Learning": "1"}
    payload = {"text": "on short notice", "meaning": "临时", "example": "Thanks for coming on short notice."}
    saved = client.post("/api/words", headers=headers, json={**payload, "topic": "会议"}).json()
    path = f"/api/words/{saved['id']}"
    identity = {"created_at": saved["created_at"]}
    response = client.post(path + "/review", headers=headers, json={
        **identity, "activity": "learn_confirm", "remembered": False, "uncertain": True,
    })
    assert response.status_code == 200
    pending = response.json()
    assert pending["familiarity"] == "uncertain" and pending["last_reviewed"] is not None
    legacy = {**pending, "familiarity": None, "last_reviewed": None, "box": 0}

    for view_headers, expected in ((headers, legacy), (aware, pending)):
        listed = client.get("/api/words", headers=view_headers)
        assert listed.json() == [expected]
        assert listed.headers.get("Cache-Control") == "private, no-store"
        assert "x-word-learning" in listed.headers.get("Vary", "").lower()
        assert client.get("/api/words/due", headers=view_headers).json() == []
        assert client.post("/api/words", headers=view_headers, json=payload).json() == expected
        assert client.patch(path, headers=view_headers, json={**identity, "meaning": payload["meaning"]}).json() == expected
        assert client.post(path + "/definition", headers=view_headers, json=identity).json() == expected

    renamed = client.patch("/api/words/topics", headers=headers, json={"source": "会议", "target": "培训"})
    assert renamed.json() == [{**legacy, "topic": "培训"}]
    moved = client.request("DELETE", "/api/words/topics", headers=aware, json={"source": "培训", "target": "未分类"})
    assert moved.json() == [{**pending, "topic": "未分类"}]
    assert client.get("/api/words", headers={**aware, "X-Client-Id": uuid4().hex}).json() == []
    assert client.get("/api/words", headers=aware).json() == [{**pending, "topic": "未分类"}]


def test_manual_learning_does_not_reuse_a_legacy_receipt_or_reopen_its_schedule():
    owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "get the ball rolling", "meaning": "开始行动", "example": "Let's get the ball rolling.",
    }).json()
    path = f"/api/words/{saved['id']}/review"
    legacy = {"remembered": False, "client_request_id": "legacy"}
    scheduled = client.post(path, headers=owner, json=legacy).json()
    manual = {**legacy, "activity": "learn_confirm", "created_at": saved["created_at"]}
    assert client.post(path, headers=owner, json=manual).status_code == 409
    assert client.post(path, headers=owner, json={**manual, "client_request_id": "new"}).status_code == 409
    assert scheduled["learning_pending"] is False
    assert client.get("/api/words/due", headers=owner).json() == [scheduled]


@pytest.mark.parametrize("uncertain", [False, True])
def test_spaced_miss_returns_mastered_expression_to_its_owners_due_list(uncertain):
    owner = {"X-Client-Id": uuid4().hex}
    other_owner = {"X-Client-Id": uuid4().hex}
    saved = client.post("/api/words", headers=owner, json={
        "text": "in due course", "meaning": "在适当的时候", "example": "I will let you know in due course.",
    }).json()
    path = f"/api/words/{saved['id']}"
    assert client.patch(path, headers=owner, json={"mastered": True}).json()["mastered"]

    rated = client.post(path + "/review", headers=owner, json={
        "remembered": False, "uncertain": uncertain, "activity": "early", "created_at": saved["created_at"],
    })
    assert rated.status_code == 200
    assert rated.json()["mastered"] is False
    assert client.get("/api/words/due", headers=owner).json() == []
    with SessionLocal() as db:
        db.get(WordEntry, saved["id"]).due_at = datetime(2020, 1, 1)
        db.commit()
    due, = client.get("/api/words/due", headers=owner).json()
    assert due["id"] == saved["id"]
    assert client.get("/api/words/due", headers=other_owner).json() == []


def test_review_missing_404():
    assert client.post("/api/words/999999/review", json={"remembered": True}).status_code == 404


@pytest.fixture
def recollected_word():
    owner = uuid4().hex
    headers = {"X-Client-Id": owner}
    item = {"text": "in another lifetime", "meaning": "在另一个时间", "example": "In another lifetime."}
    original = client.post("/api/words", headers=headers, json=item).json()
    path = f"/api/words/{original['id']}"
    assert client.delete(path, headers=headers).status_code == 204
    # Force id recycling on both SQLite and Postgres, and keep the same text.
    with SessionLocal() as db:
        replacement_time = datetime.fromisoformat(original["created_at"]) + timedelta(microseconds=1)
        replacement = WordEntry(id=original["id"], client_id=owner, created_at=replacement_time, **item)
        words.record_collection(db, replacement)
        db.commit()

    before, = client.get("/api/words", headers=headers).json()
    return headers, path, original, before


@pytest.mark.parametrize("changes", [{"topic": "旅行"}, {"mastered": True}, None])
def test_recollected_word_requires_its_own_creation_time_for_edit_or_delete(recollected_word, changes):
    headers, path, original, current = recollected_word

    def mutate(identity):
        if changes is None:
            return client.delete(path, headers=headers, params=identity)
        return client.patch(path, headers=headers, json={**changes, **identity})

    for identity in ({"created_at": original["created_at"]}, {}):
        stale = mutate(identity)
        assert stale.status_code == 409
        assert stale.json()["detail"]["code"] == "word_changed"
        assert client.get("/api/words", headers=headers).json() == [current]

    assert mutate({"created_at": current["created_at"]}).is_success
    expected = [] if changes is None else [{**current, **changes}]
    assert client.get("/api/words", headers=headers).json() == expected


@pytest.mark.parametrize("action", ["delete", "master"])
def test_previously_loaded_entry_cannot_mutate_a_replacement_after_locking(action):
    owner = uuid4().hex
    with SessionLocal() as db:
        original = words.create_word(db, owner, "transfer", "", "换乘", "")
        with SessionLocal() as other:
            replacement = other.get(WordEntry, original.id)
            replacement.created_at += timedelta(microseconds=1)
            other.commit()
        with pytest.raises(words.WordChanged):
            if action == "delete":
                words.delete_word(db, original)
            else:
                words.set_mastered(db, original, True)
    with SessionLocal() as check:
        assert check.get(WordEntry, replacement.id).mastered is False


def test_stale_word_rating_cannot_attach_to_a_reused_id(recollected_word):
    headers, path, original, before = recollected_word
    owner = headers["X-Client-Id"]
    body = {"remembered": True, "client_request_id": "first-delivery-old-card"}
    assert client.post(path + "/review", headers=headers, json={**body, "created_at": original["created_at"]}).status_code == 409
    assert client.post(path + "/review", headers=headers, json=body).status_code == 409
    assert client.get("/api/words", headers=headers).json() == [before]
    with SessionLocal() as db:
        assert db.scalar(select(LearningEvent).where(LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed")) is None

    fresh = {**body, "created_at": before["created_at"]}
    applied = client.post(path + "/review", headers=headers, json=fresh)
    assert applied.status_code == 200 and applied.json()["box"] == 1
    assert client.post(path + "/review", headers=headers, json=fresh).json() == applied.json()
    with SessionLocal() as db:
        assert len(db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner, LearningEvent.event_type == "word_reviewed")).all()) == 1


def test_grading_an_ambiguous_legacy_id_requires_the_current_card(recollected_word):
    headers, path, _, current = recollected_word
    body = {"answer": current["text"]}
    stale = client.post(path + "/translation", headers=headers, json=body)
    assert stale.status_code == 409 and stale.json()["detail"]["code"] == "word_changed"
    fresh = client.post(path + "/translation", headers=headers, json={**body, "created_at": current["created_at"]})
    assert fresh.status_code == 200 and fresh.json()["verdict"] == "equivalent"


def test_add_is_idempotent_and_stores_kind():
    payload = {
        "text": "a unique sentence here",
        "meaning": "x",
        "example": "y",
        "kind": "sentence",
    }
    a = client.post("/api/words", json=payload)
    b = client.post("/api/words", json=payload)
    assert a.status_code == 201 and b.status_code == 201
    assert a.json()["id"] == b.json()["id"]  # no duplicate row
    assert a.json()["kind"] == "sentence"


def test_word_definition_happens_before_guest_write_lock(monkeypatch):
    from app.services import words as repo

    calls = []

    async def fake_define(text, deepseek):
        calls.append("define")
        return "延迟释义", "This definition came from an external call."

    real_lock = repo.progress.lock_owner

    def recording_lock(db, owner):
        calls.append("lock")
        return real_lock(db, owner)

    monkeypatch.setattr(repo, "define_word", fake_define)
    monkeypatch.setattr(repo.progress, "lock_owner", recording_lock)

    response = client.post(
        "/api/words",
        json={"text": "definition-before-lock", "scenario_id": "cafe"},
    )

    assert response.status_code == 201
    assert calls[:2] == ["define", "lock"]
