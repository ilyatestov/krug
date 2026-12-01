#!/usr/bin/env python3
"""
Основной модуль сервера
"""

import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Depends, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse
from fastapi.security import HTTPBearer
import uvicorn

from server.auth import router as auth_router, require_admin
from server.chat import router as chat_router
from server.users import router as users_router
from server.files import router as files_router
from server.ws import router as ws_router
from server.logging_mod import metrics_collector, setup_logging
from server.db import ensure_initialized

# Инициализация логирования (задача 18)
setup_logging()


@asynccontextmanager
async def lifespan(application: FastAPI):
    """Автоинициализация БД при старте приложения (задачи 1, 9)."""
    ensure_initialized()
    yield


# Создание приложения FastAPI
app = FastAPI(
    title="Круг API",
    description="API для чат-сервера Круг",
    version="1.0.0",
    lifespan=lifespan,
)

# Настройка CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def metrics_middleware(request, call_next):
    """Сбор метрик времени отклика по каждому запросу (задачи 3.4, 10.2)"""
    import time
    start = time.perf_counter()
    response = await call_next(request)
    duration_ms = (time.perf_counter() - start) * 1000
    metrics_collector.record_request(
        request.method, request.url.path, response.status_code, duration_ms
    )
    response.headers["X-Process-Time-Ms"] = f"{duration_ms:.2f}"
    return response


# Подключение роутеров
app.include_router(auth_router, prefix="/auth", tags=["auth"])  # /auth/register, /auth/login ...
app.include_router(chat_router, prefix="/chats", tags=["chats"])  # /chats/, /chats/{id}/messages ...
app.include_router(users_router, prefix="", tags=["users"])
app.include_router(files_router, prefix="/files", tags=["files"])
app.include_router(ws_router, tags=["ws"])


# Совместимость с историческими путями (двойные префиксы /auth/auth/*,
# /chats/chats/*, которые давала ранняя маршрутизация и на которые опираются
# старые тесты): pure-ASGI middleware переписывает путь на канонический.
class LegacyPathAliasMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope.get("path", "")
            if path.startswith("/auth/auth/"):
                new_path = path[len("/auth"):]
            elif path.startswith("/chats/chats"):
                new_path = path[len("/chats"):] or "/chats/"
            else:
                new_path = None
            if new_path is not None:
                scope = dict(scope)
                scope["path"] = new_path
                scope["raw_path"] = new_path.encode("utf-8")
        await self.app(scope, receive, send)


app.add_middleware(LegacyPathAliasMiddleware)


# Основной эндпоинт
@app.get("/")
async def root():
    return {"message": "Добро пожаловать в API чат-сервера Круг"}

# Эндпоинт проверки состояния
@app.get("/health")
async def health_check():
    return {"status": "ok"}


# Панель мониторинга: метрики производительности (задача 10.2)
@app.get("/metrics")
async def metrics(admin_id: int = Depends(require_admin)):
    """Снимок метрик API: число запросов, ошибки, перцентили времени отклика"""
    from server import cache as cache_mod
    return {"metrics": metrics_collector.snapshot(), "cache": cache_mod.stats()}


# Веб-интерфейс (задачи 5, 7, 8): статическая страница frontend/index.html
FRONTEND_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "frontend")


@app.get("/ui", include_in_schema=False)
async def web_ui():
    """Отдача веб-интерфейса клиента"""
    index = os.path.join(FRONTEND_DIR, "index.html")
    if not os.path.exists(index):
        raise HTTPException(status_code=404, detail="Веб-интерфейс не установлен")
    with open(index, "r", encoding="utf-8") as f:
        return HTMLResponse(f.read())


# Запуск сервера
if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)