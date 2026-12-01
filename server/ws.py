#!/usr/bin/env python3
"""
WebSocket-модуль реального времени (задачи 5.2, 8.4).

- Подключение с аутентификацией по Bearer-токену (?token=...)
- Рассылка новых сообщений участникам чатов
- Обновление статуса онлайн/офлайн
- Ping/pong для keep-alive
"""

import json
from typing import Dict, List, Set

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from server.auth import validate_session
from server.db import get_db_connection
from server.logging_mod import logger

router = APIRouter()


class ConnectionManager:
    """Управление активными WebSocket-подключениями"""

    def __init__(self) -> None:
        # user_id -> список соединений (несколько устройств)
        self.active: Dict[int, List[WebSocket]] = {}

    async def connect(self, websocket: WebSocket, user_id: int) -> None:
        await websocket.accept()
        first = user_id not in self.active
        self.active.setdefault(user_id, []).append(websocket)
        if first:
            self._set_presence(user_id, True)
        logger.info("WS подключен: user=%s (всего %s)", user_id, len(self.active))

    def disconnect(self, websocket: WebSocket, user_id: int) -> None:
        conns = self.active.get(user_id, [])
        if websocket in conns:
            conns.remove(websocket)
        if not conns:
            self.active.pop(user_id, None)
            self._set_presence(user_id, False)
        logger.info("WS отключен: user=%s", user_id)

    @staticmethod
    def _set_presence(user_id: int, online: bool) -> None:
        """Обновить статус присутствия в БД (задача 5.2)"""
        from datetime import datetime
        try:
            with get_db_connection() as conn:
                conn.execute(
                    "INSERT OR REPLACE INTO user_presence (user_id, is_online, last_seen_at) "
                    "VALUES (?, ?, ?)",
                    (user_id, 1 if online else 0, datetime.now()),
                )
                conn.commit()
        except Exception as exc:
            logger.warning("Не удалось обновить presence: %s", exc)

    def chat_members(self, chat_id: int) -> Set[int]:
        """ID участников чата"""
        with get_db_connection() as conn:
            rows = conn.execute(
                "SELECT user_id FROM chat_members WHERE chat_id = ?", (chat_id,)
            ).fetchall()
            return {r["user_id"] for r in rows}

    async def send_to_user(self, user_id: int, payload: dict) -> None:
        """Отправить сообщение всем соединениям пользователя"""
        for ws in list(self.active.get(user_id, [])):
            try:
                await ws.send_text(json.dumps(payload, default=str))
            except Exception:
                pass

    async def broadcast_chat(self, chat_id: int, payload: dict,
                             exclude_user: int = 0) -> None:
        """Разослать событие участникам чата (синхронизация сообщений)"""
        for member_id in self.chat_members(chat_id):
            if member_id != exclude_user:
                await self.send_to_user(member_id, payload)


manager = ConnectionManager()


@router.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket, token: str = ""):
    """WebSocket /ws?token=<session_token> — канал реального времени"""
    user_id = validate_session(token) if token else None
    if user_id is None:
        await websocket.close(code=4401, reason="Требуется валидный токен")
        return

    await manager.connect(websocket, user_id)
    try:
        await websocket.send_text(json.dumps(
            {"event": "connected", "user_id": user_id}))
        while True:
            raw = await websocket.receive_text()
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                await websocket.send_text(json.dumps(
                    {"event": "error", "detail": "Ожидается JSON"}))
                continue

            event = data.get("event")
            if event == "ping":
                await websocket.send_text(json.dumps({"event": "pong"}))
            elif event == "typing" and data.get("chat_id"):
                # Индикация «печатает…» другим участникам
                await manager.broadcast_chat(
                    int(data["chat_id"]),
                    {"event": "typing", "chat_id": data["chat_id"],
                     "user_id": user_id},
                    exclude_user=user_id,
                )
            elif event == "read" and data.get("chat_id") and data.get("message_ids"):
                from server.chat import mark_messages_as_read
                count = mark_messages_as_read(
                    int(data["chat_id"]), user_id,
                    [int(m) for m in data["message_ids"]])
                await websocket.send_text(json.dumps(
                    {"event": "read_ok", "marked": count}))
            else:
                await websocket.send_text(json.dumps(
                    {"event": "error", "detail": f"Неизвестное событие: {event}"}))
    except WebSocketDisconnect:
        manager.disconnect(websocket, user_id)


async def notify_new_message(chat_id: int, message: dict, sender_id: int) -> None:
    """Хук для рассылки новых сообщений (вызывается из chat-модуля)"""
    await manager.broadcast_chat(
        chat_id, {"event": "new_message", "chat_id": chat_id,
                  "message": message},
        exclude_user=sender_id,
    )
