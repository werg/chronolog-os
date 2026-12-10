"""Chronolog from inside a shared machine's command: the log's SQL database, topic queries, and time.

Everything goes through the control files the host serves at /mnt/chronolog (set CHRONOLOG_MOUNT
to move it). Reads see the state as the command's fact sees it; writes to declared topics (`db`,
`db/<name>`) are staged and applied atomically with the command in the same fact.

    import chronolog

    chronolog.execute("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT, done INT DEFAULT 0)")
    chronolog.execute("INSERT INTO tasks (id, title) VALUES (?, ?)", "t1", "boot linux")
    for task in chronolog.sql("SELECT id, title FROM tasks WHERE done = ?", 0):
        print(task["id"], task["title"])
    n = chronolog.sql_value("SELECT COUNT(*) FROM tasks")

    with chronolog.transaction() as tx:          # one atomic batch
        tx.require("SELECT done = 0 FROM tasks WHERE id = ?", "t1", code="already_done")
        tx.execute("UPDATE tasks SET done = 1 WHERE id = ?", "t1")

From the shell, the `chronolog` command does the same: `chronolog sql "SELECT * FROM tasks"`.
This module imports only json/os/contextlib: Python's start-up is slow enough in an emulated guest.
"""

from __future__ import annotations

import contextlib
import json
import os

__all__ = [
    "ChronologError",
    "Transaction",
    "execute",
    "query",
    "schema",
    "sql",
    "sql_one",
    "sql_rows",
    "sql_value",
    "tables",
    "transaction",
    "utc",
]


class ChronologError(Exception):
    """A request the host refused: `code` is machine-readable (`sql:constraint_unique`), str() is the message."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def __str__(self) -> str:
        return f"{self.message} [{self.code}]"


def _base() -> str:
    return os.path.join(os.environ.get("CHRONOLOG_MOUNT", "/mnt"), "chronolog")


def _control(*parts: str) -> str:
    path = os.path.join(_base(), *parts)
    if not os.path.exists(path):
        raise ChronologError("chronolog:unavailable", f"{path} is missing: is the Chronolog 9P share mounted at {os.path.dirname(_base())}?")
    return path


def _rpc_raw(path: str, payload: bytes) -> dict:
    # One open file is one conversation: write the request, read the answer from where the write ended.
    fd = os.open(path, os.O_RDWR)
    try:
        view = memoryview(payload)
        while view:
            view = view[os.write(fd, view):]
        chunks = []
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            chunks.append(chunk)
    finally:
        os.close(fd)
    text = b"".join(chunks).decode()
    try:
        return json.loads(text)
    except ValueError:
        raise ChronologError("chronolog:bad_answer", f"unexpected answer from {path}: {text[:200]!r}") from None


def _rpc(parts: tuple[str, ...], request: dict) -> dict:
    answer = _rpc_raw(_control(*parts), json.dumps(request, default=_json_param).encode())
    if not answer.get("ok"):
        raise ChronologError(answer.get("code") or "chronolog:error", answer.get("error") or answer.get("reason") or "request failed")
    return answer


def _json_param(value):
    if isinstance(value, (bytes, bytearray, memoryview)):
        raise TypeError("blob parameters are not supported yet: pass hex text and use unhex(?) in SQL")
    if hasattr(value, "isoformat"):
        return value.isoformat()
    raise TypeError(f"cannot send {type(value).__name__} as a SQL parameter")


def _params(params: tuple) -> list:
    if len(params) == 1 and isinstance(params[0], (list, tuple)):
        return list(params[0])
    return list(params)


def _db(db: str | None) -> dict:
    return {} if db is None else {"db": db}


def sql_rows(statement: str, *params, db: str | None = None) -> tuple[list[str], list[list]]:
    """Run one read-only statement: `(columns, rows)` with each row a list."""
    answer = _rpc(("db", "query"), {"sql": statement, "params": _params(params), **_db(db)})
    return answer["columns"], answer["rows"]


def sql(statement: str, *params, db: str | None = None) -> list[dict]:
    """Run one read-only statement: a list of rows as dicts (column name -> value). Blobs arrive as hex."""
    columns, rows = sql_rows(statement, *params, db=db)
    return [dict(zip(columns, row)) for row in rows]


def sql_one(statement: str, *params, db: str | None = None) -> dict | None:
    """The first row as a dict, or None."""
    rows = sql(statement, *params, db=db)
    return rows[0] if rows else None


def sql_value(statement: str, *params, db: str | None = None):
    """The first column of the first row, or None: `sql_value("SELECT COUNT(*) FROM t")`."""
    _columns, rows = sql_rows(statement, *params, db=db)
    return rows[0][0] if rows and rows[0] else None


def execute(statement: str, *params, db: str | None = None) -> dict:
    """Stage one write (or a `;`-separated script without params) for this command's fact."""
    with transaction(db=db) as tx:
        tx.execute(statement, *params)
    return tx.result


class Transaction:
    """Statements and guards collected in Python, then staged for this command's fact."""

    def __init__(self, db: str | None = None):
        self.db = db
        self.statements: list[dict] = []
        self.preconditions: list[dict] = []
        self.postconditions: list[dict] = []
        self.result: dict | None = None

    def execute(self, statement: str, *params) -> "Transaction":
        self.statements.append({"sql": statement, "params": _params(params)})
        return self

    def require(self, statement: str, *params, code: str | None = None) -> "Transaction":
        """Checked before the statements run: the first column of the first row must be truthy."""
        self.preconditions.append(_guard(statement, params, code))
        return self

    def ensure(self, statement: str, *params, code: str | None = None) -> "Transaction":
        """Checked after the statements ran, inside the transaction: e.g. no negative balances."""
        self.postconditions.append(_guard(statement, params, code))
        return self

    def commit(self) -> dict:
        if self.result is not None:
            return self.result
        if not self.statements and not self.preconditions:
            raise ChronologError("sql:invalid", "the transaction has no statements")
        request = {"statements": self.statements, **_db(self.db)}
        if self.preconditions:
            request["preconditions"] = self.preconditions
        if self.postconditions:
            request["postconditions"] = self.postconditions
        answer = _rpc(("db", "exec"), request)
        self.result = {"opId": answer.get("opId"), "staged": answer.get("staged", True)}
        return self.result


def _guard(statement: str, params: tuple, code: str | None) -> dict:
    guard = {"sql": statement, "params": _params(params)}
    if code:
        guard["code"] = code
    return guard


@contextlib.contextmanager
def transaction(db: str | None = None):
    """`with chronolog.transaction() as tx:` stages on success; an exception inside sends nothing."""
    tx = Transaction(db=db)
    yield tx
    tx.commit()


def tables(db: str | None = None) -> list[str]:
    return [r["name"] for r in sql("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name", db=db)]


def schema(table: str | None = None, db: str | None = None) -> list[str]:
    where = "AND (name = ? OR tbl_name = ?)" if table else ""
    params = [table, table] if table else []
    return [r["sql"] for r in sql(f"SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' {where} ORDER BY type DESC, name", params, db=db)]


def query(topic: str, request=None):
    """Ask any topic of this machine's log (`query("vfs", {"query": "stat", "arguments": {"path": "/x"}})`)."""
    return _rpc(("log", "query"), {"topic": topic, "query": request})["value"]


def utc() -> tuple[int, str]:
    """The command's time (its fact's): `(epoch_seconds, iso8601)`."""
    with open(_control("utc")) as f:
        epoch, iso = f.read().split()
    return int(epoch), iso
