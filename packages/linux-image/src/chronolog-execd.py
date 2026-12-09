#!/usr/bin/python3
"""Chronolog-OS Guest Control Daemon (`chronolog-execd`).

Listens on:
- `AF_VSOCK` (CID_ANY, port 2000): structured `exec`, interactive `pty` (with `TIOCSWINSZ` `SIGWINCH`),
  `tcp-connect` port forwarding (`127.0.0.1:<port>`), and `stdio-bridge` (MCP / LSP servers).
- `/run/chronolog-ssh-agent.sock`: forwards local `SSH_AUTH_SOCK` clients over `AF_VSOCK` to
  Host CID 2 port 2022 (policy-filtered host-side signing; private keys never enter VM RAM).

Every `exec`, `pty` and `stdio-bridge` request may name a guest `user`. Absent or `root` runs as
root, as before. Any other valid name runs as that Linux account, which execd creates on first
use (uid >= 1001, shared group `chronolog`, home `/home/<user>`). The host decides who may be which
user; execd only refuses malformed names. Interactive sessions are listed in
`/run/chronolog/sessions` for `chronolog who`.
"""
import base64
import fcntl
import grp
import json
import os
import pty
import pwd
import re
import resource
import select
import signal
import socket
import struct
import subprocess
import sys
import termios
import threading
import time

VMADDR_CID_HOST = 2
VMADDR_CID_ANY = 0xFFFFFFFF
VSOCK_CONTROL_PORT = 2000
VSOCK_SSH_AGENT_PORT = 2022
SSH_AGENT_SOCK = "/run/chronolog-ssh-agent.sock"
X_DISPLAY_SOCKET = "/tmp/.X11-unix/X0"
SESSIONS_DIR = "/run/chronolog/sessions"
USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
SHARED_GROUP = "chronolog"
SHARED_GID = 1000
FIRST_UID = 1001
_accounts_lock = threading.Lock()


def _append_line(path, line):
    with open(path, "a") as f:
        f.write(line + "\n")


def ensure_account(name):
    """Return the passwd entry for guest user `name` (None for root), creating the account on first use."""
    if name in (None, "", "root"):
        return None
    if not isinstance(name, str) or not USER_RE.match(name):
        raise ValueError(f"BAD_USER:{name!r}")
    with _accounts_lock:
        try:
            return pwd.getpwnam(name)
        except KeyError:
            pass
        try:
            gid = grp.getgrnam(SHARED_GROUP).gr_gid
        except KeyError:
            gid = SHARED_GID
            _append_line("/etc/group", f"{SHARED_GROUP}:x:{gid}:")
        taken = {p.pw_uid for p in pwd.getpwall()}
        uid = FIRST_UID
        while uid in taken:
            uid += 1
        home = f"/home/{name}"
        _append_line("/etc/passwd", f"{name}:x:{uid}:{gid}:{name}:{home}:/bin/bash")
        if os.path.exists("/etc/shadow"):
            _append_line("/etc/shadow", f"{name}:!:0:0:99999:7:::")
        os.makedirs("/home", exist_ok=True)
        if not os.path.isdir(home):
            os.mkdir(home, 0o755)
            os.chown(home, uid, gid)
            os.chmod(home, 0o755)
        return pwd.getpwnam(name)


def _optional_gids(*names):
    out = []
    for n in names:
        try:
            out.append(grp.getgrnam(n).gr_gid)
        except KeyError:
            pass
    return out


DISPLAY_NODES = ("/dev/fb0", "/dev/dri/card0", "/dev/dri/renderD128")
FBIOGET_VSCREENINFO = 0x4600
FBIOPUT_VSCREENINFO = 0x4601
FB_VAR_ACTIVATE_OFFSET = 84  # fb_var_screeninfo.activate
FB_ACTIVATE_FORCE = 0x80
_display_ready = False


def share_display():
    """Make the VirtIO-GPU display usable by every guest user, once it exists.

    fbdev emulation registers /dev/fb0 after /init has run, and without fbcon nothing sets its mode,
    so the scanout would stay dark. Re-applying the current mode (FBIOPUT_VSCREENINFO, as fbcon or
    an X server would) enables the CRTC; then group `video` (every guest user) gets the nodes."""
    global _display_ready
    if _display_ready or not os.path.exists("/dev/fb0"):
        return _display_ready
    try:
        fd = os.open("/dev/fb0", os.O_RDWR)
        try:
            var = bytearray(160)
            fcntl.ioctl(fd, FBIOGET_VSCREENINFO, var)
            struct.pack_into("<I", var, FB_VAR_ACTIVATE_OFFSET, FB_ACTIVATE_FORCE)
            fcntl.ioctl(fd, FBIOPUT_VSCREENINFO, var)
        finally:
            os.close(fd)
        gid = grp.getgrnam("video").gr_gid
        for node in DISPLAY_NODES:
            if os.path.exists(node):
                os.chown(node, 0, gid)
                os.chmod(node, 0o660)
        _display_ready = True
    except (OSError, KeyError):
        pass
    return _display_ready


# --- Input: a uinput keyboard (event0) and absolute pointer (event1), driven by the host -------------
# They are the guest's only input devices, created in this order once the display exists, so an
# X server (or any evdev client) can name them statically. Events come from the `input` op.
EV_SYN, EV_KEY, EV_ABS = 0x00, 0x01, 0x03
SYN_REPORT = 0
ABS_X, ABS_Y = 0x00, 0x01
BTN_CODES = {"left": 0x110, "right": 0x111, "middle": 0x112}
UI_SET_EVBIT, UI_SET_KEYBIT, UI_SET_ABSBIT = 0x40045564, 0x40045565, 0x40045567
UI_DEV_CREATE = 0x5501
_input_lock = threading.Lock()
_input = {}


def _uinput_device(name, keys, abs_max=None):
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
    for code in keys:
        fcntl.ioctl(fd, UI_SET_KEYBIT, code)
    absmax = [0] * 64
    if abs_max is not None:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_ABS)
        for axis, top in ((ABS_X, abs_max[0]), (ABS_Y, abs_max[1])):
            fcntl.ioctl(fd, UI_SET_ABSBIT, axis)
            absmax[axis] = top
    # struct uinput_user_dev: name[80], input_id {bustype, vendor, product, version}, ff_effects_max,
    # absmax[64], absmin[64], absfuzz[64], absflat[64]
    dev = struct.pack("80sHHHHi", name.encode(), 0x06, 0x1234, 0x0001, 1, 0)
    dev += struct.pack("64i", *absmax) + struct.pack("64i", *[0] * 64) * 3
    os.write(fd, dev)
    fcntl.ioctl(fd, UI_DEV_CREATE)
    return fd


def ensure_input_devices():
    """Create the keyboard then the pointer (sized to the display) once; returns the fds or None."""
    with _input_lock:
        if _input or not os.path.exists("/dev/uinput"):
            return _input or None
        try:
            w, h = (int(v) for v in open("/sys/class/graphics/fb0/virtual_size").read().split(","))
        except (OSError, ValueError):
            w, h = 640, 480
        try:
            _input["keyboard"] = _uinput_device("chronolog-keyboard", range(1, 249))
            _input["pointer"] = _uinput_device("chronolog-pointer", BTN_CODES.values(), (w - 1, h - 1))
        except OSError:
            _input.clear()
            return None
        return _input


def _emit(fd, etype, code, value):
    os.write(fd, struct.pack("llHHi", 0, 0, etype, code, value))


def inject_input(events):
    """Apply host input events: {kind:'key', code, down}, {kind:'move', x, y}, {kind:'button', button, down}."""
    devs = ensure_input_devices()
    if not devs:
        raise RuntimeError("NO_INPUT_DEVICES")
    for ev in events:
        kind = ev.get("kind")
        if kind == "key":
            fd = devs["keyboard"]
            _emit(fd, EV_KEY, int(ev["code"]), 1 if ev.get("down", True) else 0)
        elif kind == "move":
            fd = devs["pointer"]
            _emit(fd, EV_ABS, ABS_X, int(ev["x"]))
            _emit(fd, EV_ABS, ABS_Y, int(ev["y"]))
        elif kind == "button":
            fd = devs["pointer"]
            _emit(fd, EV_KEY, BTN_CODES[ev.get("button", "left")], 1 if ev.get("down", True) else 0)
        else:
            raise ValueError(f"BAD_INPUT_EVENT:{kind!r}")
        _emit(fd, EV_SYN, SYN_REPORT, 0)


def watch_display(timeout_s=30.0):
    deadline = time.monotonic() + timeout_s
    while not share_display() and time.monotonic() < deadline:
        time.sleep(0.25)
    if _display_ready:
        ensure_input_devices()


def user_launch(req, default_cwd="/mnt"):
    """Popen keyword arguments that run the request as its guest user, plus that user's env and cwd.

    Privileges drop before `preexec_fn` runs, so a non-root user's requested `cwd` is entered
    with that user's own permissions (falling back to the home directory)."""
    account = ensure_account(req.get("user"))
    env = os.environ.copy()
    if os.path.exists(X_DISPLAY_SOCKET):  # the shared desktop (`chronolog-desktop`) is up
        env.setdefault("DISPLAY", ":0")
    if account is None:
        cwd = req.get("cwd") or default_cwd
        if not os.path.isdir(cwd):
            cwd = "/"
        env.update(req.get("env") or {})
        env.setdefault("SSH_AUTH_SOCK", SSH_AGENT_SOCK)
        return {"cwd": cwd, "env": env}, None, None
    share_display()
    env.pop("SSH_AUTH_SOCK", None)  # the host's filtered agent is root's, not every user's
    env.update({
        "HOME": account.pw_dir,
        "USER": account.pw_name,
        "LOGNAME": account.pw_name,
        "SHELL": account.pw_shell,
    })
    env.update(req.get("env") or {})
    wanted = req.get("cwd") or account.pw_dir
    home = account.pw_dir
    kwargs = {
        "env": env,
        "user": account.pw_uid,
        "group": account.pw_gid,
        "extra_groups": [account.pw_gid] + _optional_gids("video"),
    }
    return kwargs, wanted, home


USER_MAX_PROCS = 128  # per uid, across all of that user's sessions (no cgroups in this kernel)
USER_NICE = 5  # users yield to root, execd and the 9P/vsock plumbing


def _enter(wanted, home):
    """`preexec_fn` step (already unprivileged): cap processes, lower priority, then chdir to the
    requested directory, else home, else /."""
    resource.setrlimit(resource.RLIMIT_NPROC, (USER_MAX_PROCS, USER_MAX_PROCS))
    os.nice(USER_NICE)
    for d in (wanted, home, "/"):
        if not d:
            continue
        try:
            os.chdir(d)
            return
        except OSError:
            continue


def register_session(user, tty, source):
    os.makedirs(SESSIONS_DIR, exist_ok=True)
    os.chmod(SESSIONS_DIR, 0o755)
    path = os.path.join(SESSIONS_DIR, f"{os.getpid()}-{threading.get_ident()}")
    with open(path, "w") as f:
        f.write(json.dumps({"user": user or "root", "tty": tty, "since": int(time.time()), "from": source or ""}) + "\n")
    os.chmod(path, 0o644)
    return path


def unregister_session(path):
    try:
        os.unlink(path)
    except OSError:
        pass


def recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def recv_line(sock):
    """One request line, leaving whatever follows it (PTY frames, bridged bytes) in the socket.

    Peeks for the newline instead of reading a byte per syscall: a request carrying a large
    `stdinB64` is megabytes long."""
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


def pipe_sockets(a, b):
    def pump(src, dst):
        try:
            while True:
                data = src.recv(16384)
                if not data:
                    break
                dst.sendall(data)
        except Exception:
            pass
        try:
            dst.shutdown(socket.SHUT_WR)
        except Exception:
            pass

    t1 = threading.Thread(target=pump, args=(a, b), daemon=True)
    t2 = threading.Thread(target=pump, args=(b, a), daemon=True)
    t1.start()
    t2.start()
    t1.join()
    t2.join()


def handle_pty(conn, req):
    launch, wanted, home = user_launch(req)
    is_user = home is not None
    argv = req.get("argv") or (["/bin/bash", "-l"] if is_user else ["/bin/bash", "--norc", "--noprofile"])
    cols = int(req.get("cols") or 96)
    rows = int(req.get("rows") or 28)
    launch["env"].setdefault("TERM", "xterm-256color")

    master_fd, slave_fd = pty.openpty()
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    tty_name = os.ttyname(slave_fd)
    if is_user:
        # The user owns their terminal (as login(1) would arrange), so `mesg`/`write` behave.
        os.chown(tty_name, launch["user"], launch["group"])
        os.chmod(tty_name, 0o620)

    def preexec():
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        if is_user:
            _enter(wanted, home)

    proc = subprocess.Popen(
        argv,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        preexec_fn=preexec,
        close_fds=True,
        **launch,
    )
    os.close(slave_fd)
    session = register_session(req.get("user"), tty_name, req.get("from"))
    conn.sendall(b'{"ok":true}\n')

    send_lock = threading.Lock()

    def send_frame(ftype, payload):
        with send_lock:
            conn.sendall(struct.pack("!BI", ftype, len(payload)) + payload)

    def read_pty():
        try:
            while True:
                r, _, _ = select.select([master_fd], [], [], 0.25)
                if master_fd in r:
                    data = os.read(master_fd, 8192)
                    if not data:
                        break
                    send_frame(1, data)
                elif proc.poll() is not None:
                    break
        except OSError:
            pass
        rc = proc.wait()
        try:
            send_frame(3, struct.pack("!i", rc))
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass

    t = threading.Thread(target=read_pty, daemon=True)
    t.start()
    try:
        while True:
            hdr = recv_exact(conn, 5)
            if not hdr:
                break
            ftype, flen = struct.unpack("!BI", hdr)
            payload = recv_exact(conn, flen) if flen > 0 else b""
            if payload is None:
                break
            if ftype == 1 and payload:
                os.write(master_fd, payload)
            elif ftype == 2 and len(payload) >= 4:
                c, r = struct.unpack("!HH", payload[:4])
                fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
                try:
                    os.killpg(os.getpgid(proc.pid), signal.SIGWINCH)
                except Exception:
                    pass
    except Exception:
        pass
    finally:
        unregister_session(session)
        try:
            os.close(master_fd)
        except Exception:
            pass
        if proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass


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
            launch, wanted, home = user_launch(req)
            if home is not None:
                launch["preexec_fn"] = lambda: _enter(wanted, home)
            argv = req.get("argv")
            if not argv:
                argv = ["/bin/bash", "-lc", str(req.get("cmd") or "")]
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
        if op == "pty":
            handle_pty(conn, req)
            return
        if op == "input":
            inject_input(req.get("events") or [])
            conn.sendall(b'{"ok":true}\n')
            return
        if op == "tcp-connect":
            host = req.get("host") or "127.0.0.1"
            port = int(req["port"])
            try:
                tcp = socket.create_connection((host, port), timeout=5.0)
            except Exception as e:
                conn.sendall((json.dumps({"ok": False, "error": str(e)}) + "\n").encode())
                return
            conn.sendall(b'{"ok":true}\n')
            pipe_sockets(conn, tcp)
            tcp.close()
            return
        if op == "stdio-bridge":
            argv = req.get("argv") or []
            launch, wanted, home = user_launch(req)
            if home is not None:
                launch["preexec_fn"] = lambda: _enter(wanted, home)
            proc = subprocess.Popen(
                argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, **launch
            )
            conn.sendall(b'{"ok":true}\n')

            def to_child():
                try:
                    while True:
                        d = conn.recv(16384)
                        if not d:
                            break
                        proc.stdin.write(d)
                        proc.stdin.flush()
                except Exception:
                    pass
                try:
                    proc.stdin.close()
                except Exception:
                    pass

            def from_child():
                try:
                    while True:
                        d = proc.stdout.read1(16384) if hasattr(proc.stdout, "read1") else proc.stdout.read(1)
                        if not d:
                            break
                        conn.sendall(d)
                except Exception:
                    pass
                try:
                    conn.shutdown(socket.SHUT_WR)
                except Exception:
                    pass

            t1 = threading.Thread(target=to_child, daemon=True)
            t2 = threading.Thread(target=from_child, daemon=True)
            t1.start()
            t2.start()
            t1.join()
            t2.join()
            proc.wait()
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


def serve_ssh_agent_proxy():
    os.makedirs(os.path.dirname(SSH_AGENT_SOCK), exist_ok=True)
    if os.path.exists(SSH_AGENT_SOCK):
        os.unlink(SSH_AGENT_SOCK)
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SSH_AGENT_SOCK)
    os.chmod(SSH_AGENT_SOCK, 0o600)
    srv.listen(16)
    while True:
        uconn, _ = srv.accept()

        def bridge(uc):
            vs = None
            try:
                vs = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
                vs.connect((VMADDR_CID_HOST, VSOCK_SSH_AGENT_PORT))
                pipe_sockets(uc, vs)
            except Exception:
                pass
            finally:
                try:
                    uc.close()
                except Exception:
                    pass
                if vs:
                    try:
                        vs.close()
                    except Exception:
                        pass

        threading.Thread(target=bridge, args=(uconn,), daemon=True).start()


def main():
    if not hasattr(socket, "AF_VSOCK"):
        sys.exit(0)
    threading.Thread(target=serve_ssh_agent_proxy, daemon=True).start()
    threading.Thread(target=watch_display, daemon=True).start()
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.bind((VMADDR_CID_ANY, VSOCK_CONTROL_PORT))
    srv.listen(32)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
