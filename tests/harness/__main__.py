"""``python -m harness`` entry point when the ``tests`` directory is importable."""

from __future__ import annotations

import sys

from .server import main

if __name__ == "__main__":
    sys.exit(main())
