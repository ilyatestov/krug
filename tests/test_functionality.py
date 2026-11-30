#!/usr/bin/env python3
"""
Тесты функциональности чат-сервера
"""
import unittest
import sys
import os

class TestFunctionality(unittest.TestCase):
    """Тесты функциональности"""
    
    def test_imports(self):
        """Тест импорта модулей"""
        try:
            from server.chat import init_db, send_message
            from server.auth import verify_password, create_session
            from server.main import app
            self.assertTrue(True)
        except Exception as e:
            self.fail(f"Ошибка импорта: {e}")
    
    def test_chat_functions_exist(self):
        """Тест наличия основных функций чата"""
        from server.chat import create_chat, send_message
        self.assertTrue(callable(create_chat))
        self.assertTrue(callable(send_message))
    
    def test_auth_functions_exist(self):
        """Тест наличия функций аутентификации"""
        from server.auth import verify_password, create_session, validate_session, destroy_session
        self.assertTrue(callable(verify_password))
        self.assertTrue(callable(create_session))
        self.assertTrue(callable(validate_session))
        self.assertTrue(callable(destroy_session))

if __name__ == "__main__":
    unittest.main()