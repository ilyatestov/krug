#!/usr/bin/env python3
"""
Инициализация базы данных
"""

import os
import sqlite3
from server.chat import init_db

def main():
    """Основная функция"""
    print("Инициализация базы данных...")
    
    # Создание директории для данных
    data_dir = "./data"
    if not os.path.exists(data_dir):
        os.makedirs(data_dir)
        print(f"Создана директория: {data_dir}")
    
    # Инициализация базы данных
    init_db()
    print("База данных инициализирована успешно!")
    
    # Проверка структуры базы данных
    conn = sqlite3.connect("./data/krug.db")
    cursor = conn.cursor()
    
    # Показать таблицы
    cursor.execute("SELECT name FROM sqlite_master WHERE type='table';")
    tables = cursor.fetchall()
    print("Созданные таблицы:")
    for table in tables:
        print(f"  - {table[0]}")
    
    conn.close()
    
    print("Инициализация завершена!")

if __name__ == "__main__":
    main()