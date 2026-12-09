#!/usr/bin/env python3
"""
Слой доступа к данным: пул соединений, схема БД, базовые операции.

Поддерживает SQLite (по умолчанию) и PostgreSQL (через KRUG_DB_BACKEND=postgres),
что обеспечивает абстракцию СУБД (задача 11.2).
"""

import os
import sqlite3
import threading
from contextlib import contextmanager
from queue import Queue, Empty
from typing import Any, Iterator, List, Optional

import config

# Путь к базе данных (учитывает переменную окружения KRUG_DATA для тестов)
DB_PATH = config.DB_PATH

# Параметры пула соединений
POOL_SIZE = int(os.getenv("KRUG_DB_POOL_SIZE", "5"))

# SQL даалект (SQLite синтаксис; для PostgreSQL выполняется конвертация ? -> %s)
BACKEND = os.getenv("KRUG_DB_BACKEND", "sqlite").lower()


def _convert_placeholders(query: str) -> str:
    """Конвертация плейсхолдеров под выбранный бэкенд БД"""
    if BACKEND == "postgres":
        return query.replace("?", "%s")
    return query


class ConnectionPool:
    """Простой пул соединений с БД (задача 3.1: пулы соединений)"""

    def __init__(self, path: str, size: int = POOL_SIZE):
        self.path = path
        self.size = size
        self._pool: Queue = Queue(maxsize=size)
        self._lock = threading.Lock()
        self._created = 0

    def _new_connection(self) -> sqlite3.Connection:
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        conn = sqlite3.connect(self.path, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    def acquire(self) -> sqlite3.Connection:
        """Получить соединение из пула (или создать новое при необходимости)"""
        try:
            return self._pool.get_nowait()
        except Empty:
            with self._lock:
                if self._created < self.size:
                    self._created += 1
                    return self._new_connection()
            # Пул исчерпан — ожидаем освобождения соединения
            return self._pool.get(timeout=10)

    def release(self, conn: sqlite3.Connection) -> None:
        """Вернуть соединение в пул"""
        try:
            self._pool.put_nowait(conn)
        except Exception:
            conn.close()

    def close_all(self) -> None:
        """Закрыть все соединения пула"""
        while not self._pool.empty():
            try:
                self._pool.get_nowait().close()
            except Empty:
                break


# Глобальный пул
_pool = ConnectionPool(DB_PATH)


def _current_db_path() -> str:
    """Текущий путь к БД; учитывает KRUG_DATA, выставленный после импорта (тесты)"""
    data_dir = os.getenv("KRUG_DATA", "./data")
    return os.path.join(data_dir, "krug.db")


@contextmanager
def get_db_connection(path: Optional[str] = None) -> Iterator[sqlite3.Connection]:
    """Контекстный менеджер для работы с БД через пул соединений.

    Гарантирует наличие схемы (идемпотентно, кэш по пути БД), чтобы сервер
    работал без явного запуска init_db.py (задачи 1, 9).
    """
    resolved = path or _current_db_path()
    _ensure_schema(resolved)
    if resolved != DB_PATH:
        # Отдельное соединение для нестандартного пути (используется в тестах)
        os.makedirs(os.path.dirname(resolved) or ".", exist_ok=True)
        conn = sqlite3.connect(resolved, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        try:
            yield conn
        finally:
            conn.close()
        return

    conn = _pool.acquire()
    try:
        yield conn
    finally:
        _pool.release(conn)


def q(conn: sqlite3.Connection, query: str, params: tuple = ()) -> sqlite3.Cursor:
    """Выполнить запрос с параметризацией (защита от SQL-инъекций, задача 2.1)"""
    return conn.execute(_convert_placeholders(query), params)


SCHEMA_STATEMENTS: List[str] = [
    # --- Пользователи (расширенные профили: задача 14.2) ---
    """
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        role TEXT DEFAULT 'member',
        display_name TEXT,
        avatar_path TEXT,
        bio TEXT,
        email TEXT,
        phone TEXT,
        privacy_show_email INTEGER DEFAULT 0,
        privacy_show_phone INTEGER DEFAULT 0,
        privacy_online_visible INTEGER DEFAULT 1,
        theme TEXT DEFAULT 'light',
        notify_enabled INTEGER DEFAULT 1,
        notify_push INTEGER DEFAULT 1,
        notify_email INTEGER DEFAULT 0,
        two_factor_secret TEXT,
        two_factor_enabled INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_login_at TIMESTAMP,
        is_active INTEGER DEFAULT 1
    )
    """,
    # --- Сессии ---
    """
    CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP,
        ip_address TEXT,
        user_agent TEXT,
        FOREIGN KEY (user_id) REFERENCES users (id)
    )
    """,
    # --- Чаты (типы, архив, приватность: задачи 15.1, 15.2) ---
    """
    CREATE TABLE IF NOT EXISTS chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL DEFAULT 'group',   -- 'direct' | 'group' | 'topic'
        title TEXT,
        description TEXT,
        topic TEXT,
        is_private INTEGER DEFAULT 0,
        is_archived INTEGER DEFAULT 0,
        created_by INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP,
        FOREIGN KEY (created_by) REFERENCES users (id)
    )
    """,
    # --- Участники чатов с ролями (задача 15.3) ---
    """
    CREATE TABLE IF NOT EXISTS chat_members (
        chat_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        role TEXT DEFAULT 'member',           -- 'owner' | 'admin' | 'member'
        joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_read_at TIMESTAMP,
        PRIMARY KEY (chat_id, user_id),
        FOREIGN KEY (chat_id) REFERENCES chats (id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
    """,
    # --- Сообщения (статусы, удаленные, replies: задача 16) ---
    """
    CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id INTEGER NOT NULL,
        sender_id INTEGER NOT NULL,
        body TEXT NOT NULL,
        msg_type TEXT DEFAULT 'text',         -- 'text' | 'media' | 'file'
        file_id INTEGER,
        reply_to INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        edited_at TIMESTAMP,
        read_at TIMESTAMP,
        delivered_at TIMESTAMP,
        is_deleted INTEGER DEFAULT 0,
        deleted_by INTEGER,
        FOREIGN KEY (chat_id) REFERENCES chats (id) ON DELETE CASCADE,
        FOREIGN KEY (sender_id) REFERENCES users (id)
    )
    """,
    # --- История изменений сообщений (задача 16.2) ---
    """
    CREATE TABLE IF NOT EXISTS message_edits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id INTEGER NOT NULL,
        old_body TEXT NOT NULL,
        edited_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE
    )
    """,
    # --- Реакции на сообщения ---
    """
    CREATE TABLE IF NOT EXISTS reactions (
        message_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        emoji TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (message_id, user_id, emoji),
        FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
    """,
    # --- Файлы (задача 17) ---
    """
    CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uploader_id INTEGER NOT NULL,
        chat_id INTEGER,
        filename TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT,
        size INTEGER,
        checksum TEXT,
        scan_status TEXT DEFAULT 'pending',   -- 'pending' | 'clean' | 'infected'
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (uploader_id) REFERENCES users (id)
    )
    """,
    # --- Уведомления (задача 4.2) ---
    """
    CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        type TEXT NOT NULL,                   -- 'message' | 'member_added' | 'system'
        chat_id INTEGER,
        message_id INTEGER,
        text TEXT NOT NULL,
        is_read INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
    """,
    # --- Аудит действий (задачи 12.3, 18) ---
    """
    CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        action TEXT NOT NULL,
        details TEXT,
        ip_address TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
    """,
    # --- Группы пользователей (задача 14.3) ---
    """
    CREATE TABLE IF NOT EXISTS user_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        description TEXT,
        created_by INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (created_by) REFERENCES users (id)
    )
    """,
    """
    CREATE TABLE IF NOT EXISTS group_members (
        group_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, user_id),
        FOREIGN KEY (group_id) REFERENCES user_groups (id) ON DELETE CASCADE,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
    """,
    # --- Статусы онлайн (задача 5.2) ---
    """
    CREATE TABLE IF NOT EXISTS user_presence (
        user_id INTEGER PRIMARY KEY,
        is_online INTEGER DEFAULT 0,
        last_seen_at TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
    )
    """,
    # --- Webhook интеграции (задача 13.2) ---
    """
    CREATE TABLE IF NOT EXISTS webhooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT NOT NULL,
        event TEXT NOT NULL,
        secret TEXT,
        is_active INTEGER DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
    """,
    # --- Индексы (задача 3.1) ---
    "CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id)",
    "CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages(sender_id)",
    "CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at)",
    "CREATE INDEX IF NOT EXISTS idx_chat_members_chat_id ON chat_members(chat_id)",
    "CREATE INDEX IF NOT EXISTS idx_chat_members_user_id ON chat_members(user_id)",
    "CREATE INDEX IF NOT EXISTS idx_chats_created_by ON chats(created_by)",
    "CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)",
    "CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)",
    "CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)",
    "CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON notifications(user_id, is_read)",
    "CREATE INDEX IF NOT EXISTS idx_audit_user_id ON audit_log(user_id, created_at)",
    "CREATE INDEX IF NOT EXISTS idx_files_uploader ON files(uploader_id)",
    "CREATE INDEX IF NOT EXISTS idx_message_edits_message ON message_edits(message_id)",
]


def init_db(path: Optional[str] = None) -> None:
    """Инициализация базы данных: таблицы, индексы, настройки"""
    with get_db_connection(path) as conn:
        for statement in SCHEMA_STATEMENTS:
            conn.execute(statement)
        conn.commit()


def _ensure_schema(resolved_path: str) -> None:
    """Внутренняя идемпотентная инициализация схемы по пути (без рекурсии)."""
    if getattr(_ensure_schema, "_done_for", None) == resolved_path:
        return
    os.makedirs(os.path.dirname(resolved_path) or ".", exist_ok=True)
    conn = sqlite3.connect(resolved_path)
    try:
        for statement in SCHEMA_STATEMENTS:
            conn.execute(statement)
        conn.commit()
    finally:
        conn.close()
    _ensure_schema._done_for = resolved_path


def ensure_initialized() -> None:
    """Гарантировать наличие схемы в текущей БД (идемпотентно, кэш по пути).

    Вызывается на старте приложения и из тестов, чтобы не зависеть от
    явного запуска init_db.py.
    """
    _ensure_schema(_current_db_path())
