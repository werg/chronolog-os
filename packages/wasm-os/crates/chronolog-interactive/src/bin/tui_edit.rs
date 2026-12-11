//! Full-Screen VT100 Interactive TUI Text Editor for `@xterm/xterm` + `chronolog/proc-tree`.
//!
//! Blocks natively on WASI `fd_read(0)`, responds to `tty_size()` + `SIGWINCH`, renders crisp
//! ANSI cursor-addressed views with line numbers and status header, and reads/writes files
//! straight on `/mnt` VFS!

use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read, Write};

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn tty_size() -> u32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
}

fn get_tty() -> (u16, u16) {
    let packed = unsafe { tty_size() };
    let cols = ((packed >> 16) & 0xffff) as u16;
    let rows = (packed & 0xffff) as u16;
    (if cols > 0 { cols } else { 80 }, if rows > 0 { rows } else { 24 })
}

fn render(buf: &mut String, path: &str, lines: &[String], cursor: usize, scroll: usize, dirty: bool, status: &str, cmd_buf: &str) {
    let (cols, rows) = get_tty();
    buf.clear();
    let dirty_mark = if dirty { " [modified]" } else { "" };
    buf.push_str("\x1b[2J\x1b[H\x1b[1;30;46m");
    let header_start = buf.len();
    let _ = write!(buf, " CHRONOLOG TUI-EDIT  {path}{dirty_mark}  L{}/{}  ({cols}x{rows}) ", cursor + 1, lines.len().max(1));
    let header_len = buf.len() - header_start;
    let pad_len = (cols as usize).saturating_sub(header_len);
    for _ in 0..pad_len {
        buf.push(' ');
    }
    buf.push_str("\x1b[0m\r\n");
    let max_body = (rows as usize).saturating_sub(4).max(6);
    for (idx, line) in lines.iter().enumerate().skip(scroll).take(max_body) {
        if idx == cursor {
            let _ = write!(buf, "\x1b[1;33m▸{:>2} │\x1b[0m \x1b[1m{}\x1b[0m\r\n", idx + 1, line);
        } else {
            let _ = write!(buf, "\x1b[36m{:>3} │\x1b[0m {}\r\n", idx + 1, line);
        }
    }
    if lines.is_empty() {
        buf.push_str("\x1b[90m  ~ (empty buffer — type: a <text> to append, open <path>, w or Ctrl+S to save)\x1b[0m\r\n");
    }
    buf.push_str("\x1b[90m");
    for _ in 0..(cols as usize).min(78) {
        buf.push('─');
    }
    let _ = write!(
        buf,
        "\x1b[0m\r\n\x1b[33m{status}\x1b[0m\r\n\x1b[32medit>\x1b[0m {cmd_buf}"
    );
    let mut out = io::stdout().lock();
    let _ = out.write_all(buf.as_bytes());
    let _ = out.flush();
}

fn main() {
    let mut path = String::from("/mnt/shared/notes.txt");
    let mut lines: Vec<String> = match fs::read_to_string(&path) {
        Ok(content) => content.lines().map(|s| s.to_string()).collect(),
        Err(_) => vec![
            String::from("# Chronolog Collaborative Notes"),
            String::from("Edit with: a <line>, r <n> <text>, d <n>, open <path>, w, arrows, Ctrl+S"),
        ],
    };
    let mut dirty = false;
    let mut cursor: usize = 0;
    let mut scroll: usize = 0;
    let mut status = String::from("↑/↓ move | Ctrl+S save | a <text> | r <n> <text> | d <n> | open <path> | w | q");
    let mut pending = String::new();
    let mut frame_buf = String::with_capacity(2048);
    render(&mut frame_buf, &path, &lines, cursor, scroll, dirty, &status, &pending);

    let mut stdin = io::stdin();
    let mut chunk = [0u8; 1024];
    let mut ev_buf = [0u8; 512];

    let save_buf = |target_path: &str, buf_lines: &[String]| -> Result<usize, io::Error> {
        let body = if buf_lines.is_empty() { String::new() } else { format!("{}\n", buf_lines.join("\n")) };
        fs::write(target_path, &body)?;
        Ok(body.len())
    };

    loop {
        let mut signal_redraw = false;
        loop {
            let en = unsafe { poll_event(ev_buf.as_mut_ptr(), ev_buf.len() as u32) };
            if en <= 0 { break; }
            let take = (en as usize).min(ev_buf.len());
            if let Ok(ev) = std::str::from_utf8(&ev_buf[..take]) {
                if ev.contains("\"SIGTERM\"") || ev.contains("\"SIGKILL\"") {
                    return;
                }
                if ev.contains("\"SIGINT\"") {
                    pending.clear();
                    status = String::from("^C cleared input");
                    signal_redraw = true;
                }
                if ev.contains("\"SIGWINCH\"") {
                    signal_redraw = true;
                }
            }
        }
        if signal_redraw {
            render(&mut frame_buf, &path, &lines, cursor, scroll, dirty, &status, &pending);
        }

        match stdin.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let s = String::from_utf8_lossy(&chunk[..n]);
                let bytes = s.as_bytes();
                let mut i = 0usize;
                let mut redraw = false;
                while i < bytes.len() {
                    if bytes[i] == 0x1b && i + 2 < bytes.len() && bytes[i + 1] == b'[' {
                        let (_, rows) = get_tty();
                        let max_body = (rows as usize).saturating_sub(4).max(6);
                        match bytes[i + 2] {
                            b'A' => {
                                cursor = cursor.saturating_sub(1);
                                if cursor < scroll { scroll = cursor; }
                                redraw = true;
                            }
                            b'B' => {
                                if !lines.is_empty() {
                                    cursor = (cursor + 1).min(lines.len() - 1);
                                    if cursor >= scroll + max_body { scroll = cursor + 1 - max_body; }
                                }
                                redraw = true;
                            }
                            _ => {}
                        }
                        i += 3;
                        continue;
                    }
                    let b = bytes[i];
                    i += 1;
                    match b {
                        0x13 => { // Ctrl+S save
                            match save_buf(&path, &lines) {
                                Ok(len) => { dirty = false; status = format!("Saved {len} bytes to {path}"); }
                                Err(e) => { status = format!("Save failed: {e}"); }
                            }
                            redraw = true;
                        }
                        0x11 => { // Ctrl+Q quit
                            let _ = write!(io::stdout(), "\r\n\x1b[33mClosed tui-edit.\x1b[0m\r\n");
                            let _ = io::stdout().flush();
                            return;
                        }
                        0x7f | 0x08 => {
                            pending.pop();
                            redraw = true;
                        }
                        b'\r' | b'\n' => {
                            let raw = pending.trim().to_string();
                            pending.clear();
                            if raw.is_empty() {
                                redraw = true;
                                continue;
                            }
                            if raw == "q" || raw == "quit" {
                                let _ = write!(io::stdout(), "\r\n\x1b[33mClosed tui-edit.\x1b[0m\r\n");
                                let _ = io::stdout().flush();
                                return;
                            } else if let Some(rest) = raw.strip_prefix("a ") {
                                lines.push(rest.to_string());
                                cursor = lines.len().saturating_sub(1);
                                dirty = true;
                                status = format!("Appended line {}", lines.len());
                            } else if let Some(rest) = raw.strip_prefix("r ") {
                                let mut parts = rest.splitn(2, ' ');
                                if let (Some(n_str), Some(text)) = (parts.next(), parts.next()) {
                                    if let Ok(line_no) = n_str.parse::<usize>() {
                                        if line_no >= 1 && line_no <= lines.len() {
                                            lines[line_no - 1] = text.to_string();
                                            cursor = line_no - 1;
                                            dirty = true;
                                            status = format!("Replaced line {line_no}");
                                        } else {
                                            status = format!("Line {line_no} out of range (1..={})", lines.len());
                                        }
                                    }
                                }
                            } else if let Some(rest) = raw.strip_prefix("d ") {
                                if let Ok(line_no) = rest.trim().parse::<usize>() {
                                    if line_no >= 1 && line_no <= lines.len() {
                                        lines.remove(line_no - 1);
                                        cursor = cursor.min(lines.len().saturating_sub(1));
                                        dirty = true;
                                        status = format!("Deleted line {line_no}");
                                    } else {
                                        status = format!("Line {line_no} out of range");
                                    }
                                }
                            } else if let Some(rest) = raw.strip_prefix("open ") {
                                let next_path = rest.trim();
                                if !next_path.is_empty() {
                                    path = next_path.to_string();
                                    match fs::read_to_string(&path) {
                                        Ok(content) => {
                                            lines = content.lines().map(|l| l.to_string()).collect();
                                            cursor = 0; scroll = 0; dirty = false;
                                            status = format!("Opened {path} ({} lines)", lines.len());
                                        }
                                        Err(e) => {
                                            lines.clear(); cursor = 0; scroll = 0; dirty = true;
                                            status = format!("New buffer {path} ({e})");
                                        }
                                    }
                                }
                            } else if raw == "w" || raw.starts_with("w ") {
                                let target = raw.strip_prefix("w ").map(str::trim).filter(|t| !t.is_empty()).unwrap_or(&path).to_string();
                                path = target;
                                match save_buf(&path, &lines) {
                                    Ok(len) => { dirty = false; status = format!("Saved {len} bytes to {path}"); }
                                    Err(e) => { status = format!("Save failed: {e}"); }
                                }
                            } else if raw == "help" {
                                status = String::from("↑/↓ move | Ctrl+S save | a <text> | r <n> <text> | d <n> | open <path> | w | q");
                            } else {
                                status = format!("Unknown command: {raw} (try: a <text>, r 1 <text>, w)");
                            }
                            let (_, rows) = get_tty();
                            let max_body = (rows as usize).saturating_sub(4).max(6);
                            if cursor >= scroll + max_body { scroll = cursor + 1 - max_body; }
                            if cursor < scroll { scroll = cursor; }
                            redraw = true;
                        }
                        c if c >= 0x20 => {
                            pending.push(c as char);
                            redraw = true;
                        }
                        _ => {}
                    }
                }
                if redraw {
                    render(&mut frame_buf, &path, &lines, cursor, scroll, dirty, &status, &pending);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::Interrupted => {
                continue;
            }
            Err(_) => break,
        }
    }
}
