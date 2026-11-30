#!/usr/bin/env python3
"""
Простой тест для проверки работоспособности
"""
import unittest
import sys
import os

class TestSimple(unittest.TestCase):
    """Простые тесты"""
    
    def test_imports(self):
        """Тест импорта модулей"""
        try:
            from server.chat import init_db
            from server.main import app
            self.assertTrue(True)
        except Exception as e:
            self.fail(f"Ошибка импорта: {e}")
    
    def test_api_exists(self):
        """Тест наличия API endpoint'ов"""
        from server.main import app
        endpoints = [route.path for route in app.routes]
        self.assertIn("/health", endpoints)
        self.assertIn("/login", endpoints)
        self.assertIn("/chats", endpoints)
        self.assertIn("/chats/{chat_id}/messages", endpoints)

if __name__ == "__main__":
    unittest.main()