use chronolog_interactive::{dimensions, mounted_path, next_event, wait};
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Read, Write};
use std::path::PathBuf;

const COLOR_RESET: u8 = 0;
const COLOR_COMMENT: u8 = 1;
const COLOR_STRING: u8 = 2;
const COLOR_NUMBER: u8 = 3;
const COLOR_KEYWORD: u8 = 4;

fn color_code(c: u8) -> &'static str {
    match c {
        COLOR_COMMENT => "\x1b[90m",
        COLOR_STRING => "\x1b[32m",
        COLOR_NUMBER => "\x1b[35m",
        COLOR_KEYWORD => "\x1b[36m",
        _ => "\x1b[0m",
    }
}

#[derive(Clone, Copy, Default)]
struct Cursor {
    row: usize,
    col: usize,
}

struct Editor {
    path: PathBuf,
    lines: Vec<Vec<char>>,
    cursor: Cursor,
    top: usize,
    left: usize,
    dirty: bool,
    confirm_quit: bool,
    search: Option<(Cursor, String)>,
    status: String,
    frame_buf: String,
    color_buf: Vec<u8>,
}

impl Editor {
    fn open(path: PathBuf) -> Self {
        let (body, status) = match fs::read_to_string(&path) {
            Ok(body) => (body, String::new()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => (String::new(), "New file".into()),
            Err(err) => (String::new(), format!("Open failed: {err}")),
        };
        Self {
            path,
            lines: body
                .split('\n')
                .map(|line| line.chars().collect())
                .collect(),
            cursor: Cursor::default(),
            top: 0,
            left: 0,
            dirty: false,
            confirm_quit: false,
            search: None,
            status,
            frame_buf: String::with_capacity(4096),
            color_buf: Vec::with_capacity(256),
        }
    }

    fn search(&mut self) {
        let Some((origin, query)) = &self.search else {
            return;
        };
        self.cursor = *origin;
        let needle: Vec<_> = query.chars().collect();
        if needle.is_empty() {
            return;
        }
        for offset in 0..=self.lines.len() {
            let row = (origin.row + offset) % self.lines.len();
            let start = if offset == 0 { origin.col } else { 0 };
            if let Some(col) = self.lines[row][start..]
                .windows(needle.len())
                .position(|w| w == needle)
            {
                self.cursor = Cursor {
                    row,
                    col: start + col,
                };
                return;
            }
        }
    }

    fn key(&mut self, key: &str) -> bool {
        if let Some((origin, query)) = &mut self.search {
            match key {
                "\x1b" => {
                    self.cursor = *origin;
                    self.search = None;
                }
                "\r" | "\n" => self.search = None,
                "\x7f" | "\x08" => {
                    query.pop();
                    self.search();
                }
                _ if key.chars().count() == 1 && !key.chars().any(char::is_control) => {
                    query.push_str(key);
                    self.search();
                }
                _ => {}
            }
            return true;
        }

        let Cursor { row, col } = self.cursor;
        let already_warned = self.confirm_quit;
        self.confirm_quit = false;
        match key {
            "\x11" if !self.dirty || already_warned => return false,
            "\x11" => {
                self.confirm_quit = true;
                self.status = "Unsaved changes. Press Ctrl+Q again to quit.".into();
            }
            "\x13" => {
                let body = self
                    .lines
                    .iter()
                    .map(|line| line.iter().collect::<String>())
                    .collect::<Vec<_>>()
                    .join("\n");
                self.status = match fs::write(&self.path, &body) {
                    Ok(()) => {
                        self.dirty = false;
                        format!("Saved {} bytes", body.len())
                    }
                    Err(err) => format!("Save failed: {err}"),
                };
            }
            "\x06" => self.search = Some((self.cursor, String::new())),
            "\x1b[A" => self.cursor.row = row.saturating_sub(1),
            "\x1b[B" => self.cursor.row = (row + 1).min(self.lines.len() - 1),
            "\x1b[5~" => self.cursor.row = row.saturating_sub(dimensions().1.saturating_sub(2)),
            "\x1b[6~" => {
                self.cursor.row = (row + dimensions().1.saturating_sub(2)).min(self.lines.len() - 1)
            }
            "\x1b[D" if col > 0 => self.cursor.col -= 1,
            "\x1b[D" if row > 0 => {
                self.cursor.row -= 1;
                self.cursor.col = self.lines[row - 1].len();
            }
            "\x1b[C" if col < self.lines[row].len() => self.cursor.col += 1,
            "\x1b[C" if row + 1 < self.lines.len() => {
                self.cursor.row += 1;
                self.cursor.col = 0;
            }
            "\x1b[H" | "\x1bOH" | "\x1b[1~" | "\x1b[7~" => self.cursor.col = 0,
            "\x1b[F" | "\x1bOF" | "\x1b[4~" | "\x1b[8~" => self.cursor.col = self.lines[row].len(),
            "\x7f" | "\x08" if col > 0 => {
                self.lines[row].remove(col - 1);
                self.cursor.col -= 1;
                self.dirty = true;
            }
            "\x7f" | "\x08" if row > 0 => {
                let line = self.lines.remove(row);
                self.cursor = Cursor {
                    row: row - 1,
                    col: self.lines[row - 1].len(),
                };
                self.lines[row - 1].extend(line);
                self.dirty = true;
            }
            "\x1b[3~" if col < self.lines[row].len() => {
                self.lines[row].remove(col);
                self.dirty = true;
            }
            "\x1b[3~" if row + 1 < self.lines.len() => {
                let next = self.lines.remove(row + 1);
                self.lines[row].extend(next);
                self.dirty = true;
            }
            "\r" | "\n" => {
                let end = self.lines[row].split_off(col);
                self.lines.insert(row + 1, end);
                self.cursor = Cursor {
                    row: row + 1,
                    col: 0,
                };
                self.dirty = true;
            }
            _ if key == "\t"
                || (key.chars().count() == 1 && !key.chars().any(char::is_control)) =>
            {
                self.lines[row].insert(col, key.chars().next().unwrap());
                self.cursor.col += 1;
                self.dirty = true;
            }
            _ => {}
        }
        self.cursor.col = self.cursor.col.min(self.lines[self.cursor.row].len());
        true
    }

    fn draw(&mut self) {
        let (cols, rows) = dimensions();
        let body = rows.saturating_sub(2).max(1);
        let width = cols.max(1);
        let Cursor { row, col } = self.cursor;
        self.top = self.top.min(row).max((row + 1).saturating_sub(body));
        self.left = self.left.min(col).max((col + 1).saturating_sub(width));
        let ext = self
            .path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("");
        self.frame_buf.clear();
        self.frame_buf.push_str("\x1b[?25l\x1b[2J\x1b[H");
        for index in self.top..self.top + body {
            let mut active_color = COLOR_RESET;
            if let Some(line) = self.lines.get(index) {
                highlight_into(line, ext, &mut self.color_buf);
                let start = self.left.min(line.len());
                let end = (start + width).min(line.len());
                for i in start..end {
                    let color = self.color_buf[i];
                    if color != active_color {
                        self.frame_buf.push_str(color_code(color));
                        active_color = color;
                    }
                    let c = line[i];
                    self.frame_buf.push(if c.is_control() { ' ' } else { c });
                }
            } else {
                self.frame_buf.push_str("\x1b[90m~");
                active_color = COLOR_COMMENT;
            }
            if active_color != COLOR_RESET {
                self.frame_buf.push_str("\x1b[0m");
            }
            self.frame_buf.push_str("\r\n");
        }
        let title = format!(
            " kilo {}{}  {}x{}  Ln {}, Col {} ",
            self.path.display(),
            if self.dirty { " [+]" } else { "" },
            cols,
            rows,
            row + 1,
            col + 1
        );
        self.frame_buf.push_str("\x1b[7m");
        for c in title.chars().filter(|c| !c.is_control()).take(width) {
            self.frame_buf.push(c);
        }
        self.frame_buf.push_str("\x1b[0m\r\n");
        match &self.search {
            Some((_, query)) => {
                let status = format!("Search: {query}  (Enter confirms, Esc cancels)");
                for c in status.chars().filter(|c| !c.is_control()).take(width) {
                    self.frame_buf.push(c);
                }
            }
            None if self.status.is_empty() => {
                for c in "Ctrl+S Save | Ctrl+F Find | Ctrl+Q Quit"
                    .chars()
                    .take(width)
                {
                    self.frame_buf.push(c);
                }
            }
            None => {
                for c in self.status.chars().filter(|c| !c.is_control()).take(width) {
                    self.frame_buf.push(c);
                }
            }
        }
        let _ = write!(
            self.frame_buf,
            "\x1b[{};{}H\x1b[?25h",
            row - self.top + 1,
            col - self.left + 1
        );
        let mut out = io::stdout().lock();
        let _ = out.write_all(self.frame_buf.as_bytes());
        let _ = out.flush();
    }
}

fn is_keyword(chars: &[char]) -> bool {
    if chars.len() < 2 || chars.len() > 9 {
        return false;
    }
    let mut buf = [0u8; 9];
    for (idx, &ch) in chars.iter().enumerate() {
        if !ch.is_ascii() {
            return false;
        }
        buf[idx] = ch as u8;
    }
    matches!(
        &buf[..chars.len()],
        b"fn" | b"let" | b"mut" | b"pub" | b"struct" | b"enum" | b"impl" | b"use"
            | b"match" | b"mod" | b"trait" | b"const" | b"static" | b"async" | b"await"
            | b"return" | b"if" | b"else" | b"for" | b"while" | b"in" | b"break"
            | b"continue" | b"loop" | b"new" | b"class" | b"function" | b"var"
            | b"import" | b"export" | b"default" | b"from" | b"interface" | b"type"
            | b"extends" | b"private" | b"public" | b"def" | b"elif" | b"pass"
            | b"yield" | b"None" | b"True" | b"False" | b"int" | b"char" | b"void"
            | b"double" | b"float" | b"typedef" | b"include" | b"switch" | b"case"
            | b"sizeof" | b"true" | b"false" | b"null"
    )
}

fn highlight_into(line: &[char], ext: &str, colors: &mut Vec<u8>) {
    colors.clear();
    colors.resize(line.len(), COLOR_RESET);
    let hash_comment = matches!(ext, "py" | "md" | "markdown");
    let slash_comment = matches!(ext, "rs" | "js" | "ts" | "c" | "h" | "cpp");
    let mut i = 0;
    while i < line.len() {
        let start = i;
        let c = line[i];
        i += 1;
        let color = if (c == '#' && hash_comment)
            || (c == '/' && slash_comment && line.get(i) == Some(&'/'))
        {
            i = line.len();
            COLOR_COMMENT
        } else if matches!(c, '"' | '\'' | '`') {
            while i < line.len() {
                let next = line[i];
                i += 1;
                if next == c {
                    break;
                }
                if next == '\\' && i < line.len() {
                    i += 1;
                }
            }
            COLOR_STRING
        } else if c.is_ascii_digit() {
            while i < line.len()
                && (line[i].is_ascii_alphanumeric() || matches!(line[i], '.' | '_'))
            {
                i += 1;
            }
            COLOR_NUMBER
        } else if c.is_alphabetic() || c == '_' {
            while i < line.len() && (line[i].is_alphanumeric() || line[i] == '_') {
                i += 1;
            }
            if is_keyword(&line[start..i]) {
                COLOR_KEYWORD
            } else {
                COLOR_RESET
            }
        } else {
            COLOR_RESET
        };
        if color != COLOR_RESET {
            colors[start..i].fill(color);
        }
    }
}

fn next_key(bytes: &[u8], searching: bool) -> Option<usize> {
    let b = *bytes.first()?;
    if b == 27 && matches!(bytes.get(1), Some(b'[' | b'O')) {
        return bytes
            .iter()
            .skip(2)
            .position(|b| (0x40..=0x7e).contains(b))
            .map(|end| end + 3);
    }
    if b == 27 && bytes.len() == 1 && !searching {
        return None;
    }
    let width = match b {
        0..=127 => 1,
        0xc2..=0xdf => 2,
        0xe0..=0xef => 3,
        0xf0..=0xf4 => 4,
        _ => 1,
    };
    (bytes.len() >= width).then_some(width)
}

fn main() {
    let arg = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "/mnt/untitled.txt".into());
    let Some(path) = mounted_path(&arg) else {
        eprintln!("kilo: expected a file under /mnt");
        return;
    };
    let mut editor = Editor::open(path);
    let mut pending = Vec::new();
    let mut chunk = [0u8; 1024];
    let mut previous_cr = false;
    print!("\x1b[?1049h");
    editor.draw();
    'run: loop {
        wait();
        let mut redraw = false;
        while let Some(event) = next_event() {
            match event.signal() {
                "SIGTERM" | "SIGKILL" => break 'run,
                "SIGWINCH" => redraw = true,
                "SIGINT" => {
                    editor.search = None;
                    pending.clear();
                    editor.status = "^C".into();
                    redraw = true;
                }
                _ => {}
            }
        }
        if redraw {
            editor.draw();
        }
        let n = match io::stdin().read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) =>
            {
                continue
            }
            Err(_) => break,
        };
        pending.extend_from_slice(&chunk[..n]);
        let mut used = 0;
        while let Some(len) = next_key(&pending[used..], editor.search.is_some()) {
            if let Ok(key) = std::str::from_utf8(&pending[used..used + len]) {
                if !(previous_cr && key == "\n") && !editor.key(key) {
                    break 'run;
                }
                previous_cr = key == "\r";
            }
            used += len;
        }
        pending.drain(..used);
        if pending.len() > 32 {
            pending.clear();
        }
        editor.draw();
    }
    print!("\x1b[?25h\x1b[?1049l");
    let _ = io::stdout().flush();
}
