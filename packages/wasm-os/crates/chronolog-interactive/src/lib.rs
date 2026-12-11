//! Shared std-only host bindings and flat JSON event decoding for the interactive guests.
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn await_input(timeout: i32) -> i32;
    fn poll_event(ptr: *mut u8, cap: usize) -> i32;
    fn read_last_out(ptr: *mut u8, cap: usize) -> i32;
    fn present_frame(ptr: *const u8, len: usize) -> i32;
    fn tty_size() -> u32;
}

thread_local! {
    static EVENT_BUF: RefCell<Vec<u8>> = RefCell::new(vec![0u8; 4096]);
}

pub fn dimensions() -> (usize, usize) {
    let size = unsafe { tty_size() };
    if size == 0 {
        (80, 24)
    } else {
        ((size >> 16) as usize, (size & 65535) as usize)
    }
}

pub fn next_event() -> Option<Event> {
    EVENT_BUF.with(|cell| {
        let mut buffer = cell.borrow_mut();
        if buffer.len() < 4096 {
            buffer.resize(4096, 0);
        }
        let len = unsafe { poll_event(buffer.as_mut_ptr(), buffer.len()) };
        if len <= 0 {
            return None;
        }
        let needed = len as usize;
        if needed > buffer.len() {
            buffer.resize(needed, 0);
            if unsafe { read_last_out(buffer.as_mut_ptr(), needed) } != len {
                return None;
            }
        }
        let parsed = Event::parse(std::str::from_utf8(&buffer[..needed]).ok()?)?;
        if let Some(data) = parsed.fields.get("data") {
            if let Some(event) = Event::parse(data) {
                return Some(event);
            }
        }
        Some(parsed)
    })
}

pub fn wait() {
    while unsafe { await_input(0) } == 0 {}
}

pub fn present(frame: &str) {
    unsafe {
        present_frame(frame.as_ptr(), frame.len());
    }
}

pub fn mounted_path(path: &str) -> Option<PathBuf> {
    let path = Path::new(path);
    let path = if path.is_absolute() {
        path.to_owned()
    } else {
        Path::new("/mnt").join(path)
    };
    (path.starts_with("/mnt")
        && path != Path::new("/mnt")
        && !path
            .components()
            .any(|part| matches!(part, Component::ParentDir)))
    .then_some(path)
}

#[derive(Default)]
pub struct Event {
    fields: BTreeMap<String, String>,
}

impl Event {
    pub fn get(&self, key: &str) -> &str {
        self.fields.get(key).map_or("", String::as_str)
    }

    pub fn number(&self, key: &str) -> Option<f64> {
        self.get(key).parse::<f64>().ok().filter(|n| n.is_finite())
    }

    pub fn action(&self) -> &str {
        ["type", "action", "op", "kind"]
            .into_iter()
            .map(|key| self.get(key))
            .find(|value| !value.is_empty())
            .unwrap_or("")
    }

    pub fn signal(&self) -> &str {
        let signal = self.get("signal");
        if signal.is_empty() && self.get("kind") == "signal" {
            self.get("data")
        } else {
            signal
        }
    }

    fn parse(mut input: &str) -> Option<Self> {
        input = input.trim().strip_prefix('{')?.trim_start();
        let mut event = Self::default();
        while !input.starts_with('}') {
            let key = string(&mut input)?;
            input = input.trim_start().strip_prefix(':')?.trim_start();
            let value = if input.starts_with('"') {
                string(&mut input)?
            } else {
                // Capture nested objects/arrays intact and skip quoted delimiters.
                let original = input;
                let mut depth = 0usize;
                while let Some(c) = input.chars().next() {
                    match c {
                        ']' | '}' | ',' if depth == 0 => break,
                        '{' | '[' => depth += 1,
                        '}' | ']' => depth -= 1,
                        '"' => {
                            string(&mut input)?;
                            continue;
                        }
                        _ => {}
                    }
                    input = &input[c.len_utf8()..];
                }
                original[..original.len() - input.len()].trim().to_owned()
            };
            event.fields.insert(key, value);
            input = input.trim_start();
            if let Some(rest) = input.strip_prefix(',') {
                input = rest.trim_start();
            } else {
                break;
            }
        }
        (input.strip_prefix('}')?.trim().is_empty()).then_some(event)
    }
}

fn string(input: &mut &str) -> Option<String> {
    let s = input.strip_prefix('"')?;
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            *input = &s[i + 1..];
            return Some(s[..i].to_owned());
        }
        if b == b'\\' || b < b' ' {
            break;
        }
        i += 1;
    }
    let mut out = String::with_capacity(i + 16);
    out.push_str(&s[..i]);
    *input = &s[i..];
    loop {
        let c = input.chars().next()?;
        *input = &input[c.len_utf8()..];
        match c {
            '"' => return Some(out),
            '\\' => {
                let escape = input.as_bytes().first()?;
                if !escape.is_ascii() {
                    return None;
                }
                *input = &input[1..];
                out.push(match escape {
                    b'"' => '"',
                    b'\\' => '\\',
                    b'/' => '/',
                    b'n' => '\n',
                    b'r' => '\r',
                    b't' => '\t',
                    b'b' => '\u{8}',
                    b'f' => '\u{c}',
                    b'u' => {
                        let high = hex(input)?;
                        let code = if (0xd800..=0xdbff).contains(&high) {
                            *input = input.strip_prefix("\\u")?;
                            let low = hex(input)?;
                            if !(0xdc00..=0xdfff).contains(&low) {
                                return None;
                            }
                            0x10000 + ((high - 0xd800) << 10) + low - 0xdc00
                        } else {
                            high
                        };
                        char::from_u32(code)?
                    }
                    _ => return None,
                });
            }
            c if c < ' ' => return None,
            c => out.push(c),
        }
    }
}

fn hex(input: &mut &str) -> Option<u32> {
    let value = u32::from_str_radix(input.get(..4)?, 16).ok()?;
    *input = &input[4..];
    Some(value)
}

pub fn write_quoted(out: &mut String, text: &str) {
    use std::fmt::Write;
    out.push('"');
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\\' || b < b' ' {
            if i > start {
                out.push_str(&text[start..i]);
            }
            match b {
                b'"' => out.push_str("\\\""),
                b'\\' => out.push_str("\\\\"),
                _ => {
                    let _ = write!(out, "\\u{:04x}", b as u32);
                }
            }
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    if start < bytes.len() {
        out.push_str(&text[start..]);
    }
    out.push('"');
}

pub fn quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    write_quoted(&mut out, text);
    out
}
