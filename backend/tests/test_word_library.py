"""The learner's page, study queue and pending receipts have different scopes."""
from datetime import datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event

from app.db import SessionLocal, engine
from app.main import app
from app.models.word import WordEntry
from app.services import progress, words


@pytest.fixture
def bag(monkeypatch):
    owner, other = uuid4().hex, uuid4().hex
    now = datetime(2026, 12, 20, 8, 30, 15, 987654)
    monkeypatch.setattr(progress, "utcnow", lambda: now)
    with SessionLocal() as db:
        entries = [WordEntry(client_id=owner, text=f"line {i}", meaning="表达", scenario_id="airport",
                             created_at=now - timedelta(seconds=i // 4 + 1), kind="phrase") for i in range(70)]
        db.add_all(entries)
        entries[-1].source = {"key": "airport", "previous_partner_message": "Desk   ５ or 6?"}
        entries[-1].kind = "sentence"
        entries[-1].topic = "行程"
        entries[-2].topic = "行程"
        entries[-2].review_translation = "特别提示"
        for i, familiarity in enumerate(("familiar", "uncertain", "forgot", "forgot", "familiar", "forgot"), 1):
            w = entries[i]
            w.last_reviewed = now - timedelta(days=4)
            w.familiarity = familiarity
            w.due_at = now if i < 4 else now + timedelta(days=1)
        entries[5].mastered = True
        entries[6].learning_pending = True
        foreign = WordEntry(client_id=other, text="line 69", kind="sentence", topic="private")
        db.add(foreign)
        db.commit()
        ids = [row.id for row in entries]
        foreign_id = foreign.id
    client = TestClient(app, headers={"X-Client-Id": owner, "X-Word-Learning": "1"})
    return client, ids, foreign_id, now


def test_page_is_bounded_in_db_and_wire_with_stable_cursors_and_legacy_compatibility(bag, monkeypatch):
    client, ids, _, _ = bag
    assert len(client.get("/api/words").json()) == 70
    monkeypatch.setattr(words, "list_words", lambda *_: pytest.fail("materialized the whole library"))
    loaded = []
    def on_load(word, _context):
        loaded.append(word.id)
    event.listen(WordEntry, "load", on_load)
    try:
        response = client.get("/api/words?limit=30")
    finally:
        event.remove(WordEntry, "load", on_load)
    assert response.status_code == 200 and "no-store" in response.headers["cache-control"]
    first = response.json()
    assert len(first["items"]) == 30 and len(loaded) <= 30
    assert (first["total"], first["filtered"], first["word_count"], first["offset"]) == (70, 70, 69, 0)
    assert first["before"] is None
    assert {t["name"]: t["count"] for t in first["topics"]} == {"机场值机": 68, "行程": 2}
    assert (first["learn"], first["due"], first["early"]) == (65, 3, 3)
    second = client.post("/api/words/query", json={"after": first["after"]}).json()
    third = client.post("/api/words/query", json={"after": second["after"]}).json()
    assert second["offset"] == 30 and third["offset"] == 60 and third["after"] is None
    expected = [i for start in range(0, 70, 4) for i in reversed(ids[start:start + 4])]
    assert [w["id"] for page in [first, second, third] for w in page["items"]] == expected
    prior = client.post("/api/words/query", json={"before": third["before"]}).json()
    assert prior["items"] == second["items"]
    focused = client.post("/api/words/query", json={"locate": ids[69]}).json()
    assert focused["items"] == third["items"]
    guest = client.get("/api/words", params={"limit": 30, "before_time": first["after"]["stamp"],
                                             "before_id": first["after"]["id"]}).json()
    assert guest["items"] == second["items"]


def test_filters_count_all_matching_rows_and_keep_topic_counts_unfiltered(bag):
    client, ids, _, _ = bag
    def query(**filters):
        response = client.post("/api/words/query", json=filters)
        assert response.status_code == 200
        return response.json()
    page = query(topic="行程", query="desk 5", kind="sentence", familiarity="new")
    assert [w["id"] for w in page["items"]] == [ids[69]]
    assert (page["learn"], page["due"], page["filtered"], page["total"]) == (1, 0, 1, 70)
    assert query(query="特别提示", kind="word")["filtered"] == 1
    assert query(query="AIRPORT CHECK-IN")["filtered"] == 70
    assert query(query="%")["filtered"] == 0
    assert query(topic="机场值机", kind="word", familiarity="new")["filtered"] == 63
    assert query(familiarity="familiar")["early"] == 2
    assert query(familiarity="forgot")["early"] == 1
    assert query(familiarity="uncertain")["due"] == 1
    assert query(familiarity="new")["filtered"] == 65
    assert query(topic="missing")["filtered"] == 0
    assert query(query="line 4", familiarity="forgot")["next_due_at"]


def test_study_batch_has_independent_cursor_surviving_rating_and_deletion(bag):
    client, ids, _, now = bag
    def study(activity, **params):
        return client.post("/api/words/study", json={"activity": activity, "size": 5, **params}).json()
    first = study("learn")
    assert [row["id"] for row in first["items"]] == [ids[i] for i in [0, 7, 6, 11, 10]]
    assert first["next_count"] == 5
    with SessionLocal() as db:
        db.delete(db.get(WordEntry, ids[10]))
        db.get(WordEntry, ids[9]).last_reviewed = now + timedelta(seconds=1)
        db.get(WordEntry, ids[9]).due_at = now + timedelta(days=1)
        db.add(WordEntry(client_id=db.get(WordEntry, ids[7]).client_id, text="late", created_at=now+timedelta(seconds=2)))
        db.commit()
    second = study("learn", after=first["after"], as_of=first["as_of"])
    assert [row["id"] for row in second["items"]] == [ids[i] for i in [8, 15, 14, 13, 12]]
    assert [row["id"] for row in study("due")["items"]] == ids[1:4]
    assert [row["id"] for row in study("early", familiarity="familiar")["items"]] == [ids[1], ids[5]]
    assert study("due", query="line 2", kind="word")["items"][0]["id"] == ids[2]
    assert study("learn", topic="行程", kind="sentence")["items"][0]["id"] == ids[-1]


def test_study_uses_one_snapshot_and_only_hydrates_the_requested_cards(bag):
    client, _, _, _ = bag
    loaded, reads = [], []

    def on_load(word, _context):
        loaded.append(word.id)

    def on_read(_conn, _cursor, sql, *_):
        if "from words" in sql.lower():
            reads.append(sql)

    event.listen(WordEntry, "load", on_load)
    event.listen(engine, "before_cursor_execute", on_read)
    try:
        result = client.post("/api/words/study", json={"activity": "learn", "size": 5}).json()
    finally:
        event.remove(engine, "before_cursor_execute", on_read)
        event.remove(WordEntry, "load", on_load)
    assert result["next_count"] == 5 and len(loaded) == 5
    assert len(reads) == 1


def test_dictionary_lookup_handles_non_ascii_case_without_folding_distinct_expressions(bag):
    client, ids, _, _ = bag
    with SessionLocal() as db:
        db.get(WordEntry, ids[2]).text = "CAFÉ"
        db.get(WordEntry, ids[3]).text = "CAFE"
        db.commit()
    result = client.post("/api/words/lookup", json={"texts": ["café"], "insensitive": True})
    assert [word["id"] for word in result.json()] == [ids[2]]


def test_lookup_is_owner_scoped_and_never_a_bulk_dump(bag):
    client, ids, other, _ = bag
    for data in ({"ids":[ids[-1],other]}, {"texts":["line 69"]}, {"texts":["LINE 69"],"insensitive":True}):
        result = client.post("/api/words/lookup", json=data)
        assert result.status_code == 200 and [w["id"] for w in result.json()] == [ids[69]]
    assert client.post("/api/words/lookup", json={"texts":["LINE 69"]}).json() == []
    assert client.post("/api/words/lookup", json={}).json() == []
    assert client.post("/api/words/lookup", json={"ids":ids * 2}).status_code == 422
    assert client.get("/api/words?limit=301").status_code == 422
    assert client.post("/api/words/study", json={"activity":"learn","size":21}).status_code == 422
    assert TestClient(app).post("/api/words/query", json={}).status_code == 400


def test_topic_moves_need_no_full_entries_and_preserve_learning(bag, monkeypatch):
    client, ids, _, _ = bag
    monkeypatch.setattr(words, "list_words", lambda *_: pytest.fail("read entire library"))
    payload = {"source": "机场值机", "target": "起飞", "compact": True}
    assert client.patch("/api/words/topics", json=payload).json() == {"changed": 68}
    assert client.post("/api/words/query", json={"topic": "起飞"}).json()["due"] == 3
    moved = client.request("DELETE", "/api/words/topics", json={**payload, "source": "起飞", "target": "行程"})
    assert moved.json() == {"changed": 68}
    page = client.post("/api/words/query", json={"topic": "行程"}).json()
    assert page["filtered"] == 70 and page["learn"] == 65
    assert next(w for w in page["items"] if w["id"] == ids[6])["learning_pending"]
