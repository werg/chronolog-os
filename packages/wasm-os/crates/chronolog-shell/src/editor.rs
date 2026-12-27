//! The line editor of an interactive shell, apart from the terminal: keys change a line, and `draw` gives
//! what is written to show it.

/// How many columns a character takes.
pub fn width(c: char) -> usize {
    let c = u32::from(c);
    let within = |ranges: &[(u32, u32)]| ranges.iter().any(|&(from, to)| (from..=to).contains(&c));
    if c < 0x300 { 1 }
    else if within(&[(0x300, 0x36f), (0x483, 0x489), (0x591, 0x5bd), (0x610, 0x61a), (0x64b, 0x65f), (0xe31, 0xe31), (0xe34, 0xe3a),
        (0x1ab0, 0x1aff), (0x1dc0, 0x1dff), (0x200b, 0x200f), (0x20d0, 0x20ff), (0xfe00, 0xfe0f), (0xfe20, 0xfe2f), (0x1f3fb, 0x1f3ff), (0xe0100, 0xe01ef)]) { 0 }
    else if within(&[(0x1100, 0x115f), (0x231a, 0x231b), (0x23e9, 0x23ec), (0x23f0, 0x23f0), (0x23f3, 0x23f3), (0x25fd, 0x25fe), (0x2614, 0x2615),
        (0x2648, 0x2653), (0x267f, 0x267f), (0x2693, 0x2693), (0x26a1, 0x26a1), (0x26aa, 0x26ab), (0x26bd, 0x26be), (0x26c4, 0x26c5), (0x26ce, 0x26ce),
        (0x26d4, 0x26d4), (0x26ea, 0x26ea), (0x26f2, 0x26f5), (0x26fa, 0x26fd), (0x2705, 0x2705), (0x270a, 0x270b), (0x2728, 0x2728), (0x274c, 0x274e),
        (0x2753, 0x2757), (0x2795, 0x2797), (0x27b0, 0x27bf), (0x2b1b, 0x2b1c), (0x2b50, 0x2b55), (0x2e80, 0x303e), (0x3041, 0x33ff), (0x3400, 0x4dbf),
        (0x4e00, 0x9fff), (0xa000, 0xa4cf), (0xa960, 0xa97f), (0xac00, 0xd7a3), (0xf900, 0xfaff), (0xfe10, 0xfe19), (0xfe30, 0xfe6f), (0xff00, 0xff60),
        (0xffe0, 0xffe6), (0x16fe0, 0x18cff), (0x1b000, 0x1b2ff), (0x1f004, 0x1f004), (0x1f0cf, 0x1f0cf), (0x1f18e, 0x1f19a), (0x1f200, 0x1f2ff),
        (0x1f300, 0x1f64f), (0x1f680, 0x1f6ff), (0x1f7e0, 0x1f7eb), (0x1f900, 0x1f9ff), (0x1fa70, 0x1faff), (0x20000, 0x3fffd)]) { 2 }
    else { 1 }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
    Char(char),
    /// Ctrl with a letter, as the byte: 1 is Ctrl-A.
    Ctrl(u8),
    Alt(char),
    Enter,
    Tab,
    Backspace,
    Delete,
    Left,
    Right,
    Up,
    Down,
    Home,
    End,
    WordLeft,
    WordRight,
    /// Text that was pasted, which is inserted as it is.
    Paste(String),
    Other,
}

/// The key that `first` begins; `next` gives the bytes that follow it.
pub fn key(first: u8, next: &mut impl FnMut() -> Option<u8>) -> Key {
    match first {
        b'\r' | b'\n' => Key::Enter,
        b'\t' => Key::Tab,
        0x7f | 8 => Key::Backspace,
        0x1b => escape(next),
        1..=31 => Key::Ctrl(first),
        _ => {
            let more = match first { 0xc0..=0xdf => 1, 0xe0..=0xef => 2, 0xf0..=0xf7 => 3, _ => 0 };
            let mut bytes = vec![first];
            for _ in 0..more { bytes.extend(next()); }
            String::from_utf8_lossy(&bytes).chars().next().map_or(Key::Other, Key::Char)
        }
    }
}

fn escape(next: &mut impl FnMut() -> Option<u8>) -> Key {
    match next() {
        Some(b'[' | b'O') => {
            let mut params = String::new();
            let last = loop {
                match next() {
                    Some(b @ (b'0'..=b'9' | b';')) => params.push(char::from(b)),
                    Some(b) => break b,
                    None => return Key::Other,
                }
            };
            let ctrl = params.ends_with(";5") || params.ends_with(";3");
            match (last, params.as_str()) {
                (b'A', _) => Key::Up,
                (b'B', _) => Key::Down,
                (b'C', _) => if ctrl { Key::WordRight } else { Key::Right },
                (b'D', _) => if ctrl { Key::WordLeft } else { Key::Left },
                (b'H', _) | (b'~', "1" | "7") => Key::Home,
                (b'F', _) | (b'~', "4" | "8") => Key::End,
                (b'~', "3") => Key::Delete,
                (b'~', "200") => Key::Paste(paste(next)),
                _ => Key::Other,
            }
        }
        Some(0x7f | 8) => Key::Alt('\x7f'),
        Some(b) if b.is_ascii_graphic() => Key::Alt(char::from(b)),
        _ => Key::Other,
    }
}

/// What comes until the paste ends.
fn paste(next: &mut impl FnMut() -> Option<u8>) -> String {
    const END: &[u8] = b"\x1b[201~";
    let mut bytes = Vec::new();
    while !bytes.ends_with(END) {
        let Some(b) = next() else { break };
        bytes.push(b);
    }
    if bytes.ends_with(END) { bytes.truncate(bytes.len() - END.len()); }
    String::from_utf8_lossy(&bytes).replace("\r\n", "\n").replace('\r', "\n")
}

/// What the line's holder is to do after a key.
#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Edit,
    Accept,
    /// Ctrl-D on an empty line.
    Eof,
    /// Ctrl-C.
    Cancel,
    Complete,
    ClearScreen,
}

struct Search {
    pattern: String,
    at: usize,
    failed: bool,
}

#[derive(Default)]
pub struct Editor {
    pub chars: Vec<char>,
    pub at: usize,
    history: Vec<String>,
    /// Which entry is shown; `history.len()` is the new line.
    entry: usize,
    /// Lines of the history as they were changed here, and the new one.
    edited: std::collections::BTreeMap<usize, Vec<char>>,
    pub kill: Vec<char>,
    killed: bool,
    search: Option<Search>,
    /// The key before was a Tab that found several.
    pub tabbed: bool,
    /// The row of the cursor below the one where the prompt begins, as last drawn.
    row: usize,
    /// What was written after the last clearing, where the cursor was left at its end.
    shown: Option<String>,
    /// The row where the line ended then.
    last_row: usize,
}

fn word_char(c: char) -> bool { c.is_alphanumeric() }

impl Editor {
    pub fn new(history: Vec<String>, kill: Vec<char>) -> Self {
        Self { entry: history.len(), history, kill, ..Self::default() }
    }

    pub fn text(&self) -> String { self.chars.iter().collect() }

    pub fn insert(&mut self, text: &str) {
        for c in text.chars() {
            self.chars.insert(self.at, c);
            self.at += 1;
        }
    }

    fn remove(&mut self, from: usize, to: usize, kills: bool, after: bool) {
        let taken: Vec<char> = self.chars.drain(from..to).collect();
        self.at = from;
        if !kills || taken.is_empty() { return; }
        // Kills in a row are one
        if !self.killed { self.kill.clear(); }
        if after { self.kill.extend(taken); } else { self.kill.splice(0..0, taken); }
    }

    fn word_start(&self, is_word: impl Fn(char) -> bool) -> usize {
        let mut at = self.at;
        while at > 0 && !is_word(self.chars[at - 1]) { at -= 1; }
        while at > 0 && is_word(self.chars[at - 1]) { at -= 1; }
        at
    }

    fn word_end(&self) -> usize {
        let mut at = self.at;
        while at < self.chars.len() && !word_char(self.chars[at]) { at += 1; }
        while at < self.chars.len() && word_char(self.chars[at]) { at += 1; }
        at
    }

    fn show(&mut self, entry: usize) {
        if entry > self.history.len() { return; }
        self.edited.insert(self.entry, std::mem::take(&mut self.chars));
        self.entry = entry;
        self.chars = self.edited.get(&entry).cloned().unwrap_or_else(|| self.history.get(entry).map_or_else(Vec::new, |line| line.chars().collect()));
        self.at = self.chars.len();
    }

    /// Look for the pattern from entry `before` back.
    fn find(&mut self, before: usize) {
        let Some(search) = &mut self.search else { return };
        match self.history[..before.min(self.history.len())].iter().rposition(|line| line.contains(&search.pattern)) {
            Some(at) if !search.pattern.is_empty() => {
                search.at = at;
                search.failed = false;
                self.chars = self.history[at].chars().collect();
                let byte = self.history[at].rfind(&search.pattern).unwrap_or(0);
                self.at = self.history[at][..byte].chars().count();
                self.entry = at;
            }
            _ => search.failed = !search.pattern.is_empty(),
        }
    }

    pub fn key(&mut self, key: &Key) -> Outcome {
        if self.search.is_some() {
            if let Some(outcome) = self.searching(key) { return outcome; }
        }
        let tabbed = std::mem::take(&mut self.tabbed);
        let killed = self.killed;
        let mut kills = false;
        let outcome = match key {
            Key::Char(c) => { self.insert(c.encode_utf8(&mut [0; 4])); Outcome::Edit }
            Key::Paste(text) => { self.insert(text); Outcome::Edit }
            Key::Enter => Outcome::Accept,
            Key::Tab => { self.tabbed = tabbed; Outcome::Complete }
            Key::Ctrl(3) => Outcome::Cancel,
            Key::Ctrl(4) if self.chars.is_empty() => Outcome::Eof,
            Key::Delete | Key::Ctrl(4) => {
                if self.at < self.chars.len() { self.chars.remove(self.at); }
                Outcome::Edit
            }
            Key::Backspace => {
                if self.at > 0 { self.at -= 1; self.chars.remove(self.at); }
                Outcome::Edit
            }
            Key::Left | Key::Ctrl(2) => { self.at = self.at.saturating_sub(1); Outcome::Edit }
            Key::Right | Key::Ctrl(6) => { self.at = (self.at + 1).min(self.chars.len()); Outcome::Edit }
            Key::Home | Key::Ctrl(1) => { self.at = 0; Outcome::Edit }
            Key::End | Key::Ctrl(5) => { self.at = self.chars.len(); Outcome::Edit }
            Key::WordLeft | Key::Alt('b') => { self.at = self.word_start(word_char); Outcome::Edit }
            Key::WordRight | Key::Alt('f') => { self.at = self.word_end(); Outcome::Edit }
            Key::Alt('d') => { kills = true; self.killed = killed; self.remove(self.at, self.word_end(), true, true); Outcome::Edit }
            Key::Alt('\x7f') => { kills = true; self.killed = killed; self.remove(self.word_start(word_char), self.at, true, false); Outcome::Edit }
            Key::Ctrl(23) => { kills = true; self.remove(self.word_start(|c| !c.is_whitespace()), self.at, true, false); Outcome::Edit }
            Key::Ctrl(11) => { kills = true; self.remove(self.at, self.chars.len(), true, true); Outcome::Edit }
            Key::Ctrl(21) => { kills = true; self.remove(0, self.at, true, false); Outcome::Edit }
            Key::Ctrl(25) => { let text: String = self.kill.iter().collect(); self.insert(&text); Outcome::Edit }
            Key::Ctrl(20) => {
                if self.at > 0 && self.chars.len() > 1 {
                    let at = self.at.min(self.chars.len() - 1);
                    self.chars.swap(at - 1, at);
                    self.at = at + 1;
                }
                Outcome::Edit
            }
            Key::Up | Key::Ctrl(16) => { if self.entry > 0 { self.show(self.entry - 1); } Outcome::Edit }
            Key::Down | Key::Ctrl(14) => { self.show(self.entry + 1); Outcome::Edit }
            Key::Ctrl(18) => {
                self.edited.insert(self.entry, self.chars.clone());
                self.search = Some(Search { pattern: String::new(), at: self.history.len(), failed: false });
                Outcome::Edit
            }
            Key::Ctrl(12) => Outcome::ClearScreen,
            _ => Outcome::Edit,
        };
        self.killed = kills;
        outcome
    }

    /// A key during Ctrl-R; None where the search ends and the key does what it does.
    fn searching(&mut self, key: &Key) -> Option<Outcome> {
        let search = self.search.as_mut()?;
        match key {
            Key::Char(c) => {
                search.pattern.push(*c);
                let from = search.at + 1;
                self.find(from);
            }
            Key::Backspace => {
                search.pattern.pop();
                self.find(usize::MAX);
            }
            Key::Ctrl(18) => {
                let before = search.at;
                self.find(before);
            }
            Key::Ctrl(3 | 7) => {
                self.search = None;
                self.entry = self.history.len();
                self.chars = self.edited.get(&self.entry).cloned().unwrap_or_default();
                self.at = self.chars.len();
                if matches!(key, Key::Ctrl(3)) { return Some(Outcome::Cancel); }
            }
            _ => {
                self.search = None;
                return None;
            }
        }
        Some(Outcome::Edit)
    }

    /// What to write so that the terminal of `cols` columns shows the prompt and the line, with the cursor
    /// in its place. In the prompt what is between \x01 and \x02 takes no room.
    pub fn draw(&mut self, prompt: &str, cols: usize) -> String {
        let mut out = String::new();
        if self.row > 0 { out += &format!("\x1b[{}A", self.row); }
        out += "\r\x1b[J";
        let searched = self.search.as_ref().map(|search| format!("({}reverse-i-search)`{}': ", if search.failed { "failed " } else { "" }, search.pattern));
        let mut screen = Screen { cols: cols.max(2), out, row: 0, col: 0 };
        screen.prompt(searched.as_deref().unwrap_or(prompt));
        let mut cursor = (0, 0);
        for (index, &c) in self.chars.iter().enumerate() {
            if index == self.at { cursor = screen.next(if c.is_control() { 1 } else { width(c) }); }
            screen.put(c);
        }
        // A full row leaves the terminal's cursor on its last character
        if screen.col >= screen.cols { screen.newline(true); }
        if self.at >= self.chars.len() { cursor = (screen.row, screen.col); }
        let up = screen.row - cursor.0;
        if up > 0 { screen.out += &format!("\x1b[{up}A"); }
        if up > 0 || cursor.1 != screen.col {
            screen.out.push('\r');
            if cursor.1 > 0 { screen.out += &format!("\x1b[{}C", cursor.1); }
        }
        // What only goes on is written on, as a terminal that echoes does
        let body = &screen.out[screen.out.find("\x1b[J").map_or(0, |at| at + 3)..];
        let ends = cursor == (screen.row, screen.col);
        let more = self.shown.as_deref().and_then(|shown| body.strip_prefix(shown)).filter(|_| ends && self.row == self.last_row).map(str::to_string);
        self.shown = ends.then(|| body.to_string());
        self.row = cursor.0;
        self.last_row = screen.row;
        more.unwrap_or(screen.out)
    }

    /// The next `draw` begins where the cursor is.
    pub fn moved(&mut self) {
        self.row = 0;
        self.shown = None;
    }
}

/// Where the cursor is as text is written.
struct Screen {
    cols: usize,
    out: String,
    row: usize,
    col: usize,
}

impl Screen {
    fn newline(&mut self, full: bool) {
        self.out += if full { "\r\n" } else { "\n" };
        self.row += 1;
        self.col = 0;
    }

    /// Where a character of `width` columns comes.
    fn next(&self, width: usize) -> (usize, usize) {
        if self.col + width > self.cols { (self.row + 1, 0) } else { (self.row, self.col) }
    }

    fn take(&mut self, width: usize) {
        // The terminal goes to the next row by itself
        if self.col + width > self.cols {
            self.row += 1;
            self.col = 0;
        }
        self.col += width;
    }

    fn put(&mut self, c: char) {
        match c {
            '\n' => {
                if self.col >= self.cols { self.newline(true); }
                self.newline(false);
            }
            '\t' => {
                for _ in 0..8 - self.col % 8 {
                    self.take(1);
                    self.out.push(' ');
                }
            }
            c if c.is_control() => {
                for shown in ['^', if c == '\x7f' { '?' } else { char::from((c as u8 & 0x1f) + b'@') }] {
                    self.take(1);
                    self.out.push(shown);
                }
            }
            c => {
                self.take(width(c));
                self.out.push(c);
            }
        }
    }

    fn prompt(&mut self, prompt: &str) {
        let mut unseen = 0;
        // Of an escape sequence outside \[ \]: its `[` or `]` came
        let mut escape: Option<Option<char>> = None;
        for c in prompt.chars() {
            match c {
                '\x01' => unseen += 1,
                '\x02' => unseen -= i32::from(unseen > 0),
                _ if unseen > 0 => self.out.push(c),
                '\x1b' => { escape = Some(None); self.out.push(c); }
                _ if escape.is_some() => {
                    self.out.push(c);
                    escape = match escape.flatten() {
                        None if matches!(c, '[' | ']') => Some(Some(c)),
                        Some('[') if !('@'..='~').contains(&c) => Some(Some('[')),
                        Some(']') if c != '\x07' => Some(Some(']')),
                        _ => None,
                    };
                }
                '\r' => { self.out.push(c); self.col = 0; }
                '\x07' => self.out.push(c),
                '\n' => {
                    if self.col >= self.cols { self.newline(true); }
                    self.newline(false);
                }
                c => self.put(c),
            }
        }
        if self.col >= self.cols { self.newline(true); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(editor: &mut Editor, bytes: &[u8]) -> Outcome {
        let mut rest = bytes.iter().copied();
        let mut last = Outcome::Edit;
        while let Some(first) = rest.next() {
            last = editor.key(&key(first, &mut || rest.next()));
        }
        last
    }

    fn line(history: &[&str], bytes: &[u8]) -> (String, usize) {
        let mut editor = Editor::new(history.iter().map(|s| s.to_string()).collect(), Vec::new());
        typed(&mut editor, bytes);
        (editor.text(), editor.at)
    }

    #[test]
    fn keys_edit_the_line() {
        assert_eq!(line(&[], b"echo hz\x7fi"), ("echo hi".into(), 7));
        assert_eq!(line(&[], b"cho\x01e\x05 x"), ("echo x".into(), 6));
        assert_eq!(line(&[], b"ab\x1b[Dx\x1b[3~"), ("ax".into(), 2));
        assert_eq!(line(&[], b"one two\x17three"), ("one three".into(), 9));
        assert_eq!(line(&[], b"one two\x17\x01\x19"), ("twoone ".into(), 3));
        assert_eq!(line(&[], b"one two\x1bb\x0b\x15\x19"), ("one two".into(), 7));
        assert_eq!(line(&[], b"a b c\x01\x1bf\x1bd"), ("a c".into(), 1));
        assert_eq!(line(&[], "né\x7f日".as_bytes()), ("n日".into(), 2));
        assert_eq!(line(&[], b"x \x1b[200~a\rb\x1b[201~"), ("x a\nb".into(), 5));
    }

    #[test]
    fn history_and_search() {
        let history = ["echo one", "ls", "echo two"];
        assert_eq!(line(&history, b"\x1b[A\x1b[A").0, "ls");
        assert_eq!(line(&history, b"new\x1b[A\x1b[B").0, "new");
        assert_eq!(line(&history, b"\x12echo").0, "echo two");
        assert_eq!(line(&history, b"\x12echo\x12").0, "echo one");
        assert_eq!(line(&history, b"ab\x12ls\x07").0, "ab");
    }

    #[test]
    fn accept_cancel_and_end() {
        let mut editor = Editor::default();
        assert_eq!(typed(&mut editor, b"\x04"), Outcome::Eof);
        assert_eq!(typed(&mut editor, b"a\x04"), Outcome::Edit);
        assert_eq!(typed(&mut editor, b"\x03"), Outcome::Cancel);
        assert_eq!(typed(&mut editor, b"\r"), Outcome::Accept);
    }

    #[test]
    fn drawing_wraps_and_places_the_cursor() {
        let mut editor = Editor::default();
        editor.insert("abcdef");
        // Prompt of 2 columns, 8 wide: a full row is followed by an empty one
        assert_eq!(editor.draw("$ ", 8), "\r\x1b[J$ abcdef\r\n");
        editor.insert("g");
        assert_eq!(editor.draw("$ ", 8), "\x1b[1A\r\x1b[J$ abcdefg");
        // What only goes on is written on
        editor.insert("h");
        assert_eq!(editor.draw("$ ", 8), "h");
        editor.at = 1;
        assert_eq!(editor.draw("$ ", 8), "\x1b[1A\r\x1b[J$ abcdefgh\x1b[1A\r\x1b[3C");
        let mut wide = Editor::default();
        wide.insert("ab日");
        // The wide character does not fit in the last column
        assert_eq!(wide.draw("\x01\x1b[1m\x02>\x01\x1b[0m\x02 ", 5), "\r\x1b[J\x1b[1m>\x1b[0m ab日");
        wide.at = 2;
        assert!(wide.draw("> ", 5).ends_with("ab日\r"));
    }
}
