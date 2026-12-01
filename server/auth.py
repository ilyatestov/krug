#!/usr/bin/env python3
"""
Модуль аутентификации и управления сессиями (задачи 2, 14.4).

- Регистрация/вход с PBKDF2-хэшированием паролей
- Rate limiting и защита от брутфорса
- Управление сессиями (создание, проверка, принудительное завершение)
- Двухфакторная аутентификация (TOTP, базовая реализация RFC 6238)
- CSRF-токены для веб-интерфейса
"""

import hashlib
import hmac
import re
import secrets
import struct
import time
from base64 import b32decode, b32encode
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from pydantic import BaseModel, field_validator

from server.db import get_db_connection
from server.logging_mod import logger, log_action, log_security_event
from server import cache

router = APIRouter(tags=["auth"])

# ---------------- Настройки безопасности ----------------

SESSION_TTL_MINUTES = 30          # время жизни сессии
RATE_LIMIT_WINDOW = 60            # окно rate limiting, сек
RATE_LIMIT_MAX_ATTEMPTS = 5       # максимум неудачных входов за окно
PASSWORD_MIN_LENGTH = 6
TOTP_PERIOD = 30                  # шаг TOTP (RFC 6238)
TOTP_DIGITS = 6

security = HTTPBearer(auto_error=False)

# ---------------- Валидация (защита от XSS, задача 2.1) ----------------

_XSS_PATTERN = re.compile(r"<\s*script|javascript\s*:|on\w+\s*=", re.IGNORECASE)
_USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{3,32}$")


def sanitize_text(value: str) -> str:
    """Базовая санитизация текста: отклоняем потенциальные XSS-векторы"""
    if _XSS_PATTERN.search(value):
        raise ValueError("Текст содержит недопустимые HTML/JS конструкции")
    return value.strip()


def validate_username(username: str) -> str:
    """Проверка формата имени пользователя"""
    if not _USERNAME_PATTERN.match(username):
        raise ValueError(
            "Имя пользователя: 3-32 символа, только латиница, цифры, . _ -"
        )
    return username


def validate_password_strength(password: str) -> str:
    """Проверка сложности пароля (задача 12.1)"""
    if len(password) < PASSWORD_MIN_LENGTH:
        raise ValueError(f"Пароль должен быть не короче {PASSWORD_MIN_LENGTH} символов")
    return password


# ---------------- Хэширование и токены ----------------

def hash_password(password: str, salt: str) -> str:
    """Хэширование пароля с солью (PBKDF2-HMAC-SHA256)"""
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode(), salt.encode(), 120000
    ).hex()


def verify_password(password: str, stored_hash: str, salt: str) -> bool:
    """Постоянное по времени сравнение хэшей пароля"""
    return hmac.compare_digest(hash_password(password, salt), stored_hash)


def generate_token() -> str:
    """Генерация криптографически стойкого токена сессии"""
    return secrets.token_urlsafe(32)


def generate_salt() -> str:
    """Генерация соли"""
    return secrets.token_hex(32)


def token_hash(token: str) -> str:
    """Хэш токена для хранения в БД (сам токен не хранится)"""
    return hashlib.sha256(token.encode()).hexdigest()


# ---------------- Rate limiting / брутфорс (задачи 2.1, 12.1) ----------------

def rate_limit_check(identifier: str) -> bool:
    """True, если попыток входа слишком много за последнее окно"""
    key = cache.make_key("ratelimit", identifier)
    record = cache.get(key)
    now = time.time()
    if record is None:
        cache.set(key, {"count": 1, "first_seen": now}, RATE_LIMIT_WINDOW)
        return False
    if record["count"] >= RATE_LIMIT_MAX_ATTEMPTS:
        return True
    record["count"] += 1
    cache.set(key, record, max(1, int(RATE_LIMIT_WINDOW - (now - record["first_seen"]))))
    return False


def rate_limit_reset(identifier: str) -> None:
    """Сброс счетчика после успешного входа"""
    cache.delete(cache.make_key("ratelimit", identifier))


# ---------------- Сессии (задача 2.2) ----------------

def create_session(user_id: int, ip_address: str = "",
                   user_agent: str = "") -> str:
    """Создать сессию пользователя, вернуть токен"""
    token = generate_token()
    expires_at = datetime.now() + timedelta(minutes=SESSION_TTL_MINUTES)
    with get_db_connection() as conn:
        conn.execute(
            "INSERT INTO sessions (user_id, token_hash, expires_at, ip_address, user_agent) "
            "VALUES (?, ?, ?, ?, ?)",
            (user_id, token_hash(token), expires_at, ip_address, user_agent[:200]),
        )
        conn.commit()
    # Кэширование сессии (задача 19.1)
    cache.set(cache.make_key("session", token_hash(token)),
              {"user_id": user_id, "expires_at": expires_at.isoformat()},
              SESSION_TTL_MINUTES * 60)
    logger.info("Сессия создана: user=%s ip=%s", user_id, ip_address)
    return token


def validate_session(token: str) -> Optional[int]:
    """Проверить токен, вернуть user_id или None; кэш + очистка просроченных"""
    th = token_hash(token)
    cached = cache.get(cache.make_key("session", th))
    if cached:
        return cached.get("user_id")

    with get_db_connection() as conn:
        # Автоматическая очистка просроченных сессий
        conn.execute("DELETE FROM sessions WHERE expires_at < ?", (datetime.now(),))
        row = conn.execute(
            "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?",
            (th, datetime.now()),
        ).fetchone()
        conn.commit()

    if row is None:
        return None
    cache.set(cache.make_key("session", th),
              {"user_id": row["user_id"],
               "expires_at": (datetime.now() + timedelta(minutes=SESSION_TTL_MINUTES)).isoformat()},
              SESSION_TTL_MINUTES * 60)
    return row["user_id"]


def destroy_session(token: str) -> bool:
    """Принудительное завершение одной сессии (задача 2.2)"""
    th = token_hash(token)
    cache.delete(cache.make_key("session", th))
    with get_db_connection() as conn:
        cur = conn.execute("DELETE FROM sessions WHERE token_hash = ?", (th,))
        conn.commit()
        return cur.rowcount > 0


def destroy_user_sessions(user_id: int) -> int:
    """Завершить все сессии пользователя (административное действие)"""
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT token_hash FROM sessions WHERE user_id = ?", (user_id,)
        ).fetchall()
        for r in rows:
            cache.delete(cache.make_key("session", r["token_hash"]))
        cur = conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
        conn.commit()
        return cur.rowcount


def list_sessions(user_id: int) -> List[Dict[str, Any]]:
    """Список активных сессий пользователя"""
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, created_at, expires_at, ip_address, user_agent "
            "FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY id DESC",
            (user_id, datetime.now()),
        ).fetchall()
        return [dict(r) for r in rows]


# ---------------- Двухфакторная аутентификация (TOTP, задача 14.4) ----------------

def generate_totp_secret() -> str:
    """Сгенерировать секрет для 2FA (base32)"""
    return b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def totp_code(secret: str, at_time: Optional[float] = None) -> str:
    """Вычислить текущий TOTP-код (RFC 6238)"""
    padded = secret.upper() + "=" * ((8 - len(secret) % 8) % 8)
    key = b32decode(padded)
    counter = int((at_time if at_time is not None else time.time()) // TOTP_PERIOD)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return str(code_int % (10 ** TOTP_DIGITS)).zfill(TOTP_DIGITS)


def verify_totp(secret: str, code: str, window: int = 1) -> bool:
    """Проверить TOTP-код с допуском ±window шагов"""
    now = time.time()
    for delta in range(-window, window + 1):
        if hmac.compare_digest(totp_code(secret, now + delta * TOTP_PERIOD), code):
            return True
    return False


# ---------------- CSRF (задача 12.1) ----------------

def generate_csrf_token(session_id: str) -> str:
    """Генерация CSRF-токена, привязанного к сессии"""
    token = secrets.token_urlsafe(24)
    cache.set(cache.make_key("csrf", session_id), token, SESSION_TTL_MINUTES * 60)
    return token


def verify_csrf_token(session_id: str, token: str) -> bool:
    """Проверка CSRF-токена"""
    stored = cache.get(cache.make_key("csrf", session_id))
    return bool(stored and hmac.compare_digest(stored, token))


# ---------------- Зависимости FastAPI ----------------

def require_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
) -> int:
    """Dependency: требует валидный Bearer-токен, возвращает user_id"""
    if credentials is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                            detail="Требуется авторизация")
    user_id = validate_session(credentials.credentials)
    if user_id is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                            detail="Недействительный токен")
    return user_id


def require_admin(user_id: int = Depends(require_user)) -> int:
    """Dependency: требует роль администратора (задача 12.3)"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT role FROM users WHERE id = ?", (user_id,)
        ).fetchone()
    if row is None or row["role"] != "admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Требуются права администратора")
    return user_id


# ---------------- Pydantic-модели ----------------

class RegisterRequest(BaseModel):
    username: str
    password: str
    email: Optional[str] = None

    @field_validator("username")
    @classmethod
    def _check_username(cls, v: str) -> str:
        return validate_username(v)

    @field_validator("password")
    @classmethod
    def _check_password(cls, v: str) -> str:
        return validate_password_strength(v)


class LoginRequest(BaseModel):
    username: str
    password: str
    totp_code: Optional[str] = None


# ---------------- Эндпоинты ----------------

@router.post("/register")
async def register(req: RegisterRequest, request: Request):
    """Регистрация нового пользователя (задача 2.3)"""
    try:
        sanitize_text(req.username)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    with get_db_connection() as conn:
        exists = conn.execute(
            "SELECT id FROM users WHERE username = ?", (req.username,)
        ).fetchone()
        if exists:
            raise HTTPException(status_code=400,
                                detail="Пользователь с таким именем уже существует")

        salt = generate_salt()
        pwd_hash = hash_password(req.password, salt)
        now = datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")
        cur = conn.execute(
            "INSERT INTO users (username, password_hash, salt, email, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (req.username, pwd_hash, salt, req.email, now),
        )
        conn.commit()
        user_id = cur.lastrowid

    ip = request.client.host if request.client else ""
    log_action(user_id, "register", f"username={req.username}", ip)
    return {"message": "Пользователь успешно зарегистрирован",
            "user": {"id": user_id, "username": req.username, "role": "member"}}


@router.post("/login")
async def login(req: LoginRequest, request: Request):
    """Вход пользователя с защитой от брутфорса и поддержкой 2FA"""
    ip = request.client.host if request.client else ""

    if rate_limit_check(req.username):
        log_security_event("bruteforce_blocked", f"username={req.username}", None)
        raise HTTPException(status_code=429,
                            detail="Слишком много попыток входа. Подождите минуту.")

    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id, username, password_hash, salt, role, is_active, "
            "two_factor_enabled, two_factor_secret FROM users WHERE username = ?",
            (req.username,),
        ).fetchone()

    if row is None or not verify_password(req.password, row["password_hash"], row["salt"]):
        log_security_event("failed_login", f"username={req.username}",
                           row["id"] if row else None)
        raise HTTPException(status_code=401,
                            detail="Неверное имя пользователя или пароль")

    if not row["is_active"]:
        raise HTTPException(status_code=403, detail="Учетная запись заблокирована")

    # Проверка второго фактора
    if row["two_factor_enabled"]:
        if not req.totp_code or not verify_totp(row["two_factor_secret"], req.totp_code):
            log_security_event("failed_2fa", f"username={req.username}", row["id"])
            raise HTTPException(status_code=401, detail="Требуется корректный 2FA-код")

    rate_limit_reset(req.username)
    ua = request.headers.get("user-agent", "")
    token = create_session(row["id"], ip, ua)

    with get_db_connection() as conn:
        conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?",
                     (datetime.now(), row["id"]))
        conn.execute("INSERT OR REPLACE INTO user_presence (user_id, is_online, last_seen_at) "
                     "VALUES (?, 1, ?)", (row["id"], datetime.now()))
        conn.commit()

    log_action(row["id"], "login", "", ip)
    return {"token": token,
            "user": {"id": row["id"], "username": row["username"], "role": row["role"]}}


@router.post("/logout")
async def logout(credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
                 user_id: int = Depends(require_user)):
    """Выход: удалить текущую сессию"""
    if credentials:
        destroy_session(credentials.credentials)
    log_action(user_id, "logout")
    return {"message": "Выход выполнен успешно"}


@router.get("/me")
async def get_current_user(user_id: int = Depends(require_user)):
    """Информация о текущем пользователе"""
    with get_db_connection() as conn:
        row = conn.execute(
            "SELECT id, username, role, email, display_name, theme, "
            "two_factor_enabled, created_at, last_login_at FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    return dict(row)


@router.get("/sessions")
async def my_sessions(user_id: int = Depends(require_user)):
    """Список активных сессий текущего пользователя"""
    return {"sessions": list_sessions(user_id)}


@router.delete("/sessions/{session_id}")
async def revoke_session(session_id: int, user_id: int = Depends(require_user)):
    """Принудительное завершение своей сессии по ID (задача 2.2)"""
    with get_db_connection() as conn:
        row = conn.execute("SELECT id, user_id FROM sessions WHERE id = ?",
                           (session_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Сессия не найдена")
        if row["user_id"] != user_id:
            raise HTTPException(status_code=403, detail="Чужая сессия")
        conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
        conn.commit()
    log_action(user_id, "revoke_session", f"session_id={session_id}")
    return {"message": "Сессия завершена"}


@router.post("/2fa/setup")
async def setup_2fa(user_id: int = Depends(require_user)):
    """Начать настройку 2FA: выдать секрет"""
    secret = generate_totp_secret()
    with get_db_connection() as conn:
        conn.execute("UPDATE users SET two_factor_secret = ? WHERE id = ?",
                     (secret, user_id))
        conn.commit()
    return {"secret": secret,
            "otpauth": f"otpauth://totp/Krug?secret={secret}&issuer=Krug"}


@router.post("/2fa/enable")
async def enable_2fa(code: str, user_id: int = Depends(require_user)):
    """Подтвердить и включить 2FA"""
    with get_db_connection() as conn:
        row = conn.execute("SELECT two_factor_secret FROM users WHERE id = ?",
                           (user_id,)).fetchone()
        if row is None or not row["two_factor_secret"]:
            raise HTTPException(status_code=400, detail="Сначала запросите секрет 2FA")
        if not verify_totp(row["two_factor_secret"], code):
            raise HTTPException(status_code=400, detail="Неверный код подтверждения")
        conn.execute("UPDATE users SET two_factor_enabled = 1 WHERE id = ?", (user_id,))
        conn.commit()
    log_action(user_id, "2fa_enabled")
    return {"message": "Двухфакторная аутентификация включена"}


@router.get("/csrf-token")
async def csrf_token(user_id: int = Depends(require_user)):
    """Получить CSRF-токен для форм веб-интерфейса (задача 12.1)"""
    return {"csrf_token": generate_csrf_token(str(user_id))}
