"""Unit tests for the scheduler's provider-recovery backoff policy."""

from __future__ import annotations

from app.scheduler.recovery import (
    MAX_RECOVERY_BACKOFF_EXPONENT,
    DispatchBlock,
    RecoveryAction,
    plan_recovery,
    recovery_delay_seconds,
)

STALL = 45.0


def test_no_stall_means_no_recovery():
    assert (
        plan_recovery(block=None, blocked_seconds=10_000, attempts=5, stall_seconds=STALL) is None
    )


def test_automatic_recovery_can_be_disabled():
    assert (
        plan_recovery(
            block=DispatchBlock.PROVIDER_ERROR,
            blocked_seconds=10_000,
            attempts=0,
            stall_seconds=0,
        )
        is None
    )


def test_nothing_happens_before_the_stall_window():
    assert (
        plan_recovery(
            block=DispatchBlock.PROVIDER_ERROR,
            blocked_seconds=STALL - 0.1,
            attempts=0,
            stall_seconds=STALL,
        )
        is None
    )


def test_provider_error_resets_the_local_adapter_after_the_stall_window():
    assert (
        plan_recovery(
            block=DispatchBlock.PROVIDER_ERROR,
            blocked_seconds=STALL,
            attempts=0,
            stall_seconds=STALL,
        )
        == RecoveryAction.RESET_PROVIDER
    )


def test_recovery_delay_doubles_and_is_capped():
    assert recovery_delay_seconds(STALL, 0) == STALL
    assert recovery_delay_seconds(STALL, 1) == STALL * 2
    assert recovery_delay_seconds(STALL, 2) == STALL * 4
    assert recovery_delay_seconds(STALL, 99) == STALL * 2**MAX_RECOVERY_BACKOFF_EXPONENT
    assert recovery_delay_seconds(STALL, -3) == STALL


def test_backoff_holds_off_the_second_attempt():
    assert (
        plan_recovery(
            block=DispatchBlock.PROVIDER_ERROR,
            blocked_seconds=STALL + 1,
            attempts=1,
            stall_seconds=STALL,
        )
        is None
    )
    assert (
        plan_recovery(
            block=DispatchBlock.PROVIDER_ERROR,
            blocked_seconds=STALL * 2,
            attempts=1,
            stall_seconds=STALL,
        )
        == RecoveryAction.RESET_PROVIDER
    )
