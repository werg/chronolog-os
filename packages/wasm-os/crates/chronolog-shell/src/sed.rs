//! `sed`: POSIX's commands, with GNU's `-i`, `-E` and one-line `a`, `i` and `c`.
use crate::input::Input;
use crate::coreutils::resolve_path;
use crate::text::regex_of;
use regex::{Captures, Regex, RegexBuilder};
use crate::support::unsupported;
use std::collections::BTreeMap;
use crate::files as fs;
use std::io::Write;
use std::rc::Rc;

/// None for an empty one, which is the last that was used.
type Pattern = Option<Rc<Regex>>;

enum Address {
    Line(usize),
    /// `first~step`
    Step(usize, usize),
    Last,
    Match(Pattern),
    /// The second of a range: `+N`
    More(usize),
}

enum Action {
    Open(usize),
    Close,
    Delete,
    DeleteFirst,
    Print,
    PrintFirst,
    Number,
    Quit(bool, i32),
    Next,
    Append,
    Hold(char),
    Exchange,
    Text(char, String),
    /// `r`: the file goes out after the line
    Read(String),
    /// `w`
    Write(String),
    Translate(BTreeMap<char, char>),
    Substitute { regex: Pattern, with: Vec<Piece>, global: bool, nth: usize, print: bool },
    /// A label's command, or the end
    Branch(char, String),
    Label(String),
}

enum Piece {
    Text(String),
    Group(usize),
    /// `\U`, `\L`, `\u`, `\l`, `\E`
    Case(char),
}

struct Command {
    from: Option<Address>,
    to: Option<Address>,
    negated: bool,
    action: Action,
    /// The line its range began at while it is inside
    inside: Option<usize>,
}

struct Parser {
    chars: Vec<char>,
    at: usize,
    extended: bool,
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.chars.get(self.at).copied()
    }

    fn skip(&mut self, what: impl Fn(char) -> bool) {
        while self.peek().is_some_and(&what) { self.at += 1; }
    }

    fn number(&mut self) -> Option<usize> {
        let start = self.at;
        self.skip(|c| c.is_ascii_digit());
        self.chars[start..self.at].iter().collect::<String>().parse().ok()
    }

    /// The text up to `end`, past it; `\end` is the character itself.
    fn until(&mut self, end: char, regex: bool) -> Result<String, String> {
        let mut out = String::new();
        let mut set = false;
        while let Some(c) = self.peek() {
            self.at += 1;
            match c {
                '\\' if self.peek().is_some() => {
                    let next = self.chars[self.at];
                    self.at += 1;
                    if next != end { out.push('\\'); }
                    out.push(next);
                }
                _ if c == end && !set => return Ok(out),
                _ => {
                    // The delimiter ends nothing inside a bracket expression
                    if regex && c == '[' && !set { set = true; } else if c == ']' && !out.ends_with('[') && !out.ends_with("[^") { set = false; }
                    out.push(c);
                }
            }
        }
        Err(format!("unterminated command: expected '{end}'"))
    }

    fn regex(&self, text: &str, flags: &str) -> Result<Pattern, String> {
        if text.is_empty() { return Ok(None); }
        RegexBuilder::new(&regex_of(text, self.extended)).case_insensitive(flags.contains(['i', 'I'])).multi_line(flags.contains(['m', 'M'])).build()
            .map(|regex| Some(Rc::new(regex))).map_err(|e| format!("invalid regular expression '{text}': {e}"))
    }

    fn address(&mut self) -> Result<Option<Address>, String> {
        Ok(match self.peek() {
            Some(c) if c.is_ascii_digit() => {
                let line = self.number().unwrap_or(0);
                if self.peek() != Some('~') { return Ok(Some(Address::Line(line))); }
                self.at += 1;
                Some(Address::Step(line, self.number().unwrap_or(0)))
            }
            Some('+') => {
                self.at += 1;
                Some(Address::More(self.number().ok_or("expected a number after '+'")?))
            }
            Some('$') => {
                self.at += 1;
                Some(Address::Last)
            }
            Some(c @ ('/' | '\\')) => {
                self.at += 1 + usize::from(c == '\\');
                let end = if c == '/' { '/' } else { self.chars.get(self.at - 1).copied().ok_or("expected a delimiter")? };
                let text = self.until(end, true)?;
                let flag = if matches!(self.peek(), Some('I')) { "I" } else { "" };
                self.at += flag.len();
                Some(Address::Match(self.regex(&text, flag)?))
            }
            _ => None,
        })
    }

    /// The rest of the line, for a file's text or a label.
    fn line(&mut self) -> String {
        let start = self.at;
        self.skip(|c| c != '\n');
        self.chars[start..self.at].iter().collect()
    }

    fn commands(&mut self) -> Result<Vec<Command>, String> {
        let mut out: Vec<Command> = Vec::new();
        let mut open = Vec::new();
        loop {
            self.skip(|c| c.is_whitespace() || c == ';');
            if self.peek().is_none() { break; }
            let from = self.address()?;
            let mut to = None;
            if from.is_some() && self.peek() == Some(',') {
                self.at += 1;
                self.skip(|c| c == ' ');
                to = Some(self.address()?.ok_or("expected an address after ','")?);
            }
            self.skip(|c| c == ' ');
            let negated = self.peek() == Some('!');
            self.skip(|c| c == '!' || c == ' ');
            let Some(name) = self.peek() else { return Err("missing command".into()) };
            self.at += 1;
            let action = match name {
                '#' => {
                    self.line();
                    continue;
                }
                '{' => {
                    open.push(out.len());
                    Action::Open(0)
                }
                '}' => {
                    let start = open.pop().ok_or("unexpected '}'")?;
                    out[start].action = Action::Open(out.len());
                    Action::Close
                }
                'd' => Action::Delete,
                'D' => Action::DeleteFirst,
                'p' => Action::Print,
                'P' => Action::PrintFirst,
                '=' => Action::Number,
                'n' => Action::Next,
                'N' => Action::Append,
                'q' | 'Q' => {
                    self.skip(|c| c == ' ');
                    Action::Quit(name == 'q', self.number().unwrap_or(0) as i32)
                }
                'h' | 'H' | 'g' | 'G' => Action::Hold(name),
                'x' => Action::Exchange,
                ':' => Action::Label(self.word()),
                'b' | 't' | 'T' => Action::Branch(name, self.word()),
                'a' | 'i' | 'c' => {
                    self.skip(|c| c == ' ' || c == '\t');
                    if self.peek() == Some('\\') {
                        self.at += 1;
                        // The text may follow on the same line, with its leading blanks
                        let blanks = self.chars[self.at..].iter().take_while(|c| matches!(c, ' ' | '\t')).count();
                        if self.chars.get(self.at + blanks) == Some(&'\n') { self.at += blanks + 1; }
                    }
                    let mut text = String::new();
                    while let Some(c) = self.peek().filter(|c| *c != '\n') {
                        self.at += 1;
                        // A backslash takes the next line in, and keeps leading blanks
                        text.push(if c == '\\' && self.peek().is_some() {
                            self.at += 1;
                            match self.chars[self.at - 1] { 't' => '\t', 'n' => '\n', other => other }
                        } else { c });
                    }
                    Action::Text(name, text)
                }
                'r' | 'w' => {
                    self.skip(|c| c == ' ' || c == '\t');
                    let file = self.line();
                    if file.is_empty() { return Err("missing filename in r/R/w/W commands".into()); }
                    if name == 'r' { Action::Read(file) } else { Action::Write(file) }
                }
                'y' => {
                    let end = self.delimiter()?;
                    let sides = [self.until(end, false)?, self.until(end, false)?].map(|s| s.replace("\\n", "\n").replace("\\\\", "\\").chars().collect::<Vec<_>>());
                    if sides[0].len() != sides[1].len() { return Err("'y' needs two texts of the same length".into()); }
                    Action::Translate(sides[0].iter().copied().zip(sides[1].iter().copied()).collect())
                }
                's' => {
                    let end = self.delimiter()?;
                    let (pattern, with) = (self.until(end, true)?, self.until(end, false)?);
                    let start = self.at;
                    self.skip(|c| c.is_ascii_digit() || "gpiImM".contains(c));
                    let flags: String = self.chars[start..self.at].iter().collect();
                    let nth: String = flags.chars().filter(char::is_ascii_digit).collect();
                    Action::Substitute {
                        regex: self.regex(&pattern, &flags)?,
                        with: replacement(&with),
                        global: flags.contains('g'),
                        nth: nth.parse().unwrap_or(1),
                        print: flags.contains('p'),
                    }
                }
                _ => return Err(format!("unknown command: '{name}'")),
            };
            self.skip(|c| c == ' ' || c == '\t');
            if !matches!(action, Action::Open(_)) && self.peek().is_some_and(|c| !matches!(c, ';' | '\n' | '}' | '#')) {
                return Err("extra characters after command".into());
            }
            out.push(Command { from, to, negated, action, inside: None });
        }
        if open.is_empty() { Ok(out) } else { Err("unmatched '{'".into()) }
    }

    fn delimiter(&mut self) -> Result<char, String> {
        let end = self.peek().filter(|c| *c != '\n' && *c != '\\').ok_or("expected a delimiter")?;
        self.at += 1;
        Ok(end)
    }

    fn word(&mut self) -> String {
        self.skip(|c| c == ' ');
        let start = self.at;
        self.skip(|c| !c.is_whitespace() && c != ';' && c != '}');
        self.chars[start..self.at].iter().collect()
    }
}

fn replacement(text: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    let mut now = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        let piece = match c {
            '&' => Piece::Group(0),
            '\\' => match chars.next() {
                Some(d) if d.is_ascii_digit() => Piece::Group(d as usize - '0' as usize),
                Some(c @ ('U' | 'L' | 'u' | 'l' | 'E')) => Piece::Case(c),
                Some('n') => { now.push('\n'); continue; }
                Some('t') => { now.push('\t'); continue; }
                Some(other) => { now.push(other); continue; }
                None => { now.push('\\'); continue; }
            },
            _ => { now.push(c); continue; }
        };
        if !now.is_empty() { out.push(Piece::Text(std::mem::take(&mut now))); }
        out.push(piece);
    }
    if !now.is_empty() { out.push(Piece::Text(now)); }
    out
}

fn put(out: &mut String, with: &[Piece], found: &Captures) {
    let (mut all, mut one) = (None, None);
    for piece in with {
        let text = match piece {
            Piece::Case(c @ ('u' | 'l')) => { one = Some(*c); continue; }
            Piece::Case(c) => { all = Some(*c).filter(|c| *c != 'E'); continue; }
            Piece::Text(text) => text.as_str(),
            Piece::Group(n) => found.get(*n).map_or("", |m| m.as_str()),
        };
        let mut text = match all { Some('U') => text.to_uppercase(), Some(_) => text.to_lowercase(), None => text.to_string() };
        if let (Some(case), Some(first)) = (one, text.chars().next()) {
            let changed = if case == 'u' { first.to_uppercase().to_string() } else { first.to_lowercase().to_string() };
            text.replace_range(..first.len_utf8(), &changed);
            one = None;
        }
        out.push_str(&text);
    }
}

struct Lines<'a> {
    lines: Vec<&'a str>,
    /// How many lines were taken.
    next: usize,
    /// The last line has no newline
    open: bool,
    /// An input that is still coming, in place of `lines`: what has come from `from` on is not taken
    coming: Option<&'a Input>,
    bytes: Vec<u8>,
    from: usize,
    ended: bool,
}

impl<'a> Lines<'a> {
    fn of(text: &'a str) -> Self {
        let lines: Vec<&str> = text.split_terminator('\n').collect();
        Self { lines, next: 0, open: !text.is_empty() && !text.ends_with('\n'), coming: None, bytes: Vec::new(), from: 0, ended: false }
    }

    fn coming(input: &'a Input) -> Self {
        Self { coming: Some(input), ..Self::of("") }
    }

    /// Whether another line follows. To wait for one, what there is to say goes out first.
    fn more(&mut self, out: &mut String, stdout: &mut Vec<u8>) -> bool {
        let Some(input) = self.coming else { return self.next < self.lines.len() };
        let mut seen = self.from;
        loop {
            if self.bytes[seen..].contains(&b'\n') { return true; }
            if self.ended { return self.from < self.bytes.len(); }
            stdout.extend(out.bytes());
            out.clear();
            crate::stream::emit(stdout);
            self.bytes.drain(..self.from);
            self.from = 0;
            seen = self.bytes.len();
            self.ended = input.piece(&mut self.bytes) == 0;
        }
    }

    /// The next line, which `more` has found.
    fn take(&mut self) -> String {
        self.next += 1;
        if self.coming.is_none() { return self.lines[self.next - 1].to_string(); }
        let rest = &self.bytes[self.from..];
        let end = rest.iter().position(|&b| b == b'\n');
        self.open = end.is_none();
        let line = String::from_utf8_lossy(&rest[..end.unwrap_or(rest.len())]).into_owned();
        self.from += end.map_or(rest.len(), |end| end + 1);
        line
    }

    /// Whether the line that was taken last ends without a newline.
    fn unended(&self) -> bool {
        self.open && (self.coming.is_some() || self.next == self.lines.len())
    }
}

/// The pattern to look for, which is then the last one used.
fn used(pattern: &Pattern, last: &mut Pattern) -> Result<Rc<Regex>, String> {
    if pattern.is_some() { last.clone_from(pattern); }
    last.clone().ok_or_else(|| "no previous regular expression".into())
}

impl Address {
    fn is(&self, line: usize, last: bool, space: &str, before: &mut Pattern) -> Result<bool, String> {
        Ok(match self {
            Address::Line(n) => *n == line,
            Address::Step(first, step) => line >= *first && (if *step == 0 { line == *first } else { (line - first) % step == 0 }),
            Address::Last => last,
            Address::Match(regex) => used(regex, before)?.is_match(space),
            Address::More(_) => false,
        })
    }
}

impl Command {
    fn holds(&mut self, line: usize, last: bool, space: &str, before: &mut Pattern) -> Result<bool, String> {
        let held = match (&self.from, &self.to) {
            (None, _) => true,
            (Some(from), None) => from.is(line, last, space, before)?,
            (Some(from), Some(to)) => {
                // `0,/re/` may end on the first line
                let zero = matches!(from, Address::Line(0)) && line == 1 && self.inside.is_none();
                if zero { self.inside = Some(0); }
                match self.inside {
                    Some(start) => {
                        let (ends, held) = match to {
                            Address::Line(n) => (line >= *n, line <= *n),
                            Address::More(n) => (line >= start + n, true),
                            _ => (to.is(line, last, space, before)?, true),
                        };
                        if ends { self.inside = None; }
                        held || from.is(line, last, space, before)?
                    }
                    None => {
                        let begins = from.is(line, last, space, before)?;
                        let over = match to {
                            Address::Line(n) => *n <= line,
                            Address::More(n) => *n == 0,
                            Address::Last => last,
                            _ => false,
                        };
                        if begins && !over { self.inside = Some(line); }
                        begins
                    }
                }
            }
        };
        Ok(held != self.negated)
    }
}

/// What goes from one input to the next.
#[derive(Default)]
struct State {
    hold: String,
    /// The pattern used last
    pattern: Pattern,
    /// What `w` writes to each file
    files: BTreeMap<String, String>,
}

/// Run the script over the lines; its output, and the status when it quit. Of an input that is
/// still coming the output goes to `stdout` while it runs.
fn edit(commands: &mut [Command], input: &mut Lines, state: &mut State, silent: bool, cwd: &str, stdout: &mut Vec<u8>) -> Result<(String, Option<i32>), String> {
    let State { hold, pattern, files } = state;
    let mut out = String::new();
    let labels: BTreeMap<String, usize> = commands.iter().enumerate().filter_map(|(i, c)| match &c.action {
        Action::Label(name) => Some((name.clone(), i)),
        _ => None,
    }).collect();
    let mut space = String::new();
    // `D` goes on with what is left
    let mut kept = false;
    // Only `$` has to know whether a line is the last one before it is done with
    let needs_last = commands.iter().any(|c| matches!(c.from, Some(Address::Last)) || matches!(c.to, Some(Address::Last)));
    'lines: while kept || input.more(&mut out, stdout) {
        if !std::mem::take(&mut kept) { space = input.take(); }
        let mut after: Vec<String> = Vec::new();
        let mut changed = false;
        let mut at = 0;
        let mut quit = None;
        let mut deleted = false;
        while at < commands.len() {
            let last = needs_last && !input.more(&mut out, stdout);
            let line = input.next;
            let end = if input.unended() { "" } else { "\n" };
            let holds = commands[at].holds(line, last, &space, pattern)?;
            let command = &commands[at];
            at += 1;
            if !holds {
                if let Action::Open(close) = command.action { at = close; }
                continue;
            }
            match &command.action {
                Action::Open(_) | Action::Close | Action::Label(_) => {}
                Action::Delete => {
                    deleted = true;
                    break;
                }
                Action::DeleteFirst => {
                    if let Some(n) = space.find('\n') {
                        space.drain(..=n);
                        kept = true;
                    }
                    deleted = true;
                    break;
                }
                Action::Print => { out.push_str(&space); out.push_str(if end.is_empty() { "\n" } else { end }); }
                Action::PrintFirst => { out.push_str(space.split('\n').next().unwrap_or("")); out.push('\n'); }
                Action::Number => out.push_str(&format!("{line}\n")),
                Action::Quit(prints, code) => {
                    quit = Some(*code);
                    deleted = !prints;
                    break;
                }
                Action::Next | Action::Append => {
                    let append = matches!(command.action, Action::Append);
                    if !input.more(&mut out, stdout) {
                        // Without a next line GNU's sed ends, printing what it has
                        break;
                    }
                    if append { space.push('\n'); } else {
                        if !silent { out.push_str(&space); out.push('\n'); }
                        space.clear();
                    }
                    out.extend(after.drain(..));
                    space.push_str(&input.take());
                }
                Action::Hold('h') => hold.clone_from(&space),
                Action::Hold('H') => { hold.push('\n'); hold.push_str(&space); }
                Action::Hold('g') => space.clone_from(hold),
                Action::Hold(_) => { space.push('\n'); space.push_str(hold); }
                Action::Exchange => std::mem::swap(&mut space, hold),
                Action::Text('a', text) => after.push(format!("{text}\n")),
                // One that is not there is as an empty one
                Action::Read(file) => after.push(String::from_utf8_lossy(&fs::read(resolve_path(cwd, file)).unwrap_or_default()).into_owned()),
                Action::Write(file) => {
                    let to = if file == "/dev/stdout" { &mut out } else { files.entry(file.clone()).or_default() };
                    to.push_str(&space);
                    to.push('\n');
                }
                Action::Text('i', text) => { out.push_str(text); out.push('\n'); }
                Action::Text(_, text) => {
                    // A range changes to one text, at its end
                    if command.to.is_none() || command.negated || command.inside.is_none() { out.push_str(text); out.push('\n'); }
                    deleted = true;
                    break;
                }
                Action::Translate(map) => space = space.chars().map(|c| *map.get(&c).unwrap_or(&c)).collect(),
                Action::Substitute { regex, with, global, nth, print } => {
                    let regex = used(regex, pattern)?;
                    let mut next = String::new();
                    let mut from = 0;
                    for (i, found) in regex.captures_iter(&space).enumerate() {
                        if i + 1 < *nth { continue; }
                        let Some(whole) = found.get(0) else { break };
                        next.push_str(&space[from..whole.start()]);
                        put(&mut next, with, &found);
                        from = whole.end();
                        if !global { break; }
                    }
                    if from > 0 || !next.is_empty() || regex.is_match(&space) && *nth == 1 {
                        next.push_str(&space[from..]);
                        space = next;
                        changed = true;
                        if *print { out.push_str(&space); out.push('\n'); }
                    }
                }
                Action::Branch(kind, label) => {
                    let jumps = match kind { 'b' => true, 't' => changed, _ => !changed };
                    if *kind != 'b' { changed = false; }
                    if jumps { at = labels.get(label).copied().unwrap_or(commands.len()); }
                }
            }
        }
        let open = input.unended();
        if !silent && !deleted {
            out.push_str(&space);
            if !open || !after.is_empty() { out.push('\n'); }
        }
        out.extend(after.drain(..));
        if quit.is_some() { return Ok((out, quit)); }
        if kept { continue 'lines; }
    }
    Ok((out, None))
}

pub fn run(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "sed: {message}");
        1
    };
    let (mut silent, mut extended, mut in_place, mut separate) = (false, false, None::<String>, false);
    let mut script: Option<String> = None;
    let mut files = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == "--" {
            files.extend(args.by_ref().cloned());
            break;
        }
        let long = match arg.as_str() {
            "--quiet" | "--silent" => "-n",
            "--regexp-extended" => "-E",
            "--in-place" => "-i",
            "--separate" => "-s",
            "--unbuffered" => "-u",
            "--expression" => "-e",
            "--file" => "-f",
            other => other,
        };
        let valued = [("--expression=", "-e"), ("--file=", "-f"), ("--in-place=", "-i")].iter().find_map(|(name, short)| Some(format!("{short}{}", long.strip_prefix(name)?)));
        let long = valued.as_deref().unwrap_or(long);
        if long.len() < 2 || !long.starts_with('-') {
            files.push(arg.clone());
            continue;
        }
        for (at, c) in long.char_indices().skip(1) {
            let rest = &long[at + 1..];
            match c {
                'n' => silent = true,
                'E' | 'r' => extended = true,
                's' => separate = true,
                'u' => {}
                'i' => {
                    in_place = Some(rest.into());
                    break;
                }
                'e' | 'f' => {
                    let value = if rest.is_empty() { args.next().cloned().unwrap_or_default() } else { rest.to_string() };
                    let text = if c == 'e' { value } else {
                        match fs::read_to_string(resolve_path(cwd, &value)) {
                            Ok(text) => text,
                            Err(e) => return fail(&format!("{value}: {e}")),
                        }
                    };
                    script = Some(script.map_or(text.clone(), |s| format!("{s}\n{text}")));
                    break;
                }
                _ => return fail(&unsupported(format!("unsupported option {arg}"))),
            }
        }
    }
    let script = match script {
        Some(script) => script,
        None if files.is_empty() => return fail("missing expression"),
        None => files.remove(0),
    };
    // Its first line may say -n
    silent |= script == "#n" || script.starts_with("#n\n");
    let mut commands = match (Parser { chars: script.chars().collect(), at: 0, extended }).commands() {
        Ok(commands) => commands,
        Err(e) => return fail(&unsupported(format!("-e expression: {e}"))),
    };
    let known: Vec<&String> = commands.iter().filter_map(|c| if let Action::Label(name) = &c.action { Some(name) } else { None }).collect();
    for command in &commands {
        if let Action::Branch(_, label) = &command.action {
            if !label.is_empty() && !known.contains(&label) { return fail(&format!("can't find label for jump to '{label}'")); }
        }
    }
    // The files of `w` are there, and empty, before the first line is read
    let mut state = State::default();
    for command in &commands {
        if let Action::Write(file) = &command.action {
            if file == "/dev/stdout" { continue; }
            if let Err(e) = fs::write(resolve_path(cwd, file), "") { return fail(&format!("couldn't open file {file}: {e}")) + 3; }
            state.files.insert(file.clone(), String::new());
        }
    }
    let mut rc = 0;
    let mut texts: Vec<(Option<String>, String)> = Vec::new();
    let live = in_place.is_none() && crate::stream::takes(stdin, &files);
    if live {
        files.clear();
        texts.push((None, String::new()));
    } else if files.is_empty() {
        texts.push((None, String::from_utf8_lossy(stdin).into_owned()));
    }
    for file in files {
        let path = resolve_path(cwd, &file);
        match if file == "-" { Ok(stdin.to_vec()) } else { crate::coreutils::system_text(&path).map_or_else(|| fs::read(&path), |text| Ok(text.into())) } {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes).into_owned();
                match texts.last_mut().filter(|_| in_place.is_none() && !separate) {
                    // Files read one after the other are one input
                    Some((_, before)) => {
                        if !before.is_empty() && !before.ends_with('\n') { before.push('\n'); }
                        before.push_str(&text);
                    }
                    None => texts.push((Some(path), text)),
                }
            }
            Err(_) => rc = fail(&format!("can't read {file}: No such file or directory")) + 1,
        }
    }
    let mut code = None;
    for (path, text) in &texts {
        let mut input = if live { Lines::coming(stdin) } else { Lines::of(text) };
        let (mut out, quit) = match edit(&mut commands, &mut input, &mut state, silent, cwd, stdout) {
            Ok(edited) => edited,
            Err(e) => return fail(&format!("-e expression: {e}")),
        };
        if quit.is_some() && live {
            stdin.unread(&input.bytes[input.from..]);
        } else if quit.is_some() && path.is_none() {
            stdin.leave(input.lines[input.next..].iter().map(|line| line.len() + 1).sum::<usize>().saturating_sub(usize::from(input.open)));
        }
        if let (Some(suffix), Some(path)) = (&in_place, path) {
            // What `q` left unread stays in the file
            if quit.is_some() {
                for line in &input.lines[input.next..] { out.push_str(line); out.push('\n'); }
            }
            let kept = if suffix.is_empty() { Ok(()) } else { fs::write(format!("{path}{suffix}"), text) };
            if let Err(e) = kept.and_then(|()| fs::write(path, out)) { return fail(&format!("{path}: {e}")); }
        } else {
            stdout.extend(out.bytes());
        }
        code = quit;
        if code.is_some() { break; }
    }
    for (file, text) in state.files {
        if let Err(e) = fs::write(resolve_path(cwd, &file), text) { return fail(&format!("couldn't write to {file}: {e}")) + 3; }
    }
    code.unwrap_or(rc)
}
