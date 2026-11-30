"""
Инициализация сервера
"""

# Экспортируем основные функции для тестирования
from server.chat import init_db, create_chat, send_message, verify_password, create_session, validate_session, destroy_session
from server.auth import login, logout, get_current_user

__all__ = [
    'init_db',
    'create_chat',
    'send_message',
    'verify_password',
    'create_session',
    'validate_session',
    'destroy_session',
    'login',
    'logout',
    'get_current_user'
]