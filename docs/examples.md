# Примеры использования API

## 1. Регистрация и вход

### Регистрация нового пользователя
```bash
curl -X POST "http://localhost:8000/auth/register" \
  -H "Content-Type: application/json" \
  -d '{
    "username": "john_doe",
    "password": "secure_password"
  }'
```

### Вход в систему
```bash
curl -X POST "http://localhost:8000/auth/login" \
  -H "Content-Type: application/json" \
  -d '{
    "username": "john_doe",
    "password": "secure_password"
  }'
```

## 2. Создание чата

### Создание группового чата
```bash
curl -X POST "http://localhost:8000/chats/" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "group",
    "title": "Рабочая группа"
  }'
```

### Создание прямого чата
```bash
curl -X POST "http://localhost:8000/chats/" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "kind": "direct"
  }'
```

## 3. Работа с сообщениями

### Отправка сообщения
```bash
curl -X POST "http://localhost:8000/chats/1/messages" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "body": "Привет, как дела?"
  }'
```

### Получение сообщений
```bash
curl -X GET "http://localhost:8000/chats/1/messages?limit=10&offset=0" \
  -H "Authorization: Bearer <token>"
```

## 4. Управление участниками

### Добавление участника в чат
```bash
curl -X POST "http://localhost:8000/chats/1/members" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "user_id": 2
  }'
```

### Получение списка участников
```bash
curl -X GET "http://localhost:8000/chats/1/members" \
  -H "Authorization: Bearer <token>"
```

## 5. Поиск сообщений

### Поиск сообщений по содержимому
```bash
curl -X GET "http://localhost:8000/chats/1/messages/search?q=важное" \
  -H "Authorization: Bearer <token>"
```

## 6. Получение информации о чате

### Получение информации о чате
```bash
curl -X GET "http://localhost:8000/chats/1" \
  -H "Authorization: Bearer <token>"
```

## 7. Получение списка чатов пользователя

### Получение всех чатов пользователя
```bash
curl -X GET "http://localhost:8000/chats/" \
  -H "Authorization: Bearer <token>"
```

## 8. Редактирование и удаление

### Редактирование сообщения
```bash
curl -X PUT "http://localhost:8000/chats/1/messages/1" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "body": "Исправленный текст сообщения"
  }'
```

### Удаление сообщения
```bash
curl -X DELETE "http://localhost:8000/chats/1/messages/1" \
  -H "Authorization: Bearer <token>"
```

## 9. Отметка сообщений как прочитанные

### Отметка сообщений как прочитанные
```bash
curl -X POST "http://localhost:8000/chats/1/messages/read" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{
    "message_ids": [1, 2, 3]
  }'
```