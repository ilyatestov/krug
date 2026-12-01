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
from pydantic import BaseModel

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
class Chat(BaseModel):
    id: int
    kind: str
    title: str
    created_by: int
    created_at: str

class Message(BaseModel):
    id: int
    chat_id: int
    sender_id: int
    body: str
    created_at: str
    edited_at: Optional[str] = None
    read_at: Optional[str] = None

class ChatCreate(BaseModel):
    kind: str  # 'direct' или 'group'
    title: Optional[str] = None

class MessageCreate(BaseModel):
    body: str

class ChatMember(BaseModel):
    chat_id: int
    user_id: int

# Вспомогательные функции
def get_current_user_id(credentials: HTTPAuthorizationCredentials = Depends(HTTPBearer())):
    """Получить ID текущего пользователя по токену"""
    token_hash = hashlib.sha256(credentials.credentials.encode()).hexdigest()
    
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT u.id 
            FROM users u
            JOIN sessions s ON u.id = s.user_id
            WHERE s.token_hash = ? AND s.expires_at > ?
        """, (token_hash, datetime.now()))
        
        user_data = cursor.fetchone()
        
        if not user_data:
            raise HTTPException(status_code=401, detail="Недействительный токен")
        
# Вспомогательные функции для работы с базой данных (для тестов)
def create_chat(created_by: int, kind: str, title: str = None):
    """Создание чата (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO chats (kind, title, created_by)
            VALUES (?, ?, ?)
        """, (kind, title, created_by))
        
        chat_id = cursor.lastrowid
        conn.commit()
        
        # Добавляем создателя в участники чата
        cursor.execute("""
            INSERT INTO chat_members (chat_id, user_id)
            VALUES (?, ?)
        """, (chat_id, created_by))
        conn.commit()
        
        return chat_id

def send_message(chat_id: int, sender_id: int, body: str):
    """Отправка сообщения (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO messages (chat_id, sender_id, body)
            VALUES (?, ?, ?)
        """, (chat_id, sender_id, body))
        
        message_id = cursor.lastrowid
        conn.commit()
        
        return message_id

def get_chat_messages_db(chat_id: int, limit: int = 50):
    """Получение сообщений (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT id, chat_id, sender_id, body, created_at, edited_at, read_at
            FROM messages
            WHERE chat_id = ?
            ORDER BY created_at DESC
            LIMIT ?
        """, (chat_id, limit))
        
        return cursor.fetchall()

def get_user_chats_db(user_id: int):
    """Получение чатов пользователя (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT c.id, c.kind, c.title, c.created_by, c.created_at
            FROM chats c
            JOIN chat_members cm ON c.id = cm.chat_id
            WHERE cm.user_id = ?
            ORDER BY c.created_at DESC
        """, (user_id,))
        
        return cursor.fetchall()

def is_user_in_chat(chat_id: int, user_id: int):
    """Проверка, является ли пользователь участником чата (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT 1 FROM chat_members 
            WHERE chat_id = ? AND user_id = ?
        """, (chat_id, user_id))
        
        return cursor.fetchone() is not None

def update_message_db(message_id: int, sender_id: int, body: str):
    """Редактирование сообщения (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE messages 
            SET body = ?, edited_at = ?
            WHERE id = ? AND sender_id = ?
        """, (body, datetime.now(), message_id, sender_id))
        
        conn.commit()
        return cursor.rowcount > 0

def delete_message_db(message_id: int, sender_id: int):
    """Удаление сообщения (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM messages WHERE id = ? AND sender_id = ?", (message_id, sender_id))
        conn.commit()
        return cursor.rowcount > 0

def search_messages(chat_id: int, search_text: str):
    """Поиск сообщений (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT id, chat_id, sender_id, body, created_at, edited_at, read_at
            FROM messages
            WHERE chat_id = ? AND body LIKE ?
            ORDER BY created_at DESC
        """, (chat_id, f"%{search_text}%"))
        
        return cursor.fetchall()

def mark_messages_as_read(chat_id: int, user_id: int, message_ids: List[int]):
    """Отметка сообщений как прочитанные (для тестов)"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        for message_id in message_ids:
            cursor.execute("""
                UPDATE messages 
                SET read_at = ?
                WHERE id = ? AND chat_id = ? AND sender_id != ?
            """, (datetime.now(), message_id, chat_id, user_id))
        
        conn.commit()
        return len(message_ids)
        return user_data[0]
# Остальные функции останутся без изменений...

def search_messages(chat_id: int, query: str) -> List[Dict[str, Any]]:
    """Поиск сообщений по содержимому"""
    cache_key = f"search:{chat_id}:{query}"
    cached = get_cached_data(cache_key)
    if cached:
        return cached
    
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT m.*, u.username as author_name
            FROM messages m
            JOIN users u ON m.user_id = u.id
            WHERE m.chat_id = ? AND m.body LIKE ?
            ORDER BY m.created_at DESC
        """, (chat_id, f"%{query}%"))
        messages = [dict(row) for row in cursor.fetchall()]
        
        # Кэшируем результат
        if REDIS_ENABLED:
            set_cached_data(cache_key, messages, 300)  # 5 минут
            
        return messages

# Добавим функцию для получения ID пользователя по токену
def get_user_id_by_token(token: str) -> int:
    """Получение ID пользователя по токену сессии"""
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT user_id FROM sessions 
            WHERE token = ? AND expires_at > ?
        """, (token, datetime.now()))
        result = cursor.fetchone()
        if result:
            return result[0]
    return 0

# Добавим импорт BaseModel для Pydantic
from pydantic import BaseModel

# Модель для поиска сообщений
class MessageSearchRequest(BaseModel):
    query: str

# Модель для ответа поиска
class MessageSearchResponse(BaseModel):
    messages: List[Dict[str, Any]]

# Добавим эндпоинт для поиска сообщений в роутере
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from typing import List, Optional
from datetime import datetime

# Создание роутера
router = APIRouter(prefix="/chats", tags=["chats"])

# Добавим эндпоинт для поиска сообщений
@router.get("/{chat_id}/messages/search")
async def search_chat_messages(
    chat_id: int,
    query: str,
    auth: HTTPAuthorizationCredentials = Depends(HTTPBearer())
):
    """Поиск сообщений в чате по содержимому"""
    # Проверяем, что пользователь состоит в чате
    user_id = get_user_id_by_token(auth.credentials)
    if not is_user_in_chat(chat_id, user_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Доступ запрещен"
        )
    
    messages = search_messages(chat_id, query)
    return {"messages": messages}
# Путь к базе данных
DB_PATH = "./data/krug.db"

# Инициализация Redis (если доступен)
try:
    redis_client = redis.Redis(host='localhost', port=6379, db=0, decode_responses=True)
    REDIS_ENABLED = True
except:
    redis_client = None
    REDIS_ENABLED = False

def get_cache_key(*args) -> str:
    """Генерация ключа для кэша"""
    key_string = ":".join(str(arg) for arg in args)
    return hashlib.md5(key_string.encode()).hexdigest()

def get_cached_data(key: str) -> Optional[Any]:
    """Получение данных из кэша"""
    if not REDIS_ENABLED:
        return None
    try:
        cached = redis_client.get(key)
        if cached:
            return json.loads(cached)
    except:
        pass
    return None

def set_cached_data(key: str, data: Any, expire: int = 300) -> None:
    """Сохранение данных в кэш"""
    if not REDIS_ENABLED:
        return
    try:
        redis_client.setex(key, expire, json.dumps(data))
    except:
        pass

def search_messages(chat_id: int, query: str) -> List[Dict[str, Any]]:
    """Поиск сообщений по содержимому"""
    cache_key = f"search:{chat_id}:{query}"
    cached = get_cached_data(cache_key)
    if cached:
        return cached
    
    with get_db_connection() as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT m.*, u.username as author_name
            FROM messages m
            JOIN users u ON m.user_id = u.id
            WHERE m.chat_id = ? AND m.body LIKE ?
            ORDER BY m.created_at DESC
        """, (chat_id, f"%{query}%"))
        messages = [dict(row) for row in cursor.fetchall()]
        
        # Кэшируем результат
        if REDIS_ENABLED:
            set_cached_data(cache_key, messages, 300)  # 5 минут
            
        return messages