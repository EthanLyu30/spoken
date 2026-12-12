"""Review awards stay transactional without reaggregating an unchanged journal."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, insert, select
from sqlalchemy.orm import Session

from app import db as database
from app.db import Base, SessionLocal
from app.models.progress import EarnedBadge, LearningEvent
from app.models.word import WordEntry
from app.services import progress, users, words


def _badges(db, owner):
    return set(db.scalars(select(EarnedBadge.badge_key).where(EarnedBadge.client_id == owner)))


@pytest.mark.parametrize("distinct", [1, 12])
def test_repeated_review_work_is_bounded_with_thousands_of_events(distinct):
    engine = create_engine("sqlite://")
    try:
        Base.metadata.create_all(engine)
        with engine.connect() as conn, Session(conn, expire_on_commit=False) as db:
            entry = words.create_word(db, "owner", "word-0", "", "", "")
            other = words.create_word(db, "owner", "other", "", "", "")
            db.execute(insert(LearningEvent), [
                {"event_key": str(i), "client_id": "owner", "event_type": "word_reviewed",
                 "source_id": 100 + i, "occurred_at": entry.created_at, "word_text": f"word-{i % distinct}"}
                for i in range(5000)
            ])
            db.commit()
            words.review_word(db, entry, remembered=True)
            assert ("reviewed_words_10" in _badges(db, "owner")) == (distinct >= 10)
            # Count actual SQLite VM work, including any scan hidden inside a single query.
            batches = []
            raw = conn.connection.dbapi_connection
            raw.set_progress_handler(lambda: batches.append(1), 1000)
            try:
                target = entry if distinct == 1 else other
                reviewed = words.review_word_by_id(db, "owner", target.id, False, client_request_id="two")
                assert reviewed.familiarity == "forgot"
            finally:
                raw.set_progress_handler(None, 0)
            assert len(batches) < 10
    finally:
        engine.dispose()


def test_repeat_review_rechecks_streak_at_local_midnight_and_does_not_replay(monkeypatch):
    owner = uuid4().hex
    now = datetime(2026, 3, 1, 18, 14, 59)
    monkeypatch.setattr(progress, "utcnow", lambda: now)
    with SessionLocal() as db:
        entry = WordEntry(client_id=owner, text="late", created_at=now)
        words.record_collection(db, entry)
        db.commit()
        words.review_word(db, entry, True, "Asia/Kathmandu", "first")
        for day in range(1, 7):
            now = datetime(2026, 3, day, 18, 15)
            words.review_word(db, entry, True, "Asia/Kathmandu", "first")
            assert ("streak_3" in _badges(db, owner)) == (day > 2)
            assert "streak_7" not in _badges(db, owner)
            words.review_word(db, entry, True, "Asia/Kathmandu", f"day-{day}")
            assert ("streak_3" in _badges(db, owner)) == (day >= 2)
        assert "streak_7" in _badges(db, owner)


@pytest.mark.parametrize("claim", [False, True])
def test_same_day_review_rechecks_historical_streak_after_timezone_or_owner_change(claim):
    guest, account = uuid4().hex, f"u:{uuid4().hex}"
    with SessionLocal() as db:
        entry = words.create_word(db, account, "train", "", "", "")
        first_owner = guest if claim else account
        # Three consecutive Shanghai days but only two UTC days.
        for owner, stamp in [(first_owner, datetime(2020, 1, 1, 15, 30)),
                             (first_owner, datetime(2020, 1, 1, 16, 30)),
                             (account, datetime(2020, 1, 2, 16, 30))]:
            progress.record_event(db, owner, "practice", occurred_at=stamp)
        db.commit()
        words.review_word(db, entry, True, "Asia/Shanghai" if claim else "UTC")
        if claim:
            users.claim_device_data(db, guest, account)
        assert "streak_3" not in _badges(db, account)
        words.review_word(db, entry, True, "Asia/Shanghai")
        assert "streak_3" in _badges(db, account)


def test_tenth_distinct_expression_awarded_once_for_concurrent_reviews_of_reused_id():
    owner = uuid4().hex
    with SessionLocal() as db:
        first = words.create_word(db, owner, "word-0", "", "", "")
        tenth = words.create_word(db, owner, "new text", "", "", "")
        for i in range(1, 9):
            progress.record_event(db, owner, "word_reviewed", source_id=tenth.id, word_text=f"word-{i}")
        db.commit()
        words.review_word(db, first, True)
        assert "reviewed_words_10" not in _badges(db, owner)

    def rate(_):
        with SessionLocal() as db:
            return words.review_word_by_id(db, owner, tenth.id, True, client_request_id="same-intent",
                                           created_at=tenth.created_at.isoformat()).box

    with ThreadPoolExecutor(max_workers=3) as pool:
        assert list(pool.map(rate, range(3))) == [1, 1, 1]
    with SessionLocal() as db:
        assert "reviewed_words_10" in _badges(db, owner)
        events = db.scalars(select(LearningEvent).where(LearningEvent.client_id == owner,
            LearningEvent.event_type == "word_reviewed")).all()
        assert len(events) == 10


def test_existing_sqlite_owner_and_events_survive_repeat_initialization(monkeypatch):
    engine = create_engine("sqlite://")
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE TABLE progress_owners (client_id VARCHAR(64) PRIMARY KEY)")
            conn.exec_driver_sql("INSERT INTO progress_owners VALUES ('legacy')")
            conn.exec_driver_sql("""CREATE TABLE learning_events (
                event_key VARCHAR(80) PRIMARY KEY, client_id VARCHAR(64), event_type VARCHAR(24), source_id INTEGER,
                client_session_id VARCHAR(64), occurred_at DATETIME, scenario_id VARCHAR(64),
                kind VARCHAR(24), score FLOAT, word_text VARCHAR(600))""")
            conn.exec_driver_sql("""INSERT INTO learning_events(event_key, client_id, event_type, source_id, word_text)
                VALUES ('old', 'legacy', 'word_reviewed', 1, 'old expression')""")
        monkeypatch.setattr(database, "engine", engine)
        monkeypatch.setattr(database, "_url", str(engine.url))
        database.init_db()
        database.init_db()
        with Session(engine, expire_on_commit=False) as db:
            entry = words.create_word(db, "legacy", "new expression", "", "", "")
            words.review_word(db, entry, True)
            assert db.get(LearningEvent, "old").word_text == "old expression"
            plan = db.connection().exec_driver_sql("""EXPLAIN QUERY PLAN SELECT event_key FROM learning_events
                WHERE client_id='legacy' AND event_type='word_reviewed' AND source_id=1""").all()
            assert any("source_id=?" in row[-1] for row in plan)
    finally:
        engine.dispose()
