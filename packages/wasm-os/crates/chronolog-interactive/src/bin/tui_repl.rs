//! Interactive ANSI TUI/REPL for `chronolog/proc-tree` (`wasi-proc-v3` + Asyncify).
//!
//! Blocks natively on WASI `fd_read(0)` (which auto-suspends the Asyncify continuation with
//! `waitReason: 'stdin'` when empty), reads `chronolog_proc::tty_size()` on resize (`SIGWINCH`),
//! and preserves live variables, calculator history, and theme across checkpoints and O(1) forks.

use std::collections::BTreeMap;

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    fn fd_read(fd: u32, iovs: *const Iovec, iovs_len: u32, nread: *mut u32) -> u32;
    fn fd_write(fd: u32, iovs: *const Iovec, iovs_len: u32, nwritten: *mut u32) -> u32;
}

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn tty_size() -> i32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
}

#[repr(C)]
struct Iovec {
    buf: u32,
    len: u32,
}

fn write_stdout(s: &str) {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return;
    }
    let iov = Iovec {
        buf: bytes.as_ptr() as u32,
        len: bytes.len() as u32,
    };
    let mut nwritten: u32 = 0;
    unsafe {
        let _ = fd_write(1, &iov, 1, &mut nwritten);
    }
}

fn current_size() -> (u16, u16) {
    let packed = unsafe { tty_size() } as u32;
    if packed == 0 {
        return (80, 24);
    }
    (((packed >> 16) & 0xffff) as u16, (packed & 0xffff) as u16)
}

fn accent_code(theme: &str) -> &'static str {
    match theme {
        "cyan" => "\x1b[1;36m",
        "green" => "\x1b[1;32m",
        _ => "\x1b[1;33m",
    }
}

fn print_banner(theme: &str, count: u64) {
    let (cols, rows) = current_size();
    let acc = accent_code(theme);
    write_stdout(&format!(
        "{acc}╭─ Chronolog Interactive TUI ({cols}x{rows}) ─ counter={count} ─╮\x1b[0m\r\n"
    ));
    write_stdout("\x1b[90mType 'help', 'set k v', 'vars', 'calc 6 * 7', 'count', 'theme cyan', 'clear', or 'exit'.\x1b[0m\r\n");
}

fn print_prompt(theme: &str) {
    let acc = accent_code(theme);
    write_stdout(&format!("{acc}tui>\x1b[0m "));
}

fn eval_calc(expr: &str) -> Result<f64, &'static str> {
    let parts: Vec<&str> = expr.split_whitespace().collect();
    if parts.len() != 3 {
        return Err("usage: calc <a> <+|-|*|/> <b>");
    }
    let a: f64 = parts[0].parse().map_err(|_| "invalid left operand")?;
    let b: f64 = parts[2].parse().map_err(|_| "invalid right operand")?;
    match parts[1] {
        "+" => Ok(a + b),
        "-" => Ok(a - b),
        "*" => Ok(a * b),
        "/" => {
            if b == 0.0 {
                Err("division by zero")
            } else {
                Ok(a / b)
            }
        }
        _ => Err("unsupported operator (use + - * /)"),
    }
}

fn drain_signals(theme: &str, count: u64) {
    let mut ev_buf = [0u8; 512];
    loop {
        let n = unsafe { poll_event(ev_buf.as_mut_ptr(), ev_buf.len() as u32) };
        if n <= 0 {
            break;
        }
        let take = (n as usize).min(ev_buf.len());
        if let Ok(s) = std::str::from_utf8(&ev_buf[..take]) {
            if s.contains("\"SIGWINCH\"") {
                let (cols, rows) = current_size();
                write_stdout(&format!("\r\n\x1b[90m[resized -> {cols}x{rows}]\x1b[0m\r\n"));
                print_prompt(theme);
            } else if s.contains("\"SIGINT\"") {
                write_stdout("^C\r\n");
                print_prompt(theme);
            } else if s.contains("\"SIGTERM\"") {
                write_stdout("\r\n\x1b[33m[terminated]\x1b[0m\r\n");
                std::process::exit(0);
            } else {
                let _ = count;
            }
        }
    }
}

fn main() {
    let mut vars: BTreeMap<String, String> = BTreeMap::new();
    let mut count: u64 = 0;
    let mut theme = String::from("amber");
    let mut line_buf = String::new();
    let mut read_buf = [0u8; 256];

    print_banner(&theme, count);
    print_prompt(&theme);

    loop {
        drain_signals(&theme, count);
        let iov = Iovec {
            buf: read_buf.as_mut_ptr() as u32,
            len: read_buf.len() as u32,
        };
        let mut nread: u32 = 0;
        let rc = unsafe { fd_read(0, &iov, 1, &mut nread) };
        if rc == 6 || nread == 0 {
            // WASI EAGAIN (6) triggers Asyncify suspension waiting for stdin delivery.
            continue;
        }
        let chunk = match std::str::from_utf8(&read_buf[..(nread as usize)]) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let mut chars = chunk.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\x1b' {
                // Skip ANSI CSI escape sequences (e.g., arrow keys) cleanly
                if chars.peek() == Some(&'[') {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if ('@'..='~').contains(&c) { break; }
                    }
                }
                continue;
            }
            if ch == '\x7f' || ch == '\x08' {
                if line_buf.pop().is_some() {
                    write_stdout("\x08 \x08");
                }
                continue;
            }
            if ch == '\r' || ch == '\n' {
                write_stdout("\r\n");
                let line = line_buf.trim().to_string();
                line_buf.clear();
                if line.is_empty() {
                    print_prompt(&theme);
                    continue;
                }
                let mut parts = line.splitn(3, ' ');
                let cmd = parts.next().unwrap_or("");
                match cmd {
                    "help" => {
                        write_stdout("\x1b[36mCommands:\x1b[0m help, set <k> <v>, get <k>, vars, count, calc <a> <op> <b>, theme <amber|cyan|green>, size, clear, exit\r\n");
                    }
                    "set" => {
                        if let (Some(k), Some(v)) = (parts.next(), parts.next()) {
                            vars.insert(k.to_string(), v.to_string());
                            write_stdout(&format!("\x1b[32m{k}\x1b[0m = {v}\r\n"));
                        } else {
                            write_stdout("\x1b[31musage: set <key> <value>\x1b[0m\r\n");
                        }
                    }
                    "get" => {
                        let k = parts.next().unwrap_or("");
                        match vars.get(k) {
                            Some(v) => write_stdout(&format!("{v}\r\n")),
                            None => write_stdout(&format!("\x1b[90m({k} unset)\x1b[0m\r\n")),
                        }
                    }
                    "vars" => {
                        if vars.is_empty() {
                            write_stdout("\x1b[90m(no variables set)\x1b[0m\r\n");
                        } else {
                            for (k, v) in &vars {
                                write_stdout(&format!("  \x1b[32m{k}\x1b[0m = {v}\r\n"));
                            }
                        }
                    }
                    "count" => {
                        count += 1;
                        write_stdout(&format!("counter = \x1b[1;32m{count}\x1b[0m\r\n"));
                    }
                    "calc" => {
                        let rest = line.strip_prefix("calc").unwrap_or("").trim();
                        match eval_calc(rest) {
                            Ok(val) => {
                                vars.insert("ans".to_string(), format!("{val}"));
                                write_stdout(&format!("\x1b[1;32m= {val}\x1b[0m\r\n"));
                            }
                            Err(msg) => write_stdout(&format!("\x1b[31m{msg}\x1b[0m\r\n")),
                        }
                    }
                    "theme" => {
                        let next = parts.next().unwrap_or("amber");
                        theme = match next {
                            "cyan" | "green" | "amber" => next.to_string(),
                            _ => "amber".to_string(),
                        };
                        write_stdout(&format!("{}theme set to {theme}\x1b[0m\r\n", accent_code(&theme)));
                    }
                    "size" => {
                        let (cols, rows) = current_size();
                        write_stdout(&format!("{cols}x{rows}\r\n"));
                    }
                    "clear" => {
                        write_stdout("\x1b[2J\x1b[H");
                        print_banner(&theme, count);
                    }
                    "exit" | "quit" => {
                        write_stdout("\x1b[90mbye!\x1b[0m\r\n");
                        return;
                    }
                    _ => {
                        write_stdout(&format!("\x1b[31munknown command: {cmd}\x1b[0m (try 'help')\r\n"));
                    }
                }
                print_prompt(&theme);
            } else {
                line_buf.push(ch);
            }
        }
    }
}
