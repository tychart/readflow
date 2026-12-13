"""Pure backoff policy for retrying an unavailable inference connection.

A timed-out audio.cpp request is ambiguous: it may still be running upstream,
so ReadFlow requeues the chunk but opens its provider circuit breaker instead
of immediately issuing an overlapping request. After a bounded delay the
scheduler resets its local HTTP adapter and lets the next tick retry. audio.cpp
continues to own its process, device memory, loaded models, and idle unloading.
"""

from __future__ import annotations

from enum import StrEnum


class DispatchBlock(StrEnum):
    """Why a tick could not dispatch while work was pending."""

    PROVIDER_ERROR = "provider_error"


class RecoveryAction(StrEnum):
    """The local action that can restore provider connectivity."""

    RESET_PROVIDER = "reset_provider"


# The wait tops out at `stall_seconds * 32` instead of growing without bound.
MAX_RECOVERY_BACKOFF_EXPONENT = 5


def recovery_delay_seconds(stall_seconds: float, attempts: int) -> float:
    """How long dispatch must stay blocked before recovery attempt `attempts`."""

    if attempts < 0:
        attempts = 0
    return stall_seconds * float(2 ** min(attempts, MAX_RECOVERY_BACKOFF_EXPONENT))


def plan_recovery(
    *,
    block: DispatchBlock | None,
    blocked_seconds: float,
    attempts: int,
    stall_seconds: float,
) -> RecoveryAction | None:
    """Choose whether to reset the local provider adapter this tick."""

    if block is None or stall_seconds <= 0:
        return None
    if blocked_seconds < recovery_delay_seconds(stall_seconds, attempts):
        return None
    return RecoveryAction.RESET_PROVIDER
