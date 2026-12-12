from datetime import datetime, timedelta
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.db import SessionLocal, engine
from app.main import app
from app.models.progress import LearningEvent
from app.models.session import PracticeSession, Turn
from app.models.word import WordEntry
from app.schemas.session import SessionScene
from app.services import progress


def test_study_plan_uses_the_same_queues_and_only_an_owned_learned_expression():
    owner = str(uuid4())
    now = datetime.utcnow()
    custom = SessionScene(title="Bike repair", partner_role="Mechanic", goal="Arrange a repair",
                          persona="Repair bikes", opening_line="What's broken?")
    with SessionLocal() as db:
        db.add_all([
            WordEntry(client_id=owner, text="unrated", scenario_id="airport"),
            WordEntry(client_id=owner, text="still learning", learning_pending=True, familiarity="forgot"),
            WordEntry(client_id=owner, text="please check", scenario_id="airport", familiarity="familiar",
                      last_reviewed=now - timedelta(days=2), due_at=now - timedelta(minutes=5)),
            WordEntry(client_id=owner, text="same device", scenario_id="custom", familiarity="familiar",
                      source={"key": "custom-" + custom.identity()}, last_reviewed=now, due_at=now + timedelta(days=1)),
            WordEntry(client_id=owner, text="ignored", mastered=True),
            WordEntry(client_id="someone-else", text="private", scenario_id="airport", familiarity="familiar"),
        ])
        db.commit()
    client = TestClient(app, headers={"X-Client-Id": owner})
    plan = client.get("/api/progress/study").json()
    assert (plan["learn"], plan["due"], plan["scene"]) == (2, 1, "airport")
    assert client.get("/api/progress/coaching?scene=airport").json()["practice_expression"] == "please check"
    assert client.get("/api/progress/coaching?scene=custom").json()["practice_expression"] is None
    lookup = "/api/progress/coaching/custom/lookup"
    assert client.post(lookup, json={"custom": custom.model_dump()}).json()["practice_expression"] == "same device"
    assert client.post(lookup, json={"custom": {**custom.model_dump(), "title": "Museum"}}).json()["practice_expression"] is None


def test_learning_outcomes_count_unaided_recall_and_only_real_followups(monkeypatch):
    owner = str(uuid4())
    now = datetime(2026, 12, 12, 11)
    monkeypatch.setattr(progress, "utcnow", lambda: now)
    with SessionLocal() as db:
        for i, (word, days, recall) in enumerate([("tea", 35, "guided"), ("tea", 2, "first"),
                                                 ("milk", 10, "first"), ("milk", 1, "second"),
                                                 ("latte", 0, "guided"), ("legacy", 1, None)]):
            db.add(LearningEvent(event_key=str(uuid4()), client_id=owner, event_type="word_reviewed",
                                 source_id=i // 2, word_text=word, occurred_at=now - timedelta(days=days), kind=recall))
        for index in range(2):
            db.add(PracticeSession(client_id=owner, scenario_id="cafe", created_at=now - timedelta(days=index),
                                   corrections=[{"original": "tea", "suggestion": "the tea", "note": "",
                                                 "category": "articles", "turn_index": 1}],
                                   turns=[Turn(idx=0, role="assistant", content="Milk?"),
                                          Turn(idx=1, role="user", content="A cup of tea, please.")]))
        for text in ("tea", "milk", "eat"):
            db.add(WordEntry(client_id=owner, scenario_id="cafe", text=text, created_at=now - timedelta(days=5)))
        db.commit()
    client = TestClient(app, headers={"X-Client-Id": owner})
    metrics = client.get("/api/progress/outcomes").json()
    assert metrics["first"] == 2 and metrics["attempts"] == 4
    assert metrics["retention_7"] == {"first": 1, "attempts": 2}
    assert metrics["retention_30"] == {"first": 1, "attempts": 1}
    assert metrics["used"] == 1 and metrics["expressions"] == 3
    assert metrics["recurring"] == 1
    assert client.get("/api/progress/outcomes", headers={"X-Client-Id": "other-" + owner}).json()["attempts"] == 0


@pytest.mark.skipif(engine.dialect.name != "sqlite", reason="SQLite stores legacy dates as text")
def test_sqlite_learning_outcomes_mix_offset_and_utc_timestamps(monkeypatch):
    owner = uuid4().hex
    now = datetime(2026, 12, 12, 11)
    monkeypatch.setattr(progress, "utcnow", lambda: now)
    with SessionLocal() as db:
        tea = WordEntry(client_id=owner, text="tea", scenario_id="cafe")
        milk = WordEntry(client_id=owner, text="milk", created_at=now - timedelta(days=10),
                         last_reviewed=now, familiarity="familiar")
        db.add_all([tea, milk])
        db.flush()
        prior = progress.record_event(db, owner, "word_reviewed", source_id=milk.id, word_text="milk")
        progress.record_event(db, owner, "word_reviewed", source_id=milk.id, word_text="milk",
                              occurred_at=now, kind="first")
        db.add(PracticeSession(client_id=owner, scenario_id="cafe", created_at=now,
                               turns=[Turn(idx=0, role="user", content="Tea, please.")]))
        # The previous rating was exactly seven days earlier. This collection
        # precedes the conversation by one microsecond, despite the later clock.
        db.connection().exec_driver_sql("UPDATE learning_events SET occurred_at = ? WHERE event_key = ?",
                                        ("2026-12-05T19:00:00+08:00", prior.event_key))
        db.connection().exec_driver_sql("UPDATE words SET created_at = ? WHERE id = ?",
                                        ("2026-12-12 18:59:59.999999+08:00", tea.id))
        db.connection().exec_driver_sql("UPDATE words SET due_at = ? WHERE id = ?",
                                        ("2026-12-12T19:00:00+08:00", milk.id))
        db.commit()
    client = TestClient(app, headers={"X-Client-Id": owner})
    assert client.get("/api/progress/study").json()["due"] == 1
    metrics = client.get("/api/progress/outcomes").json()
    assert metrics["retention_7"] == {"first": 1, "attempts": 1}
    assert (metrics["used"], metrics["expressions"]) == (1, 1)
    due, = client.get("/api/words/due").json()
    assert due["text"] == "milk"
    response = client.post(f"/api/words/{due['id']}/review", json={
        "remembered": True, "activity": "due", "created_at": due["created_at"],
    })
    assert response.status_code == 200
    assert datetime.fromisoformat(response.json()["due_at"]) == now + timedelta(days=1)
    assert client.get("/api/words/due").json() == []
    assert client.get("/api/progress/study").json()["due"] == 0


def test_custom_expression_usage_requires_the_original_scene():
    owner = str(uuid4())
    now = progress.utcnow()
    custom = SessionScene(title="Buying tickets", partner_role="Cashier", goal="Buy two tickets",
                          persona="At a gallery", opening_line="How can I help?")
    with SessionLocal() as db:
        for text, title in [("two tickets", "Buying tickets"), ("please", "At the station")]:
            scene = custom.model_copy(update={"title": title})
            db.add(WordEntry(client_id=owner, scenario_id="custom", text=text, created_at=now - timedelta(days=3),
                             source={"key": "custom-" + scene.identity(), "title": title}))
        for snapshot in [custom.model_dump(), None, {"invalid": True}]:
            db.add(PracticeSession(client_id=owner, scenario_id="custom", custom=snapshot, created_at=now,
                                   turns=[Turn(idx=0, role="user", content="Two tickets, please.")]))
        db.commit()
    metrics = TestClient(app, headers={"X-Client-Id": owner}).get("/api/progress/outcomes").json()
    assert (metrics["used"], metrics["expressions"]) == (1, 1)
