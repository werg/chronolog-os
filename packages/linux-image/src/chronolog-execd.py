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


def _create_account(name, gecos):
    """Append a guest account (caller holds `_accounts_lock`); returns its passwd entry."""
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
    _append_line("/etc/passwd", f"{name}:x:{uid}:{gid}:{gecos}:{home}:/bin/bash")
    if os.path.exists("/etc/shadow"):
        _append_line("/etc/shadow", f"{name}:!:0:0:99999:7:::")
    os.makedirs("/home", exist_ok=True)
    if not os.path.isdir(home):
        os.mkdir(home, 0o755)
        os.chown(home, uid, gid)
        os.chmod(home, 0o755)
    return pwd.getpwnam(name)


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
            return _create_account(name, name)


# A participant's account is keyed by their Chronolog principal (an account id or device key), kept
# in the passwd GECOS field as `<display name>,chronolog=<principal>`: the mapping lives in the
# machine, so it forks, rewinds and hibernates with the accounts it names.
PRINCIPAL_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
PRINCIPAL_MARK = "chronolog="


def _principal_of(entry):
    for part in entry.pw_gecos.split(","):
        if part.startswith(PRINCIPAL_MARK):
            return part[len(PRINCIPAL_MARK):]
    return None


def list_accounts():
    out = []
    for p in pwd.getpwall():
        if p.pw_uid < FIRST_UID:
            continue
        principal = _principal_of(p)
        display = p.pw_gecos.split(",")[0]
        out.append({"user": p.pw_name, "uid": p.pw_uid, "principal": principal,
                    "displayName": display if principal and display else None})
    return out


def ensure_principal_account(principal, name=None, display_name=None):
    """The account of `principal`, created on its first visit under `name` (or `name2`, `name3`... when
    that name belongs to someone else). Returns `(passwd entry, created)`."""
    if not isinstance(principal, str) or not PRINCIPAL_RE.match(principal):
        raise ValueError(f"BAD_PRINCIPAL:{principal!r}")
    base = name if isinstance(name, str) and USER_RE.match(name) and name != "root" else "guest"
    display = re.sub(r"[:,=\n\r]", " ", str(display_name or ""))[:64].strip()
    with _accounts_lock:
        for p in pwd.getpwall():
            if _principal_of(p) == principal:
                return p, False
        taken = {p.pw_name for p in pwd.getpwall()}
        candidate, n = base, 1
        while candidate in taken:
            n += 1
            suffix = str(n)
            candidate = base[:32 - len(suffix)] + suffix
        return _create_account(candidate, f"{display},{PRINCIPAL_MARK}{principal}"), True


# --- Per-user resource limits: cgroup v2 ----------------------------------------------------------
# Every guest user runs in /sys/fs/cgroup/chronolog-users/<user>. All users together may use 75% of
# RAM and each one half, so no user can exhaust the machine; CPU is shared fairly between users and
# with root (execd, the 9P/vsock plumbing); pids.max backs up RLIMIT_NPROC.
CGROUP_ROOT = "/sys/fs/cgroup"
USERS_CGROUP = f"{CGROUP_ROOT}/chronolog-users"
USERS_MEMORY_SHARE = 0.75
USER_MEMORY_SHARE = 0.5
_cgroups = {"ready": None}


def _write(path, value):
    with open(path, "w") as f:
        f.write(str(value))


def _mem_total_bytes():
    for line in open("/proc/meminfo"):
        if line.startswith("MemTotal:"):
            return int(line.split()[1]) * 1024
    return 0


def setup_cgroups():
    """Mount cgroup2 and enable memory/cpu/pids for the users' subtree; False if the kernel lacks it."""
    if _cgroups["ready"] is not None:
        return _cgroups["ready"]
    try:
        if not os.path.exists(f"{CGROUP_ROOT}/cgroup.controllers"):
            os.makedirs(CGROUP_ROOT, exist_ok=True)
            subprocess.run(["mount", "-t", "cgroup2", "cgroup2", CGROUP_ROOT], check=True, capture_output=True)
        wanted = [c for c in ("memory", "cpu", "pids") if c in open(f"{CGROUP_ROOT}/cgroup.controllers").read().split()]
        for c in wanted:
            _write(f"{CGROUP_ROOT}/cgroup.subtree_control", f"+{c}")
        os.makedirs(USERS_CGROUP, exist_ok=True)
        for c in wanted:
            _write(f"{USERS_CGROUP}/cgroup.subtree_control", f"+{c}")
        if "memory" in wanted:
            _write(f"{USERS_CGROUP}/memory.max", int(_mem_total_bytes() * USERS_MEMORY_SHARE))
        _cgroups["ready"] = True
    except (OSError, subprocess.CalledProcessError):
        _cgroups["ready"] = False
    return _cgroups["ready"]


def user_cgroup_procs(name):
    """The `cgroup.procs` file a process of `name` joins (its cgroup created with limits), or None."""
    if not setup_cgroups():
        return None
    path = f"{USERS_CGROUP}/{name}"
    try:
        if not os.path.isdir(path):
            os.mkdir(path)
            for knob, value in (("memory.max", int(_mem_total_bytes() * USER_MEMORY_SHARE)),
                                ("memory.swap.max", 0), ("pids.max", USER_MAX_PROCS)):
                if os.path.exists(f"{path}/{knob}"):
                    _write(f"{path}/{knob}", value)
        return f"{path}/cgroup.procs"
    except OSError:
        return None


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
EV_SYN, EV_KEY, EV_REL, EV_ABS = 0x00, 0x01, 0x02, 0x03
REL_X, REL_Y, REL_HWHEEL, REL_WHEEL = 0x00, 0x01, 0x06, 0x08
SYN_REPORT = 0
ABS_X, ABS_Y = 0x00, 0x01
BTN_CODES = {"left": 0x110, "right": 0x111, "middle": 0x112}
UI_SET_EVBIT, UI_SET_KEYBIT, UI_SET_RELBIT, UI_SET_ABSBIT = 0x40045564, 0x40045565, 0x40045566, 0x40045567
UI_DEV_CREATE = 0x5501
_input_lock = threading.Lock()
_input = {}


def _uinput_device(name, keys, abs_max=None, rels=()):
    fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
    fcntl.ioctl(fd, UI_SET_EVBIT, EV_KEY)
    for code in keys:
        fcntl.ioctl(fd, UI_SET_KEYBIT, code)
    if rels:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_REL)
        for code in rels:
            fcntl.ioctl(fd, UI_SET_RELBIT, code)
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
            # Absolute axes with buttons but no REL_X/REL_Y read as a touchscreen to evdev, which then also
            # drops the wheels: declaring them (never sent) makes it an absolute mouse, like a VM tablet.
            _input["pointer"] = _uinput_device("chronolog-pointer", BTN_CODES.values(), (w - 1, h - 1),
                                               (REL_X, REL_Y, REL_WHEEL, REL_HWHEEL))
        except OSError:
            _input.clear()
            return None
        return _input


def _emit(fd, etype, code, value):
    os.write(fd, struct.pack("llHHi", 0, 0, etype, code, value))


def inject_input(events):
    """Apply host input events: {kind:'key', code, down}, {kind:'move', x, y}, {kind:'button', button, down},
    {kind:'wheel', dy, dx} (wheel clicks; positive dy scrolls up)."""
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
        elif kind == "wheel":
            fd = devs["pointer"]
            if int(ev.get("dy") or 0):
                _emit(fd, EV_REL, REL_WHEEL, int(ev["dy"]))
            if int(ev.get("dx") or 0):
                _emit(fd, EV_REL, REL_HWHEEL, int(ev["dx"]))
        else:
            raise ValueError(f"BAD_INPUT_EVENT:{kind!r}")
        _emit(fd, EV_SYN, SYN_REPORT, 0)


# --- Per-user desktops: each guest user's own X display, served as RFB (VNC) -------------------------
# A user's display is Xvnc on :<uid - 1000> (alice, uid 1001, is :1), running as that user in their
# cgroup. X clients need the cookie in the user's ~/.Xauthority (0600), and the RFB socket lives in a
# directory only the user (and root) can enter, so nobody else can see or drive it. The host reaches
# it through the `desktop` op, which splices the vsock connection onto that socket. The shared
# display :0 (`chronolog-desktop`, desktop image) is separate and unaffected.
DESKTOPS_DIR = "/run/chronolog/desktops"
XVNC = "/usr/bin/Xvnc"
SESSION_SCRIPT = "/usr/local/bin/chronolog-session"
_desktops_lock = threading.Lock()
_desktops = {}


def user_display(account):
    return account.pw_uid - SHARED_GID


def _rfb_socket(account):
    return f"{DESKTOPS_DIR}/{account.pw_name}/rfb.sock"


def _connectable(path):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.connect(path)
        return True
    except OSError:
        return False
    finally:
        s.close()


def _spawn_as(account, argv, env=None, log=None, nice=True):
    launch, enter, _ = user_launch({"user": account.pw_name, "env": env or {}}, nice=nice)
    out = open(log, "ab") if log else subprocess.DEVNULL
    proc = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT,
                            preexec_fn=lambda: (enter(), os.setsid()), close_fds=True, **launch)
    threading.Thread(target=proc.wait, daemon=True).start()  # reap it whenever it exits
    return proc


def ensure_desktop(account, width=1024, height=768):
    """Start `account`'s own display and session once; returns (display number, RFB socket path)."""
    if not os.path.exists(XVNC):
        raise RuntimeError("NO_DESKTOP_IMAGE")
    display = user_display(account)
    sock = _rfb_socket(account)
    with _desktops_lock:
        if _connectable(sock):
            return display, sock
        old = _desktops.pop(account.pw_name, None)
        if old and old.poll() is None:
            old.kill()
        os.makedirs(DESKTOPS_DIR, exist_ok=True)
        os.chmod(DESKTOPS_DIR, 0o755)
        home_dir = os.path.dirname(sock)
        os.makedirs(home_dir, exist_ok=True)
        os.chown(home_dir, account.pw_uid, account.pw_gid)
        os.chmod(home_dir, 0o700)
        for stale in (sock, f"/tmp/.X11-unix/X{display}", f"/tmp/.X{display}-lock"):
            try:
                os.unlink(stale)
            except OSError:
                pass
        for shared in ("/tmp/.X11-unix", "/var/lib/xkb"):  # X sockets; compiled keymaps
            os.makedirs(shared, exist_ok=True)
            os.chmod(shared, 0o1777)
        xauth = f"{account.pw_dir}/.Xauthority"
        cookie = os.urandom(16).hex()
        _spawn_as(account, ["xauth", "-q", "-f", xauth, "add", f":{display}", ".", cookie]).wait()
        log = f"{home_dir}/xvnc.log"
        _desktops[account.pw_name] = _spawn_as(account, [
            XVNC, f":{display}", "-auth", xauth, "-nolisten", "tcp", "-rfbport", "-1",
            "-rfbunixpath", sock, "-rfbunixmode", "0600", "-SecurityTypes", "None", "-AlwaysShared",
            "-extension", "GLX",  # its libGL is a stub (make-gl-stub.sh)
            "-CompareFB", "0",  # comparing every update with the old frame costs more guest CPU than it saves
            "-geometry", f"{int(width)}x{int(height)}", "-depth", "24", "-desktop", account.pw_name,
            "-fp", "/usr/share/fonts/misc,built-ins",  # bitmaps only: see xorg.conf
        ], log=log, nice=False)  # the user's apps yield; their display server must not lag behind them
        for _ in range(1200):
            if _connectable(sock):
                break
            if _desktops[account.pw_name].poll() is not None:
                raise RuntimeError(f"XVNC_EXITED:{open(log, errors='replace').read()[-400:]}")
            time.sleep(0.05)
        else:
            raise RuntimeError("XVNC_TIMEOUT")
        # Through a login shell, so the session has the profile (locale, PATH) an `exec` gets.
        _spawn_as(account, ["/bin/bash", "-lc", f"exec {SESSION_SCRIPT}"], log=f"{home_dir}/session.log")
        return display, sock


def watch_display(timeout_s=30.0):
    deadline = time.monotonic() + timeout_s
    while not share_display() and time.monotonic() < deadline:
        time.sleep(0.25)
    if _display_ready:
        ensure_input_devices()


def user_launch(req, default_cwd="/mnt", nice=True):
    """Popen keyword arguments for the request, the `preexec_fn` step that makes the child its guest
    user (None for root), and that user's passwd entry (None for root)."""
    account = ensure_account(req.get("user"))
    env = os.environ.copy()
    own = account is not None and os.path.exists(f"/tmp/.X11-unix/X{user_display(account)}")
    if own:  # the user's own desktop (`desktop` op) is up
        env["DISPLAY"] = f":{user_display(account)}"
        env["XAUTHORITY"] = f"{account.pw_dir}/.Xauthority"
    elif os.path.exists(X_DISPLAY_SOCKET):  # the shared desktop (`chronolog-desktop`) is up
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
    groups = [account.pw_gid] + _optional_gids("video")  # looked up before the fork, not in the child
    procs = user_cgroup_procs(account.pw_name)
    return {"env": env}, (lambda: _enter(account, groups, procs, wanted, nice)), account


USER_MAX_PROCS = 128  # per uid, across all of that user's sessions (and the user's pids.max)
USER_NICE = 5  # users yield to root, execd and the 9P/vsock plumbing


def _enter(account, groups, cgroup_procs, wanted, nice=True):
    """`preexec_fn` step, still root: join the user's cgroup (moving a process needs write access to
    the source's and destination's common ancestor, so this is done before dropping privileges),
    become the user, cap processes, lower priority, then chdir to the requested directory (with the
    user's own permissions), else home, else /."""
    if cgroup_procs:
        try:
            _write(cgroup_procs, os.getpid())
        except OSError:
            pass
    os.setgroups(groups)
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    resource.setrlimit(resource.RLIMIT_NPROC, (USER_MAX_PROCS, USER_MAX_PROCS))
    if nice:
        os.nice(USER_NICE)
    for d in (wanted, account.pw_dir, "/"):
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
    launch, enter, account = user_launch(req)
    is_user = account is not None
    argv = req.get("argv") or (["/bin/bash", "-l"] if is_user else ["/bin/bash", "--norc", "--noprofile"])
    cols = int(req.get("cols") or 96)
    rows = int(req.get("rows") or 28)
    launch["env"].setdefault("TERM", "xterm-256color")

    master_fd, slave_fd = pty.openpty()
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    tty_name = os.ttyname(slave_fd)
    if is_user:
        # The user owns their terminal (as login(1) would arrange), so `mesg`/`write` behave.
        os.chown(tty_name, account.pw_uid, account.pw_gid)
        os.chmod(tty_name, 0o620)

    def preexec():
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        if enter:
            enter()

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
            launch, enter, _account = user_launch(req)
            if enter:
                launch["preexec_fn"] = enter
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
        if op == "account":
            entry, created = ensure_principal_account(req.get("principal"), req.get("name"), req.get("displayName"))
            conn.sendall((json.dumps({"ok": True, "user": entry.pw_name, "uid": entry.pw_uid, "created": created}) + "\n").encode())
            return
        if op == "accounts":
            conn.sendall((json.dumps({"ok": True, "accounts": list_accounts()}) + "\n").encode())
            return
        if op == "desktop":
            account = ensure_account(req.get("user"))
            if account is None:
                raise ValueError("DESKTOP_NEEDS_A_GUEST_USER")
            display, path = ensure_desktop(account, req.get("width") or 1024, req.get("height") or 768)
            rfb = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            rfb.connect(path)
            conn.sendall((json.dumps({"ok": True, "user": account.pw_name, "display": display}) + "\n").encode())
            pipe_sockets(conn, rfb)
            rfb.close()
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
            launch, enter, _account = user_launch(req)
            if enter:
                launch["preexec_fn"] = enter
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
    setup_cgroups()
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.bind((VMADDR_CID_ANY, VSOCK_CONTROL_PORT))
    srv.listen(32)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
