"""Evaluate one JSON query on the frozen in-memory fixture, with SQLite read-only authorization."""
import json
from pathlib import Path
import sqlite3
import sys


def accepts(task, answer):
    if not isinstance(answer, dict) or set(answer) != {"sql"} or not isinstance(answer["sql"], str):
        return False
    table = task["schema"].split()[2].split("(")[0]
    with sqlite3.connect(":memory:") as db:
        db.execute(task["schema"])
        slots = ",".join("?" for _ in task["rows"][0])
        db.executemany(f"INSERT INTO {table} VALUES ({slots})", task["rows"])
        db.commit()
        def authorize(action, first, second, database, source):
            allowed = (action == sqlite3.SQLITE_SELECT or
                       (action == sqlite3.SQLITE_READ and first == table) or
                       (action == sqlite3.SQLITE_FUNCTION and second in {"coalesce", "ifnull"}))
            return sqlite3.SQLITE_OK if allowed else sqlite3.SQLITE_DENY
        db.set_authorizer(authorize)
        db.set_progress_handler(lambda: 1, 20000)
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 100000)
        try:
            return db.execute(answer["sql"]).fetchmany(len(task["rows"]) + 1) == list(map(tuple, task["expected"]))
        except sqlite3.Error:
            return False


if __name__ == "__main__":
    tasks = json.loads(Path(__file__).with_name("tasks.json").read_text())
    task = next(t for t in tasks if t["id"] == sys.argv[1])
    try:
        sys.exit(0 if accepts(task, json.load(sys.stdin)) else 1)
    except ValueError:
        sys.exit(1)
