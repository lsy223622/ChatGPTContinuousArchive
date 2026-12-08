#!/usr/bin/env python3
"""Run the CCA archive service unittest suite.

Usage:
    python services/archive/run_tests.py [-v]

Fully offline: uses temp archive roots and ephemeral loopback ports; no
network, no real chat data, no external test frameworks (unittest only,
because pytest is unavailable in the M1 sandbox).
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
SRC_DIR = BASE_DIR / "src"
for path in (str(SRC_DIR), str(BASE_DIR)):
    if path not in sys.path:
        sys.path.insert(0, path)


def main(argv: list[str] | None = None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    verbosity = 2 if ("-v" in argv or "--verbose" in argv) else 1
    loader = unittest.TestLoader()
    suite = loader.discover(
        start_dir=str(BASE_DIR / "tests"),
        pattern="test_*.py",
        top_level_dir=str(BASE_DIR),
    )
    if loader.errors:  # import errors would otherwise only appear as failures
        for error in loader.errors:
            print(error, file=sys.stderr)
        return 1
    runner = unittest.TextTestRunner(verbosity=verbosity)
    result = runner.run(suite)
    print(
        f"\nRan {result.testsRun} tests: {len(result.failures)} failures, "
        f"{len(result.errors)} errors, {len(result.skipped)} skipped",
        file=sys.stderr,
    )
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
