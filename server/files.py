#!/usr/bin/env python3
"""
Файловый модуль (задачи 4.1, 4.4, 17).

Загрузка/скачивание/удаление файлов, контроль типов и размеров,
контрольная сумма SHA-256, базовая «вирусная» проверка (эвристика),
ограничение каталога загрузки (path traversal protection).
"""

import hashlib
import mimetypes
import os
import re
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Query, status
from fastapi.responses import FileResponse

from server.auth import require_user
from server.db import get_db_connection
from server.logging_mod import log_action, logger
from server import cache

import config

router = APIRouter(prefix="/files", tags=["files"])

FILES_DIR = os.path.join(config.DATA_DIR, "files")
os.makedirs(FILES_DIR, exist_ok=True)

MAX_FILE_SIZE = int(os.getenv("KRUG_MAX_FILE_SIZE", str(20 * 1024 * 1024)))  # 20 МБ
CHUNK_SIZE = 64 * 1024

# Разрешенные расширения (задача 17.3: ограничение опасных типов)
ALLOWED_EXTENSIONS = {
    ".txt", ".md", ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx",
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp",
    ".mp3", ".wav", ".ogg", ".m4a", ".mp4", ".webm",
    ".zip", ".gz", ".tar", ".rar", ".7z",
}

_SAFE_NAME = re.compile(r"^[A-Za-z0-9_. -]{1,128}$")


def _safe_filename(filename: str) -> str:
    """Очистка имени файла от опасных символов (защита от path traversal)"""
    base = os.path.basename(filename or "file")
    if not _SAFE_NAME.match(base):
        base = "".join(c for c in base if c.isalnum() or c in "._- ") or "file"
    return base


def scan_file(data: bytes) -> str:
    """
    Базовая эвристическая проверка содержимого (задача 17.3).
    В production сюда подключается антивирусный сканер (ClamAV и т.п.).
    Возвращает 'clean' или 'infected'.
    """
    dangerous_signatures = [b"EICAR-STANDARD-ANTIVIRUS-TEST-FILE"]
    for sig in dangerous_signatures:
        if sig in data[:4096]:
            return "infected"
    return "clean"


def store_file(user_id: int, upload: UploadFile,
               chat_id: Optional[int] = None) -> dict:
    """Сохранить загруженный файл на диск и зарегистрировать в БД"""
    original_name = _safe_filename(upload.filename)
    ext = os.path.splitext(original_name)[1].lower()
    if ext and ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400,
                            detail=f"Тип файла {ext} не разрешен")

    stored_name = f"{uuid.uuid4().hex}{ext}"
    path = os.path.join(FILES_DIR, stored_name)

    digest = hashlib.sha256()
    size = 0
    with open(path, "wb") as out:
        while True:
            chunk = upload.file.read(CHUNK_SIZE)
            if not chunk:
                break
            size += len(chunk)
            if size > MAX_FILE_SIZE:
                out.close()
                os.remove(path)
                raise HTTPException(status_code=413,
                                    detail="Файл превышает максимально допустимый размер")
            digest.update(chunk)
            out.write(chunk)

    with open(path, "rb") as f:
        scan_result = scan_file(f.read(4096))
    if scan_result == "infected":
        os.remove(path)
        log_action(user_id, "infected_file_blocked", original_name)
        raise HTTPException(status_code=400, detail="Файл заблокирован проверкой")

    mime = upload.content_type or mimetypes.guess_type(original_name)[0] or "application/octet-stream"
    checksum = digest.hexdigest()

    with get_db_connection() as conn:
        cur = conn.execute(
            "INSERT INTO files (uploader_id, chat_id, filename, stored_name, mime_type, "
            "size, checksum, scan_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (user_id, chat_id, original_name, stored_name, mime, size, checksum, "clean"),
        )
        conn.commit()
        file_id = cur.lastrowid

    return {"id": file_id, "filename": original_name, "mime_type": mime,
            "size": size, "checksum": checksum, "chat_id": chat_id}


@router.post("/upload")
async def upload_file(chat_id: Optional[int] = Query(None),
                      upload: UploadFile = File(...),
                      user_id: int = Depends(require_user)):
    """POST /files/upload — загрузка файла (можно привязать к чату)"""
    if chat_id is not None:
        from server.chat import check_chat_member
        check_chat_member(chat_id, user_id)
    info = store_file(user_id, upload, chat_id)
    log_action(user_id, "file_uploaded", f"file_id={info['id']} name={info['filename']}")
    return info


@router.post("/upload/multiple")
async def upload_multiple(chat_id: Optional[int] = Query(None),
                          uploads: list = File(...),
                          user_id: int = Depends(require_user)):
    """Массовая загрузка файлов (задача 17.5)"""
    if chat_id is not None:
        from server.chat import check_chat_member
        check_chat_member(chat_id, user_id)
    results = []
    for upload in uploads:
        if isinstance(upload, UploadFile):
            results.append(store_file(user_id, upload, chat_id))
    return {"files": results}


@router.get("/")
async def list_my_files(limit: int = Query(50, ge=1, le=200),
                        chat_id: Optional[int] = None,
                        user_id: int = Depends(require_user)):
    """Список загруженных файлов пользователя (или файлов чата)"""
    clauses = ["uploader_id = ?"]
    params: list = [user_id]
    if chat_id is not None:
        clauses = ["chat_id = ?"]
        params = [chat_id]
        from server.chat import check_chat_member
        check_chat_member(chat_id, user_id)
    params.append(limit)
    with get_db_connection() as conn:
        rows = conn.execute(
            f"SELECT id, filename, mime_type, size, created_at FROM files "
            f"WHERE {' AND '.join(clauses)} ORDER BY id DESC LIMIT ?",
            tuple(params),
        ).fetchall()
        return [dict(r) for r in rows]


@router.get("/{file_id}")
async def download_file(file_id: int, preview: int = Query(0, ge=0, le=1),
                        user_id: int = Depends(require_user)):
    """GET /files/{id} — скачивание/предпросмотр файла"""
    with get_db_connection() as conn:
        row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Файл не найден")

    # Контроль доступа: свой файл, файл из своего чата или админ
    if row["uploader_id"] != user_id:
        allowed = False
        if row["chat_id"] is not None:
            from server.chat import is_user_in_chat
            allowed = is_user_in_chat(row["chat_id"], user_id)
        if not allowed:
            with get_db_connection() as conn:
                admin = conn.execute("SELECT role FROM users WHERE id = ?",
                                     (user_id,)).fetchone()
            if admin is None or admin["role"] != "admin":
                raise HTTPException(status_code=403, detail="Доступ запрещен")

    path = os.path.join(FILES_DIR, row["stored_name"])
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Файл отсутствует на диске")

    disposition = "inline" if preview else "attachment"
    return FileResponse(path, media_type=row["mime_type"],
                        filename=row["filename"],
                        content_disposition_type=disposition)


@router.delete("/{file_id}")
async def delete_file(file_id: int, user_id: int = Depends(require_user)):
    """DELETE /files/{id} — удаление файла (владелец или админ)"""
    with get_db_connection() as conn:
        row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Файл не найден")
        if row["uploader_id"] != user_id:
            admin = conn.execute("SELECT role FROM users WHERE id = ?",
                                 (user_id,)).fetchone()
            if admin is None or admin["role"] != "admin":
                raise HTTPException(status_code=403, detail="Доступ запрещен")
        conn.execute("DELETE FROM files WHERE id = ?", (file_id,))
        conn.commit()

    try:
        path = os.path.join(FILES_DIR, row["stored_name"])
        if os.path.exists(path):
            os.remove(path)
    except OSError as exc:
        logger.warning("Не удалось удалить файл с диска: %s", exc)

    log_action(user_id, "file_deleted", f"file_id={file_id}")
    return {"message": "Файл удален"}
