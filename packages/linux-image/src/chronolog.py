"""Chronolog from inside Linux: the log's SQL database, topic queries, signing and effects.

Everything goes through the control files the host serves at /mnt/chronolog (set CHRONOLOG_MOUNT
to move it). The SQL database is the log's `db` topic: SQLite whose every committed transaction is
a signed Chronolog operation, so it is replicated, versioned and rewindable with the machine.

    import chronolog

    chronolog.execute("CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, title TEXT, done INT DEFAULT 0)")
    chronolog.execute("INSERT INTO tasks (id, title) VALUES (?, ?)", "t1", "boot linux")
    for task in chronolog.sql("SELECT id, title FROM tasks WHERE done = ?", 0):
        print(task["id"], task["title"])
    n = chronolog.sql_value("SELECT COUNT(*) FROM tasks")

    with chronolog.transaction() as tx:          # one atomic operation, or nothing
        tx.require("SELECT done = 0 FROM tasks WHERE id = ?", "t1", code="already_done")
        tx.execute("UPDATE tasks SET done = 1 WHERE id = ?", "t1")
        tx.execute("INSERT INTO log (msg) VALUES (?)", "t1 done")

Reads see the state at the moment they run, including this machine's own file writes. A write that
would fail (a constraint, a missing table, a failed `require`) is dry-run first and raises
`ChronologError` without leaving anything in the log.

From the shell, the `chronolog` command does the same:  chronolog sql "SELECT * FROM tasks".
This module imports only json/os/contextlib: Python's start-up is slow enough in an emulated guest.
"""

from __future__ import annotations

import contextlib
import json
import os

__all__ = [
    "ChronologError",
    "Transaction",
    "effect",
    "execute",
    "intent",
    "query",
    "schema",
    "sign",
    "sql",
    "sql_one",
    "sql_rows",
    "sql_value",
    "tables",
    "transaction",
    "utc",
    "who",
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
    # One open file is one conversation: write the request, read the answer from the start.
    fd = os.open(path, os.O_RDWR)
    try:
        view = memoryview(payload)
        while view:
            view = view[os.write(fd, view):]
        os.lseek(fd, 0, os.SEEK_SET)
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
    # sql("... WHERE a = ? AND b = ?", 1, 2) and sql("...", [1, 2]) both work.
    if len(params) == 1 and isinstance(params[0], (list, tuple)):
        return list(params[0])
    return list(params)


def _db(db: str | None) -> dict:
    return {} if db is None else {"db": db}


# --- SQL ------------------------------------------------------------------------------------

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


def execute(statement: str, *params, db: str | None = None, dry_run: bool = False) -> dict:
    """Run one write (or a `;`-separated script without params) as its own atomic operation.

    Returns `{"opId": ..., "dbRoot": ...}`. With `dry_run`, checks it without writing (`opId` is None).
    """
    with transaction(db=db, dry_run=dry_run) as tx:
        tx.execute(statement, *params)
    return tx.result


class Transaction:
    """Statements and guards collected in Python, then committed as ONE signed operation."""

    def __init__(self, db: str | None = None, dry_run: bool = False):
        self.db = db
        self.dry_run = dry_run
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
        request = {"statements": self.statements, "dryRun": self.dry_run, **_db(self.db)}
        if self.preconditions:
            request["preconditions"] = self.preconditions
        if self.postconditions:
            request["postconditions"] = self.postconditions
        answer = _rpc(("db", "exec"), request)
        self.result = {"opId": answer.get("opId"), "dbRoot": answer.get("dbRoot")}
        return self.result


def _guard(statement: str, params: tuple, code: str | None) -> dict:
    guard = {"sql": statement, "params": _params(params)}
    if code:
        guard["code"] = code
    return guard


@contextlib.contextmanager
def transaction(db: str | None = None, dry_run: bool = False):
    """`with chronolog.transaction() as tx:` commits on success; an exception inside sends nothing."""
    tx = Transaction(db=db, dry_run=dry_run)
    yield tx
    tx.commit()


def tables(db: str | None = None) -> list[str]:
    return [r["name"] for r in sql("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name", db=db)]


def schema(table: str | None = None, db: str | None = None) -> list[str]:
    where = "AND (name = ? OR tbl_name = ?)" if table else ""
    params = [table, table] if table else []
    return [r["sql"] for r in sql(f"SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' {where} ORDER BY type DESC, name", params, db=db)]


# --- The rest of the control plane ----------------------------------------------------------

def query(topic: str, request=None):
    """Ask any topic of this machine's log (`query("vfs", {"query": "stat", "arguments": {"path": "/x"}})`)."""
    return _rpc(("log", "query"), {"topic": topic, "query": request})["value"]


def intent() -> dict:
    with open(_control("intent")) as f:
        return json.loads(f.read())


def utc() -> tuple[int, str]:
    """The host's wall clock: `(epoch_seconds, iso8601)`."""
    with open(_control("utc")) as f:
        epoch, iso = f.read().split()
    return int(epoch), iso


def sign(message: str, purpose: str = "guest-cli") -> dict:
    """Have the host sign `message` (its key never enters the VM); domain-separated by `purpose`."""
    return _rpc(("secrets", "sign"), {"message": message, "purpose": purpose})


def effect(destination: str, payload=None) -> dict:
    return _rpc(("effects", "submit"), {"destination": destination, "payload": payload})


def who() -> list[dict]:
    """Interactive sessions on this machine (from chronolog-execd)."""
    rows = []
    directory = "/run/chronolog/sessions"
    with contextlib.suppress(OSError):
        for name in sorted(os.listdir(directory)):
            with contextlib.suppress(OSError, ValueError):
                with open(os.path.join(directory, name)) as f:
                    rows.append(json.load(f))
    return rows
