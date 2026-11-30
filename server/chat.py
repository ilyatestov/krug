#!/usr/bin/env python3
"""
Модуль работы с чатами
"""

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from typing import List, Optional
import sqlite3
import hashlib
from datetime import datetime
from contextlib import contextmanager

# Создание роутера
router = APIRouter(prefix="/chats", tags=["chats"])

# Путь к базе данных
DB_PATH = "./data/krug.db"

# Контекстный менеджер для подключения к БД
@contextmanager
def get_db_connection():
    """Контекстный менеджер для работы с БД"""
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()

def init_db():
    """Инициализация базы данных"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        
        # Создание таблиц
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                role TEXT DEFAULT "member",
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                is_active INTEGER DEFAULT 1
            )
        """)
        
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                token_hash TEXT UNIQUE NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                expires_at TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users (id)
            )
        """)
        
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS chats (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                kind TEXT NOT NULL,
                title TEXT,
                created_by INTEGER NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (created_by) REFERENCES users (id)
            )
        """)
        
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS chat_members (
                chat_id INTEGER NOT NULL,
                user_id INTEGER NOT NULL,
                joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (chat_id, user_id),
                FOREIGN KEY (chat_id) REFERENCES chats (id),
                FOREIGN KEY (user_id) REFERENCES users (id)
            )
        """)
        
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id INTEGER NOT NULL,
                sender_id INTEGER NOT NULL,
                body TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                edited_at TIMESTAMP,
                read_at TIMESTAMP,
                FOREIGN KEY (chat_id) REFERENCES chats (id),
                FOREIGN KEY (sender_id) REFERENCES users (id)
            )
        """)
        
        # Создание индексов
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_messages_sender_id ON messages(sender_id)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_chat_members_chat_id ON chat_members(chat_id)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_chat_members_user_id ON chat_members(user_id)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_chats_created_by ON chats(created_by)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)")
        
        # Настройка БД
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA synchronous= NORMAL")
        
        conn.commit()

# Модели данных
class Chat:
    def __init__(self, id: int, kind: str, title: str, created_by: int, created_at: str):
        self.id = id
        self.kind = kind
        self.title = title
        self.created_by = created_by
        self.created_at = created_at

class Message:
    def __init__(self, id: int, chat_id: int, sender_id: int, body: str, created_at: str, edited_at: str = None, read_at: str = None):
        self.id = id
        self.chat_id = chat_id
        self.sender_id = sender_id
        self.body = body
        self.created_at = created_at
        self.edited_at = edited_at
        self.read_at = read_at

# Функции для импорта
def create_chat(chat_type: str, title: Optional[str] = None):
    """Создать новый чат"""
    # Реализация будет в роутерах
    pass

def send_message(chat_id: int, body: str):
    """Отправить сообщение в чат"""
    # Реализация будет в роутерах
    pass

def verify_password(password: str, stored_hash: str, salt: str) -> bool:
    """Проверка пароля"""
    # Реализация будет в auth.py
    pass

def create_session(user_id: int, token_hash: str, expires_at: datetime):
    """Создать сессию"""
    # Реализация будет в auth.py
    pass

def validate_session(token_hash: str) -> bool:
    """Проверить сессию"""
    # Реализация будет в auth.py
    pass

def destroy_session(token_hash: str):
    """Удалить сессию"""
    # Реализация будет в auth.py
    pass