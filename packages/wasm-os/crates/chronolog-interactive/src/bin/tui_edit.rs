//! Full-Screen VT100 Interactive TUI Text Editor for `@xterm/xterm` + `chronolog/proc-tree`.
//!
//! Blocks natively on WASI `fd_read(0)`, responds to `tty_size()` + `SIGWINCH`, renders crisp
//! ANSI cursor-addressed views with line numbers and status header, and reads/writes files
//! straight on `/mnt` VFS!

use std::fs;
use std::io::{self, Read, Write};

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn tty_size() -> u32;
}

fn get_tty() -> (u16, u16) {
    let packed = unsafe { tty_size() };
    let cols = ((packed >> 16) & 0xffff) as u16;
    let rows = (packed & 0xffff) as u16;
    (if cols > 0 { cols } else { 80 }, if rows > 0 { rows } else { 24 })
}

fn render(path: &str, lines: &[String], dirty: bool, status: &str) {
    let (cols, rows) = get_tty();
    let mut out = io::stdout().lock();
    let dirty_mark = if dirty { " [modified]" } else { "" };
    let header = format!(" CHRONOLOG TUI-EDIT  {path}{dirty_mark}  ({cols}x{rows}) ");
    let pad_len = (cols as usize).saturating_sub(header.len());
    let _ = write!(
        out,
        "\x1b[2J\x1b[H\x1b[1;30;46m{header}{}\x1b[0m\r\n",
        " ".repeat(pad_len)
    );
    let max_body = (rows as usize).saturating_sub(4).max(6);
    for (idx, line) in lines.iter().take(max_body).enumerate() {
        let _ = write!(out, "\x1b[36m{:>3} │\x1b[0m {}\r\n", idx + 1, line);
    }
    if lines.is_empty() {
        let _ = write!(out, "\x1b[90m  ~ (empty buffer — type: a <text> to append, open <path>, w to save)\x1b[0m\r\n");
    }
    let _ = write!(
        out,
        "\x1b[90m{}\x1b[0m\r\n\x1b[33m{}\x1b[0m\r\n\x1b[32medit>\x1b[0m ",
        "─".repeat((cols as usize).min(78)),
        status
    );
    let _ = out.flush();
}

fn main() {
    let mut path = String::from("/mnt/shared/notes.txt");
    let mut lines: Vec<String> = match fs::read_to_string(&path) {
        Ok(content) => content.lines().map(|s| s.to_string()).collect(),
        Err(_) => vec![
            String::from("# Chronolog Collaborative Notes"),
            String::from("Edit with: a <line>, r <n> <text>, d <n>, open <path>, w"),
        ],
    };
    let mut dirty = false;
    let mut status = String::from("Commands: a <text> | r <n> <text> | d <n> | open <path> | w [path] | q");
    render(&path, &lines, dirty, &status);

    let mut stdin = io::stdin();
    let mut pending = String::new();
    let mut chunk = [0u8; 1024];

    loop {
        match stdin.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                pending.push_str(&String::from_utf8_lossy(&chunk[..n]));
                while let Some(pos) = pending.find('\n') {
                    let raw = pending[..pos].trim_end_matches('\r').to_string();
                    pending.drain(..=pos);
                    let trimmed = raw.trim();
                    if trimmed.is_empty() {
                        render(&path, &lines, dirty, &status);
                        continue;
                    }
                    if trimmed == "q" || trimmed == "quit" {
                        let _ = write!(io::stdout(), "\r\n\x1b[33mClosed tui-edit.\x1b[0m\r\n");
                        let _ = io::stdout().flush();
                        return;
                    } else if let Some(rest) = trimmed.strip_prefix("a ") {
                        lines.push(rest.to_string());
                        dirty = true;
                        status = format!("Appended line {}", lines.len());
                    } else if let Some(rest) = trimmed.strip_prefix("r ") {
                        let mut parts = rest.splitn(2, ' ');
                        if let (Some(n_str), Some(text)) = (parts.next(), parts.next()) {
                            if let Ok(n) = n_str.parse::<usize>() {
                                if n >= 1 && n <= lines.len() {
                                    lines[n - 1] = text.to_string();
                                    dirty = true;
                                    status = format!("Replaced line {n}");
                                } else {
                                    status = format!("Line {n} out of range (1..={})", lines.len());
                                }
                            }
                        }
                    } else if let Some(rest) = trimmed.strip_prefix("d ") {
                        if let Ok(n) = rest.trim().parse::<usize>() {
                            if n >= 1 && n <= lines.len() {
                                lines.remove(n - 1);
                                dirty = true;
                                status = format!("Deleted line {n}");
                            } else {
                                status = format!("Line {n} out of range");
                            }
                        }
                    } else if let Some(rest) = trimmed.strip_prefix("open ") {
                        let next_path = rest.trim();
                        if !next_path.is_empty() {
                            path = next_path.to_string();
                            match fs::read_to_string(&path) {
                                Ok(content) => {
                                    lines = content.lines().map(|s| s.to_string()).collect();
                                    dirty = false;
                                    status = format!("Opened {path} ({} lines)", lines.len());
                                }
                                Err(e) => {
                                    lines.clear();
                                    dirty = true;
                                    status = format!("New buffer {path} ({e})");
                                }
                            }
                        }
                    } else if trimmed == "w" || trimmed.starts_with("w ") {
                        let target = trimmed.strip_prefix("w ").map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&path).to_string();
                        path = target.clone();
                        let body = if lines.is_empty() { String::new() } else { format!("{}\n", lines.join("\n")) };
                        match fs::write(&path, &body) {
                            Ok(()) => {
                                dirty = false;
                                status = format!("Saved {} bytes to {path}", body.len());
                            }
                            Err(e) => {
                                status = format!("Save failed: {e}");
                            }
                        }
                    } else if trimmed == "help" {
                        status = String::from("a <text> | r <n> <text> | d <n> | open <path> | w [path] | q");
                    } else {
                        status = format!("Unknown command: {trimmed} (try: a <text>, r 1 <text>, w)");
                    }
                    render(&path, &lines, dirty, &status);
                }
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::Interrupted => {
                continue;
            }
            Err(_) => break,
        }
    }
}
