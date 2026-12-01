#!/usr/bin/env python3
"""
Модуль логирования (задачи 10.1, 18).

- Системные логи с ротацией (RotatingFileHandler)
- Аудит действий пользователей в БД
- Сбор метрик производительности API
"""

import logging
import os
import threading
import time
from collections import defaultdict, deque
from logging.handlers import RotatingFileHandler
from typing import Any, Dict, List, Optional

import config

LOG_DIR = os.path.join(config.DATA_DIR, "logs")
os.makedirs(LOG_DIR, exist_ok=True)

_configured = False


def setup_logging(level: int = logging.INFO) -> logging.Logger:
    """Настройка логирования с выводом в файл (с ротацией) и консоль"""
    global _configured
    logger = logging.getLogger("krug")
    if _configured:
        return logger

    logger.setLevel(level)
    formatter = logging.Formatter(
        "%(asctime)s | %(levelname)-8s | %(name)s | %(message)s"
    )

    # Файловый лог с ротацией: 5 МБ x 5 файлов (задача 18.5)
    file_handler = RotatingFileHandler(
        os.path.join(LOG_DIR, "krug.log"),
        maxBytes=5 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)

    # Отдельный файл для ошибок
    error_handler = RotatingFileHandler(
        os.path.join(LOG_DIR, "errors.log"),
        maxBytes=5 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    error_handler.setLevel(logging.ERROR)
    error_handler.setFormatter(formatter)
    logger.addHandler(error_handler)

    console = logging.StreamHandler()
    console.setFormatter(formatter)
    logger.addHandler(console)

    _configured = True
    return logger


logger = setup_logging()


# ---------------- Метрики (задача 10.2) ----------------

class MetricsCollector:
    """Сбор метрик API: время отклика, счетчики запросов, ошибки"""

    def __init__(self, window: int = 1000):
        self._lock = threading.Lock()
        self._counters: Dict[str, int] = defaultdict(int)
        self._response_times: Dict[str, deque] = defaultdict(lambda: deque(maxlen=window))
        self._started_at = time.time()

    def record_request(self, method: str, path: str, status_code: int, duration_ms: float) -> None:
        """Записать метрику HTTP-запроса"""
        with self._lock:
            key = f"{method} {path}"
            self._counters["requests_total"] += 1
            self._counters[f"status_{status_code}"] += 1
            if status_code >= 500:
                self._counters["errors_5xx"] += 1
            elif status_code >= 400:
                self._counters["errors_4xx"] += 1
            self._response_times[key].append(duration_ms)

    def snapshot(self) -> Dict[str, Any]:
        """Текущий снимок метрик для мониторинга"""
        with self._lock:
            latencies: Dict[str, Dict[str, float]] = {}
            for key, values in self._response_times.items():
                if not values:
                    continue
                sorted_vals = sorted(values)
                n = len(sorted_vals)
                latencies[key] = {
                    "count": n,
                    "avg_ms": round(sum(sorted_vals) / n, 2),
                    "p50_ms": round(sorted_vals[n // 2], 2),
                    "p95_ms": round(sorted_vals[int(n * 0.95)], 2),
                    "max_ms": round(sorted_vals[-1], 2),
                }
            return {
                "uptime_seconds": round(time.time() - self._started_at, 1),
                "counters": dict(self._counters),
                "latency": latencies,
            }


metrics = MetricsCollector()


def log_action(user_id: Optional[int], action: str, details: str = "",
               ip_address: str = "") -> None:
    """Логирование действия пользователя: в файл и в таблицу аудита (задача 18.2)"""
    logger.info("AUDIT user=%s action=%s details=%s ip=%s",
                user_id, action, details, ip_address)
    try:
        from server.db import get_db_connection
        with get_db_connection() as conn:
            conn.execute(
                "INSERT INTO audit_log (user_id, action, details, ip_address) VALUES (?, ?, ?, ?)",
                (user_id, action, details, ip_address),
            )
            conn.commit()
    except Exception as exc:  # аудит не должен ломать основной поток
        logger.warning("Не удалось записать аудит: %s", exc)


def log_security_event(event: str, details: str = "", user_id: Optional[int] = None) -> None:
    """Логирование событий безопасности (задача 18.3)"""
    logger.warning("SECURITY event=%s user=%s details=%s", event, user_id, details)
    log_action(user_id, f"security:{event}", details)


def recent_audit(limit: int = 100) -> List[Dict[str, Any]]:
    """Получить последние записи аудита (для админ-панели, задача 14.1)"""
    from server.db import get_db_connection
    with get_db_connection() as conn:
        rows = conn.execute(
            "SELECT id, user_id, action, details, ip_address, created_at "
            "FROM audit_log ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
        return [dict(r) for r in rows]


# Глобальный коллектор метрик (задача 10.2)
metrics_collector = MetricsCollector()
