//! `chronolog connect NAME [PORT | -]`: reach a service of the log (one a machine or member offers
//! with `chronolog serve`, see `packages/vm/src/services.mjs`) from inside this machine.
//!
//! Each connection goes to the machine's host over vsock (CID 2, port 2023): the first line names
//! the service, the host answers `{"ok":true}` once the serving device took the connection, and
//! from then on the bytes are the service's. With a PORT (0: any free one) it listens on
//! 127.0.0.1 in the foreground and prints the address; with `-` it is one connection on stdin and
//! stdout, as netcat is.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::os::fd::FromRawFd;
use std::os::unix::net::UnixStream;
use std::thread;

const HOST_CID: u32 = 2;
const SERVICE_PORT: u32 = 2023;
const AF_VSOCK: i32 = 40;
const SOCK_STREAM: i32 = 1;
const SOCK_CLOEXEC: i32 = 0o2000000;

#[repr(C)]
struct SockaddrVm {
    family: u16,
    reserved1: u16,
    port: u32,
    cid: u32,
    flags: u8,
    zero: [u8; 3],
}

extern "C" {
    fn socket(domain: i32, ty: i32, protocol: i32) -> i32;
    fn connect(fd: i32, addr: *const SockaddrVm, len: u32) -> i32;
    fn close(fd: i32) -> i32;
}

/// A stream socket to the host's `port` (a vsock fd behaves as any stream socket).
fn vsock_connect(port: u32) -> io::Result<UnixStream> {
    // SAFETY: plain syscalls on a descriptor this function owns until it hands it over
    unsafe {
        let fd = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let addr = SockaddrVm { family: AF_VSOCK as u16, reserved1: 0, port, cid: HOST_CID, flags: 0, zero: [0; 3] };
        if connect(fd, &addr, std::mem::size_of::<SockaddrVm>() as u32) < 0 {
            let e = io::Error::last_os_error();
            close(fd);
            return Err(e);
        }
        Ok(UnixStream::from_raw_fd(fd))
    }
}

/// One connection to the service `name`, past the host's answer.
fn open(name: &str) -> io::Result<UnixStream> {
    let mut s = vsock_connect(SERVICE_PORT)?;
    s.write_all(format!("{}\n", serde_json::json!({ "service": name })).as_bytes())?;
    // The answer line, byte by byte: nothing of the service's bytes is read past it
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if s.read(&mut byte)? == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the host closed the connection"));
        }
        if byte[0] == b'\n' {
            break;
        }
        line.push(byte[0]);
    }
    let answer: serde_json::Value = serde_json::from_slice(&line).unwrap_or_default();
    if answer["ok"] != serde_json::Value::Bool(true) {
        let error = answer["error"].as_str().unwrap_or("refused").to_string();
        return Err(io::Error::new(io::ErrorKind::ConnectionRefused, error));
    }
    Ok(s)
}

/// Copy both ways until both ends are done; each direction's end shuts the other's write side.
fn splice<A, B>(a: A, b: B, a2: A, b2: B, a_down: impl Fn() + Send + 'static, b_down: impl Fn() + Send + 'static)
where
    A: Read + Write + Send + 'static,
    B: Read + Write + Send + 'static,
{
    let (mut ar, mut bw) = (a, b);
    let up = thread::spawn(move || {
        let _ = io::copy(&mut ar, &mut bw);
        b_down();
    });
    let (mut br, mut aw) = (b2, a2);
    let _ = io::copy(&mut br, &mut aw);
    a_down();
    let _ = up.join();
}

fn serve_tcp(name: &str, tcp: TcpStream) -> io::Result<()> {
    let remote = open(name)?;
    let (t2, r2) = (tcp.try_clone()?, remote.try_clone()?);
    let (td, rd) = (tcp.try_clone()?, remote.try_clone()?);
    splice(tcp, remote, t2, r2, move || { let _ = td.shutdown(Shutdown::Write); }, move || { let _ = rd.shutdown(Shutdown::Write); });
    Ok(())
}

/// `chronolog connect NAME [PORT | -]`.
pub fn cmd_connect(rest: &[String]) -> io::Result<u8> {
    let Some(name) = rest.first() else {
        eprintln!("usage: chronolog connect NAME [PORT | -]");
        return Ok(2);
    };
    let target = rest.get(1).map(String::as_str).unwrap_or("0");
    if target == "-" {
        let remote = open(name)?;
        let mut up = remote.try_clone()?;
        let down = remote.try_clone()?;
        let pump = thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut up);
            let _ = down.shutdown(Shutdown::Write);
        });
        let mut r = remote;
        io::copy(&mut r, &mut io::stdout().lock())?;
        let _ = pump.join();
        return Ok(0);
    }
    let port: u16 = target.parse().map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, format!("not a port: {target}")))?;
    // Fail now when the service is unknown, not on the first connection
    drop(open(name)?);
    let listener = TcpListener::bind(("127.0.0.1", port))?;
    println!("{}", listener.local_addr()?);
    let _ = io::stdout().flush();
    for conn in listener.incoming() {
        let Ok(tcp) = conn else { continue };
        let name = name.clone();
        thread::spawn(move || {
            if let Err(e) = serve_tcp(&name, tcp) {
                eprintln!("chronolog connect {name}: {e}");
            }
        });
    }
    Ok(0)
}

/// Lines of `services` as a table: name, port, who serves it, description.
pub fn render_services(list: &serde_json::Value) -> String {
    let mut out = String::new();
    for s in list.as_array().into_iter().flatten() {
        let who = s["account"].as_str().map(str::to_string).unwrap_or_else(|| s["device"].as_str().unwrap_or("").chars().take(12).collect());
        out.push_str(&format!("{}\t{}\t{}\t{}\n", s["name"].as_str().unwrap_or(""), s["port"], who, s["description"].as_str().unwrap_or("")));
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn services_render_one_line_each() {
        let list = serde_json::json!([{ "name": "web", "port": 8080, "account": "ada", "device": "ab", "description": "the site" }, { "name": "db", "port": 5432, "account": null, "device": "0123456789abcdef", "description": "" }]);
        assert_eq!(super::render_services(&list), "web\t8080\tada\tthe site\ndb\t5432\t0123456789ab\t\n");
    }
}
