"""One resumable assessment per owner, with idempotent, scheduled ratings."""

from itertools import islice
from uuid import uuid4

from sqlalchemy import JSON, and_, delete, func, insert, literal, or_, select, true
from sqlalchemy.orm import Session

from app.models.progress import LearningEvent
from app.models.word import WordEntry
from app.models.word_retest import WordRetest, WordRetestItem
from app.schemas.word import Word, WordRecall, WordSource
from app.schemas.word_retest import Rating, RetestItem, RetestLearningSnapshot, RetestRound, RetestState, StartRetest
from app.services import progress, scene_bookmarks, words


_ACTUAL_RATINGS = ("familiar", "uncertain", "forgot")
_REINFORCEMENT_GAP = 2


class RetestWordChanged(ValueError):
    """The word's review state changed after it was shown in the assessment."""


def _current(db: Session, owner: str) -> WordRetest | None:
    return db.scalar(select(WordRetest).where(WordRetest.client_id == owner))


def _matching_word(owner: str):
    return and_(WordEntry.client_id == owner, WordEntry.id == WordRetestItem.word_id,
                WordEntry.created_at == WordRetestItem.word_created_at)


def _describe(db: Session, owner: str) -> RetestRound | None:
    # Under READ COMMITTED, picking the next item in a second statement can
    # observe a rating that the counts missed. Read the whole round together.
    active = select(WordRetest.id).where(WordRetest.client_id == owner).cte("active_retest")
    # Positions are unique within this round. The frozen rating still counts
    # when its word has since been deleted.
    later_ratings = func.count().filter(WordRetestItem.rating.in_(_ACTUAL_RATINGS)).over(
        order_by=WordRetestItem.position, rows=(1, None),
    )
    members = (select(WordRetestItem.position, WordRetestItem.kind, WordRetestItem.rating,
                      WordRetestItem.reinforcement_order, WordRetestItem.reinforced,
                      WordEntry.id.label("live_word_id"), WordEntry.learning_pending,
                      later_ratings.label("later_ratings"))
        .select_from(WordRetestItem)
        .join(active, WordRetestItem.retest_id == active.c.id)
        .outerjoin(WordEntry, _matching_word(owner)).cte("retest_members"))
    m = members.c
    reinforcement_pending = and_(m.reinforcement_order.is_not(None), m.reinforced.is_(False), m.learning_pending.is_(False))
    reinforcement_eligible = and_(reinforcement_pending, m.later_ratings >= _REINFORCEMENT_GAP)
    live = m.live_word_id.is_not(None)
    unrated = m.rating.is_(None)
    assessment_pending = and_(unrated, live)
    totals = select(
        func.count().filter(m.kind != "sentence").label("words"),
        func.count().filter(m.kind == "sentence").label("sentences"),
        func.count().filter(m.rating == "familiar").label("familiar"),
        func.count().filter(m.rating == "uncertain").label("uncertain"),
        func.count().filter(m.rating == "forgot").label("forgot"),
        func.count().filter(or_(m.rating == "unavailable", and_(unrated, m.live_word_id.is_(None)))).label("skipped"),
        func.count().filter(live, m.rating.in_(_ACTUAL_RATINGS), m.learning_pending.is_(True)).label("learning_pending_count"),
        func.count().filter(assessment_pending).label("assessment_remaining"),
        func.count().filter(reinforcement_eligible, live).label("reinforcement_remaining"),
        func.count().filter(reinforcement_pending, live, m.later_ratings < _REINFORCEMENT_GAP).label("reinforcement_deferred"),
    ).subquery()
    rated = m.rating.is_not(None)
    pending = (select(m.position, m.live_word_id, rated.label("reinforcement"))
               .where(live, or_(unrated, reinforcement_eligible))
               .order_by(rated, m.reinforcement_order, m.position).limit(1).subquery())
    row = db.execute(select(active.c.id, *totals.c, pending.c.position, pending.c.reinforcement, WordEntry)
        .select_from(active).join(totals, true()).outerjoin(pending, true())
        .outerjoin(WordEntry, WordEntry.id == pending.c.live_word_id)
        .execution_options(populate_existing=True)).one_or_none()
    if row is None:
        return None
    (retest_id, word_count, sentence_count, familiar, uncertain, forgot, skipped, learning_pending_count, assessment_remaining,
     remaining, deferred,
     position, reinforcement, word) = row
    if assessment_remaining:
        remaining += deferred
        deferred = 0
    item = None
    if word is not None:
        item = RetestItem(position=position, word=Word.model_validate(word),
                          phase="reinforcement" if reinforcement else "assessment")
    return RetestRound(id=retest_id, words=word_count, sentences=sentence_count, familiar=familiar,
        uncertain=uncertain, forgot=forgot, skipped=skipped, reinforcement_remaining=remaining,
        reinforcement_deferred=deferred, learning_pending_count=learning_pending_count, next_item=item)


def _unadded(db: Session, owner: str):
    pending = {}
    for scene, cues in scene_bookmarks.saved_sentences(db, owner):
        for cue in cues:
            pending.setdefault(scene_bookmarks.sentence_key(cue.sentence), (scene, cue))
    if not pending:
        return pending.values()

    # One bind even for a large set of saved hints. Return only candidate keys,
    # never definitions or examples from the bag.
    keys = literal(list(pending), type_=JSON)
    connection = db.connection()
    if connection.dialect.name == "sqlite":
        if not connection.info.get("spoken_sentence_key_registered"):
            connection.connection.dbapi_connection.create_function(
                "spoken_sentence_key", 1, scene_bookmarks.sentence_key, deterministic=True)
            connection.info["spoken_sentence_key_registered"] = True
        key = func.spoken_sentence_key(WordEntry.text)
        candidate = key.in_(select(func.json_each(keys).table_valued("value").c.value))
    else:
        # In the C locale lower() and these whitespace ranges reproduce the
        # ASCII portion of sentence_key. Stream non-ASCII candidates as well
        # for exact Python case folding (e.g. Straße matches STRASSE).
        text = WordEntry.text.collate("C")
        key = func.btrim(func.regexp_replace(func.lower(text), "[\t-\r\x1c- ]+", " ", "g"))
        candidate = or_(key.in_(select(func.json_array_elements_text(keys))),
                        func.octet_length(text) != func.char_length(text))
    matches = (select(key).distinct().where(WordEntry.client_id == owner, candidate)
               .execution_options(yield_per=256))
    with db.scalars(matches) as values:
        for value in values:
            pending.pop(scene_bookmarks.sentence_key(value), None)
            if not pending:
                break
    return pending.values()


def _import_scene(db: Session, owner: str) -> None:
    missing = iter(_unadded(db, owner))
    table = WordEntry.__table__
    # Stay below SQLite's historical 999-bind limit, including column defaults.
    batch_size = 900 // len(table.columns)
    while batch := list(islice(missing, batch_size)):
        rows = []
        for scene, cue in batch:
            custom = scene.scene_key.startswith("custom-")
            source = WordSource(key=scene.scene_key, title=scene.title) if custom else None
            rows.append(dict(client_id=owner, text=cue.sentence, meaning=cue.meaning, example=cue.sentence,
                kind="sentence", scenario_id="custom" if custom else scene.scene_key, topic=scene.title[:48],
                source=source.model_dump() if source else None))
        # Core keeps per-row defaults (including review_mask) keyed by column name.
        # Pair each receipt with its inserted row, independent of RETURNING order.
        added = db.execute(table.insert().values(rows).returning(table.c.id, table.c.text, table.c.created_at))
        db.execute(insert(LearningEvent).values([
            dict(event_key=str(uuid4()), client_id=owner, event_type="word_collected",
                 source_id=row.id, occurred_at=row.created_at, word_text=row.text)
            for row in added]))


def _visible_round(round: RetestRound, *, spaced: bool) -> RetestRound:
    if not spaced and round.next_item is not None and round.next_item.phase == "reinforcement":
        # Old clients can only answer assessment items.
        return round.model_copy(update={"next_item": None})
    return round


def read(db: Session, owner: str, *, spaced: bool = False) -> RetestState:
    total, sentences = db.execute(select(func.count(), func.count().filter(WordEntry.kind == "sentence"))
                                  .where(WordEntry.client_id == owner)).one()
    current = _describe(db, owner)
    return RetestState(words=total - sentences, sentences=sentences,
        unadded_scene=len(_unadded(db, owner)),
        round=_visible_round(current, spaced=spaced) if current is not None else None)


def discard(db: Session, retest_id: str) -> None:
    db.execute(delete(WordRetestItem).where(WordRetestItem.retest_id == retest_id))
    db.execute(delete(WordRetest).where(WordRetest.id == retest_id))


def begin(db: Session, owner: str, payload: StartRetest, timezone: str) -> RetestRound:
    progress.lock_owner(db, owner)
    previous = _describe(db, owner)
    if previous is not None and (previous.next_item or payload.replace_id != previous.id):
        visible = _visible_round(previous, spaced=payload.spaced)
        if previous.next_item is not None and visible.next_item is None and payload.replace_id == previous.id:
            raise ValueError("本轮还有补练，请刷新页面后继续。")
        db.commit()
        return visible
    if payload.include_scene:
        _import_scene(db, owner)
        progress.stats_and_awards(db, owner, timezone)
    if previous is not None:
        discard(db, previous.id)
    retest = WordRetest(id=str(uuid4()), client_id=owner)
    db.add(retest)
    db.flush()
    # Freeze every incarnation in one statement, keeping zero-based positions
    # and putting words and phrases before sentences regardless of mastery.
    position = func.row_number().over(order_by=(WordEntry.kind == "sentence", WordEntry.id)) - 1
    snapshot = (select(literal(retest.id), position, WordEntry.id, WordEntry.created_at, WordEntry.kind)
                .where(WordEntry.client_id == owner))
    db.execute(insert(WordRetestItem).from_select(
        ["retest_id", "position", "word_id", "word_created_at", "kind"], snapshot))
    result = _describe(db, owner)
    assert result is not None
    if not result.words and not result.sentences:
        db.rollback()  # Keep the previous round if the bag is now empty.
        raise ValueError("还没有可以重测的收藏。")
    db.commit()
    return result


def _reinforce(db: Session, owner: str, item: WordRetestItem, *, live: bool) -> None:
    if item.reinforcement_order is None:
        raise ValueError("这条表达没有待巩固记录，请刷新后继续。")
    if item.reinforced or not live:
        return
    current = _describe(db, owner)
    assert current is not None
    pending = current.next_item
    if pending is not None and pending.phase == "reinforcement" and pending.position == item.position:
        item.reinforced = True
    else:
        raise ValueError("请按当前重测顺序完成巩固。")


def rate(db: Session, owner: str, retest_id: str, position: int, rating: Rating, timezone: str,
         *, followup: bool = False, spaced: bool = False,
         learning_snapshot: RetestLearningSnapshot | None = None, recall: WordRecall | None = None) -> RetestRound:
    progress.lock_owner(db, owner)
    retest = _current(db, owner)
    item = db.get(WordRetestItem, (retest_id, position)) if retest and retest.id == retest_id else None
    if item is None:
        raise LookupError("没找到这条重测记录。")
    entry = words.get_word(db, owner, item.word_id, created_at=item.word_created_at.isoformat())
    if rating == "reinforced":
        _reinforce(db, owner, item, live=entry is not None)
    elif item.rating is not None:
        if item.rating != rating:
            raise ValueError("这条表达已在另一处定级，请刷新后继续。")
    elif entry is not None:
        if learning_snapshot is not None:
            can_confirm = words.can_confirm_learning(entry)
            last_reviewed = entry.last_reviewed.isoformat() if entry.last_reviewed is not None else None
            if learning_snapshot.learning != can_confirm or learning_snapshot.last_reviewed != last_reviewed:
                db.rollback()
                raise RetestWordChanged("这条收藏的学习进度已更新，请按最新题目重新作答。")
        learning_confirmation = learning_snapshot is not None and learning_snapshot.learning
        item.rating = rating
        queue_followup = rating == "forgot" and followup and not (learning_confirmation or entry.learning_pending)
        if queue_followup:
            # Assign the random sort key once so the tail can resume in the same order.
            item.reinforcement_order = uuid4().hex
        if rating != "unavailable":
            activity: words.ReviewActivity | None
            if learning_confirmation:
                activity = "learn_confirm"
            else:
                if rating != "familiar" and not entry.learning_pending:
                    entry.mastered = False
                activity = "retest" if spaced or queue_followup else None
            words.apply_locked_review(db, entry, rating == "familiar", timezone,
                                      uncertain=rating == "uncertain", commit=False, activity=activity, recall=recall)
    db.flush()
    result = _describe(db, owner)
    assert result is not None
    confirmed = item.reinforced if rating == "reinforced" else item.rating == rating
    if entry is not None and confirmed:
        result.confirmed_rating = rating
        result.updated_word = Word.model_validate(entry)
    db.commit()
    return _visible_round(result, spaced=spaced)


def claim(db: Session, device: str, owner: str) -> None:
    guest = _current(db, device)
    if guest is not None:
        if _current(db, owner) is None:
            guest.client_id = owner
        else:
            discard(db, guest.id)
