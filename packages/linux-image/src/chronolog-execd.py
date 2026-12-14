#!/usr/bin/python3
"""Chronolog-OS Guest Command Executor (`chronolog-execd`).

Listens on `AF_VSOCK` (CID_ANY, port 2000) for `ping` and `exec` requests from the machine-host
derivation. Linux runs only inside derivations: there are no PTYs, desktops, SSH agents or tunnels.

Each `exec` names the Linux user it runs as (`account: { user, uid }`); one without an account is
refused (`EXEC_NO_ACCOUNT`), so no command runs as root. `execd` maintains that single user in
`/etc/passwd` (in-process, zero shell forks), bind-mounts `/mnt/home` onto `/home` and starts
`chronolog nscd` once per boot so lookups of other users go through the share and are recorded in
the command's read set. A passwd line carries no Chronolog principal (an empty GECOS field): every
user can read it.
"""
import base64
import json
import os
import pwd
import re
import resource
import socket
import subprocess
import threading

VMADDR_CID_ANY = 0xFFFFFFFF
VSOCK_CONTROL_PORT = 2000
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
# Chronolog users have uids in [FIRST_UID, LAST_UID]; the image's own users are below, nobody above.
FIRST_UID = 1000
LAST_UID = 65533
ETC = "/etc"
SHARED_GROUP = "chronolog"
SHARED_GID = 1000
USER_MAX_PROCS = 128

_state_lock = threading.Lock()
_active_account = None  # (user, uid) currently written in /etc/passwd
_group_ready = False
_home_mounted = False
_nscd_started = False


def _ensure_group():
    global _group_ready
    if _group_ready:
        return
    try:
        with open(f"{ETC}/group", "r") as f:
            content = f.read()
    except OSError:
        content = ""
    if not any(line.startswith(f"{SHARED_GROUP}:") for line in content.splitlines()):
        with open(f"{ETC}/group", "a") as f:
            f.write(f"{SHARED_GROUP}:x:{SHARED_GID}:\n")
    _group_ready = True


def _has_9p_mnt():
    try:
        with open("/proc/mounts", "r") as f:
            return " /mnt 9p " in f.read()
    except OSError:
        return False


def _ensure_home_and_nscd(user, uid):
    global _home_mounted, _nscd_started
    if _has_9p_mnt():
        home = f"/mnt/home/{user}"
        if not os.path.isdir(home):
            os.makedirs(home, exist_ok=True)
        if not _home_mounted:
            with open("/proc/mounts", "r") as f:
                mounted = " /home " in f.read()
            if not mounted:
                os.makedirs("/home", exist_ok=True)
                subprocess.run(["mount", "--bind", "/mnt/home", "/home"], check=True)
            _home_mounted = True
        if not _nscd_started and os.path.exists("/usr/local/bin/chronolog"):
            subprocess.run(["/usr/local/bin/chronolog", "nscd"], check=False)
            _nscd_started = True
    else:
        home = f"/home/{user}"
        if not os.path.isdir(home):
            os.makedirs(home, exist_ok=True)
            os.chown(home, uid, SHARED_GID)


def _chronolog_line(parts, user, uid):
    """A passwd line execd manages: a Chronolog uid (from any earlier run), or the user's name or uid."""
    if parts[0] == user or parts[2] == str(uid):
        return True
    return parts[2].isdigit() and FIRST_UID <= int(parts[2]) <= LAST_UID


def ensure_run_account(acct):
    """Install `acct` ({ user, uid }) as the sole Chronolog user in /etc/passwd."""
    global _active_account
    user = acct.get("user")
    uid = acct.get("uid")
    if not isinstance(user, str) or not USER_RE.match(user) or user == "root":
        raise ValueError(f"BAD_USER:{user!r}")
    if not isinstance(uid, int) or isinstance(uid, bool) or not FIRST_UID <= uid <= LAST_UID:
        raise ValueError(f"BAD_UID:{uid!r}")
    key = (user, uid)
    with _state_lock:
        _ensure_group()
        if _active_account != key:
            kept = []
            with open(f"{ETC}/passwd", "r") as f:
                for line in f:
                    parts = line.rstrip("\n").split(":")
                    if len(parts) >= 3 and _chronolog_line(parts, user, uid):
                        continue
                    kept.append(line)
            kept.append(f"{user}:x:{uid}:{SHARED_GID}::/home/{user}:/bin/bash\n")
            with open(f"{ETC}/passwd.new", "w") as f:
                f.writelines(kept)
            os.replace(f"{ETC}/passwd.new", f"{ETC}/passwd")
            if os.path.exists(f"{ETC}/shadow"):
                valid_names = {l.split(":", 1)[0] for l in kept}
                shadow_lines = []
                seen = False
                with open(f"{ETC}/shadow", "r") as f:
                    for line in f:
                        name = line.split(":", 1)[0]
                        if name in valid_names:
                            shadow_lines.append(line)
                            if name == user:
                                seen = True
                if not seen:
                    shadow_lines.append(f"{user}:!:0:0:99999:7:::\n")
                with open(f"{ETC}/shadow.new", "w") as f:
                    f.writelines(shadow_lines)
                os.replace(f"{ETC}/shadow.new", f"{ETC}/shadow")
            _active_account = key
        _ensure_home_and_nscd(user, uid)
    return pwd.getpwnam(user)


def user_launch(req):
    acct = req.get("account")
    if not isinstance(acct, dict):
        # Every command runs as a Chronolog user; there is no root path.
        raise ValueError("EXEC_NO_ACCOUNT")
    account = ensure_run_account(acct)
    env = os.environ.copy()
    env.update({
        "HOME": account.pw_dir,
        "USER": account.pw_name,
        "LOGNAME": account.pw_name,
        "SHELL": account.pw_shell,
    })
    env.update(req.get("env") or {})
    wanted = req.get("cwd") or account.pw_dir
    return {"env": env}, (lambda: _enter(account, wanted))


def _enter(account, wanted):
    os.setgroups([account.pw_gid])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    resource.setrlimit(resource.RLIMIT_NPROC, (USER_MAX_PROCS, USER_MAX_PROCS))
    for d in (wanted, account.pw_dir, "/"):
        if not d:
            continue
        try:
            os.chdir(d)
            return
        except OSError:
            continue


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def recv_line(sock):
    buf = bytearray()
    while True:
        peek = sock.recv(65536, socket.MSG_PEEK)
        if not peek:
            return None
        nl = peek.find(b"\n")
        chunk = recv_exact(sock, len(peek) if nl < 0 else nl + 1)
        if chunk is None:
            return None
        if nl >= 0:
            buf.extend(chunk[:-1])
            return bytes(buf)
        buf.extend(chunk)


def handle_client(conn):
    try:
        line = recv_line(conn)
        if not line:
            return
        req = json.loads(line.decode("utf-8"))
        op = req.get("op")
        if op == "ping":
            conn.sendall((json.dumps({"ok": True, "pong": True, "pid": os.getpid()}) + "\n").encode())
            return
        if op == "exec":
            launch, enter = user_launch(req)
            if enter:
                launch["preexec_fn"] = enter
            argv = req.get("argv") or ["/bin/bash", "-c", str(req.get("cmd") or "")]
            stdin_bytes = base64.b64decode(req["stdinB64"]) if req.get("stdinB64") else None
            timeout = (req.get("timeoutMs") / 1000.0) if req.get("timeoutMs") else None
            res = subprocess.run(argv, input=stdin_bytes, capture_output=True, timeout=timeout, **launch)
            resp = {
                "ok": True,
                "exitCode": res.returncode,
                "stdoutB64": base64.b64encode(res.stdout).decode("ascii"),
                "stderrB64": base64.b64encode(res.stderr).decode("ascii"),
            }
            conn.sendall((json.dumps(resp) + "\n").encode())
            return
        conn.sendall((json.dumps({"ok": False, "error": f"UNKNOWN_OP:{op}"}) + "\n").encode())
    except Exception as e:
        try:
            conn.sendall((json.dumps({"ok": False, "error": str(e)}) + "\n").encode())
        except Exception:
            pass
    finally:
        try:
            conn.close()
        except Exception:
            pass


def main():
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((VMADDR_CID_ANY, VSOCK_CONTROL_PORT))
    srv.listen(32)
    while True:
        conn, _addr = srv.accept()
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
