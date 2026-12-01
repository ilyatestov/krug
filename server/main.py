#!/usr/bin/env python3
"""
Основной модуль сервера
"""

from fastapi import FastAPI, Depends, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPBearer
import uvicorn

from server.auth import router as auth_router
from server.chat import router as chat_router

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

# Подключение роутеров
app.include_router(auth_router, prefix="/auth", tags=["auth"])
app.include_router(chat_router, prefix="/chats", tags=["chats"])

# Основной эндпоинт
@app.get("/")
async def root():
    return {"message": "Добро пожаловать в API чат-сервера Круг"}

# Эндпоинт проверки состояния
@app.get("/health")
async def health_check():
    return {"status": "ok"}

# Запуск сервера
if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8000)