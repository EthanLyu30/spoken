"""Verify user outcomes separately from raw browser diagnostics."""
from datetime import datetime, timedelta, timezone
import json
from uuid import uuid4

from app.db import SessionLocal
from app.models.telemetry import TelemetryRecord
from app.services.telemetry import experience_summary


def test_grouped_rounds_use_final_outcomes_even_with_reordered_delivery():
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    release = uuid4().hex
    ids = [uuid4().hex for _ in range(12)]

    with SessionLocal() as db:
        def emit(interaction, op, result, *, run=None, age=1, version=release, **attrs):
            trace_id = uuid4().hex
            db.add(TelemetryRecord(
                trace_id=trace_id, interaction_id=interaction, source="browser",
                operation=op, outcome=result, duration_ms=1, release=version,
                started_at=now - timedelta(seconds=age), test_run_id=run,
                spans_json=json.dumps([{"name": op, "attributes": attrs}]),
            ))
            return trace_id

        # Three failures in one exchange, delivered in reverse order.
        failure = emit(ids[0], "voice.complete", "error")
        emit(ids[0], "speech.complete", "error", age=2)
        emit(ids[0], "speech.native_start", "error", age=3)
        emit(ids[1], "asr.transcribe", "ok")
        emit(ids[1], "asr.attempt", "error", age=2, stage="open")
        emit(ids[1], "asr.attempt", "ok", age=1.5, stage="http_buffered", result_class="nonempty")
        emit(ids[2], "speech.complete", "ok", speech_fallback="attempted", reason="end_before_start")
        emit(ids[3], "voice.complete", "cancelled")
        emit(ids[3], "asr.finalize", "error", age=3)
        emit(ids[4], "voice.complete", "ok")
        emit(ids[4], "speech.complete", "ok")
        emit(ids[4], "voice.first_audio", "ok")
        emit(ids[5], "asr.attempt", "ok", stage="open")
        emit(ids[6], "asr.attempt", "error", stage="stream")
        emit(ids[7], "pronunciation.stop_to_result", "timeout", age=25)
        emit(None, "speech.complete", "error")
        emit(None, "asr.attempt", "ok")
        emit(ids[8], "page.error", "error")
        emit(ids[9], "chat.complete", "ok")
        emit(ids[10], "voice.complete", "error", age=26*3600)
        emit(ids[1], "voice.complete", "error", run="qa")
        emit(ids[1], "voice.complete", "cancelled", run="second")
        emit(ids[0], "voice.complete", "ok", version="other")
        db.flush()

        def summary(**kwargs):
            return experience_summary(db, hours=24, browser_release=release, **kwargs)["rounds"]

        unmarked = summary(traffic="unmarked")
        assert unmarked == {
            "total": 8, "completed": 3, "failed": 2, "cancelled": 1, "incomplete": 2,
            "recovered": 2, "unlinked_samples": 2, "unlinked_failures": 1, "failure_samples": 8,
            "latest_failure_id": failure,
        }
        assert summary(traffic="all")["total"] == 10
        assert summary(traffic="test")["failed"] == 1
        assert summary(test_run_id="second")["cancelled"] == 1

        # A click on the latest failure must not mix a QA run or a different
        # browser release into the same interaction's evidence.
        from app.api.admin import _detail
        emit(ids[0], "asr.attempt", "ok", run="qa")
        db.flush()
        detail = _detail(failure, db)
        assert len(detail["related"]) == 2
        assert all(row["release"] == release and not row["test_run_id"] for row in detail["related"])


def test_successful_fallback_is_not_counted_as_failed_or_a_second_round():
    release = uuid4().hex
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with SessionLocal() as db:
        for op, outcome, attrs in [
            ("asr.attempt", "timeout", {"stage":"whole_clip"}),
            ("asr.attempt", "ok", {"stage":"http_buffered","result_class":"nonempty"}),
            ("voice.complete", "ok", {}),
            ("voice.complete", "ok", {}),
        ]:
            db.add(TelemetryRecord(trace_id=uuid4().hex, source="browser", operation=op,
                outcome=outcome, duration_ms=5, started_at=now, release=release, interaction_id=release,
                spans_json=json.dumps([{"name":op, "attributes":attrs}])))
        db.flush()
        rounds = experience_summary(db, hours=1, release=release)["rounds"]
        assert rounds["total"] == rounds["completed"] == rounds["recovered"] == 1
        assert rounds["failed"] == 0 and rounds["latest_failure_id"] is None
        assert rounds["failure_samples"] == 1


def test_followup_pronunciation_does_not_change_a_conversation_outcome():
    release = uuid4().hex
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with SessionLocal() as db:
        def emit(interaction, op, result, **attrs):
            db.add(TelemetryRecord(trace_id=uuid4().hex, source="browser", interaction_id=interaction,
                operation=op, outcome=result, duration_ms=8, started_at=now, release=release,
                spans_json=json.dumps([{"name":op, "attributes":attrs}])))

        first, second, third, fourth, fifth = (uuid4().hex for _ in range(5))
        emit(first, "speech.complete", "error")
        emit(first, "pronunciation.click_to_result", "ok")
        emit(second, "voice.complete", "ok")
        emit(second, "pronunciation.click_to_result", "error")
        emit(third, "asr.attempt", "cancelled", stage="stream", asr_reason="user_cancelled")
        emit(fourth, "asr.attempt", "ok", stage="open", attempt=2)
        emit(fourth, "voice.complete", "ok")
        emit(fifth, "asr.attempt", "ok", stage="open", attempt=2)
        db.flush()
        rounds = experience_summary(db, hours=1, release=release)["rounds"]
        assert rounds["total"] == 5 and rounds["completed"] == 2
        assert rounds["failed"] == rounds["recovered"] == rounds["cancelled"] == rounds["incomplete"] == 1
        assert rounds["failure_samples"] == 2
