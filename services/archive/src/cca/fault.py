"""Test-only fault injection.

M1 acceptance requires proving the crash window between "raw event file
persisted" and "SQLite index committed": if the process dies there, the client
retries the same ``event_id`` and the server must recover the intermediate
state without double counting.

The real crash is simulated by an environment variable so tests can exercise
the recovery path deterministically **without** killing a process:

    CCA_TEST_FAULT=after_raw_before_db

The hook is never active by default (the environment variable must be set) and
is documented in ``services/archive/README.md``.  A set-but-unknown value is
ignored so a stale variable cannot corrupt normal runs.
"""

from __future__ import annotations

import os

FAULT_ENV_VAR = "CCA_TEST_FAULT"
FAULT_AFTER_RAW_BEFORE_DB = "after_raw_before_db"
KNOWN_FAULTS = frozenset({FAULT_AFTER_RAW_BEFORE_DB})

#: Error code returned per event when the hook fires (client may retry).
FAULT_ERROR_CODE = "injected_fault"


class InjectedFault(Exception):
    def __init__(self, point: str) -> None:
        self.point = point
        self.code = FAULT_ERROR_CODE
        super().__init__(f"injected fault at {point}")


def is_fault_enabled() -> bool:
    value = os.environ.get(FAULT_ENV_VAR, "").strip()
    return value in KNOWN_FAULTS


def maybe_inject(point: str) -> None:
    if point not in KNOWN_FAULTS:
        return
    value = os.environ.get(FAULT_ENV_VAR, "").strip()
    if value == point:
        raise InjectedFault(point)
