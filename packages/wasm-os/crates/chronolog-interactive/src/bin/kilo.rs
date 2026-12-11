use chronolog_interactive::{dimensions, mounted_path, next_event, wait};
use std::fs;
use std::io::{self, Read, Write};
use std::path::PathBuf;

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
        let mut out = io::stdout().lock();
        let _ = write!(out, "\x1b[?25l\x1b[2J\x1b[H");
        for index in self.top..self.top + body {
            if let Some(line) = self.lines.get(index) {
                let colors = highlight(line, ext);
                for (i, c) in line.iter().enumerate().skip(self.left).take(width) {
                    let display = if c.is_control() { ' ' } else { *c };
                    let _ = write!(out, "{}{display}", colors[i]);
                }
            } else {
                let _ = write!(out, "\x1b[90m~");
            }
            let _ = write!(out, "\x1b[0m\r\n");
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
        let status = match &self.search {
            Some((_, query)) => format!("Search: {query}  (Enter confirms, Esc cancels)"),
            None if self.status.is_empty() => "Ctrl+S Save | Ctrl+F Find | Ctrl+Q Quit".into(),
            None => self.status.clone(),
        };
        let safe = |s: &str| {
            s.chars()
                .filter(|c| !c.is_control())
                .take(width)
                .collect::<String>()
        };
        let _ = write!(
            out,
            "\x1b[7m{}\x1b[0m\r\n{}\x1b[{};{}H\x1b[?25h",
            safe(&title),
            safe(&status),
            row - self.top + 1,
            col - self.left + 1
        );
        let _ = out.flush();
    }
}

fn highlight(line: &[char], ext: &str) -> Vec<&'static str> {
    let mut colors = vec!["\x1b[0m"; line.len()];
    let hash_comment = matches!(ext, "py" | "md" | "markdown");
    let mut i = 0;
    while i < line.len() {
        let start = i;
        let c = line[i];
        i += 1;
        let color = if (c == '#' && hash_comment)
            || (c == '/'
                && line.get(i) == Some(&'/')
                && matches!(ext, "rs" | "js" | "ts" | "c" | "h" | "cpp"))
        {
            i = line.len();
            "\x1b[90m"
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
            "\x1b[32m"
        } else if c.is_ascii_digit() {
            while i < line.len()
                && (line[i].is_ascii_alphanumeric() || matches!(line[i], '.' | '_'))
            {
                i += 1;
            }
            "\x1b[35m"
        } else if c.is_alphabetic() || c == '_' {
            while i < line.len() && (line[i].is_alphanumeric() || line[i] == '_') {
                i += 1;
            }
            let word: String = line[start..i].iter().collect();
            if "fn let mut pub struct enum impl use match mod trait const static async await return if else for while in break continue loop new class function var import export default from interface type extends private public def elif pass yield None True False int char void double float typedef include switch case sizeof true false null".split_whitespace().any(|keyword| keyword == word) {
                "\x1b[36m"
            } else { "\x1b[0m" }
        } else {
            "\x1b[0m"
        };
        colors[start..i].fill(color);
    }
    colors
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
