#!/usr/bin/python3
"""Chronolog-OS Guest Command Executor (`chronolog-execd`).

Listens on `AF_VSOCK` (CID_ANY, port 2000) for `ping` and `exec` requests from the machine-host
derivation. Linux runs only inside derivations: there are no PTYs, desktops, SSH agents or tunnels.

Each `exec` may name a Chronolog account (`account: { user, uid, principal }`). `execd` maintains
that single Chronolog user in `/etc/passwd` (in-process, zero shell forks), bind-mounts `/mnt/home`
onto `/home` and starts `chronolog nscd` once per boot so lookups of other users go through the
share and are recorded in the command's read set.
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
PRINCIPAL_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
SHARED_GROUP = "chronolog"
SHARED_GID = 1000
USER_MAX_PROCS = 128

_state_lock = threading.Lock()
_active_account = None  # (user, uid, principal) currently written in /etc/passwd
_group_ready = False
_home_mounted = False
_nscd_started = False


def _ensure_group():
    global _group_ready
    if _group_ready:
        return
    try:
        with open("/etc/group", "r") as f:
            content = f.read()
    except OSError:
        content = ""
    if not any(line.startswith(f"{SHARED_GROUP}:") for line in content.splitlines()):
        with open("/etc/group", "a") as f:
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


def ensure_run_account(acct):
    """Install `acct` ({ user, uid, principal }) as the sole Chronolog user in /etc/passwd."""
    global _active_account
    user = acct.get("user")
    uid = acct.get("uid")
    principal = acct.get("principal")
    if not isinstance(user, str) or not USER_RE.match(user) or user == "root":
        raise ValueError(f"BAD_USER:{user!r}")
    if not isinstance(uid, int) or uid < 1000:
        raise ValueError(f"BAD_UID:{uid!r}")
    if not isinstance(principal, str) or not PRINCIPAL_RE.match(principal):
        raise ValueError(f"BAD_PRINCIPAL:{principal!r}")
    key = (user, uid, principal)
    with _state_lock:
        _ensure_group()
        if _active_account != key:
            kept = []
            with open("/etc/passwd", "r") as f:
                for line in f:
                    parts = line.rstrip("\n").split(":")
                    if len(parts) >= 5 and ("chronolog=" in parts[4] or parts[0] == user or parts[2] == str(uid)):
                        continue
                    kept.append(line)
            kept.append(f"{user}:x:{uid}:{SHARED_GID}:,chronolog={principal}:/home/{user}:/bin/bash\n")
            with open("/etc/passwd.new", "w") as f:
                f.writelines(kept)
            os.replace("/etc/passwd.new", "/etc/passwd")
            if os.path.exists("/etc/shadow"):
                valid_names = {l.split(":", 1)[0] for l in kept}
                shadow_lines = []
                seen = False
                with open("/etc/shadow", "r") as f:
                    for line in f:
                        name = line.split(":", 1)[0]
                        if name in valid_names:
                            shadow_lines.append(line)
                            if name == user:
                                seen = True
                if not seen:
                    shadow_lines.append(f"{user}:!:0:0:99999:7:::\n")
                with open("/etc/shadow.new", "w") as f:
                    f.writelines(shadow_lines)
                os.replace("/etc/shadow.new", "/etc/shadow")
            _active_account = key
        _ensure_home_and_nscd(user, uid)
    return pwd.getpwnam(user)


def user_launch(req, default_cwd="/mnt"):
    acct = req.get("account")
    account = ensure_run_account(acct) if isinstance(acct, dict) else None
    env = os.environ.copy()
    if account is None:
        cwd = req.get("cwd") or default_cwd
        if not os.path.isdir(cwd):
            cwd = "/"
        env.update(req.get("env") or {})
        return {"cwd": cwd, "env": env}, None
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
