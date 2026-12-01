#!/usr/bin/env python3
"""
Тесты новых API эндпоинтов
"""
import unittest
import sys
import os
from fastapi.testclient import TestClient
from server.main import app

class TestAPIEndpoints(unittest.TestCase):
    """Тесты новых API эндпоинтов"""

    def setUp(self):
        """Подготовка к тестам"""
        self.client = TestClient(app)
        # Создаем тестового пользователя
        response = self.client.post("/auth/register", json={
            "username": "testuser",
            "password": "testpass"
        })
        self.assertEqual(response.status_code, 200)
        
        # Входим в систему
        response = self.client.post("/auth/login", json={
            "username": "testuser",
            "password": "testpass"
        })
        self.assertEqual(response.status_code, 200)
        self.token = response.json()["token"]

    def test_health_check(self):
        """Тест проверки состояния"""
        response = self.client.get("/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"status": "ok"})

    def test_create_chat(self):
        """Тест создания чата"""
        response = self.client.post("/chats/", json={
            "kind": "group",
            "title": "Тестовый чат"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIn("id", data)
        self.assertEqual(data["kind"], "group")
        self.assertEqual(data["title"], "Тестовый чат")

    def test_get_user_chats(self):
        """Тест получения чатов пользователя"""
        # Сначала создаем чат
        response = self.client.post("/chats/", json={
            "kind": "group",
            "title": "Тестовый чат"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        
        # Получаем чаты
        response = self.client.get("/chats/", headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIsInstance(data, list)

    def test_create_message(self):
        """Тест отправки сообщения"""
        # Сначала создаем чат
        response = self.client.post("/chats/", json={
            "kind": "group",
            "title": "Тестовый чат"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        chat_id = response.json()["id"]
        
        # Отправляем сообщение
        response = self.client.post(f"/chats/{chat_id}/messages", json={
            "body": "Тестовое сообщение"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIn("id", data)
        self.assertEqual(data["body"], "Тестовое сообщение")

    def test_get_chat_messages(self):
        """Тест получения сообщений"""
        # Сначала создаем чат и сообщение
        response = self.client.post("/chats/", json={
            "kind": "group",
            "title": "Тестовый чат"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        chat_id = response.json()["id"]
        
        # Отправляем сообщение
        response = self.client.post(f"/chats/{chat_id}/messages", json={
            "body": "Тестовое сообщение"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        
        # Получаем сообщения
        response = self.client.get(f"/chats/{chat_id}/messages", headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIsInstance(data, list)

    def test_add_member(self):
        """Тест добавления участника"""
        # Сначала создаем чат
        response = self.client.post("/chats/", json={
            "kind": "group",
            "title": "Тестовый чат"
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        chat_id = response.json()["id"]
        
        # Добавляем участника (пользователь 2)
        response = self.client.post(f"/chats/{chat_id}/members", json={
            "chat_id": chat_id,
            "user_id": 2
        }, headers={"Authorization": f"Bearer {self.token}"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"message": "Участник успешно добавлен"})

    def tearDown(self):
        """Очистка после тестов"""
        pass

if __name__ == "__main__":
    unittest.main()