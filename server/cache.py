#!/usr/bin/env python3
"""
Модуль кэширования (задача 19).

Поддерживает три типа кэша:
- In-memory (по умолчанию, всегда доступен)
- Redis (если установлен и доступен сервер)
- Файловый (fallback на диске)

Стратегия: Cache-aside (чтение через кэш, запись в БД + инвалидация).
"""

import hashlib
import json
import os
import threading
import time
from typing import Any, Dict, Optional

# Пытаемся подключить Redis (опционально)
try:
    import redis  # type: ignore

    _redis_client = redis.Redis(
        host=os.getenv("KRUG_REDIS_HOST", "localhost"),
        port=int(os.getenv("KRUG_REDIS_PORT", "6379")),
        db=0,
        decode_responses=True,
        socket_connect_timeout=0.5,
    )
    _redis_client.ping()
    REDIS_ENABLED = True
except Exception:
    _redis_client = None
    REDIS_ENABLED = False

# Каталог для файлового кэша
FILE_CACHE_DIR = os.path.join(os.getenv("KRUG_DATA", "./data"), "cache")

# In-memory хранилище: key -> (value, expires_at)
_mem_store: Dict[str, tuple] = {}
_mem_lock = threading.Lock()

# Статистика для мониторинга кэша (задача 19.5)
_stats = {"hits": 0, "misses": 0, "sets": 0, "invalidations": 0}
_stats_lock = threading.Lock()


def make_key(*parts: Any) -> str:
    """Генерация ключа кэша из частей"""
    raw = ":".join(str(p) for p in parts)
    return hashlib.sha256(raw.encode()).hexdigest()[:32]


def get(key: str) -> Optional[Any]:
    """Получение данных из кэша (Cache-aside: чтение)"""
    now = time.time()

    with _mem_lock:
        item = _mem_store.get(key)
        if item and item[1] > now:
            with _stats_lock:
                _stats["hits"] += 1
            return item[0]
        if item:
            del _mem_store[key]

    if REDIS_ENABLED:
        try:
            cached = _redis_client.get(key)
            if cached is not None:
                with _stats_lock:
                    _stats["hits"] += 1
                return json.loads(cached)
        except Exception:
            pass

    # Файловый кэш
    path = os.path.join(FILE_CACHE_DIR, key)
    try:
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if data.get("expires_at", 0) > now:
                with _stats_lock:
                    _stats["hits"] += 1
                return data["value"]
            os.remove(path)
    except Exception:
        pass

    with _stats_lock:
        _stats["misses"] += 1
    return None


def set(key: str, value: Any, ttl: int = 300) -> None:
    """Сохранение данных в кэш с временем жизни (сек)"""
    expires_at = time.time() + ttl

    with _mem_lock:
        _mem_store[key] = (value, expires_at)

    if REDIS_ENABLED:
        try:
            _redis_client.setex(key, ttl, json.dumps(value, default=str))
        except Exception:
            pass

    try:
        os.makedirs(FILE_CACHE_DIR, exist_ok=True)
        with open(os.path.join(FILE_CACHE_DIR, key), "w", encoding="utf-8") as f:
            json.dump({"value": value, "expires_at": expires_at}, f, default=str)
    except Exception:
        pass

    with _stats_lock:
        _stats["sets"] += 1


def delete(key: str) -> None:
    """Удаление записи из кэша (инвалидация)"""
    with _mem_lock:
        _mem_store.pop(key, None)

    if REDIS_ENABLED:
        try:
            _redis_client.delete(key)
        except Exception:
            pass

    try:
        path = os.path.join(FILE_CACHE_DIR, key)
        if os.path.exists(path):
            os.remove(path)
    except Exception:
        pass

    with _stats_lock:
        _stats["invalidations"] += 1


def clear(prefix: str = "") -> int:
    """Полная очистка кэша (или по префиксу в памяти)"""
    count = 0
    with _mem_lock:
        keys = [k for k in _mem_store if k.startswith(prefix)]
        for k in keys:
            del _mem_store[k]
            count += 1

    if REDIS_ENABLED and not prefix:
        try:
            count += _redis_client.flushdb() and 1 or 1
        except Exception:
            pass

    if not prefix:
        try:
            if os.path.isdir(FILE_CACHE_DIR):
                for name in os.listdir(FILE_CACHE_DIR):
                    os.remove(os.path.join(FILE_CACHE_DIR, name))
        except Exception:
            pass

    with _stats_lock:
        _stats["invalidations"] += count
    return count


def stats() -> Dict[str, Any]:
    """Статистика использования кэша (задача 19.5)"""
    with _stats_lock:
        total = _stats["hits"] + _stats["misses"]
        hit_rate = (_stats["hits"] / total * 100) if total else 0.0
        result = dict(_stats)
    result.update({
        "hit_rate_percent": round(hit_rate, 2),
        "memory_entries": len(_mem_store),
        "backend_redis": REDIS_ENABLED,
        "backend_memory": True,
        "backend_file": True,
    })
    return result


def get_or_set(key: str, producer, ttl: int = 300) -> Any:
    """Cache-aside: вернуть из кэша или вычислить и сохранить"""
    cached = get(key)
    if cached is not None:
        return cached
    value = producer()
    if value is not None:
        set(key, value, ttl)
    return value
