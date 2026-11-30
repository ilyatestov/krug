#!/usr/bin/env python3
"""
Минимальный тест для проверки работоспособности
"""
import unittest
import sys
import os

class TestMinimal(unittest.TestCase):
    """Минимальные тесты"""
    
    def test_basic_imports(self):
        """Тест базовых импортов"""
        # Просто проверим, что модули можно импортировать
        try:
            import server.chat
            import server.auth
            import server.main
            self.assertTrue(True)
        except Exception as e:
            self.fail(f"Ошибка импорта: {e}")

if __name__ == "__main__":
    unittest.main()