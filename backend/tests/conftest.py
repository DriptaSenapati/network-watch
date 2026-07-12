"""Points the test suite at its own isolated SQLite file — never the developer's
real `network_watch.db`.

`backend/datastore/client.py::get_connection()` is a process-wide `lru_cache`
singleton keyed off `SQLITE_DB_PATH`, so this env var must be set before any
backend module first opens a connection. pytest collects `conftest.py` before it
imports any test module, which is what makes setting it here — rather than in a
fixture — actually take effect.

Without this, `pytest`/`make test` silently wipes whatever pipeline runs an
investigator had done through the running app (both processes share one file by
default) every time the suite's `clear_runtime_collections()` fixture runs.
"""
from __future__ import annotations

import os
from pathlib import Path

_TEST_DB_PATH = Path(__file__).resolve().parent.parent.parent / "network_watch_test.db"
os.environ.setdefault("SQLITE_DB_PATH", str(_TEST_DB_PATH))
