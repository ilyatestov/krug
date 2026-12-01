#!/usr/bin/env python3
"""
Модуль управления пользователями (задача 14).

- Профили: редактирование, настройки приватности, тема интерфейса
- Администрирование: список/блокировка/роли/сессии
- Группы пользователей
- Статистика и аналитика активности
"""

from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, field_validator

from server.auth import (require_admin, require_user, sanitize_text,
                         destroy_user_sessions)
from server.db import get_db_connection
from server.logging_mod import log_action

router = APIRouter(tags=["users"])


# ---------------- Модели ----------------

class ProfileUpdate(BaseModel):
    display_name: Optional[str] = None
    bio: Optional[str] = None
    email: Optional[str] = None
    phone: Optional[str] = None

    @field_validator("display_name", "bio")
    @classmethod
    def _sanitize(cls, v: Optional[str]) -> Optional[str]:
        return sanitize_text(v) if v else v


class PrivacySettings(BaseModel):
    show_email: Optional[int] = None
    show_phone: Optional[int] = None
    online_visible: Optional[int] = None


class NotificationSettings(BaseModel):
    enabled: Optional[int] = None
    push: Optional[int] = None
    email: Optional[int] = None


class ThemeSettings(BaseModel):
    theme: str

    @field_validator("theme")
    @classmethod
    def _check_theme(cls, v: str) -> str:
        if v not in ("light", "dark", "system"):
            raise ValueError("Тема: light, dark или system")
        return v


class GroupCreate(BaseModel):
    name: str
    description: Optional[str] = None

    @field_validator("name")
    @classmethod
    def _sanitize(cls, v: str) -> str:
        return sanitize_text(v)


# ---------------- Профили (задача 14.2) ----------------

@router.get("/users/{user_id}")
async def get_profile(user_id: int, viewer_id: int = Depends(require_user)):
    """Получить профиль пользователя с учетом настроек приватности"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id, username, display_name, bio, avatar_path, role, "
            "privacy_show_email, privacy_show_phone, privacy_online_visible, "
            "last_login_at, created_at FROM users WHERE id = ? AND is_active = 1",
            (user_id,),
        ).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        profile = dict(row)
        # Контактная информация — только самому пользователю или админу
        if viewer_id != user_id:
            admin = conn.execute("SELECT role FROM users WHERE id = ?",
                                 (viewer_id,)).fetchone()
            is_admin = admin and admin["role"] == "admin"
            if not is_admin or not profile["privacy_show_email"]:
                profile.pop("email", None)
            if not is_admin or not profile["privacy_show_phone"]:
                profile.pop("phone", None)
        for flag in ("privacy_show_email", "privacy_show_phone",
                     "privacy_online_visible"):
            profile.pop(flag, None)
    return profile


@router.put("/users/me/profile")
async def update_profile(req: ProfileUpdate,
                         user_id: int = Depends(require_user)):
    """Редактирование собственного профиля"""
    fields, params = [], []
    for name in ("display_name", "bio", "email", "phone"):
        value = getattr(req, name)
        if value is not None:
            fields.append(f"{name} = ?")
            params.append(value)
    if not fields:
        raise HTTPException(status_code=400, detail="Нет данных для обновления")
    params.append(user_id)
    with get_db_connection() as conn:
        conn.execute(f"UPDATE users SET {', '.join(fields)} WHERE id = ?",
                     tuple(params))
        conn.commit()
    log_action(user_id, "profile_updated")
    return {"message": "Профиль обновлен"}


@router.put("/users/me/privacy")
async def update_privacy(req: PrivacySettings,
                         user_id: int = Depends(require_user)):
    """Настройки приватности (задачи 4.5, 14.2)"""
    mapping = {"show_email": "privacy_show_email",
               "show_phone": "privacy_show_phone",
               "online_visible": "privacy_online_visible"}
    fields, params = [], []
    for src, dst in mapping.items():
        value = getattr(req, src)
        if value is not None:
            fields.append(f"{dst} = ?")
            params.append(1 if value else 0)
    if not fields:
        raise HTTPException(status_code=400, detail="Нет данных для обновления")
    params.append(user_id)
    with get_db_connection() as conn:
        conn.execute(f"UPDATE users SET {', '.join(fields)} WHERE id = ?",
                     tuple(params))
        conn.commit()
    return {"message": "Настройки приватности сохранены"}


@router.put("/users/me/notifications")
async def update_notifications(req: NotificationSettings,
                               user_id: int = Depends(require_user)):
    """Настройки уведомлений (задачи 4.2, 4.5)"""
    mapping = {"enabled": "notify_enabled", "push": "notify_push",
               "email": "notify_email"}
    fields, params = [], []
    for src, dst in mapping.items():
        value = getattr(req, src)
        if value is not None:
            fields.append(f"{dst} = ?")
            params.append(1 if value else 0)
    if not fields:
        raise HTTPException(status_code=400, detail="Нет данных для обновления")
    params.append(user_id)
    with get_db_connection() as conn:
        conn.execute(f"UPDATE users SET {', '.join(fields)} WHERE id = ?",
                     tuple(params))
        conn.commit()
    return {"message": "Настройки уведомлений сохранены"}


@router.put("/users/me/theme")
async def update_theme(req: ThemeSettings, user_id: int = Depends(require_user)):
    """Настройки темы интерфейса (задачи 4.5, 5.1)"""
    with get_db_connection() as conn:
        conn.execute("UPDATE users SET theme = ? WHERE id = ?", (req.theme, user_id))
        conn.commit()
    return {"message": f"Тема изменена на {req.theme}"}


# ---------------- Уведомления пользователя (задача 4.2) ----------------

@router.get("/users/me/notifications")
async def my_notifications(unread_only: int = Query(0, ge=0, le=1),
                           limit: int = Query(50, ge=1, le=200),
                           user_id: int = Depends(require_user)):
    """Список уведомлений текущего пользователя"""
    clause = "AND is_read = 0" if unread_only else ""
    with get_db_connection() as conn:
        rows = conn.execute(
            f"SELECT id, type, chat_id, message_id, text, is_read, created_at "
            f"FROM notifications WHERE user_id = ? {clause} "
            f"ORDER BY id DESC LIMIT ?",
            (user_id, limit),
        ).fetchall()
        unread = conn.execute(
            "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0",
            (user_id,),
        ).fetchone()["n"]
    return {"notifications": [dict(r) for r in rows], "unread": unread}


@router.post("/users/me/notifications/read")
async def read_notifications(message_ids: Optional[List[int]] = None,
                             user_id: int = Depends(require_user)):
    """Отметить уведомления прочитанными (все или по списку ID)"""
    with get_db_connection() as conn:
        if message_ids:
            marks = ",".join("?" * len(message_ids))
            cur = conn.execute(
                f"UPDATE notifications SET is_read = 1 "
                f"WHERE user_id = ? AND id IN ({marks})",
                (user_id, *message_ids),
            )
        else:
            cur = conn.execute(
                "UPDATE notifications SET is_read = 1 WHERE user_id = ?", (user_id,)
            )
        conn.commit()
        count = cur.rowcount
    return {"marked": count}


# ---------------- Присутствие (задача 5.2) ----------------

@router.get("/users/{user_id}/presence")
async def get_presence(user_id: int, viewer_id: int = Depends(require_user)):
    """Онлайн-статус пользователя (скрыт, если online_visible=0 и это не админ)"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT up.is_online, up.last_seen_at, u.privacy_online_visible, u.role "
            "FROM user_presence up JOIN users u ON up.user_id = u.id "
            "WHERE up.user_id = ?",
            (user_id,),
        ).fetchone()
        if row is None:
            return {"is_online": False, "last_seen_at": None}
        if not row["privacy_online_visible"] and viewer_id != user_id \
                and row["role"] != "admin":
            return {"is_online": None, "last_seen_at": None, "hidden": True}
        return {"is_online": bool(row["is_online"]),
                "last_seen_at": row["last_seen_at"]}


# ---------------- Группы пользователей (задача 14.3) ----------------

@router.post("/groups")
async def create_group(req: GroupCreate, user_id: int = Depends(require_admin)):
    """Создание группы пользователей (только администратор)"""
    with get_db_connection() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO user_groups (name, description, created_by) VALUES (?, ?, ?)",
                (req.name, req.description, user_id),
            )
            conn.commit()
        except Exception:
            raise HTTPException(status_code=400, detail="Группа с таким именем уже существует")
        gid = cur.lastrowid
    log_action(user_id, "group_created", f"group={req.name}")
    return {"id": gid, "name": req.name}


@router.get("/groups")
async def list_groups(user_id: int = Depends(require_user)):
    """Список групп"""
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT g.id, g.name, g.description, "
            "(SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS members "
            "FROM user_groups g ORDER BY g.name",
        ).fetchall()
        return [dict(r) for r in rows]


@router.post("/groups/{group_id}/members")
async def add_to_group(group_id: int, target_user_id: int,
                       user_id: int = Depends(require_admin)):
    """Добавить пользователя в группу"""
    with get_db_connection() as conn:
        if conn.execute("SELECT id FROM user_groups WHERE id = ?", (group_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Группа не найдена")
        if conn.execute("SELECT id FROM users WHERE id = ?", (target_user_id,)).fetchone() is None:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        conn.execute("INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)",
                     (group_id, target_user_id))
        conn.commit()
    return {"message": "Пользователь добавлен в группу"}


@router.delete("/groups/{group_id}/members/{target_user_id}")
async def remove_from_group(group_id: int, target_user_id: int,
                            user_id: int = Depends(require_admin)):
    """Удалить пользователя из группы"""
    with get_db_connection() as conn:
        conn.execute("DELETE FROM group_members WHERE group_id = ? AND user_id = ?",
                     (group_id, target_user_id))
        conn.commit()
    return {"message": "Пользователь удален из группы"}


# ---------------- Администрирование (задачи 12.3, 14.1) ----------------

@router.get("/admin/users")
async def admin_list_users(page: int = Query(1, ge=1),
                           per_page: int = Query(50, ge=1, le=200),
                           q: Optional[str] = None,
                           is_active: Optional[int] = None,
                           admin_id: int = Depends(require_admin)):
    """Панель управления пользователями: список с поиском и фильтром"""
    clauses, params = ["1=1"], []
    if q:
        clauses.append("(username LIKE ? OR display_name LIKE ?)")
        params += [f"%{q}%", f"%{q}%"]
    if is_active is not None:
        clauses.append("is_active = ?")
        params.append(is_active)

    where = " AND ".join(clauses)
    with get_db_connection() as conn:
        total = conn.execute(
            f"SELECT COUNT(*) AS n FROM users WHERE {where}", tuple(params)
        ).fetchone()["n"]
        rows = conn.execute(
            f"SELECT id, username, display_name, role, email, created_at, "
            f"last_login_at, is_active FROM users WHERE {where} "
            f"ORDER BY id LIMIT ? OFFSET ?",
            tuple(params) + (per_page, (page - 1) * per_page),
        ).fetchall()
    return {"items": [dict(r) for r in rows], "page": page,
            "per_page": per_page, "total": total}


@router.put("/admin/users/{user_id}/role")
async def admin_set_role(user_id: int, role: str,
                         admin_id: int = Depends(require_admin)):
    """Назначение системной роли пользователя"""
    if role not in ("member", "moderator", "admin"):
        raise HTTPException(status_code=400,
                            detail="Роль: member, moderator или admin")
    with get_db_connection() as conn:
        cur = conn.execute("UPDATE users SET role = ? WHERE id = ?", (role, user_id))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
    log_action(admin_id, "role_changed", f"user={user_id} role={role}")
    return {"message": f"Роль обновлена: {role}"}


@router.post("/admin/users/{user_id}/block")
async def admin_block_user(user_id: int, block: int = Query(1, ge=0, le=1),
                           admin_id: int = Depends(require_admin)):
    """Блокировка/разблокировка пользователя с завершением сессий"""
    if user_id == admin_id:
        raise HTTPException(status_code=400, detail="Нельзя заблокировать себя")
    with get_db_connection() as conn:
        cur = conn.execute("UPDATE users SET is_active = ? WHERE id = ?",
                           (1 - block, user_id))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
    if block:
        destroy_user_sessions(user_id)
    log_action(admin_id, "user_blocked" if block else "user_unblocked",
               f"user={user_id}")
    return {"message": "Пользователь заблокирован" if block else "Пользователь разблокирован"}


@router.delete("/admin/users/{user_id}/sessions")
async def admin_revoke_sessions(user_id: int, admin_id: int = Depends(require_admin)):
    """Принудительно завершить все сессии пользователя"""
    count = destroy_user_sessions(user_id)
    log_action(admin_id, "sessions_revoked", f"user={user_id} count={count}")
    return {"revoked": count}


@router.get("/admin/audit")
async def admin_audit(limit: int = Query(100, ge=1, le=1000),
                      user_id: Optional[int] = None,
                      admin_id: int = Depends(require_admin)):
    """Журнал аудита действий (задача 12.3)"""
    from server.logging_mod import recent_audit
    entries = recent_audit(limit)
    if user_id is not None:
        entries = [e for e in entries if e["user_id"] == user_id]
    return {"entries": entries}


# ---------------- Отчеты и аналитика (задача 14.5) ----------------

@router.get("/admin/stats")
async def admin_stats(admin_id: int = Depends(require_admin)):
    """Статистика проекта для администратора"""
    with get_db_connection() as conn:
        result = {
            "users_total": conn.execute(
                "SELECT COUNT(*) AS n FROM users").fetchone()["n"],
            "users_active": conn.execute(
                "SELECT COUNT(*) AS n FROM users WHERE is_active = 1").fetchone()["n"],
            "users_online": conn.execute(
                "SELECT COUNT(*) AS n FROM user_presence WHERE is_online = 1").fetchone()["n"],
            "chats_total": conn.execute(
                "SELECT COUNT(*) AS n FROM chats").fetchone()["n"],
            "messages_total": conn.execute(
                "SELECT COUNT(*) AS n FROM messages WHERE is_deleted = 0").fetchone()["n"],
            "files_total": conn.execute(
                "SELECT COUNT(*) AS n FROM files").fetchone()["n"],
            "active_sessions": conn.execute(
                "SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?",
                (datetime.now(),)).fetchone()["n"],
        }
    return result
