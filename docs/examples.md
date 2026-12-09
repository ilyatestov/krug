# Примеры использования API

## 1. Регистрация и вход

```bash
curl -X POST "http://localhost:3000/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"username": "john_doe", "password": "secure_password"}'

curl -X POST "http://localhost:3000/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"username": "john_doe", "password": "secure_password"}'
```

## 2. Создание чата и отправка сообщения

```bash
curl -X POST "http://localhost:3000/chats/" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"kind": "group", "title": "Рабочая группа"}'

curl -X POST "http://localhost:3000/chats/1/messages" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"body": "Привет, как дела?"}'
```

## 3. Поиск сообщений и загрузка файлов

```bash
curl -X GET "http://localhost:3000/chats/1/messages/search?q=важное" \
  -H "Authorization: Bearer <token>"

curl -X POST "http://localhost:3000/files/upload?chat_id=1" \
  -H "Authorization: Bearer <token>" \
  -F "upload=@./example.txt"
```