"""CCA synthetic chat harness (fixture-only fake chat page + control API).

Run as a module from the ``tests`` directory::

    cd tests
    python -m harness --port 8098

Or from the repository root with ``tests`` on ``PYTHONPATH``::

    $env:PYTHONPATH = "tests"
    python -m harness --port 0 --port-file .tmp/harness-port

A bootstrap shim (``tests/harness/harness.py``) also makes the literal
``PYTHONPATH=tests/harness`` invocation work, because the task/verification
scripts use that form.

Loopback only, synthetic data only, no telemetry, no external network. This
package is NOT the archive service; it only produces deterministic page state
and scenario command scripts. Evidence label: ``fixture_passed`` only.
"""

from __future__ import annotations

__version__ = "0.1.0"
HARNESS_VERSION = __version__

from .assets import AssetLibrary  # noqa: E402
from .model import (  # noqa: E402
    COMMAND_NAMES,
    CommandError,
    Message,
    TabModel,
    TabRegistry,
)
from .server import (  # noqa: E402
    DEFAULT_HOST,
    DEFAULT_PORT,
    Harness,
    HarnessHTTPServer,
    HarnessRequestHandler,
    build_arg_parser,
    main,
    running_harness,
)
from .scenarios import SCENARIO_NAMES, get_scenario, list_scenarios  # noqa: E402

__all__ = [
    "AssetLibrary",
    "COMMAND_NAMES",
    "CommandError",
    "DEFAULT_HOST",
    "DEFAULT_PORT",
    "HARNESS_VERSION",
    "Harness",
    "HarnessHTTPServer",
    "HarnessRequestHandler",
    "Message",
    "SCENARIO_NAMES",
    "TabModel",
    "TabRegistry",
    "__version__",
    "build_arg_parser",
    "get_scenario",
    "list_scenarios",
    "main",
    "running_harness",
]
