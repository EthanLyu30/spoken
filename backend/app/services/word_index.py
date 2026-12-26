"""SQL projections for the paged library. Keep in sync with wordLibrary.ts and wordReview.ts."""

import re
from collections import Counter
from collections.abc import Mapping
from contextlib import nullcontext
from unicodedata import normalize

from pydantic_core import SchemaValidator, core_schema
from sqlalchemy import Boolean, case, false, func, literal_column, or_, select, true
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.orm import Session

from app.data.scenarios import SCENARIOS
from app.models.word import WordEntry


_TOPICS = {scene.id: scene.title_zh for scene in SCENARIOS} | {"custom": "自定义场景"}
# ECMAScript trim and \s include BOM and exclude some Python whitespace.
_SPACES = ("\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
           "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
_SPACE_RUN = re.compile(f"[{_SPACES}]+")


def effective_topic():
    return func.coalesce(
        func.nullif(WordEntry.topic, ""),
        case(_TOPICS, value=WordEntry.scenario_id, else_="未分类"),
    )


def _search_term(value: str) -> str:
    return _SPACE_RUN.sub(" ", normalize("NFKC", value).strip(_SPACES).lower())


def _sqlite_match(needle: str, *fields: str | None) -> bool:
    for value in fields:
        if value:
            value = normalize("NFKC", value).lower()
            if needle in value or (" " in needle and needle in _SPACE_RUN.sub(" ", value)):
                return True
    return False


def lower_text(db: Session, field):
    """Match the client’s lowercase comparison without stripping accents."""
    connection = db.connection()
    if connection.dialect.name == "sqlite":
        if not connection.info.get("spoken_word_lower"):
            connection.connection.dbapi_connection.create_function(
                "spoken_word_lower", 1, str.lower, deterministic=True)
            connection.info["spoken_word_lower"] = True
        return func.spoken_word_lower(field)
    if "spoken_word_icu" not in connection.info:
        connection.info["spoken_word_icu"] = connection.exec_driver_sql(
            "SELECT EXISTS (SELECT FROM pg_collation WHERE collname = 'und-x-icu')"
        ).scalar_one()
    return func.lower(field.collate("und-x-icu") if connection.info["spoken_word_icu"] else field)


def search_match(db: Session, query: str):
    """Literal substring in a single normalized field, including source snapshots."""
    needle = _search_term(query)
    if not needle:
        return true()
    connection = db.connection()
    source = WordEntry.source
    origin = case((source["key"].as_string() == "daily", "每日金句"), else_=source["title"].as_string())
    fields = (WordEntry.text, WordEntry.meaning, WordEntry.example, WordEntry.review_translation,
              effective_topic(), WordEntry.scenario_id, origin, source["previous_partner_message"].as_string())
    # The scene titles stay searchable even when a word has an explicit topic.
    scenes = [s.id for s in SCENARIOS if needle in _search_term(s.title) or needle in _search_term(s.title_zh)]
    if connection.dialect.name == "sqlite":
        if not connection.info.get("spoken_word_match_registered"):
            connection.connection.dbapi_connection.create_function(
                "spoken_word_match", -1, _sqlite_match, deterministic=True)
            connection.info["spoken_word_match_registered"] = True
        matches = func.spoken_word_match(needle, *fields, type_=Boolean)
    else:
        if "\x00" in needle:  # PostgreSQL text cannot contain NUL.
            return false()

        def contains(field):
            value = lower_text(db, func.normalize(field, literal_column("NFKC")))
            # Trimming fields cannot affect a trimmed nonempty needle. Compaction
            # only matters for a query that itself contains a space.
            if " " in needle:
                value = func.regexp_replace(value, _SPACE_RUN.pattern, " ", "g")
            return func.strpos(value, needle) > 0

        matches = func.coalesce(or_(*(contains(field) for field in fields)), false())
    return or_(WordEntry.scenario_id.in_(scenes), matches) if scenes else matches


REVIEW_FIELDS = ("text", "meaning", "example", "kind", "review_translation")
_FUNCTION_WORDS = frozenset((
    "am are as be been being can could did does from had has have how into its may might must one our "
    "shall she should than that the their them then there these they this those too was were what when "
    "where which who why will with would you your"
).split())
_TOKEN = re.compile(r"[A-Za-z]+(?:[’'-][A-Za-z]+)*")
_NOTE = re.compile(
    r"^(?:用于|用来|可用于|常用于|这句(?:话)?|该表达|(?:更|比较|非常|很)(?:自然|口语|地道)|"
    r"(?:简洁|直接|礼貌|委婉|自然|清楚|明确|正式|地道)地?(?:说明|表达|强调|指出|询问|回应|确认|提出))"
)
_USAGE = re.compile(r"^[a-z][^\r\n\u2028\u2029]*?(?:\b(?:sth|sb)\b|\.{3}|…)", re.ASCII | re.I)
_USAGE_END = re.compile(r"[^\r\n\u2028\u2029]*(?:表示|用于|用来|意为)")
# Pydantic's regex engine supports the same Unicode script properties as JS.
_HAN = SchemaValidator(core_schema.str_schema(pattern=r"\p{Script=Han}"))
_LATIN_OR_NUMBER = SchemaValidator(core_schema.str_schema(pattern=r"[\p{Script=Latin}\p{N}]"))


def _bounded_matches(value: str, target: str, blocked):
    """Literal matches, using different boundaries for a cloze and a leaked answer."""
    start = value.find(target)
    while start >= 0:
        end = start + len(target)
        if (start and blocked(value[start - 1])) or (end < len(value) and blocked(value[end])):
            start = value.find(target, start + 1)
        else:
            yield start
            # The next match must have its own leading separator.
            start = value.find(target, end + 1)


def _simple_fold(value: str) -> str:
    # JS /iu uses simple case folding: ß cannot match two characters ("ss").
    folded = value.casefold()
    if len(folded) == len(value):
        return folded
    return "".join(next((s for s in (ch.casefold(), ch.lower()) if len(s) == 1), ch) for ch in value)


def _has_cloze(text: str, example: str, sentence: bool) -> bool:
    tokens = Counter(token.lower() for token in _TOKEN.findall(text))
    if tokens.total() >= 2 and any(count == 1 and len(key) >= 3 and key not in _FUNCTION_WORDS
                                   for key, count in tokens.items()):
        return True
    expression = text.strip(_SPACES).rstrip(".!?")
    if sentence or not expression or not example:
        return False
    source = example.strip(_SPACES)
    matches = _bounded_matches(_simple_fold(source), _simple_fold(expression), str.isalnum)
    start = next(matches, None)
    if start is None or next(matches, None) is not None:
        return False
    return bool(re.search("[a-zA-Z]", source[:start] + source[start + len(expression):]))


def _can_translate(text: str, meaning: str, translation: str, sentence: bool, cloze: bool) -> bool:
    if sentence or (not cloze and text.strip(_SPACES)):
        return True
    meaning = meaning.strip(_SPACES)
    usage = _USAGE.match(meaning)
    if _NOTE.match(meaning) or (usage and _USAGE_END.match(meaning, usage.end())):
        return True
    prompt = translation.strip(_SPACES) or meaning
    if not _HAN.isinstance_python(prompt):
        return False
    target = _search_term(text).replace("‘", "'").replace("’", "'").rstrip(".!?")
    if not target:
        return False
    prompt = _search_term(prompt).replace("‘", "'").replace("’", "'")
    return next(_bounded_matches(prompt, target, _LATIN_OR_NUMBER.isinstance_python), None) is None


def compute_review_mask(values: Mapping) -> int:
    """Store only the two mode decisions, never a second copy of learner text."""
    text = values.get("text") or ""
    sentence = values.get("kind") == "sentence"
    cloze = _has_cloze(text, values.get("example") or "", sentence)
    translate = _can_translate(text, values.get("meaning") or "", values.get("review_translation") or "",
                               sentence, cloze)
    return int(translate) | (int(cloze) << 1)


def review_mask(db: Session):
    # During a rolling deploy an old worker can still insert NULL. Use the
    # nonempty text fallback until the next backfill or prompt edit.
    return func.coalesce(WordEntry.review_mask, 1)


def backfill_review_masks(bind: Engine | Connection) -> None:
    """Bound batch sizes and honor an enclosing migration transaction."""
    words = WordEntry.__table__
    batch_size = 128
    after = None
    while True:
        with (bind.begin() if isinstance(bind, Engine) else nullcontext(bind)) as connection:
            if connection.dialect.name == "sqlite" and not connection.connection.dbapi_connection.in_transaction:
                connection.exec_driver_sql("BEGIN IMMEDIATE")
            query = select(words.c.id, *(words.c[name] for name in REVIEW_FIELDS)).where(words.c.review_mask.is_(None))
            if after is not None:
                query = query.where(words.c.id > after)
            rows = connection.execute(query.order_by(words.c.id).limit(batch_size).with_for_update()).mappings().all()
            if not rows:
                return
            masks = {row.id: compute_review_mask(row) for row in rows}
            connection.execute(words.update().where(words.c.id.in_(masks), words.c.review_mask.is_(None))
                               .values(review_mask=case(masks, value=words.c.id)))
            if len(rows) < batch_size:
                return
            after = rows[-1].id
