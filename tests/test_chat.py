#!/usr/bin/env python3
"""
Тесты для модуля чатов
"""
import unittest
import sqlite3
import os
import sys
import tempfile
from server.chat import init_db, create_chat, send_message, get_chat_messages, get_user_chats, is_user_in_chat, update_message, delete_message, search_messages, mark_messages_as_read

# Создаем временный каталог для тестов
TEST_DATA_DIR = tempfile.mkdtemp()
os.environ["KRUG_DATA"] = TEST_DATA_DIR

class TestChatModule(unittest.TestCase):
    
    def setUp(self):
        """Подготовка перед тестами"""
        init_db()
        
        # Создаем тестовых пользователей
        conn = sqlite3.connect(os.path.join(TEST_DATA_DIR, "krug.db"))
        cursor = conn.cursor()
        
        # Создаем двух пользователей
        cursor.execute("""
            INSERT OR IGNORE INTO users (username, password_hash)
            VALUES (?, ?)
        """, ("user1", "hash1"))
        
        cursor.execute("""
            INSERT OR IGNORE INTO users (username, password_hash)
            VALUES (?, ?)
        """, ("user2", "hash2"))
        
        conn.commit()
        conn.close()
    
    def test_create_chat(self):
        """Тест создания чата"""
        chat_id = create_chat(1, "group", "Тестовый чат")
        self.assertIsNotNone(chat_id)
        self.assertGreater(chat_id, 0)
    
    def test_send_message(self):
        """Тест отправки сообщения"""
        # Сначала создаем чат
        chat_id = create_chat(1, "group", "Тестовый чат")
        self.assertIsNotNone(chat_id)
        
        # Отправляем сообщение
        message_id = send_message(chat_id, 1, "Тестовое сообщение")
        self.assertIsNotNone(message_id)
        self.assertGreater(message_id, 0)
    
    def test_get_chat_messages(self):
        """Тест получения сообщений"""
        # Создаем чат и сообщение
        chat_id = create_chat(1, "group", "Тестовый чат")
        send_message(chat_id, 1, "Тестовое сообщение")
        
        # Получаем сообщения
        messages = get_chat_messages(chat_id, limit=10)
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0]["body"], "Тестовое сообщение")
    
    def test_get_user_chats(self):
        """Тест получения чатов пользователя"""
        # Создаем чат
        chat_id = create_chat(1, "group", "Тестовый чат")
        
        # Получаем чаты пользователя
        chats = get_user_chats(1)
        self.assertEqual(len(chats), 1)
        self.assertEqual(chats[0]["id"], chat_id)
    
    def test_is_user_in_chat(self):
        """Тест проверки участия пользователя в чате"""
        # Создаем чат
        chat_id = create_chat(1, "group", "Тестовый чат")
        
        # Проверяем, что пользователь в чате
        result = is_user_in_chat(chat_id, 1)
        self.assertTrue(result)
        
        # Проверяем, что другой пользователь не в чате
        result = is_user_in_chat(chat_id, 2)
        self.assertFalse(result)
    
    def test_update_message(self):
        """Тест редактирования сообщения"""
        # Создаем чат и сообщение
        chat_id = create_chat(1, "group", "Тестовый чат")
        message_id = send_message(chat_id, 1, "Тестовое сообщение")
        
        # Редактируем сообщение
        success = update_message(message_id, 1, "Исправленное сообщение")
        self.assertTrue(success)
    
    def test_delete_message(self):
        """Тест удаления сообщения"""
        # Создаем чат и сообщение
        chat_id = create_chat(1, "group", "Тестовый чат")
        message_id = send_message(chat_id, 1, "Тестовое сообщение")
        
        # Удаляем сообщение
        success = delete_message(message_id, 1)
        self.assertTrue(success)
    
    def test_search_messages(self):
        """Тест поиска сообщений"""
        # Создаем чат и сообщения
        chat_id = create_chat(1, "group", "Тестовый чат")
        send_message(chat_id, 1, "Привет мир")
        send_message(chat_id, 1, "Привет всем")
        
        # Ищем сообщения
        messages = search_messages(chat_id, "привет")
        self.assertEqual(len(messages), 2)
    
    def test_mark_messages_as_read(self):
        """Тест отметки сообщений как прочитанные"""
        # Создаем чат и сообщение
        chat_id = create_chat(1, "group", "Тестовый чат")
        message_id = send_message(chat_id, 1, "Тестовое сообщение")
        
        # Отмечаем сообщение как прочитанное
        count = mark_messages_as_read(chat_id, 1, [message_id])
        self.assertEqual(count, 1)

    def tearDown(self):
        """Очистка после тестов"""
        import shutil
        shutil.rmtree(TEST_DATA_DIR, ignore_errors=True)

if __name__ == "__main__":
    unittest.main()