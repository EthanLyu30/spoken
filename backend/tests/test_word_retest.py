from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from app.db import SessionLocal, engine
from app.main import app
from app.models.progress import LearningEvent
from app.models.scene_cues import ScenePreparation
from app.models.word import WordEntry
from app.models.word_retest import WordRetestItem


@contextmanager
def _trace_retest():
    loaded, queries = [], []

    def load(word, _context):
        loaded.append(word.id)

    def execute(_connection, _cursor, sql, _params, _context, many):
        queries.append((sql, many))

    event.listen(WordEntry, "load", load)
    event.listen(engine, "before_cursor_execute", execute)
    try:
        yield loaded, queries
    finally:
        event.remove(engine, "before_cursor_execute", execute)
        event.remove(WordEntry, "load", load)


@pytest.mark.parametrize("start", [False, True])
def test_large_retest_only_loads_the_current_card_and_snapshots_in_one_statement(start):
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    path = "/api/words/retest"
    with SessionLocal() as db:
        sentence = WordEntry(client_id=owner, text="Earlier sentence.", kind="sentence")
        phrase = WordEntry(client_id=owner, text="first phrase", kind="phrase", mastered=True)
        terms = [WordEntry(client_id=owner, text=f"entry {i}", meaning="x" * 1000,
                           created_at=datetime(2020, 1, 1, microsecond=i), due_at=datetime(2020, 1, 2))
                 for i in range(256)]
        db.add_all([sentence, phrase, *terms, WordEntry(client_id=uuid4().hex, text="other")])
        db.commit()
    with _trace_retest() as (loaded, queries):
        state = client.post(path, json={}).json() if start else client.get(path).json()
    assert (state["words"], state["sentences"]) == (257, 1)
    assert loaded == ([phrase.id] if start else [])
    assert not any("words.text" in sql for sql, _ in queries if sql.startswith("SELECT"))
    if not start:
        assert state["unadded_scene"] == 0 and state["round"] is None
        assert len(queries) <= 3
        return
    assert state["next_item"]["word"]["id"] == phrase.id
    inserts = [(sql, many) for sql, many in queries if sql.startswith("INSERT INTO word_retest_items")]
    assert len(inserts) == 1 and not inserts[0][1]
    with SessionLocal() as db:
        snapshot = db.execute(select(WordRetestItem.position, WordRetestItem.word_id,
            WordRetestItem.word_created_at, WordRetestItem.kind)
            .where(WordRetestItem.retest_id == state["id"]).order_by(WordRetestItem.position)).all()
    assert snapshot == [(i, item.id, item.created_at, item.kind)
                        for i, item in enumerate([phrase, *terms, sentence])]
    with _trace_retest() as (loaded, _):
        assert client.get(path).json()["round"] == state
    assert loaded == [phrase.id]


def test_scene_import_matches_legacy_text_across_kinds_and_batches_only_missing_receipts():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    path = "/api/words/retest"

    def scene(key, title, *sentences):
        return ScenePreparation(client_id=owner, scene_key=key, title=title, revision=1, cues=[
            {"id": str(i), "kind": "pattern", "keyword": text, "sentence": text, "meaning": title}
            for i, text in enumerate(sentences)])

    new = [f"Another sentence {i}." for i in range(63)] + ["Alone."]
    custom_key = "custom-" + "a" * 64
    with SessionLocal() as db:
        db.add_all([
            WordEntry(client_id=owner, text="  wHERE\t  IS \n  IT? ", kind="phrase"),
            WordEntry(client_id=owner, text="Straße\u00a0number\u3000one.", kind="sentence"),
            WordEntry(client_id=uuid4().hex, text=new[0], kind="sentence"),
            scene("hotel", "B", "ANOTHER   sentence 0.", "STRASSE NUMBER ONE."),
            scene("airport", "A", "Where is it?", *new[:-1]),
            scene(custom_key, "C", new[-1]),
        ])
        db.commit()
    with _trace_retest() as (loaded, reads):
        preview = client.get(path).json()
    assert preview == {"words": 1, "sentences": 1, "unadded_scene": len(new), "round": None}
    assert loaded == [] and len(reads) <= 4
    with _trace_retest() as (loaded, writes):
        started = client.post(path, json={"include_scene": True}).json()
    assert (started["words"], started["sentences"]) == (1, 65)
    assert loaded == [started["next_item"]["word"]["id"]]
    for table in ("words", "learning_events"):
        batches = [many for sql, many in writes if sql.startswith(f"INSERT INTO {table} ")]
        assert 0 < len(batches) <= 3 and not any(batches)
    assert client.post(path, json={"include_scene": True}).json() == started
    assert client.get(path).json()["unadded_scene"] == 0
    with SessionLocal() as db:
        imported = db.scalars(select(WordEntry).where(WordEntry.client_id == owner,
            WordEntry.scenario_id != "").order_by(WordEntry.id)).all()
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_collected")).all()
    assert [word.text for word in imported] == new
    assert imported[0].scenario_id == "airport" and imported[0].source is None
    assert imported[-1].scenario_id == "custom" and imported[-1].topic == "C"
    assert imported[-1].source == {"key": custom_key, "title": "C", "previous_partner_message": ""}
    assert [word.review_mask for word in imported] == [3] * 63 + [1]
    assert sorted((e.source_id, e.word_text, e.occurred_at) for e in events) == [
        (word.id, word.text, word.created_at) for word in imported]


def test_replacing_a_round_with_an_empty_bag_keeps_the_frozen_round():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    path = "/api/words/retest"
    assert client.post(path, json={}).status_code == 422
    assert client.get(path).json()["round"] is None
    with SessionLocal() as db:
        db.add(WordEntry(client_id=owner, text="old word"))
        db.commit()
    started = client.post(path, json={}).json()
    assert client.delete(f"/api/words/{started['next_item']['word']['id']}").status_code == 204
    after = client.get(path).json()
    assert after["round"]["skipped"] == 1 and after["round"]["next_item"] is None
    assert client.post(path, json={"replace_id": started["id"]}).status_code == 422
    assert client.get(path).json() == after


def test_retest_freezes_both_tabs_persists_each_rating_once_and_skips_deleted_items():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    stranger = TestClient(app, headers={"X-Client-Id": uuid4().hex})

    def collect(text, kind="word"):
        saved = client.post("/api/words", json={"text": text, "meaning": "释义", "example": text, "kind": kind})
        assert saved.status_code == 201
        return saved.json()

    term = collect("quotation")
    sentence = collect("I can offer a lower price.", "sentence")
    with SessionLocal() as db:
        learned = db.get(WordEntry, term["id"])
        learned.mastered = True
        learned.familiarity = "familiar"
        learned.due_at += timedelta(days=12)
        db.commit()
    assert client.patch("/api/scene-cues/negotiation", json={"action": "add_hint", "defaults": [],
        "sentence": "We can reschedule delivery.", "meaning": "我们可以调整交期。"}).is_success
    path = "/api/words/retest"
    preview = client.get(path).json()
    assert (preview["words"], preview["sentences"], preview["unadded_scene"], preview["round"]) == (1, 1, 1, None)
    started = client.post(path, json={"include_scene": True}).json()
    assert (started["words"], started["sentences"], started["next_item"]["word"]["id"]) == (1, 2, term["id"])
    assert client.post(path, json={"include_scene": False}).json() == started
    assert client.get(path).json()["round"] == started

    rate = f"{path}/{started['id']}/items/{started['next_item']['position']}"
    assert stranger.patch(rate, json={"rating": "forgot"}).status_code == 404
    with ThreadPoolExecutor(max_workers=3) as workers:
        responses = list(workers.map(lambda _: client.patch(rate, json={"rating": "forgot"}), range(3)))
    assert [item.status_code for item in responses] == [200] * 3
    assert all(item.json()["forgot"] == 1 for item in responses)
    assert all(item.json()["confirmed_rating"] == "forgot" for item in responses)
    assert client.patch(rate, json={"rating": "familiar"}).status_code == 409

    assert client.delete(f"/api/words/{sentence['id']}").status_code == 204
    extra = collect("This came in after the round began.", "sentence")
    resumed = client.get(path).json()["round"]
    assert resumed["skipped"] == 1 and resumed["forgot"] == 1
    item = resumed["next_item"]
    assert item["word"]["text"] == "We can reschedule delivery."
    assert item["word"]["scenario_id"] == "negotiation"
    end = client.patch(f"{path}/{resumed['id']}/items/{item['position']}", json={"rating": "uncertain"}).json()
    assert end["next_item"] is None and end["uncertain"] == 1 and end["forgot"] == 1
    assert client.get(path).json()["round"] == {**end, "confirmed_rating": None, "updated_word": None}
    with SessionLocal() as db:
        assert db.get(WordEntry, extra["id"]).last_reviewed is None
        assert db.get(WordEntry, term["id"]).mastered is False
        assert db.scalar(select(WordEntry).where(WordEntry.id == term["id"])).familiarity == "forgot"
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 2
    next_run = client.post(path, json={"replace_id": end["id"]}).json()
    assert next_run["id"] != end["id"] and next_run["sentences"] == 2
    assert client.post(path, json={"replace_id": end["id"]}).json() == next_run


def test_retest_preserves_same_text_rows_and_is_claimed_with_the_guest_word_bag():
    device = uuid4().hex
    headers = {"X-Client-Id": device}
    client = TestClient(app, headers=headers)
    with SessionLocal() as db:
        for scene in ("airport", "hotel"):
            db.add(WordEntry(client_id=device, text="Could you help me?", meaning="你能帮我吗？",
                             kind="sentence", scenario_id=scene))
        db.commit()
    route = "/api/words/retest"
    round_state = client.post(route, json={}).json()
    first = round_state["next_item"]
    assert round_state["sentences"] == 2
    rating_url = f"{route}/{round_state['id']}/items/{first['position']}"
    after = client.patch(rating_url, json={"rating": "familiar"}).json()
    assert after["familiar"] == 1
    assert after["next_item"]["word"]["text"] == first["word"]["text"]
    assert after["next_item"]["word"]["scenario_id"] != first["word"]["scenario_id"]

    account = client.post("/api/auth/register", json={"email": f"{device}@example.test", "password": "retest-login-password"})
    assert account.status_code == 201
    authenticated = {"Authorization": f"Bearer {account.json()['token']}"}
    assert client.get(route, headers=authenticated).json()["round"] == {
        **after, "confirmed_rating": None, "updated_word": None,
    }
    assert client.get(route).json()["round"] is None
    assert client.patch(rating_url, json={"rating": "familiar"}).status_code == 404


def test_duplicate_ordinary_receipts_from_other_tabs_cannot_overwrite_a_newer_retest():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    other_tab = TestClient(app, headers={"X-Client-Id": owner})
    created = client.post("/api/words", json={"text": "itinerary", "meaning": "行程", "example": "Check the itinerary."})
    assert created.status_code == 201
    word = created.json()
    started = client.post("/api/words/retest", json={}).json()
    ordinary_url = f"/api/words/{word['id']}/review"
    receipt = {"remembered": True, "created_at": word["created_at"], "client_request_id": "same-older-choice"}
    ordinary = client.post(ordinary_url, json=receipt)
    assert ordinary.status_code == 200 and ordinary.json()["box"] == 1

    position = started["next_item"]["position"]
    result = client.patch(f"/api/words/retest/{started['id']}/items/{position}", json={"rating": "forgot"})
    assert result.status_code == 200 and result.json()["forgot"] == 1
    latest, = client.get("/api/words").json()
    assert latest["familiarity"] == "forgot" and latest["box"] == 0
    assert result.json()["updated_word"] == latest

    replay = other_tab.post(ordinary_url, json=receipt)
    assert replay.status_code == 200 and replay.json() == latest
    assert client.get("/api/words").json() == [latest]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 2


def test_reinforcement_resumes_after_assessment_and_preserves_original_review():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    other_tab = TestClient(app, headers={"X-Client-Id": owner})
    stranger = TestClient(app, headers={"X-Client-Id": uuid4().hex})
    for term in ("quotation", "itinerary", "invoice", "delivery"):
        assert client.post("/api/words", json={"text": term, "meaning": "释义", "example": term}).is_success

    route = "/api/words/retest"
    round_state = client.post(route, json={"spaced": True}).json()
    assert round_state["next_item"]["phase"] == "assessment"
    rating_route = f"{route}/{round_state['id']}/items"
    missed_positions = set()
    for expected_count in (1, 2):
        item = round_state["next_item"]
        missed_positions.add(item["position"])
        missed = client.patch(f"{rating_route}/{item['position']}", json={"rating": "forgot", "followup": True, "spaced": True})
        assert missed.is_success
        round_state = missed.json()
        assert round_state["next_item"]["phase"] == "assessment"
        assert round_state["reinforcement_remaining"] == expected_count
        assert client.patch(f"{rating_route}/{item['position']}", json={"rating": "reinforced", "spaced": True}).status_code == 409

    intervening = round_state["next_item"]
    rating = client.patch(f"{rating_route}/{intervening['position']}", json={"rating": "familiar", "spaced": True})
    assert rating.is_success
    round_state = rating.json()
    assert client.delete(f"/api/words/{intervening['word']['id']}").status_code == 204
    position = round_state["next_item"]["position"]
    finished = client.patch(f"{rating_route}/{position}", json={"rating": "uncertain", "spaced": True}).json()
    assert finished["next_item"]["phase"] == "reinforcement"
    assert (finished["forgot"], finished["uncertain"], finished["reinforcement_remaining"]) == (2, 1, 2)
    assert finished["reinforcement_deferred"] == 0
    persisted = {**finished, "confirmed_rating": None, "updated_word": None}
    assert other_tab.get(route, params={"spaced": "true"}).json()["round"] == persisted
    assert other_tab.post(route, json={"replace_id": finished["id"], "spaced": True}).json() == persisted

    first_position = finished["next_item"]["position"]
    assert first_position in missed_positions
    second_position, = missed_positions - {first_position}
    assert stranger.patch(f"{rating_route}/{first_position}", json={"rating": "reinforced", "spaced": True}).status_code == 404
    assert client.patch(f"{rating_route}/{second_position}", json={"rating": "reinforced", "spaced": True}).status_code == 409
    word_state = client.get("/api/words").json()
    with ThreadPoolExecutor(max_workers=2) as workers:
        responses = list(workers.map(lambda _: client.patch(f"{rating_route}/{first_position}",
                                                            json={"rating": "reinforced", "spaced": True}), range(2)))
    assert [response.status_code for response in responses] == [200, 200]
    remaining = responses[0].json()
    assert responses[1].json() == remaining
    assert remaining["next_item"]["position"] == second_position
    assert remaining["reinforcement_remaining"] == 1
    assert remaining["confirmed_rating"] == "reinforced"
    assert other_tab.get(route, params={"spaced": "true"}).json()["round"] == {
        **remaining, "confirmed_rating": None, "updated_word": None,
    }

    complete = client.patch(f"{rating_route}/{second_position}", json={"rating": "reinforced", "spaced": True}).json()
    assert complete["next_item"] is None
    assert (complete["forgot"], complete["uncertain"], complete["reinforcement_remaining"]) == (2, 1, 0)
    duplicate = client.patch(f"{rating_route}/{first_position}", json={"rating": "forgot", "followup": True, "spaced": True})
    assert duplicate.json() == {**complete, "confirmed_rating": "forgot", "updated_word": remaining["updated_word"]}
    assert client.get("/api/words").json() == word_state
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 4


def test_legacy_client_completes_assessment_without_consuming_modern_reinforcement():
    client = TestClient(app, headers={"X-Client-Id": uuid4().hex})
    for term in ("quotation", "itinerary", "invoice"):
        assert client.post("/api/words", json={"text": term, "meaning": "释义", "example": term}).is_success

    route = "/api/words/retest"
    started = client.post(route, json={}).json()
    rating_route = f"{route}/{started['id']}/items"
    first_position = started["next_item"]["position"]
    missed = client.patch(f"{rating_route}/{first_position}",
                          json={"rating": "forgot", "followup": True, "spaced": True}).json()
    second_position = missed["next_item"]["position"]
    second = client.patch(f"{rating_route}/{second_position}", json={"rating": "familiar"}).json()
    last_position = second["next_item"]["position"]

    last = client.patch(f"{rating_route}/{last_position}", json={"rating": "familiar"})
    assert last.status_code == 200
    assert last.json()["next_item"] is None
    assert (last.json()["familiar"], last.json()["forgot"]) == (2, 1)
    assert client.get(route).json()["round"]["next_item"] is None
    assert client.post(route, json={}).json()["next_item"] is None
    duplicate = client.patch(f"{rating_route}/{first_position}", json={"rating": "forgot"})
    assert duplicate.status_code == 200
    assert duplicate.json()["next_item"] is None

    blocked = client.post(route, json={"replace_id": started["id"]})
    assert blocked.status_code == 422
    assert "刷新" in blocked.json()["detail"]

    modern = client.get(route, params={"spaced": "true"}).json()["round"]
    assert modern["next_item"]["phase"] == "reinforcement"
    assert modern["next_item"]["position"] == first_position
    continued = client.post(route, json={"replace_id": started["id"], "spaced": True})
    assert continued.status_code == 200
    assert continued.json() == modern
    done = client.patch(f"{rating_route}/{first_position}", json={"rating": "reinforced", "spaced": True})
    assert done.status_code == 200
    assert done.json()["next_item"] is None
    assert done.json()["confirmed_rating"] == "reinforced"
    assert client.post(route, json={"replace_id": started["id"]}).json()["id"] != started["id"]


def test_retest_defers_forgotten_items_without_two_later_ratings():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    for term in ("quotation", "itinerary", "invoice", "delivery", "transit"):
        assert client.post("/api/words", json={"text": term, "meaning": "释义", "example": term}).is_success

    route = "/api/words/retest"
    started = client.post(route, json={"spaced": True}).json()
    rating_route = f"{route}/{started['id']}/items"
    rating = {"rating": "familiar", "spaced": True, "recall": "second"}
    first_position = started["next_item"]["position"]
    earlier = client.patch(f"{rating_route}/{first_position}", json=rating).json()
    forgotten_item = earlier["next_item"]
    forgotten_route = f"{rating_route}/{forgotten_item['position']}"
    missed = client.patch(forgotten_route, json={"rating": "forgot", "followup": True, "spaced": True, "recall": "guided"})
    assert missed.is_success
    later = missed.json()["next_item"]
    reviewed = client.patch(f"{rating_route}/{later['position']}", json=rating).json()
    assert client.patch(f"{rating_route}/{later['position']}", json=rating).json() == reviewed
    unavailable = reviewed["next_item"]
    skipped = client.patch(f"{rating_route}/{unavailable['position']}", json={
        "rating": "unavailable", "spaced": True, "recall": "skipped",
    }).json()
    deleted = skipped["next_item"]
    assert client.delete(f"/api/words/{deleted['word']['id']}").status_code == 204
    complete = client.get(route, params={"spaced": "true"}).json()["round"]
    deleted_noop = client.patch(f"{rating_route}/{deleted['position']}", json=rating)
    assert deleted_noop.is_success
    assert deleted_noop.json()["confirmed_rating"] is None
    assert deleted_noop.json()["updated_word"] is None
    assert deleted_noop.json() == complete
    assert complete["next_item"] is None
    assert (complete["forgot"], complete["skipped"]) == (1, 2)
    assert (complete["reinforcement_remaining"], complete["reinforcement_deferred"]) == (0, 1)
    assert client.patch(forgotten_route, json={"rating": "reinforced", "spaced": True}).status_code == 409
    assert client.get(route, params={"spaced": "true"}).json()["round"] == complete
    forgotten = next(word for word in client.get("/api/words").json() if word["id"] == forgotten_item["word"]["id"])
    due_at = datetime.fromisoformat(forgotten["due_at"])
    assert due_at - datetime.fromisoformat(forgotten["last_reviewed"]) == timedelta(minutes=30)
    assert all(word["id"] != forgotten["id"] for word in client.get("/api/words/due").json())
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert sorted(event.kind or "" for event in events) == ["guided", "second", "second"]


@pytest.mark.parametrize("use_snapshot", [False, True])
def test_spaced_retest_familiar_keeps_existing_box_even_when_due(use_snapshot):
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    saved = client.post("/api/words", json={"text": "quotation", "meaning": "释义", "example": "quotation"}).json()
    with SessionLocal() as db:
        word = db.get(WordEntry, saved["id"])
        word.box = 2
        word.last_reviewed = datetime(2019, 12, 30, 0, 0, 0, 4)
        word.due_at = datetime(2020, 1, 1)
        db.commit()

    route = "/api/words/retest"
    started = client.post(route, json={}).json()
    item = started["next_item"]
    payload = {"rating": "familiar", "spaced": True}
    if use_snapshot:
        payload["learning_snapshot"] = {"learning": False, "last_reviewed": item["word"]["last_reviewed"]}
    graded = client.patch(f"{route}/{started['id']}/items/{item['position']}", json=payload)
    assert graded.is_success
    current, = client.get("/api/words").json()
    assert (current["box"], current["familiarity"]) == (2, "familiar")
    assert datetime.fromisoformat(current["due_at"]) - datetime.fromisoformat(current["last_reviewed"]) == timedelta(days=2)


def test_retest_rating_keeps_manual_learning_pending():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner, "X-Word-Learning": "1"})
    saved = client.post("/api/words", json={"text": "quotation", "meaning": "释义", "example": "quotation"}).json()
    word_path = f"/api/words/{saved['id']}"
    pending = client.post(f"{word_path}/review", json={
        "activity": "learn_confirm", "remembered": False, "uncertain": True, "created_at": saved["created_at"],
    })
    assert pending.status_code == 200
    before = client.patch(word_path, json={"mastered": True}).json()

    route = "/api/words/retest"
    started = client.post(route, json={}).json()
    position = started["next_item"]["position"]
    rated = client.patch(f"{route}/{started['id']}/items/{position}", json={"rating": "forgot", "spaced": True})
    assert rated.status_code == 200 and rated.json()["confirmed_rating"] == "forgot"
    assert client.get("/api/words").json() == [{**before, "familiarity": "forgot"}]
    assert client.get("/api/words/due").json() == []


@pytest.mark.parametrize("miss", ["forgot", "uncertain"])
def test_retest_first_learning_rating_waits_for_familiar_before_scheduling(miss):
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner, "X-Word-Learning": "1"})
    saved = client.post("/api/words", json={"text": "quotation", "meaning": "释义", "example": "quotation"}).json()
    route = "/api/words/retest"
    started = client.post(route, json={"spaced": True}).json()
    position = started["next_item"]["position"]
    target = f"{route}/{started['id']}/items/{position}"
    payload = {
        "rating": miss, "spaced": True, "followup": miss == "forgot",
        "learning_snapshot": {"learning": True, "last_reviewed": None},
    }

    failed = client.patch(target, json=payload)
    assert failed.is_success and failed.json()["confirmed_rating"] == miss
    assert failed.json()["learning_pending_count"] == 1
    assert failed.json()["reinforcement_remaining"] == failed.json()["reinforcement_deferred"] == 0
    assert failed.json()["next_item"] is None
    pending, = client.get("/api/words").json()
    assert failed.json()["updated_word"] == pending
    assert (pending["id"], pending["familiarity"], pending["learning_pending"], pending["box"], pending["due_at"]) == (
        saved["id"], miss, True, 0, None,
    )
    assert client.get("/api/words/due").json() == []
    assert client.patch(target, json=payload).json() == failed.json()
    assert client.get("/api/words").json() == [pending]

    restarted = client.post(route, json={"spaced": True, "replace_id": started["id"]}).json()
    assert restarted["learning_pending_count"] == 0
    position = restarted["next_item"]["position"]
    target = f"{route}/{restarted['id']}/items/{position}"
    payload = {**payload, "rating": "familiar",
               "learning_snapshot": {"learning": True, "last_reviewed": pending["last_reviewed"]}}
    success = client.patch(target, json=payload)
    assert success.is_success and success.json()["confirmed_rating"] == "familiar"
    assert success.json()["learning_pending_count"] == 0
    scheduled, = client.get("/api/words").json()
    assert success.json()["updated_word"] == scheduled
    assert (scheduled["familiarity"], scheduled["learning_pending"], scheduled["box"]) == ("familiar", False, 1)
    assert datetime.fromisoformat(scheduled["due_at"]) - datetime.fromisoformat(scheduled["last_reviewed"]) == timedelta(days=1)
    assert client.patch(target, json=payload).json() == success.json()
    assert client.get("/api/words").json() == [scheduled]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 2


@pytest.mark.parametrize("interleaved", ["familiar", "uncertain", "mastered"])
def test_retest_learning_snapshot_rejects_stale_grade_without_advancing(interleaved):
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner, "X-Word-Learning": "1"})
    saved = client.post("/api/words", json={"text": "quotation", "meaning": "释义", "example": "quotation"}).json()
    word_path = f"/api/words/{saved['id']}"
    route = "/api/words/retest"
    started = client.post(route, json={"spaced": True}).json()
    item = started["next_item"]
    target = f"{route}/{started['id']}/items/{item['position']}"

    if interleaved == "mastered":
        other_change = client.patch(word_path, json={"mastered": True})
    else:
        other_change = client.post(f"{word_path}/review", json={
            "activity": "learn_confirm", "remembered": interleaved == "familiar",
            "uncertain": interleaved == "uncertain", "created_at": saved["created_at"],
        })
    assert other_change.is_success
    current = other_change.json()

    stale = client.patch(target, json={
        "rating": "forgot", "spaced": True, "followup": True,
        "learning_snapshot": {"learning": True, "last_reviewed": item["word"]["last_reviewed"]},
    })
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "retest_word_changed"
    after = client.get(route, params={"spaced": "true"}).json()["round"]
    assert after["next_item"] == {**item, "word": current}
    assert after["forgot"] == after["reinforcement_remaining"] == after["reinforcement_deferred"] == 0
    assert client.get("/api/words").json() == [current]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == (0 if interleaved == "mastered" else 1)


def test_unavailable_retest_prompt_skips_without_reviewing_word():
    owner = uuid4().hex
    client = TestClient(app, headers={"X-Client-Id": owner})
    created = client.post("/api/words", json={"text": "quotation"}).json()
    original = client.post(f"/api/words/{created['id']}/review", json={"remembered": True}).json()
    route = "/api/words/retest"
    started = client.post(route, json={}).json()
    rate = f"{route}/{started['id']}/items/{started['next_item']['position']}"
    skipped = client.patch(rate, json={"rating": "unavailable"})
    assert skipped.is_success
    complete = skipped.json()
    assert complete["next_item"] is None
    assert (complete["familiar"], complete["uncertain"], complete["forgot"], complete["skipped"]) == (0, 0, 0, 1)
    assert client.patch(rate, json={"rating": "unavailable"}).json() == complete
    assert client.patch(rate, json={"rating": "familiar"}).status_code == 409
    assert client.get("/api/words").json() == [original]
    with SessionLocal() as db:
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 1


@pytest.mark.skipif(engine.dialect.name != "postgresql", reason="requires PostgreSQL read-committed snapshots")
def test_retest_read_keeps_counts_and_next_item_together_during_final_rating():
    client = TestClient(app, headers={"X-Client-Id": uuid4().hex})
    assert client.post("/api/words", json={"text": "quotation", "meaning": "报价", "example": "Send a quotation."}).is_success
    path = "/api/words/retest"
    started = client.post(path, json={}).json()
    rating_path = f"{path}/{started['id']}/items/{started['next_item']['position']}"
    entered = False
    committed = None

    def grade_after_round_query(_conn, _cursor, sql, *_args):
        nonlocal entered, committed
        if entered or "from word_retest_items" not in sql.lower():
            return
        # At this point the read has already taken its statement snapshot.
        # Run the final rating in another request and transaction.
        entered = True
        committed = client.patch(rating_path, json={"rating": "familiar"})

    event.listen(engine, "after_cursor_execute", grade_after_round_query)
    try:
        concurrent = client.get(path).json()["round"]
    finally:
        event.remove(engine, "after_cursor_execute", grade_after_round_query)

    assert committed is not None and committed.status_code == 200
    assert concurrent == started
    final = client.get(path).json()["round"]
    assert final["familiar"] == 1 and final["next_item"] is None
