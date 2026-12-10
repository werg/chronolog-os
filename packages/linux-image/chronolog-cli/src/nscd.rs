//! `chronolog nscd`: the machine's users beyond its own `/etc/passwd`, for musl's name service.
//!
//! musl looks a user up in `/etc/passwd`, and when it is not there asks an nscd on
//! `/var/run/nscd/socket`. On a shared machine `/etc/passwd` holds the system accounts and the
//! user running the command; everyone else is answered here, from the Chronolog share:
//! `<mount>/chronolog/users/name/<name>` and `<mount>/chronolog/users/uid/<uid>` hold a passwd
//! line, or do not exist. Each lookup is a read the share records, so a command depends on exactly
//! the users it looked up. Nothing is cached here: every answer is read when it is asked.
//!
//! `chronolog nscd` starts the server in the background and returns once it answers (at once if one
//! already does); `chronolog nscd --foreground` serves in this process.

use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

const SOCKET_DIR: &str = "/var/run/nscd";
const SOCKET: &str = "/var/run/nscd/socket";
const VERSION: i32 = 2;
const GETPWBYNAME: i32 = 0;
const GETPWBYUID: i32 = 1;
const GETGRBYNAME: i32 = 2;
const GETGRBYGID: i32 = 3;
const GETINITGR: i32 = 15;
/// musl refuses keys longer than LOGIN_NAME_MAX (256) before asking.
const MAX_KEY: usize = 256;

/// A passwd entry as musl wants it: name, passwd, gecos, dir, shell (each NUL-terminated), uid, gid.
struct Entry {
    fields: [String; 5],
    uid: i32,
    gid: i32,
}

fn parse_line(line: &str) -> Option<Entry> {
    let f: Vec<&str> = line.trim_end_matches('\n').split(':').collect();
    if f.len() != 7 {
        return None;
    }
    Some(Entry {
        fields: [f[0].into(), f[1].into(), f[4].into(), f[5].into(), f[6].into()],
        uid: f[2].parse().ok()?,
        gid: f[3].parse().ok()?,
    })
}

fn lookup(mount: &str, by: &str, key: &str) -> Option<Entry> {
    // A key is one path component: nothing that walks elsewhere
    if key.is_empty() || key.contains('/') || key == "." || key == ".." {
        return None;
    }
    parse_line(&fs::read_to_string(format!("{mount}/chronolog/users/{by}/{key}")).ok()?)
}

fn header(ints: &[i32]) -> Vec<u8> {
    ints.iter().flat_map(|i| i.to_ne_bytes()).collect()
}

fn passwd_answer(entry: Option<Entry>) -> Vec<u8> {
    let Some(e) = entry else { return header(&[VERSION, 0, 0, 0, 0, 0, 0, 0, 0]) };
    let len = |i: usize| e.fields[i].len() as i32 + 1;
    let mut out = header(&[VERSION, 1, len(0), len(1), e.uid, e.gid, len(2), len(3), len(4)]);
    for f in &e.fields {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    out
}

fn answer(mount: &str, req: i32, key: &str) -> Option<Vec<u8>> {
    Some(match req {
        GETPWBYNAME => passwd_answer(lookup(mount, "name", key)),
        GETPWBYUID => passwd_answer(lookup(mount, "uid", key)),
        // Groups are the image's own (`/etc/group`): every machine user is in `chronolog`
        GETGRBYNAME | GETGRBYGID => header(&[VERSION, 0, 0, 0, 0, 0]),
        GETINITGR => header(&[VERSION, 0, 0]),
        _ => return None,
    })
}

fn serve_one(mount: &str, mut s: UnixStream) -> io::Result<()> {
    s.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut head = [0u8; 12];
    s.read_exact(&mut head)?;
    let int = |i: usize| i32::from_ne_bytes(head[i * 4..i * 4 + 4].try_into().unwrap());
    let (version, req, len) = (int(0), int(1), int(2));
    if version != VERSION || len <= 0 || len as usize > MAX_KEY + 1 {
        return Ok(()); // musl takes a closed connection for a mismatch
    }
    let mut key = vec![0u8; len as usize];
    s.read_exact(&mut key)?;
    let key = String::from_utf8_lossy(key.strip_suffix(&[0]).unwrap_or(&key)).into_owned();
    if let Some(bytes) = answer(mount, req, &key) {
        s.write_all(&bytes)?;
    }
    Ok(())
}

fn serve(mount: &str, listener: UnixListener) -> ! {
    for conn in listener.incoming() {
        let Ok(s) = conn else { continue };
        let mount = mount.to_string();
        thread::spawn(move || {
            let _ = serve_one(&mount, s);
        });
    }
    std::process::exit(0)
}

fn answering() -> bool {
    UnixStream::connect(SOCKET).is_ok()
}

fn bind() -> io::Result<UnixListener> {
    fs::create_dir_all(SOCKET_DIR)?;
    let _ = fs::remove_file(SOCKET); // a socket nobody answers on
    let listener = UnixListener::bind(SOCKET)?;
    // Every user asks
    let _ = Command::new("chmod").args(["666", SOCKET]).status();
    Ok(listener)
}

/// `chronolog nscd [--foreground]`: exit 0 once a server answers on the socket.
pub fn cmd_nscd(mount: &str, rest: &[String]) -> io::Result<u8> {
    if rest.iter().any(|a| a == "--foreground") {
        serve(mount, bind()?)
    }
    if answering() {
        return Ok(0);
    }
    let exe = std::env::current_exe()?;
    // Its own process group, with nothing of ours open: it outlives the command that started it
    Command::new(exe)
        .args(["nscd", "--foreground"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()?;
    for _ in 0..500 {
        if answering() {
            return Ok(0);
        }
        thread::sleep(Duration::from_millis(10));
    }
    Err(io::Error::new(io::ErrorKind::TimedOut, "nscd did not start"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passwd_answer_is_the_header_then_the_strings() {
        let e = parse_line("alice2:x:1002:1000:,chronolog=acct:/home/alice2:/bin/bash\n").unwrap();
        let out = passwd_answer(Some(e));
        let ints: Vec<i32> = out[..36].chunks(4).map(|c| i32::from_ne_bytes(c.try_into().unwrap())).collect();
        assert_eq!(ints, vec![2, 1, 7, 2, 1002, 1000, 16, 13, 10]);
        assert_eq!(&out[36..], b"alice2\0x\0,chronolog=acct\0/home/alice2\0/bin/bash\0");
    }

    #[test]
    fn not_found_is_a_whole_header() {
        assert_eq!(passwd_answer(None).len(), 36);
        assert_eq!(answer("/nonexistent", GETGRBYGID, "5").unwrap().len(), 24);
        assert_eq!(answer("/nonexistent", GETINITGR, "x").unwrap().len(), 12);
        assert!(answer("/nonexistent", 99, "x").is_none());
    }

    #[test]
    fn keys_never_walk() {
        assert!(lookup("/", "name", "../etc").is_none());
        assert!(lookup("/", "name", "..").is_none());
        assert!(parse_line("bad").is_none());
    }
}
