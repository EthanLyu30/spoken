"""The paged library must match wordLibrary.ts and wordReview.ts before pagination."""

from uuid import uuid4

import pytest
from sqlalchemy import create_engine, insert, select, update

from app import db as database
from app.db import SessionLocal
from app.models.word import WordEntry
from app.services.word_index import backfill_review_masks, effective_topic, review_mask, search_match


@pytest.fixture
def library():
    with SessionLocal() as db:
        owner = uuid4().hex
        db.add_all([
            WordEntry(client_id=owner, text="first", scenario_id="cafe", topic="团    建",
                      meaning="ＣＡＦÉ\t\nＤＥＳＫ", example="discount 50%_off\\", review_translation="预定座位"),
            WordEntry(client_id=owner, text="second", scenario_id="custom", topic="",
                      source={"key": "custom-" + "a" * 64, "title": "自行车维修",
                              "previous_partner_message": "How\u00a0  long\ufeffwill it take?"}),
            WordEntry(client_id=owner, text="third", scenario_id="old-scene", meaning="ΟΔΟΣ",
                      source={"key": "daily", "title": "hidden"}),
            WordEntry(client_id=owner, text="fourth", scenario_id="airport", example="discount 500xoff"),
        ])
        db.flush()
        yield db, owner


def test_topics_fall_back_only_for_missing_or_empty_assignments(library):
    db, owner = library
    topics = db.scalars(select(effective_topic()).where(WordEntry.client_id == owner).order_by(WordEntry.id))
    assert list(topics) == ["团    建", "自定义场景", "未分类", "机场值机"]


@pytest.mark.parametrize(("query", "expected"), [
    ("  ＦｉＲｓＴ  ", ["first"]),
    ("cafe\u0301  desk", ["first"]),
    ("50%_off\\", ["first"]),
    ("预定座", ["first"]),
    ("团 建", ["first"]),
    ("咖啡馆", ["first"]),
    ("Ordering AT A", ["first"]),
    ("自定义场景", ["second"]),
    ("自行车", ["second"]),
    ("long\n will", ["second"]),
    ("未分类", ["third"]),
    ("old-scene", ["third"]),
    ("每日金句", ["third"]),
    ("οδος", ["third"]),
    ("hidden", []),
    ("custom-aaaa", []),
    ("first café", []),
    ("' OR 1=1 --", []),
    ("  \t", ["first", "second", "third", "fourth"]),
])
def test_search_matches_literal_substrings_within_one_indexed_field(library, query, expected):
    db, owner = library
    matches = db.scalars(select(WordEntry.text).where(
        WordEntry.client_id == owner, search_match(db, query)
    ).order_by(WordEntry.id))
    assert list(matches) == expected


def test_missing_optional_fields_cannot_turn_a_search_miss_into_sql_null(library):
    db, owner = library
    matches = db.scalars(select(search_match(db, "fourth")).where(
        WordEntry.client_id == owner).order_by(WordEntry.id))
    assert list(matches) == [False, False, False, True]


def test_review_modes_cover_cloze_and_translation_fallbacks():
    # Bit 1 means translate stays translate. Bit 2 means cloze stays cloze.
    cases = [
        (" \t", {}, 0),
        ("invoice", {}, 1),
        ("invoice?", {"example": "Send an INVOICE."}, 2),
        ("invoice", {"example": "Send an invoice.", "meaning": "发票"}, 3),
        ("invoice", {"example": "Send invoice, INVOICE."}, 1),
        ("invoice", {"example": "Send 发invoice."}, 1),
        ("invoice", {"example": "Send invoice２."}, 1),
        ("invoice", {"example": "invoice 票"}, 1),
        ("C++", {"example": "Can you use C++?"}, 2),
        ("invoice", {"kind": "sentence", "example": "Send an invoice."}, 1),
        ("please wait", {"kind": "sentence"}, 3),
        ("Who are you?", {}, 1),
        ("Go BACK back!", {}, 1),
        ("go can't", {}, 2),
        ("single room", {"meaning": "单人间", "review_translation": "单人间ＳＩＮＧＬＥ   room"}, 2),
        ("don't stop!", {"meaning": "继续don’t stop"}, 2),
        ("show up", {"meaning": "用于解释show up"}, 3),
        ("show up", {"meaning": "show up sth表示出现"}, 3),
        ("stay", {"example": "Please stay.", "meaning": "保持stayé"}, 3),
        ("stay", {"example": "Please stay.", "meaning": "请stay在家"}, 2),
        ("stay", {"example": "Please stay.", "meaning": "𠮷"}, 3),
    ]
    owner = uuid4().hex
    with SessionLocal() as db:
        db.add_all(WordEntry(client_id=owner, text=text, **fields) for text, fields, _ in cases)
        db.flush()
        masks = db.scalars(select(review_mask(db)).where(WordEntry.client_id == owner).order_by(WordEntry.id))
        assert list(masks) == [expected for _, _, expected in cases]


@pytest.mark.parametrize("style", ["executemany", "core", "orm"])
def test_bulk_inserts_compute_per_row_review_modes(style):
    owner = uuid4().hex
    rows = [{"client_id": owner, "text": text, "meaning": meaning}
            for text, meaning in [("ok", ""), ("please wait", ""), ("come in", "请进")]]
    with SessionLocal() as db:
        if style == "orm":
            db.execute(insert(WordEntry).values(rows).returning(WordEntry.id)).all()
        elif style == "core":
            db.execute(WordEntry.__table__.insert().values(rows))
        else:
            db.execute(WordEntry.__table__.insert(), rows)
        assert list(db.scalars(select(review_mask(db)).where(
            WordEntry.client_id == owner).order_by(WordEntry.id))) == [1, 2, 3]


def test_review_mask_only_refreshes_when_prompt_content_changes():
    with SessionLocal() as db:
        entry = WordEntry(text="invoice", client_id=uuid4().hex)
        db.add(entry)
        db.flush()
        # Simulate a legacy writer which omitted the derived column.
        db.execute(update(WordEntry).where(WordEntry.id == entry.id).values(review_mask=None))
        entry.topic = "账单"
        entry.mastered = True
        db.flush()
        assert db.scalar(select(WordEntry.review_mask).where(WordEntry.id == entry.id)) is None
        assert db.scalar(select(review_mask(db)).where(WordEntry.id == entry.id)) == 1
        for name, value, expected in [
            ("example", "Check the invoice.", 2),
            ("meaning", "发票", 3),
            ("review_translation", "发票 invoice", 2),
            ("kind", "sentence", 1),
            ("text", "Check the invoice.", 3),
        ]:
            setattr(entry, name, value)
            db.flush()
            assert db.scalar(select(WordEntry.review_mask).where(WordEntry.id == entry.id)) == expected


def test_legacy_masks_backfill_in_batches_without_rewriting_existing_rows(monkeypatch):
    legacy = create_engine("sqlite://")
    monkeypatch.setattr(database, "engine", legacy)
    monkeypatch.setattr(database, "_url", str(legacy.url))
    try:
        with legacy.begin() as conn:
            conn.exec_driver_sql("""CREATE TABLE words (
                id INTEGER PRIMARY KEY, text TEXT, meaning TEXT, example TEXT, kind TEXT,
                created_at TEXT, box INTEGER, due_at TEXT)""")
            conn.exec_driver_sql(
                "INSERT INTO words VALUES (?, 'check in', '', '', 'phrase', 'old', 3, 'later')",
                [(i,) for i in range(257)],
            )
        database._migrate_sqlite()
        backfill_review_masks(legacy)
        with legacy.begin() as conn:
            assert conn.exec_driver_sql("SELECT count(*) FROM words WHERE review_mask = 2").scalar_one() == 257
            conn.exec_driver_sql("UPDATE words SET review_mask = 1 WHERE id = 0")
            conn.exec_driver_sql("UPDATE words SET review_mask = NULL, meaning = '登记' WHERE id = 2")
        database._migrate_sqlite()
        backfill_review_masks(legacy)
        with legacy.connect() as conn:
            assert conn.exec_driver_sql(
                "SELECT id, text, meaning, box, due_at, review_mask FROM words WHERE id IN (0, 2) ORDER BY id"
            ).all() == [(0, "check in", "", 3, "later", 1), (2, "check in", "登记", 3, "later", 3)]
    finally:
        legacy.dispose()
