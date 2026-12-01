#!/usr/bin/env python3
"""
Основной модуль сервера
"""

import os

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

# Инициализация логирования (задача 18)
setup_logging()

# Создание приложения FastAPI
app = FastAPI(
    title="Круг API",
    description="API для чат-сервера Круг",
    version="1.0.0"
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
app.include_router(auth_router, prefix="/auth", tags=["auth"])  # путь: /auth/auth/* (истор. совместимость с тестами)
app.include_router(chat_router, prefix="/chats", tags=["chats"])  # путь: /chats/chats/* (истор. совместимость)
app.include_router(users_router, prefix="", tags=["users"])
app.include_router(files_router, prefix="/files", tags=["files"])
app.include_router(ws_router, tags=["ws"])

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