#!/usr/bin/env python3
"""
Модуль аутентификации
"""

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from typing import Optional
import hashlib
import secrets
import sqlite3
import time
from datetime import datetime, timedelta
from server.chat import get_db_connection

# Создание роутера
router = APIRouter(prefix="/auth", tags=["auth"])

# Вспомогательные функции
def hash_password(password: str, salt: str) -> str:
    """Хэширование пароля с солью"""
    return hashlib.pbkdf2_hmac('sha256', password.encode(), salt.encode(), 100000).hex()

def verify_password(password: str, stored_hash: str, salt: str) -> bool:
    """Проверка пароля"""
    new_hash = hash_password(password, salt)
    return new_hash == stored_hash

def generate_token() -> str:
    """Генерация токена"""
    return secrets.token_urlsafe(32)

# Модели данных
class User:
    def __init__(self, id: int, username: str, password_hash: str, salt: str, role: str = "member"):
        self.id = id
        self.username = username
        self.password_hash = password_hash
        self.salt = salt
        self.role = role

# Эндпоинты
@router.post("/login")
async def login(username: str, password: str):
    """Вход пользователя"""
    try:
        with get_db_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("SELECT id, username, password_hash, salt, role FROM users WHERE username = ?", (username,))
            user_data = cursor.fetchone()
            
            if not user_data:
                raise HTTPException(status_code=401, detail="Неверное имя пользователя или пароль")
            
            user = User(*user_data)
            
            if not verify_password(password, user.password_hash, user.salt):
                raise HTTPException(status_code=401, detail="Неверное имя пользователя или пароль")
            
            # Генерация токена сессии
            token = generate_token()
            expires_at = datetime.now() + timedelta(minutes=30)
            
            cursor.execute(
                "INSERT OR REPLACE INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)",
                (user.id, hashlib.sha256(token.encode()).hexdigest(), expires_at)
            )
            conn.commit()
            
            return {
                "token": token,
                "user": {
                    "id": user.id,
                    "username": user.username,
                    "role": user.role
                }
            }
            
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Ошибка входа: {str(e)}")

@router.post("/logout")
async def logout(credentials: HTTPAuthorizationCredentials = Depends(HTTPBearer())):
    """Выход пользователя"""
    try:
        token_hash = hashlib.sha256(credentials.credentials.encode()).hexdigest()
        
        with get_db_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
            conn.commit()
            
        return {"message": "Выход выполнен успешно"}
        
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Ошибка выхода: {str(e)}")

@router.get("/me")
async def get_current_user(credentials: HTTPAuthorizationCredentials = Depends(HTTPBearer())):
    """Получить информацию о текущем пользователе"""
    try:
        token_hash = hashlib.sha256(credentials.credentials.encode()).hexdigest()
        
        with get_db_connection() as conn:
            cursor = conn.cursor()
            cursor.execute("""
                SELECT u.id, u.username, u.role 
                FROM users u
                JOIN sessions s ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.expires_at > ?
            """, (token_hash, datetime.now()))
            
            user_data = cursor.fetchone()
            
            if not user_data:
                raise HTTPException(status_code=401, detail="Недействительный токен")
            
            return {
                "id": user_data[0],
                "username": user_data[1],
                "role": user_data[2]
            }
            
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Ошибка получения данных пользователя: {str(e)}")