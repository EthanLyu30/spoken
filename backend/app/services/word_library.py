"""Word-bag queries. Only hydrate cards the learner is about to see."""
from datetime import datetime

from sqlalchemy import and_, case, func, or_, select, tuple_
from sqlalchemy.orm import Session

from app.data.scenarios import SCENARIOS
from app.models.word import WordEntry as W
from app.schemas.word_library import Cursor, Filters, Lookup, PageQuery, StudyPage, StudyQuery, WordPage
from app.services import progress
from app.services.practice import history_timestamp
from app.services.word_index import effective_topic, lower_text, review_mask, search_match


class Scope:
    """Single definition of membership for the plan counts and actual decks."""

    def __init__(self, db: Session, owner: str, filters: Filters, now: datetime):
        self.created = history_timestamp(db, W.created_at)
        self.scheduled = func.coalesce(history_timestamp(db, W.due_at), datetime(1970, 1, 1))
        familiarity = case(
            (W.mastered, "familiar"), (W.familiarity != "", W.familiarity),
            (W.box != 0, "familiar"), (W.last_reviewed.is_not(None), "forgot"), else_="new",
        )
        learning = W.learning_pending | (familiarity == "new")
        self.eligible = ~W.mastered if filters.familiarity != "familiar" else W.id.is_not(None)
        self.learn = ~W.mastered & learning
        self.learned = ~W.mastered & ~learning
        self.due = self.learned & (self.scheduled <= now)
        self.early = self.eligible & ~learning & ((familiarity != "forgot") | (self.scheduled <= now))

        conditions = [W.client_id == owner]
        if filters.topic:
            conditions.append(effective_topic() == filters.topic)
        if filters.kind in ("word", "sentence"):
            conditions.append(W.kind == "sentence" if filters.kind == "sentence" else W.kind != "sentence")
        if filters.familiarity:
            conditions.append(self.learn if filters.familiarity == "new" else familiarity == filters.familiarity)
        if filters.query:
            conditions.append(search_match(db, filters.query))
        self.matches = and_(*conditions)


def _summary(db: Session, scope: Scope, filters: Filters, now: datetime):
    # A small set of grouped counts suffices for choosing the automatic question
    # type across the entire queue, even if only the last page supports it.
    flags = select(
        scope.eligible.label("eligible"), scope.learn.label("learn"),
        scope.due.label("due"), scope.early.label("early"), review_mask(db).label("mask"),
        case((scope.learned & (scope.scheduled > now), scope.scheduled)).label("future"),
    ).where(scope.matches).subquery().c
    groups = (flags.eligible, flags.learn, flags.due, flags.early, flags.mask)
    rows = db.execute(select(*groups, func.count().label("n"), func.min(flags.future).label("next_due"))
                      .group_by(*groups)).all()
    learn = sum(r.n for r in rows if r.learn)
    due = sum(r.n for r in rows if r.due)
    early = sum(r.n for r in rows if r.early)
    chosen = "learn" if learn else "due" if due else "early"
    masks = {r.mask for r in rows if getattr(r, chosen)}
    mode = filters.mode or ("translate" if masks & {1, 3} else "cloze" if 2 in masks else "flip")
    fallback = {"translate": {0}, "cloze": {0, 1}, "flip": set()}[mode]
    return dict(filtered=sum(r.n for r in rows), learn=learn, due=due, early=early, mode=mode,
                next_due_at=min((r.next_due for r in rows if r.next_due is not None), default=None),
                recall_count=sum(r.n for r in rows if r.eligible and r.mask in fallback))


def _position(column, cursor: Cursor, older: bool):
    key = tuple_(column, W.id)
    value = (cursor.stamp, cursor.id)
    return key < value if older else key > value


def _page_rows(db: Session, scope: Scope, query: PageQuery, count: int):
    key = scope.created
    rows = select(W).where(scope.matches)
    offset = 0
    position = query.after or query.before
    if query.locate:
        created = db.scalar(select(key).where(scope.matches, W.id == query.locate))
        if created is not None:
            position = Cursor(stamp=created, id=query.locate)
    if query.after:
        items = db.scalars(rows.where(_position(key, position, older=True))
                           .order_by(key.desc(), W.id.desc()).limit(query.limit)).all()
        if items:
            # A cursor row may have been removed or moved since the last read.
            first = Cursor(stamp=items[0].created_at, id=items[0].id)
            offset = db.scalar(select(func.count()).where(scope.matches, _position(key, first, older=False)))
            return items, offset
        # The last page may have just been deleted.
        offset = max(0, count - 1) // query.limit * query.limit
    elif position:
        newer = _position(key, position, older=False)
        rank = db.scalar(select(func.count()).where(scope.matches, newer))
        if query.before:
            if rank:
                items = db.scalars(rows.where(newer).order_by(key, W.id).limit(query.limit)).all()
                return list(reversed(items)), max(0, rank - len(items))
        else:
            offset = rank // query.limit * query.limit
    return db.scalars(rows.order_by(key.desc(), W.id.desc()).offset(offset).limit(query.limit)).all(), offset


def page(db: Session, owner: str, query: PageQuery) -> WordPage:
    now = progress.utcnow()
    scope = Scope(db, owner, query, now)
    summary = _summary(db, scope, query, now)
    items, offset = _page_rows(db, scope, query, summary["filtered"])
    topic = effective_topic()
    groups = db.execute(select(topic.label("name"), func.count().label("n"),
                               func.count().filter(W.kind != "sentence").label("words"),
                               func.count().filter(or_(W.topic.is_(None), W.topic == "")).label("inferred"))
                        .where(W.client_id == owner).group_by(topic)).all()
    scene_id = None
    if query.topic:
        scene_id = db.scalar(select(W.scenario_id).where(
            W.client_id == owner, topic == query.topic, W.scenario_id.in_([s.id for s in SCENARIOS]),
        ).order_by(scope.created.desc(), W.id.desc()).limit(1))

    def cursor(entry):
        return Cursor(stamp=entry.created_at, id=entry.id)

    return WordPage(
        items=items, offset=offset, total=sum(r.n for r in groups), word_count=sum(r.words for r in groups),
        topics=[dict(name=r.name, count=r.n, inferred=bool(r.inferred)) for r in groups], scene_id=scene_id,
        before=cursor(items[0]) if items and offset else None,
        after=cursor(items[-1]) if items and offset + len(items) < summary["filtered"] else None,
        **summary,
    )


def study(db: Session, owner: str, query: StudyQuery) -> StudyPage:
    now = progress.utcnow()
    cutoff = min(query.as_of, now) if query.as_of else now
    scope = Scope(db, owner, query, cutoff)
    learn = query.activity == "learn"
    key = scope.created if learn else scope.scheduled
    queue = {"learn": scope.learn, "due": scope.due, "early": scope.early}[query.activity]
    candidates = select(W.id, key.label("stamp")).where(scope.matches, queue)
    if query.after:
        # Ratings change due_at. A just-rated item must not re-enter the
        # continuation at its new position, including in early review.
        reviewed = history_timestamp(db, W.last_reviewed)
        candidates = candidates.where(_position(key, query.after, older=learn),
                                      scope.created <= cutoff, or_(reviewed.is_(None), reviewed <= cutoff))
    order = (key.desc(), W.id.desc()) if learn else (key, W.id)
    # Bound the lookahead to two groups and obtain the cards and cursor
    # in a single snapshot, even when another tab is rating or deleting.
    keys = candidates.order_by(*order).limit(query.size * 2).subquery()
    cards = db.execute(select(W, keys.c.stamp, func.count().over().label("available"))
                       .join(keys, keys.c.id == W.id).where(W.client_id == owner)
                       .order_by(*order).limit(query.size)).all()
    next_count = cards[0].available - len(cards) if cards else 0
    last = cards[-1] if next_count else None
    return StudyPage(items=[r[0] for r in cards], as_of=cutoff, next_count=next_count,
                     after=Cursor(stamp=last.stamp, id=last[0].id) if last else None)


def lookup(db: Session, owner: str, query: Lookup):
    predicates = []
    if query.ids:
        predicates.append(W.id.in_(query.ids))
    if query.texts:
        predicates.append(lower_text(db, W.text).in_([s.lower() for s in query.texts])
                          if query.insensitive else W.text.in_(query.texts))
    if not predicates:
        return []
    return db.scalars(select(W).where(W.client_id == owner, or_(*predicates))
                      .order_by(W.created_at.desc(), W.id.desc())).all()
