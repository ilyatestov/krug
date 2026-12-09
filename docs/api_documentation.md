# Документация API чат-сервера "Круг"

Базовый URL: `http://localhost:3000`  
Авторизация: `Authorization: Bearer <token>` или cookie `krug_session` (`HttpOnly`).

## Аутентификация (`/auth`)
- `POST /auth/register` — регистрация (`username`, `password`, `email?`)
- `POST /auth/login` — вход (`username`, `password`, `totp_code?`)
- `POST /auth/logout` — выход и завершение текущей сессии
- `GET /auth/me` — профиль текущего пользователя и настройки
- `POST /auth/claim-admin` — назначение первого администратора
- `GET /auth/sessions`, `DELETE /auth/sessions/{session_id}` — управление сессиями
- `POST /auth/2fa/setup`, `POST /auth/2fa/enable`, `POST /auth/2fa/disable` — 2FA (TOTP)
- `GET /auth/csrf-token` — получение CSRF-токена

## Чаты и сообщения (`/chats`)
- `POST /chats/` — создание чата (`kind`: `group` | `direct` | `topic`, `title`, `topic`, `member_ids`)
- `GET /chats/` — список чатов (`page`, `per_page`, `archived`, `sort`, `q`)
- `GET /chats/{chat_id}`, `PUT /chats/{chat_id}`, `DELETE /chats/{chat_id}`
- `POST /chats/{chat_id}/archive`, `POST /chats/{chat_id}/unarchive`
- `GET /chats/{chat_id}/members`, `POST /chats/{chat_id}/members`, `PUT /chats/{chat_id}/members/{user_id}/role`, `DELETE /chats/{chat_id}/members/{user_id}`
- `POST /chats/{chat_id}/messages` — отправка сообщения (`body`, `msg_type`, `file_id`, `reply_to`)
- `GET /chats/{chat_id}/messages` — список сообщений (`limit`, `offset`, `page`, `per_page`, `order`, `sender_id`, `date_from`, `date_to`)
- `GET /chats/{chat_id}/messages/search` — поиск сообщений (`?q=` или `?query=`)
- `PUT /chats/{chat_id}/messages/{message_id}` — редактирование сообщения
- `GET /chats/{chat_id}/messages/{message_id}/history` — история правок
- `DELETE /chats/{chat_id}/messages/{message_id}` — удаление сообщения
- `POST /chats/{chat_id}/messages/bulk-delete` — массовое удаление (`message_ids`)
- `POST /chats/{chat_id}/messages/read` — отметка прочтения (`message_ids`)
- `POST /chats/{chat_id}/messages/{message_id}/reactions` — добавление/снятие реакции (`emoji`)

## Пользователи, файлы, GraphQL, вебхуки, администрирование
- `GET /users`, `GET /users/{user_id}`, `GET /users/{user_id}/presence`
- `PUT /users/me/profile`, `PUT /users/me/privacy`, `PUT /users/me/notifications`, `PUT /users/me/theme`
- `GET /users/me/notifications`, `POST /users/me/notifications/read`
- `POST /files/upload`, `POST /files/upload/multiple`, `GET /files/`, `GET /files/{file_id}`, `DELETE /files/{file_id}`, `POST /files/cleanup`
- `POST /graphql` — GraphQL API (`me`, `chats`, `messages`, `stats`, `createChat`, `sendMessage`)
- `GET /groups`, `POST /groups`, `POST /groups/{group_id}/members`, `DELETE /groups/{group_id}/members/{user_id}`
- `GET /admin/users`, `PUT /admin/users/{user_id}/role`, `POST /admin/users/{user_id}/block`, `DELETE /admin/users/{user_id}/sessions`
- `GET /admin/audit`, `GET /admin/audit/export`, `GET /admin/logs`, `GET /admin/stats`
- `POST /admin/cache/clear`, `POST /admin/cache/flush`
- `GET /admin/backup`, `GET /admin/backups`, `POST /admin/backup`, `POST /admin/backup/restore`
- `GET /webhooks`, `POST /webhooks`, `DELETE /webhooks/{id}`, `GET /webhooks/{id}/deliveries`  
  Поддерживаемые события: `new_message`, `member_added`, `chat_created`, `file_uploaded`, `file_deleted`, `security_alert`, `system_error`
- `GET /health`, `GET /metrics`, `WS /ws`