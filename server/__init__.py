"""
Инициализация сервера
"""

# Экспортируем основные функции для тестирования
from server.chat import init_db, create_chat, send_message, get_chat_messages_db, get_user_chats_db, is_user_in_chat, update_message_db, delete_message_db, search_messages, mark_messages_as_read
from server.auth import login, logout, get_current_user

__all__ = [
    'init_db',
    'create_chat',
    'send_message',
    'get_chat_messages_db',
    'get_user_chats_db',
    'is_user_in_chat',
    'update_message_db',
    'delete_message_db',
    'search_messages',
    'mark_messages_as_read',
    'login',
    'logout',
    'get_current_user'
]