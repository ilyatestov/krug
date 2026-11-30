#!/usr/bin/env python3
"""
Тесты API
"""
import unittest
import sys
import os
from fastapi.testclient import TestClient
from server.main import app

class TestAPI(unittest.TestCase):
    """Тесты API"""
    
    def setUp(self):
        """Подготовка к тестам"""
        self.client = TestClient(app)
    
    def test_health_check(self):
        """Тест проверки состояния"""
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})
    
    def test_missing_endpoint(self):
        """Тест отсутствующего endpoint"""
        response = self.client.get("/nonexistent")
        self.assertEqual(response.status_code, 404)

if __name__ == "__main__":
    unittest.main()