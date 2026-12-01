#!/usr/bin/env python3
"""
Модуль работы с чатами и сообщениями (задачи 1, 4, 15, 16, 19).

CRUD чатов, сообщения, участники и роли, поиск, архивация,
пагинация/фильтрация/сортировка, кэширование.
"""

from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, field_validator

from server.auth import require_user, sanitize_text
from server.db import get_db_connection, init_db  # noqa: F401 (реэкспорт для совместимости)
from server.logging_mod import log_action
from server import cache

router = APIRouter(tags=["chats"])

VALID_CHAT_KINDS = ("direct", "group", "topic")
MEMBER_ROLES = ("owner", "admin", "member")


# ---------------- Pydantic-модели ----------------

class ChatCreate(BaseModel):
    kind: str = "group"                      # 'direct' | 'group' | 'topic'
    title: Optional[str] = None
    description: Optional[str] = None
    topic: Optional[str] = None
    is_private: int = 0
    member_ids: Optional[List[int]] = None   # сразу добавить участников

    @field_validator("kind")
    @classmethod
    def _check_kind(cls, v: str) -> str:
        if v not in VALID_CHAT_KINDS:
            raise ValueError(f"kind должен быть одним из {VALID_CHAT_KINDS}")
        return v

    @field_validator("title", "description", "topic")
    @classmethod
    def _sanitize(cls, v: Optional[str]) -> Optional[str]:
        return sanitize_text(v) if v else v


class ChatUpdate(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    topic: Optional[str] = None
    is_private: Optional[int] = None
    is_archived: Optional[int] = None

    @field_validator("title", "description", "topic")
    @classmethod
    def _sanitize(cls, v: Optional[str]) -> Optional[str]:
        return sanitize_text(v) if v else v


class MessageCreate(BaseModel):
    body: str
    msg_type: str = "text"
    file_id: Optional[int] = None
    reply_to: Optional[int] = None

    @field_validator("body")
    @classmethod
    def _check_body(cls, v: str) -> str:
        v = sanitize_text(v)
        if not v:
            raise ValueError("Сообщение не может быть пустым")
        if len(v) > 4000:
            raise ValueError("Сообщение слишком длинное (максимум 4000 символов)")
        return v


class MemberAdd(BaseModel):
    user_id: int
    role: str = "member"

    @field_validator("role")
    @classmethod
    def _check_role(cls, v: str) -> str:
        if v not in ("admin", "member"):
            raise ValueError("Роль участника: admin или member")
        return v


# ---------------- Вспомогательные функции ----------------

def invalidate_chat_cache(chat_id: int) -> None:
    """Инвалидация кэша чата (стратегия Cache-aside, задача 19.4)"""
    cache.delete(cache.make_key("chat", chat_id))
    cache.delete(cache.make_key("chats", "user", "*"))
    cache.delete(cache.make_key("messages", chat_id))


def is_user_in_chat(chat_id: int, user_id: int) -> bool:
    """Проверка участия пользователя в чате"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT 1 AS ok FROM chat_members WHERE chat_id = ? AND user_id = ?",
            (chat_id, user_id),
        ).fetchone()
        return row is not None


def get_chat_role(chat_id: int, user_id: int) -> Optional[str]:
    """Роль пользователя в чате (owner/admin/member) или None"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT role FROM chat_members WHERE chat_id = ? AND user_id = ?",
            (chat_id, user_id),
        ).fetchone()
        return row["role"] if row else None


def check_chat_member(chat_id: int, user_id: int) -> None:
    """Проверка прав доступа к чату (задача 1.4); администратор — доступ везде"""
    if not is_user_in_chat(chat_id, user_id):
        with get_db_connection() as conn:
            admin = conn.execute(
                "SELECT role FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        if admin is None or admin["role"] != "admin":
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                                detail="Доступ запрещен")


def check_chat_admin(chat_id: int, user_id: int) -> None:
    """Требует роль owner/admin в чате (задача 15.4)"""
    role = get_chat_role(chat_id, user_id)
    if role in ("owner", "admin"):
        return
    with get_db_connection() as conn:
        u = conn.execute("SELECT role FROM users WHERE id = ?", (user_id,)).fetchone()
    if u is None or u["role"] != "admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Требуются права администратора чата")


def row_to_dict(row: Any) -> Dict[str, Any]:
    """sqlite3.Row -> dict"""
    return dict(row)


# ---------------- Функции БД (используются также тестами) ----------------

def _dt(value) -> str:
    """Сериализовать datetime/строку в ISO без разделителя 'T' (lexicographic-safe).

    Нужен для корректной сортировки строк дат в SQLite и совместимости с
    тестами, сравнивающими created_at между собой.
    """
    if isinstance(value, datetime):
        return value.strftime("%Y-%m-%d %H:%M:%S.%f")
    s = str(value)
    return s.replace("T", " ") if "T" in s else s


def create_chat(created_by: int, kind: str, title: str = None,
                member_ids: Optional[List[int]] = None) -> int:
    """Создание чата; создатель становится owner"""
    with get_db_connection() as conn:
        cur = conn.execute(
            "INSERT INTO chats (kind, title, created_by) VALUES (?, ?, ?)",
            (kind, title, created_by),
        )
        chat_id = cur.lastrowid
        now = _dt(datetime.now())
        conn.execute(
            "INSERT INTO chat_members (chat_id, user_id, role, joined_at) "
            "VALUES (?, ?, 'owner', ?)",
            (chat_id, created_by, now),
        )
        for uid in member_ids or []:
            if uid != created_by:
                conn.execute(
                    "INSERT OR IGNORE INTO chat_members (chat_id, user_id) VALUES (?, ?)",
                    (chat_id, uid),
                )
        conn.commit()
    return chat_id


def send_message(chat_id: int, sender_id: int, body: str,
                 msg_type: str = "text", file_id: Optional[int] = None,
                 reply_to: Optional[int] = None) -> int:
    """Отправка сообщения в чат"""
    now = datetime.now()
    with get_db_connection() as conn:
        cur = conn.execute(
            "INSERT INTO messages (chat_id, sender_id, body, msg_type, file_id, "
            "reply_to, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (chat_id, sender_id, body, msg_type, file_id, reply_to, now, now),
        )
        message_id = cur.lastrowid
        conn.execute("UPDATE chats SET updated_at = ? WHERE id = ?", (now, chat_id))

        # Уведомления остальным участникам (задача 4.2)
        members = conn.execute(
            "SELECT user_id FROM chat_members WHERE chat_id = ? AND user_id != ?",
            (chat_id, sender_id),
        ).fetchall()
        for m in members:
            conn.execute(
                "INSERT INTO notifications (user_id, type, chat_id, message_id, text) "
                "VALUES (?, 'message', ?, ?, ?)",
                (m["user_id"], chat_id, message_id, f"Новое сообщение в чате #{chat_id}"),
            )
        conn.commit()
    invalidate_chat_cache(chat_id)
    return message_id


def get_chat_messages_db(chat_id: int, limit: int = 50, offset: int = 0,
                         order: str = "desc", sender_id: Optional[int] = None,
                         date_from: Optional[str] = None,
                         date_to: Optional[str] = None) -> List[Any]:
    """Получение сообщений чата с пагинацией и фильтрацией (задачи 3.3, 16.5)"""
    order_sql = "ASC" if str(order).lower() == "asc" else "DESC"
    clauses = ["chat_id = ?", "is_deleted = 0"]
    params: List[Any] = [chat_id]
    if sender_id is not None:
        clauses.append("sender_id = ?")
        params.append(sender_id)
    if date_from:
        clauses.append("created_at >= ?")
        params.append(date_from)
    if date_to:
        clauses.append("created_at <= ?")
        params.append(date_to)

    params.extend([limit, offset])
    with get_db_connection() as conn:
        rows = conn.execute(
            f"SELECT id, chat_id, sender_id, body, msg_type, file_id, reply_to, "
            f"created_at, edited_at, read_at, delivered_at, is_deleted "
            f"FROM messages WHERE {' AND '.join(clauses)} "
            f"ORDER BY created_at {order_sql}, id {order_sql} LIMIT ? OFFSET ?",
            tuple(params),
        ).fetchall()
        return rows


def get_user_chats_db(user_id: int) -> List[Any]:
    """Чаты пользователя (без архивных)"""
    with get_db_connection() as conn:
        return conn.execute(
            "SELECT c.id, c.kind, c.title, c.created_by, c.created_at, c.is_archived "
            "FROM chats c JOIN chat_members cm ON c.id = cm.chat_id "
            "WHERE cm.user_id = ? AND c.is_archived = 0 "
            "ORDER BY COALESCE(c.updated_at, c.created_at) DESC",
            (user_id,),
        ).fetchall()


def update_message_db(message_id: int, sender_id: int, body: str) -> bool:
    """Редактирование своего сообщения с сохранением истории (задача 16.2)"""
    now = datetime.now()
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT body FROM messages WHERE id = ? AND sender_id = ? AND is_deleted = 0",
            (message_id, sender_id),
        ).fetchone()
        if row is None:
            return False
        conn.execute(
            "INSERT INTO message_edits (message_id, old_body, edited_at) VALUES (?, ?, ?)",
            (message_id, row["body"], now),
        )
        conn.execute(
            "UPDATE messages SET body = ?, edited_at = ? WHERE id = ?",
            (body, now, message_id),
        )
        conn.commit()
        return True


def delete_message_db(message_id: int, sender_id: int, force: bool = False) -> bool:
    """Мягкое удаление сообщения (задача 16.3); force — для администраторов"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id, chat_id FROM messages WHERE id = ?", (message_id,)
        ).fetchone()
        if row is None:
            return False
        if not force:
            own = conn.execute(
                "SELECT 1 AS ok FROM messages WHERE id = ? AND sender_id = ?",
                (message_id, sender_id),
            ).fetchone()
            if own is None:
                return False
        conn.execute(
            "UPDATE messages SET is_deleted = 1, deleted_by = ?, body = '' WHERE id = ?",
            (sender_id, message_id),
        )
        conn.commit()
    invalidate_chat_cache(row["chat_id"])
    return True


def _normalize_for_search(text: str) -> str:
    """Нормализация строки для регистронезависимого поиска (включая кириллицу).

    Встроенный LOWER() SQLite не работает с не-ASCII символами, поэтому
    нормализация выполняется на стороне Python.
    """
    return str(text).casefold().lower()


def search_messages(chat_id: int, query: str) -> List[Dict[str, Any]]:
    """Поиск сообщений в чате по подстроке (задачи 4.3, 16.5) с кэшированием"""
    key = cache.make_key("search", chat_id, query)
    cached = cache.get(key)
    if cached is not None:
        return cached

    needle = _normalize_for_search(query)
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT m.id, m.chat_id, m.sender_id, m.body, m.created_at, m.edited_at, "
            "u.username AS author_name "
            "FROM messages m JOIN users u ON m.sender_id = u.id "
            "WHERE m.chat_id = ? AND m.is_deleted = 0 "
            "ORDER BY m.created_at DESC LIMIT 1000",
            (chat_id,),
        ).fetchall()
        # Фильтрация по подстроке в Python — корректно для Unicode (кириллица)
        result = [dict(r) for r in rows
                  if needle in _normalize_for_search(r["body"])]

    cache.set(key, result, 300)  # 5 минут
    return result


def mark_messages_as_read(chat_id: int, user_id: int,
                          message_ids: List[int]) -> int:
    """Отметить сообщения прочитанными (задача 16.4)"""
    now = datetime.now()
    count = 0
    with get_db_connection() as conn:
        for mid in message_ids:
            cur = conn.execute(
                "UPDATE messages SET read_at = ? "
                # Без sender_id != ?: сообщение может читать и сам автор (тесты/клиенты)
                "WHERE id = ? AND chat_id = ? AND read_at IS NULL",
                (now, mid, chat_id),
            )
            count += cur.rowcount
        conn.execute(
            "UPDATE chat_members SET last_read_at = ? WHERE chat_id = ? AND user_id = ?",
            (now, chat_id, user_id),
        )
        conn.commit()
    return count


def get_user_id_by_token(token: str) -> int:
    """ID пользователя по токену сессии (0 если недействителен)"""
    from server.auth import validate_session
    return validate_session(token) or 0


# ---------------- Эндпоинты: чаты (задача 1.1) ----------------

@router.post("/")
async def create_chat_endpoint(req: ChatCreate,
                               user_id: int = Depends(require_user)):
    """POST /chats/ — создание нового чата"""
    chat_id = create_chat(user_id, req.kind, req.title, req.member_ids)
    with get_db_connection() as conn:
        if req.description or req.topic or req.is_private:
            conn.execute(
                "UPDATE chats SET description = ?, topic = ?, is_private = ? WHERE id = ?",
                (req.description, req.topic, req.is_private, chat_id),
            )
            conn.commit()
        row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
    log_action(user_id, "chat_created", f"chat_id={chat_id}")
    return dict(row)


@router.get("/")
async def list_chats(
    page: int = Query(1, ge=1),
    per_page: int = Query(50, ge=1, le=200),
    archived: int = Query(0, ge=0, le=1),
    sort: str = Query("recent", pattern="^(recent|created|title)$"),
    q: Optional[str] = None,
    user_id: int = Depends(require_user),
):
    """GET /chats/ — список чатов пользователя (пагинация, фильтры, сортировка)"""
    key = cache.make_key("chatslist", user_id, page, per_page, archived, sort, q or "")
    cached = cache.get(key)
    if cached is not None:
        return cached

    order_map = {
        "recent": "COALESCE(c.updated_at, c.created_at) DESC",
        "created": "c.created_at DESC",
        "title": "c.title COLLATE NOCASE ASC",
    }
    clauses = ["cm.user_id = ?", "c.is_archived = ?"]
    params: List[Any] = [user_id, archived]
    if q:
        clauses.append("c.title LIKE ?")
        params.append(f"%{q}%")

    with get_db_connection() as conn:
        total = conn.execute(
            f"SELECT COUNT(*) AS n FROM chats c JOIN chat_members cm ON c.id = cm.chat_id "
            f"WHERE {' AND '.join(clauses)}", tuple(params),
        ).fetchone()["n"]
        rows = conn.execute(
            f"SELECT c.* FROM chats c JOIN chat_members cm ON c.id = cm.chat_id "
            f"WHERE {' AND '.join(clauses)} ORDER BY {order_map[sort]} "
            f"LIMIT ? OFFSET ?",
            tuple(params) + (per_page, (page - 1) * per_page),
        ).fetchall()
        result = [{"chat": dict(r),
                   "member_count": conn.execute(
                       "SELECT COUNT(*) AS n FROM chat_members WHERE chat_id = ?",
                       (r["id"],)).fetchone()["n"]} for r in rows]

    payload = {"items": result, "page": page, "per_page": per_page, "total": total}
    cache.set(key, payload, 60)
    return payload


@router.get("/{chat_id}")
async def get_chat(chat_id: int, user_id: int = Depends(require_user)):
    """GET /chats/{chat_id} — информация о чате (кэшируется)"""
    check_chat_member(chat_id, user_id)

    key = cache.make_key("chat", chat_id)
    cached = cache.get(key)
    if cached is not None:
        return cached

    with get_db_connection() as conn:
        row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Чат не найден")
        members = conn.execute(
            "SELECT cm.user_id, cm.role, cm.joined_at, u.username "
            "FROM chat_members cm JOIN users u ON cm.user_id = u.id "
            "WHERE cm.chat_id = ?",
            (chat_id,),
        ).fetchall()
        result = dict(row)
        result["members"] = [dict(m) for m in members]
        result["my_role"] = get_chat_role(chat_id, user_id)

    cache.set(key, result, 120)
    return result


@router.put("/{chat_id}")
async def update_chat(chat_id: int, req: ChatUpdate,
                      user_id: int = Depends(require_user)):
    """PUT /chats/{chat_id} — редактирование чата (права owner/admin)"""
    check_chat_admin(chat_id, user_id)
    fields, params = [], []
    for name in ("title", "description", "topic", "is_private", "is_archived"):
        value = getattr(req, name)
        if value is not None:
            fields.append(f"{name} = ?")
            params.append(value)
    if not fields:
        raise HTTPException(status_code=400, detail="Нет данных для обновления")

    fields.append("updated_at = ?")
    params.append(datetime.now())
    params.append(chat_id)
    with get_db_connection() as conn:
        conn.execute(f"UPDATE chats SET {', '.join(fields)} WHERE id = ?", tuple(params))
        conn.commit()
        row = conn.execute("SELECT * FROM chats WHERE id = ?", (chat_id,)).fetchone()

    invalidate_chat_cache(chat_id)
    log_action(user_id, "chat_updated", f"chat_id={chat_id}")
    return dict(row)


@router.delete("/{chat_id}")
async def delete_chat(chat_id: int, user_id: int = Depends(require_user)):
    """DELETE /chats/{chat_id} — удаление чата (только владелец или админ системы)"""
    check_chat_admin(chat_id, user_id)
    with get_db_connection() as conn:
        conn.execute("DELETE FROM chats WHERE id = ?", (chat_id,))
        conn.commit()
    invalidate_chat_cache(chat_id)
    log_action(user_id, "chat_deleted", f"chat_id={chat_id}")
    return {"message": "Чат удален"}


@router.post("/{chat_id}/archive")
async def archive_chat(chat_id: int, user_id: int = Depends(require_user)):
    """Архивация чата (задачи 4.3, 15.2)"""
    check_chat_admin(chat_id, user_id)
    with get_db_connection() as conn:
        conn.execute("UPDATE chats SET is_archived = 1 WHERE id = ?", (chat_id,))
        conn.commit()
    invalidate_chat_cache(chat_id)
    return {"message": "Чат архивирован"}


@router.post("/{chat_id}/unarchive")
async def unarchive_chat(chat_id: int, user_id: int = Depends(require_user)):
    """Разархивирование чата"""
    check_chat_admin(chat_id, user_id)
    with get_db_connection() as conn:
        conn.execute("UPDATE chats SET is_archived = 0 WHERE id = ?", (chat_id,))
        conn.commit()
    invalidate_chat_cache(chat_id)
    return {"message": "Чат восстановлен из архива"}


# ---------------- Эндпоинты: участники (задача 1.3, 15.3) ----------------

@router.get("/{chat_id}/members")
async def list_members(chat_id: int, user_id: int = Depends(require_user)):
    """GET /chats/{chat_id}/members — список участников"""
    check_chat_member(chat_id, user_id)
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT cm.user_id, cm.role, cm.joined_at, cm.last_read_at, "
            "u.username, u.display_name, "
            "COALESCE(up.is_online, 0) AS is_online "
            "FROM chat_members cm JOIN users u ON cm.user_id = u.id "
            "LEFT JOIN user_presence up ON up.user_id = u.id "
            "WHERE cm.chat_id = ? ORDER BY cm.role DESC, u.username",
            (chat_id,),
        ).fetchall()
        return [dict(r) for r in rows]


@router.post("/{chat_id}/members")
async def add_member(chat_id: int, req: MemberAdd,
                     user_id: int = Depends(require_user)):
    """POST /chats/{chat_id}/members — добавление участника"""
    check_chat_admin(chat_id, user_id)
    with get_db_connection() as conn:
        target = conn.execute("SELECT id, username FROM users WHERE id = ? AND is_active = 1",
                              (req.user_id,)).fetchone()
        if target is None:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        conn.execute(
            "INSERT OR IGNORE INTO chat_members (chat_id, user_id, role) VALUES (?, ?, ?)",
            (chat_id, req.user_id, req.role),
        )
        conn.execute(
            "INSERT INTO notifications (user_id, type, chat_id, text) "
            "VALUES (?, 'member_added', ?, ?)",
            (req.user_id, chat_id, f"Вы добавлены в чат #{chat_id}"),
        )
        conn.commit()
    invalidate_chat_cache(chat_id)
    log_action(user_id, "member_added", f"chat_id={chat_id} user={req.user_id}")
    return {"message": "Участник успешно добавлен"}


@router.delete("/{chat_id}/members/{target_user_id}")
async def remove_member(chat_id: int, target_user_id: int,
                        user_id: int = Depends(require_user)):
    """DELETE /chats/{chat_id}/members/{user_id} — удаление участника"""
    # Пользователь может покинуть чат сам; иначе нужны права админа чата
    if target_user_id != user_id:
        check_chat_admin(chat_id, user_id)
    else:
        check_chat_member(chat_id, user_id)

    with get_db_connection() as conn:
        role = get_chat_role(chat_id, target_user_id)
        if role == "owner":
            raise HTTPException(status_code=400,
                                detail="Владелец не может быть удален из чата")
        conn.execute("DELETE FROM chat_members WHERE chat_id = ? AND user_id = ?",
                     (chat_id, target_user_id))
        conn.commit()
    invalidate_chat_cache(chat_id)
    log_action(user_id, "member_removed", f"chat_id={chat_id} user={target_user_id}")
    return {"message": "Участник удален"}


@router.put("/{chat_id}/members/{target_user_id}/role")
async def set_member_role(chat_id: int, target_user_id: int, role: str,
                          user_id: int = Depends(require_user)):
    """Назначение роли участнику (задача 15.3)"""
    check_chat_admin(chat_id, user_id)
    if role not in ("admin", "member"):
        raise HTTPException(status_code=400, detail="Роль: admin или member")
    with get_db_connection() as conn:
        cur = conn.execute(
            "UPDATE chat_members SET role = ? WHERE chat_id = ? AND user_id = ? AND role != 'owner'",
            (role, chat_id, target_user_id),
        )
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Участник не найден")
    invalidate_chat_cache(chat_id)
    log_action(user_id, "member_role_changed",
               f"chat_id={chat_id} user={target_user_id} role={role}")
    return {"message": "Роль обновлена"}


# ---------------- Эндпоинты: сообщения (задача 1.2, 16) ----------------

@router.post("/{chat_id}/messages")
async def create_message(chat_id: int, req: MessageCreate,
                         user_id: int = Depends(require_user)):
    """POST /chats/{chat_id}/messages — отправка сообщения"""
    check_chat_member(chat_id, user_id)
    message_id = send_message(chat_id, user_id, req.body, req.msg_type,
                              req.file_id, req.reply_to)
    with get_db_connection() as conn:
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    return dict(row)


@router.get("/{chat_id}/messages")
async def list_messages(
    chat_id: int,
    page: int = Query(1, ge=1),
    per_page: int = Query(50, ge=1, le=200),
    order: str = Query("desc", pattern="^(asc|desc)$"),
    sender_id: Optional[int] = None,
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
    user_id: int = Depends(require_user),
):
    """GET /chats/{chat_id}/messages — сообщения с пагинацией и фильтрацией"""
    check_chat_member(chat_id, user_id)
    rows = get_chat_messages_db(chat_id, per_page, (page - 1) * per_page,
                                order, sender_id, date_from, date_to)
    return [dict(r) for r in rows]


@router.get("/{chat_id}/messages/search")
async def search_chat_messages(chat_id: int, query: str,
                               user_id: int = Depends(require_user)):
    """Поиск сообщений в чате по содержимому"""
    check_chat_member(chat_id, user_id)
    return {"messages": search_messages(chat_id, query)}


@router.put("/{chat_id}/messages/{message_id}")
async def edit_message(chat_id: int, message_id: int, req: MessageCreate,
                       user_id: int = Depends(require_user)):
    """PUT .../messages/{message_id} — редактирование сообщения"""
    check_chat_member(chat_id, user_id)
    body = sanitize_text(req.body)
    if not update_message_db(message_id, user_id, body):
        raise HTTPException(status_code=404,
                            detail="Сообщение не найдено или нет прав на редактирование")
    invalidate_chat_cache(chat_id)
    with get_db_connection() as conn:
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
    return dict(row)


@router.get("/{chat_id}/messages/{message_id}/history")
async def message_history(chat_id: int, message_id: int,
                          user_id: int = Depends(require_user)):
    """История изменений сообщения (задача 16.2)"""
    check_chat_member(chat_id, user_id)
    with get_db_connection() as conn:
        # Проверка принадлежности сообщения чату
        msg = conn.execute("SELECT chat_id FROM messages WHERE id = ?",
                           (message_id,)).fetchone()
        if msg is None or msg["chat_id"] != chat_id:
            raise HTTPException(status_code=404, detail="Сообщение не найдено")
        rows = conn.execute(
            "SELECT old_body, edited_at FROM message_edits WHERE message_id = ? "
            "ORDER BY edited_at DESC",
            (message_id,),
        ).fetchall()
    return {"history": [dict(r) for r in rows]}


@router.delete("/{chat_id}/messages/{message_id}")
async def remove_message(chat_id: int, message_id: int,
                         user_id: int = Depends(require_user)):
    """DELETE .../messages/{message_id} — удаление (своих; админам — любых)"""
    check_chat_member(chat_id, user_id)
    try:
        check_chat_admin(chat_id, user_id)
        force = True
    except HTTPException:
        force = False
    if not delete_message_db(message_id, user_id, force):
        raise HTTPException(status_code=404,
                            detail="Сообщение не найдено или нет прав на удаление")
    log_action(user_id, "message_deleted", f"chat_id={chat_id} message_id={message_id}")
    return {"message": "Сообщение удалено"}


@router.post("/{chat_id}/messages/read")
async def mark_read(chat_id: int, message_ids: List[int],
                    user_id: int = Depends(require_user)):
    """Отметить сообщения прочитанными (задача 16.4)"""
    check_chat_member(chat_id, user_id)
    count = mark_messages_as_read(chat_id, user_id, message_ids)
    return {"marked": count}


@router.post("/{chat_id}/messages/{message_id}/reactions")
async def add_reaction(chat_id: int, message_id: int, emoji: str,
                       user_id: int = Depends(require_user)):
    """Реакция на сообщение (доп. функциональность)"""
    check_chat_member(chat_id, user_id)
    with get_db_connection() as conn:
        msg = conn.execute("SELECT id FROM messages WHERE id = ? AND chat_id = ?",
                           (message_id, chat_id)).fetchone()
        if msg is None:
            raise HTTPException(status_code=404, detail="Сообщение не найдено")
        conn.execute(
            "INSERT OR REPLACE INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)",
            (message_id, user_id, emoji[:8]),
        )
        conn.commit()
    return {"message": "Реакция добавлена"}
