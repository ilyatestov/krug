#!/usr/bin/env python3
"""
pytest-конфигурация: изолированная БД для всех тестов (задача 9).
Выполняется до импорта модулей сервера.
"""
import os
import tempfile

# Временный каталог данных для тестов (до импорта config/server)
TEST_DATA_DIR = os.environ.setdefault("KRUG_DATA", tempfile.mkdtemp(prefix="krug-test-"))
os.environ.setdefault("KRUG_FILES_DIR", os.path.join(TEST_DATA_DIR, "files"))


def pytest_runtest_setup(item):
    """Гарантировать схему БД перед каждым тестом (идемпотентно)."""
    from server.db import ensure_initialized
    ensure_initialized()
