#!/usr/bin/python3
"""Chronolog-OS Guest Control Daemon (`chronolog-execd`).

Listens on:
- `AF_VSOCK` (CID_ANY, port 2000): structured `exec`, interactive `pty` (with `TIOCSWINSZ` `SIGWINCH`),
  `tcp-connect` port forwarding (`127.0.0.1:<port>`), and `stdio-bridge` (MCP / LSP servers).
- `/run/chronolog-ssh-agent.sock`: forwards local `SSH_AUTH_SOCK` clients over `AF_VSOCK` to
  Host CID 2 port 2022 (policy-filtered host-side signing; private keys never enter VM RAM).
"""
import base64
import fcntl
import json
import os
import pty
import select
import signal
import socket
import struct
import subprocess
import sys
import termios
import threading

VMADDR_CID_HOST = 2
VMADDR_CID_ANY = 0xFFFFFFFF
VSOCK_CONTROL_PORT = 2000
VSOCK_SSH_AGENT_PORT = 2022
SSH_AGENT_SOCK = "/run/chronolog-ssh-agent.sock"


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
        ch = sock.recv(1)
        if not ch:
            return None
        if ch == b"\n":
            return bytes(buf)
        buf.extend(ch)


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
    argv = req.get("argv") or ["/bin/bash", "--norc", "--noprofile"]
    cols = int(req.get("cols") or 96)
    rows = int(req.get("rows") or 28)
    cwd = req.get("cwd") or "/mnt"
    if not os.path.isdir(cwd):
        cwd = "/"
    env = os.environ.copy()
    env.update(req.get("env") or {})
    env.setdefault("TERM", "xterm-256color")
    env.setdefault("SSH_AUTH_SOCK", SSH_AGENT_SOCK)

    master_fd, slave_fd = pty.openpty()
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def preexec():
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)

    proc = subprocess.Popen(
        argv,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        cwd=cwd,
        env=env,
        preexec_fn=preexec,
        close_fds=True,
    )
    os.close(slave_fd)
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
            cwd = req.get("cwd") or "/mnt"
            if not os.path.isdir(cwd):
                cwd = "/"
            env = os.environ.copy()
            env.update(req.get("env") or {})
            env.setdefault("SSH_AUTH_SOCK", SSH_AGENT_SOCK)
            argv = req.get("argv")
            if not argv:
                argv = ["/bin/bash", "-lc", str(req.get("cmd") or "")]
            stdin_bytes = base64.b64decode(req["stdinB64"]) if req.get("stdinB64") else None
            timeout = (req.get("timeoutMs") / 1000.0) if req.get("timeoutMs") else None
            res = subprocess.run(argv, input=stdin_bytes, cwd=cwd, env=env, capture_output=True, timeout=timeout)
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
            cwd = req.get("cwd") or "/mnt"
            if not os.path.isdir(cwd):
                cwd = "/"
            env = os.environ.copy()
            env.update(req.get("env") or {})
            proc = subprocess.Popen(
                argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, env=env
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
    srv = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    srv.bind((VMADDR_CID_ANY, VSOCK_CONTROL_PORT))
    srv.listen(32)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=handle_client, args=(conn,), daemon=True).start()


if __name__ == "__main__":
    main()
