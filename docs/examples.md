# Примеры использования API и интеграций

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

## 3. GraphQL API

```bash
curl -X POST "http://localhost:3000/graphql" \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"query": "{ me { id username role } chats { id title kind } }"}'
```

## 4. Поиск сообщений и загрузка файлов

```bash
curl -X GET "http://localhost:3000/chats/1/messages/search?q=важное" \
  -H "Authorization: Bearer <token>"

curl -X POST "http://localhost:3000/files/upload?chat_id=1" \
  -H "Authorization: Bearer <token>" \
  -F "upload=@./example.txt"
```

## 5. Проверка HMAC-подписи вебхука (Node.js шаблон интеграции)

```js
import crypto from 'node:crypto';

export function verifyKrugWebhook(rawBody, signatureHeader, secret) {
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader || ''));
}
```

## Best Practices
- Передавайте токен в заголовке `Authorization: Bearer` для серверных скриптов; браузер автоматически использует `HttpOnly` cookie.
- Используйте `secret` при регистрации вебхуков и проверяйте `X-Krug-Signature`.
- Регулярно отслеживайте `p95_ms` и `hit_rate_percent` через `GET /metrics`.