"""Single MongoDB connection/session factory.

Lazy singleton — the client is created on first use, not at import time, so
importing this module never requires a live MongoDB connection (e.g. during
unit tests that mock repository.py).
"""
from __future__ import annotations

import os
from functools import lru_cache

from dotenv import load_dotenv
from pymongo import MongoClient
from pymongo.database import Database

load_dotenv()

_DEFAULT_URI = "mongodb://localhost:27017"
_DEFAULT_DB_NAME = "network_watch"


@lru_cache(maxsize=1)
def get_client() -> MongoClient:
    uri = os.environ.get("MONGODB_URI", _DEFAULT_URI)
    return MongoClient(uri)


def get_db() -> Database:
    db_name = os.environ.get("MONGODB_DB_NAME", _DEFAULT_DB_NAME)
    return get_client()[db_name]
