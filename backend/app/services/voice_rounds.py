"""Count retained browser interactions independently of per-stage trace totals."""

from dataclasses import dataclass
from datetime import datetime

# A final call outcome supersedes its playback and ASR results. Sample receipt
# order is not a timeline: an offline ASR failure may arrive hours after success.
_FINAL = {
    "voice.complete": 4,
    "speech.complete": 3,
    "pronunciation.stop_to_result": 3,
    "pronunciation.click_to_result": 3,
    "asr.transcribe": 2,
}
VOICE_EVENTS = (*_FINAL, "voice.first_audio", "asr.attempt", "asr.finalize",
                "speech.first_audio", "speech.request_to_audio", "speech.voice_resolution",
                "speech.play_start", "speech.cloud_fetch", "speech.playback",
                "speech.final_text_to_audio", "speech.native_start", "speech.native_end")
FAILURES = {"error", "timeout"}
RECOVERY_REASONS = ("startup_timeout", "end_before_start", "speech_error")


@dataclass(slots=True)
class _Round:
    final: tuple[int, datetime, int] | None = None
    trace_id: str | None = None
    outcome: str | None = None
    saw_failure: bool = False
    recovery: bool = False
    saw_playback: bool = False


class VoiceRounds:
    def __init__(self):
        self.groups: dict[tuple[str, str | None, str], _Round] = {}
        self.scores: dict[tuple[str, str | None, str], _Round] = {}
        self.unlinked_samples = self.unlinked_failures = self.failure_samples = 0

    def observe(self, row, attributes: dict) -> None:
        op = row.operation
        if op not in VOICE_EVENTS:
            return
        failed = row.outcome in FAILURES
        self.failure_samples += int(failed)
        if not row.interaction_id:
            self.unlinked_samples += 1
            self.unlinked_failures += int(failed)
            return

        key = (row.release, row.test_run_id, row.interaction_id)
        # A later pronunciation check can reuse the original dialogue ID.
        # Keep its raw samples but do not let a grade rewrite that turn.
        target = self.scores if op.startswith("pronunciation.") else self.groups
        group = target.setdefault(key, _Round())
        group.saw_failure |= failed
        group.saw_playback |= op.startswith(("speech.", "voice."))
        if op == "speech.complete":
            group.recovery |= (attributes.get("speech_fallback") == "attempted" or
                               attributes.get("reason") in RECOVERY_REASONS)
        priority = _FINAL.get(op, 0)
        if op == "asr.attempt":
            if row.outcome == "cancelled" and attributes.get("asr_reason") == "user_cancelled":
                priority = 1
            if row.outcome == "ok":
                # A second open proves a fallback, but it cannot prove
                # successful transcription without the final text signal.
                group.recovery |= attributes.get("attempt") == 2
                if (attributes.get("result_class") == "nonempty" and
                        attributes.get("stage") in ("http_buffered", "whole_clip", "stream_final")):
                    priority = 1
        if priority:
            rank = (priority, row.started_at, row.id)
            if group.final is None or rank > group.final:
                group.final, group.trace_id, group.outcome = rank, row.trace_id, row.outcome

    def summary(self) -> dict:
        completed = failed = cancelled = recovered = 0
        latest = None
        groups = self.scores | self.groups
        for group in groups.values():
            # If playback began, a successful upstream transcription alone
            # cannot establish whether this exchange ultimately completed.
            if not group.final or (group.saw_playback and group.final[0] < 3):
                continue
            if group.outcome == "ok":
                completed += 1
                recovered += int(group.saw_failure or group.recovery)
            elif group.outcome == "cancelled":
                cancelled += 1
            elif group.outcome in FAILURES:
                failed += 1
                if latest is None or group.final[1:] > latest[0]:
                    latest = (group.final[1:], group.trace_id)
        return {
            "total": len(groups), "completed": completed, "failed": failed,
            "cancelled": cancelled, "recovered": recovered,
            "incomplete": len(groups) - completed - failed - cancelled,
            "failure_samples": self.failure_samples, "unlinked_samples": self.unlinked_samples,
            "unlinked_failures": self.unlinked_failures, "latest_failure_id": latest[1] if latest else None,
        }
