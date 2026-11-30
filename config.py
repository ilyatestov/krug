#!/usr/bin/env python3
"""
Конфигурация сервера
"""

import os

# Основные настройки
DEBUG = os.getenv("KRUG_DEBUG", "False").lower() == "true"
SECRET_KEY = os.getenv("KRUG_SECRET_KEY", "super-secret-key-for-dev")
DATABASE_URL = os.getenv("KRUG_DATABASE_URL", "sqlite:///./data/krug.db")
ALLOWED_ORIGINS = os.getenv("KRUG_ALLOWED_ORIGINS", "*").split(",")

# Настройки базы данных
DATA_DIR = os.getenv("KRUG_DATA", "./data")
DB_PATH = os.path.join(DATA_DIR, "krug.db")

# Настройки сервера
HOST = os.getenv("KRUG_HOST", "127.0.0.1")
PORT = int(os.getenv("KRUG_PORT", "8000"))
RELOAD = os.getenv("KRUG_RELOAD", "False").lower() == "true"

# Настройки безопасности
JWT_EXPIRE_MINUTES = int(os.getenv("KRUG_JWT_EXPIRE_MINUTES", "30"))