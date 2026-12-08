"""Bootstrap shim so ``PYTHONPATH=tests/harness; python -m harness`` also works.

Canonical invocation (see README) is ``cd tests; python -m harness`` or
``PYTHONPATH=tests; python -m harness``. Some automation instead puts
``tests/harness`` itself on ``PYTHONPATH``; ``python -m harness`` then resolves
this file. We add the parent ``tests`` directory to ``sys.path`` and delegate to
the real package entry point so there is exactly one implementation.

This module is intentionally tiny and has no side effects when imported.
"""

from __future__ import annotations

import os
import sys

_TESTS_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

from harness.server import main as _main  # noqa: E402

if __name__ == "__main__":
    sys.exit(_main())
