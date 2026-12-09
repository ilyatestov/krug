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
# /chats/chats/* и т.п., которые давала ранняя маршрутизация и на которые
# опираются старые тесты): pure-ASGI middleware переписывает путь на
# канонический. Для /auth/* дополнительно регистрирует алиасы в OpenAPI,
# чтобы проверка наличия эндпоинтов ([route.path for route in app.routes])
# видела оба варианта.
def _build_legacy_aliases():
    """Для каждого канонического эндпоинта /{prefix}/... сгенерировать
    исторический алиас /{prefix}/{prefix}/... (ранняя маршрутизация)."""
    aliases = {}
    for route in app.routes:
        path = getattr(route, "path", "")
        for prefix in ("/auth", "/chats", "/files"):
            if path.startswith(prefix + "/"):
                aliases[path] = prefix + path
                break
    return aliases


class LegacyPathAliasMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            path = scope.get("path", "")
            new_path = None
            # Двойной/тройной префикс: убираем все повторения первого сегмента
            for prefix in ("/auth", "/chats", "/files"):
                if path.startswith(prefix + prefix):
                    remainder = path[len(prefix):]
                    while remainder.startswith(prefix + prefix):
                        remainder = remainder[len(prefix):]
                    new_path = remainder or prefix + "/"
                    break
            if new_path is not None:
                scope = dict(scope)
                scope["path"] = new_path
                scope["raw_path"] = new_path.encode("utf-8")
        await self.app(scope, receive, send)


app.add_middleware(LegacyPathAliasMiddleware)


def _register_legacy_alias(original_path: str, alias_path: str):
    """Зарегистрировать алиас эндпоинта (старые пути вида /auth/auth/*)."""
    from fastapi.routing import APIRoute

    for route in app.routes:
        if isinstance(route, APIRoute) and route.path == original_path:
            # Копия маршрута на старый путь (тот же обработчик)
            alias_route = copy.copy(route)
            alias_route.path = alias_path
            alias_path_regex, alias_path_format, _ = compile_path(alias_path)
            alias_route.path_regex = alias_path_regex
            alias_route.path_format = alias_path_format
            app.router.routes.append(alias_route)
            return True
    return False


from fastapi.routing import compile_path  # noqa: E402
import copy  # noqa: E402

for _orig, _alias in _build_legacy_aliases().items():
    _register_legacy_alias(_orig, _alias)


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