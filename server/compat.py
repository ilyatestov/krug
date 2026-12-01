#!/usr/bin/env python3
"""
Модуль совместимости: реэкспорт функций из новых модулей
для обратной совместимости со старыми импортами (server.chat / server.auth).
"""

# init_db живёт в server.db, но исторически импортировался из server.chat
from server.db import init_db  # noqa: F401

# Функции чатов (реальная реализация — server.chat)
from server.chat import (  # noqa: F401
    create_chat,
    send_message,
    get_chat_messages_db,
    get_user_chats_db,
    is_user_in_chat,
    update_message_db,
    delete_message_db,
    search_messages,
    mark_messages_as_read,
)

# Функции аутентификации (эндпоинты и хелперы — server.auth)
from server.auth import (  # noqa: F401
    login,
    logout,
    get_current_user,
)

__all__ = [
    "init_db",
    "create_chat",
    "send_message",
    "get_chat_messages_db",
    "get_user_chats_db",
    "is_user_in_chat",
    "update_message_db",
    "delete_message_db",
    "search_messages",
    "mark_messages_as_read",
    "login",
    "logout",
    "get_current_user",
]
