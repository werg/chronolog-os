//! Lex nested shell expressions before recognizing outer pipes or redirections.
use crate::input::Input;
use std::rc::Rc;
use super::{Shell, Token};
use std::fs;
use std::io::{self, Write};

/// Where in a `case` the text is.
enum Case {
    Subject,
    Pattern,
    Commands,
}

/// The parenthesis that closes the one at `start`: not one in quotes, a comment or a here-document,
/// nor the one after a pattern of `case`.
pub(super) fn close_paren(bytes: &[u8], start: usize) -> Option<usize> {
    close(bytes, start, bytes.get(start + 1) == Some(&b'('))
}

/// `close_paren`; what `((...))` calculates has quotes and parentheses only.
fn close(bytes: &[u8], start: usize, arithmetic: bool) -> Option<usize> {
    let mut cases: Vec<Case> = Vec::new();
    let mut documents: Vec<(Vec<u8>, bool)> = Vec::new();
    // Whether a command may begin here, and whether this goes on with a word
    let (mut command, mut inside) = (true, false);
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' | b'\'' | b'"' | b'`' | b'$' => {
                i = skip_quoted(bytes, i, false)?;
                (command, inside) = (false, true);
                continue;
            }
            b'(' if inside || !matches!(cases.last(), Some(Case::Pattern)) => {
                i = close(bytes, i, arithmetic || bytes.get(i + 1) == Some(&b'('))?;
                command = true;
            }
            // The one that may stand before a pattern
            b'(' => {}
            b')' => match cases.last_mut() {
                Some(case @ Case::Pattern) => {
                    *case = Case::Commands;
                    (command, inside) = (true, false);
                }
                _ => return Some(i),
            },
            _ if arithmetic => {}
            b' ' | b'\t' | b'\r' => inside = false,
            b'\n' => {
                (command, inside) = (true, false);
                for (end, tabs) in documents.drain(..) { i = document_end(bytes, i, &end, tabs); }
            }
            b'#' if !inside => {
                while i + 1 < bytes.len() && bytes[i + 1] != b'\n' { i += 1; }
            }
            b';' | b'|' | b'&' => {
                if bytes[i..].starts_with(b";;") || bytes[i..].starts_with(b";&") {
                    i += if bytes[i..].starts_with(b";;&") { 2 } else { 1 };
                    if let Some(case) = cases.last_mut() { *case = Case::Pattern; }
                }
                (command, inside) = (true, false);
            }
            b'<' if bytes[i..].starts_with(b"<<") => {
                i += 2;
                inside = false;
                if bytes.get(i) == Some(&b'<') {
                    i += 1;
                    continue;
                }
                let tabs = bytes.get(i) == Some(&b'-');
                i += usize::from(tabs);
                while matches!(bytes.get(i), Some(b' ' | b'\t')) { i += 1; }
                let word = i;
                while bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace() && !b";|&<>()".contains(b)) { i += 1; }
                documents.push((bytes[word..i].iter().copied().filter(|b| !matches!(b, b'\'' | b'"' | b'\\')).collect(), tabs));
                continue;
            }
            b'<' | b'>' => inside = false,
            _ => {
                let word = i;
                while bytes.get(i).is_some_and(|b| !b.is_ascii_whitespace() && !b";|&<>()\\'\"`$".contains(b)) { i += 1; }
                let whole = !inside && !matches!(bytes.get(i), Some(b'\\' | b'\'' | b'"' | b'`' | b'$'));
                inside = true;
                match &bytes[word..i] {
                    b"in" if whole && matches!(cases.last(), Some(Case::Subject)) => *cases.last_mut()? = Case::Pattern,
                    b"esac" if whole && command && matches!(cases.last(), Some(Case::Pattern | Case::Commands)) => {
                        cases.pop();
                        command = false;
                    }
                    b"case" if whole && command && !matches!(cases.last(), Some(Case::Pattern)) => {
                        cases.push(Case::Subject);
                        command = false;
                    }
                    b"if" | b"then" | b"elif" | b"else" | b"while" | b"until" | b"do" | b"{" | b"!" if whole => {}
                    _ => command = false,
                }
                if matches!(cases.last(), Some(Case::Pattern)) { command = true; }
                continue;
            }
        }
        i += 1;
    }
    None
}

/// The end of the here-document that begins after the newline at `start`: the newline before what
/// follows it, or `start` when nothing ends it.
fn document_end(bytes: &[u8], start: usize, end: &[u8], tabs: bool) -> usize {
    let mut from = start + 1;
    while from < bytes.len() {
        let to = bytes[from..].iter().position(|b| *b == b'\n').map_or(bytes.len(), |len| from + len);
        let mut line = &bytes[from..to];
        while tabs && line.first() == Some(&b'\t') { line = &line[1..]; }
        if line == end { return to.min(bytes.len() - 1); }
        from = to + 1;
    }
    start
}

/// The brace that closes the one at `start` in `${...}`. Inside double quotes `'` is a character.
pub(super) fn close_brace(bytes: &[u8], start: usize, quoted: bool) -> Option<usize> {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'}' => return Some(i),
            b'\'' if quoted => i += 1,
            b'\\' | b'\'' | b'"' | b'`' | b'$' => i = skip_quoted(bytes, i, quoted)?,
            _ => i += 1,
        }
    }
    None
}

pub(super) fn close_backquote(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'`' => return Some(i),
            b'\\' => i += 2,
            _ => i += 1,
        }
    }
    None
}

/// The end of `$'...'`, whose quote is at `start`; a backslash escapes there.
pub(super) fn close_ansi(bytes: &[u8], start: usize) -> Option<usize> {
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' => return Some(i),
            b'\\' => i += 2,
            _ => i += 1,
        }
    }
    None
}

/// Where the text goes on after the quote, escape or `$` expansion at `start`.
pub(super) fn skip_quoted(bytes: &[u8], start: usize, quoted: bool) -> Option<usize> {
    let end = match bytes[start] {
        b'\\' => return Some((start + 2).min(bytes.len())),
        b'\'' => start + 1 + bytes[start + 1..].iter().position(|&b| b == b'\'')?,
        b'`' => close_backquote(bytes, start)?,
        b'"' => {
            let mut i = start + 1;
            loop {
                match *bytes.get(i)? {
                    b'"' => break i,
                    b'\\' | b'`' | b'$' => i = skip_quoted(bytes, i, true)?,
                    _ => i += 1,
                }
            }
        }
        _ => match bytes.get(start + 1) {
            Some(b'(') => close_paren(bytes, start + 1)?,
            Some(b'{') => close_brace(bytes, start + 1, quoted)?,
            Some(b'\'') if !quoted => close_ansi(bytes, start + 1)?,
            _ => start,
        },
    };
    Some(end + 1)
}

/// The `)` that ends the pattern list, `@(a|b)`, whose first character is at `at`.
pub(super) fn list_end(bytes: &[u8], at: usize) -> Option<usize> {
    let begins = matches!(bytes.get(at), Some(b'?' | b'*' | b'+' | b'@' | b'!')) && bytes.get(at + 1) == Some(&b'(');
    begins.then(|| close_paren(bytes, at + 1)).flatten()
}

/// The last pattern of an arm of `case`, whose `)` ends `word`.
pub(super) fn last_pattern(word: &str) -> Option<&str> {
    let bytes = word.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = list_end(bytes, i) {
            i = end + 1;
            continue;
        }
        match bytes[i] {
            b'\\' | b'\'' | b'"' | b'`' | b'$' => i = skip_quoted(bytes, i, false)?,
            b')' if i + 1 == bytes.len() => return Some(&word[..i]),
            _ => i += 1,
        }
    }
    None
}

/// The first `wanted` in `raw` that no quote, expansion or list of patterns holds.
pub(super) fn find_unquoted(raw: &str, wanted: u8) -> Option<usize> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if let Some(end) = list_end(bytes, i).filter(|_| wanted == b'|') {
            i = end + 1;
            continue;
        }
        match bytes[i] {
            b if b == wanted => return Some(i),
            b'\\' | b'\'' | b'"' | b'`' | b'$' => i = skip_quoted(bytes, i, false)?,
            _ => i += 1,
        }
    }
    None
}

/// What `((...))` from the parenthesis at `open` to the one at `close` calculates; None for a
/// subshell that begins with another.
pub(super) fn arithmetic(raw: &str, open: usize, close: usize) -> Option<&str> {
    let bytes = raw.as_bytes();
    let inner = bytes.get(open + 1) == Some(&b'(') && close_paren(bytes, open + 1) == Some(close - 1);
    inner.then(|| &raw[open + 2..close - 1])
}

fn block_end(word: &str) -> Option<&'static str> {
    match word {
        "if" => Some("fi"),
        "while" | "until" | "for" | "select" => Some("done"),
        "case" => Some("esac"),
        "{" => Some("}"),
        _ => None,
    }
}

/// Return the first token *after* a compound command, excluding its
/// redirections. Only recognize reserved words at the start of commands.
pub(super) fn compound_len(tokens: &[Token]) -> usize {
    match tokens.first() {
        Some(Token::Word(word)) => match block_end(word) {
            Some(end) => (skip_until(tokens, 1, &[end]) + 1).min(tokens.len()),
            None => 0,
        },
        _ => 0,
    }
}

/// The word a compound command lacks at its end.
pub(super) fn missing_end(block: &[Token]) -> Option<&'static str> {
    let Some(Token::Word(first)) = block.first() else { return None };
    let end = block_end(first)?;
    (block.len() < 2 || !matches!(block.last(), Some(Token::Word(w)) if w == end)).then_some(end)
}

/// The first of the reserved words `stops` from `pos` on that begins a command of this block, not
/// of one inside it. `;;` may be one of them.
pub(super) fn skip_until(tokens: &[Token], mut pos: usize, stops: &[&str]) -> usize {
    let in_case = stops.contains(&"esac");
    let mut command = true;
    while pos < tokens.len() {
        command = match &tokens[pos] {
            Token::Word(w) if command => {
                if stops.contains(&w.as_str()) {
                    return pos;
                }
                // `function name {` or `function name () {`
                if w == "function" {
                    pos += 2;
                    pos += usize::from(matches!(tokens.get(pos), Some(Token::Group(_))));
                    continue;
                }
                if block_end(w).is_some() {
                    pos += compound_len(&tokens[pos..]);
                    command = false;
                    continue;
                }
                matches!(w.as_str(), "then" | "else" | "elif" | "do" | "!" | "time") || w.ends_with("()") || (in_case && last_pattern(w).is_some())
            }
            // `name () {`, or a pattern `(a|b)`
            Token::Group(_) => in_case || !command,
            Token::ArmEnd(_) if stops.contains(&";;") => return pos,
            Token::Semi
            | Token::Newline
            | Token::ArmEnd(_)
            | Token::Background
            | Token::AndIf
            | Token::OrIf
            | Token::Pipe => true,
            _ => false,
        };
        pos += 1;
    }
    pos
}

/// A token as it is written; the text of a here-document goes to `bodies`.
pub(super) fn text_of(token: &Token, bodies: &mut String) -> String {
    match token {
        Token::Word(word) => word.clone(),
        Token::Group(script) => format!("({script})"),
        Token::Condition(test) => format!("[[{test}]]"),
        Token::Arithmetic(expr) => format!("(({expr}))"),
        Token::Process(script) => format!("<({script})"),
        Token::Sink(script) => format!(">({script})"),
        Token::Pipe => "|".into(),
        Token::AndIf => "&&".into(),
        Token::OrIf => "||".into(),
        Token::Background => "&".into(),
        Token::ArmEnd(end) => match end {
            super::ArmEnd::Leave => ";;",
            super::ArmEnd::Run => ";&",
            super::ArmEnd::Test => ";;&",
        }.into(),
        Token::RedirOut => ">".into(),
        Token::RedirOver => ">|".into(),
        Token::RedirAppend => ">>".into(),
        Token::RedirIn => "<".into(),
        Token::RedirErr => "2>".into(),
        Token::RedirErrAppend => "2>>".into(),
        Token::RedirBoth => "&>".into(),
        Token::RedirBothAppend => "&>>".into(),
        Token::ErrToOut => "2>&1".into(),
        Token::OutToErr => "1>&2".into(),
        Token::OpenFd { fd, reads, append } => format!("{fd}{}", if *reads && *append { "<>" } else if *reads { "<" } else if *append { ">>" } else { ">" }),
        Token::DupFd { fd, from } => {
            let sign = if *fd == super::Fd::Number(0) { "<&" } else { ">&" };
            match from {
                super::Dup::Close => format!("{fd}{sign}-"),
                super::Dup::Number(from) => format!("{fd}{sign}{from}"),
                super::Dup::Word => format!("{fd}{sign}"),
            }
        }
        Token::HereString => "<<<".into(),
        Token::Heredoc { body, expand } => {
            let end = (0..).map(|n| format!("EOF{n}")).find(|end| !body.lines().any(|line| line == end)).unwrap_or_default();
            bodies.push_str(&format!("{body}{end}\n"));
            if *expand { format!("<<{end}") } else { format!("<<'{end}'") }
        }
        Token::Invalid => String::new(),
        Token::Newline => "\n".into(),
        Token::Semi => ";".into(),
    }
}

/// The command that defines a function, as `type` and `declare -f` print it: what its commands say,
/// not how they were laid out.
pub(super) fn definition(name: &str, body: &[Token]) -> String {
    let mut out = format!("{name} () \n{{ \n    ");
    let mut bodies = String::new();
    let mut fresh = true;
    let body = &body[body.iter().take_while(|t| matches!(t, Token::Newline)).count()..];
    let end = body.iter().rposition(|t| !matches!(t, Token::Newline | Token::Semi)).map_or(0, |at| at + 1);
    for token in &body[..end] {
        match token {
            Token::Newline => {
                out.push('\n');
                out.push_str(&std::mem::take(&mut bodies));
                out.push_str("    ");
                fresh = true;
                continue;
            }
            Token::Semi => {
                out.push(';');
                fresh = false;
                continue;
            }
            Token::Invalid => continue,
            // Its word follows at once
            Token::DupFd { from: super::Dup::Word, .. } => {
                if !fresh { out.push(' '); }
                out.push_str(&text_of(token, &mut bodies));
                fresh = true;
                continue;
            }
            _ => {}
        }
        let text = text_of(token, &mut bodies);
        if !fresh { out.push(' '); }
        out.push_str(&text);
        fresh = false;
    }
    out.push('\n');
    out.push_str(&bodies);
    out.push('}');
    out
}

/// Step over `!` and `time [-p]` before a pipeline: whether its status is turned round, and whether
/// it is timed, `Some(true)` for `-p`.
pub(super) fn before_pipeline(tokens: &[Token], pos: &mut usize) -> (bool, Option<bool>) {
    let (mut negate, mut timed) = (false, None);
    while let Some(Token::Word(word)) = tokens.get(*pos) {
        match word.as_str() {
            "!" => negate = !negate,
            "time" => {
                let plain = matches!(tokens.get(*pos + 1), Some(Token::Word(w)) if w == "-p");
                timed = Some(plain);
                *pos += usize::from(plain);
            }
            _ => break,
        }
        *pos += 1;
    }
    (negate, timed)
}

pub(super) fn stages<'a>(tokens: &'a [Token], pos: &mut usize) -> Vec<&'a [Token]> {
    let mut pipeline = Vec::new();
    loop {
        let start = *pos;
        *pos += compound_len(&tokens[start..]);
        while *pos < tokens.len()
            && !matches!(
                tokens[*pos],
                Token::Pipe
                    | Token::AndIf
                    | Token::OrIf
                    | Token::Semi
                    | Token::ArmEnd(_)
                    | Token::Background
                    | Token::Newline
            )
        {
            *pos += 1;
        }
        pipeline.push(&tokens[start..*pos]);
        if tokens.get(*pos) != Some(&Token::Pipe) {
            break;
        }
        *pos += 1;
        super::skip_newlines(tokens, pos);
    }
    pipeline
}

// A WASI command runs to completion before the next stage. Use fresh files
// in the scratch mount so tools with path-only interfaces can consume <(...)
// and write to >(...), which runs after them.
#[derive(Default)]
pub(super) struct ProcessFiles {
    paths: Vec<String>,
    /// What `>(...)` runs with what was written to its file.
    pub(super) sinks: Vec<(String, String)>,
}

impl ProcessFiles {
    pub(super) fn prepare(
        &mut self,
        sh: &Shell,
        tokens: &mut [Token],
        stdin: &Rc<Input>,
        stderr: &mut Vec<u8>,
    ) -> io::Result<()> {
        for token in tokens {
            let path = match token {
                Token::Process(script) => {
                    let mut bytes = Vec::new();
                    {
                        let _dir = super::sdk::DirGuard::save();
                        let mut child = sh.child();
                        child.capture();
                        child.run_script(script, stdin, &mut bytes, stderr);
                    }
                    self.file(&bytes)?
                }
                Token::Sink(script) => {
                    let path = self.file(&[])?;
                    self.sinks.push((path.clone(), std::mem::take(script)));
                    path
                }
                _ => continue,
            };
            *token = Token::Word(path);
        }
        Ok(())
    }

    /// Run the `>(...)` commands, with what was written for them.
    pub(super) fn finish(&mut self, sh: &Shell, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        for (path, script) in std::mem::take(&mut self.sinks) {
            let bytes = fs::read(&path).unwrap_or_default();
            let _dir = super::sdk::DirGuard::save();
            sh.child_of_rest().run_script(&script, &Input::of(bytes), stdout, stderr);
        }
    }

    /// A new file with `bytes`.
    fn file(&mut self, bytes: &[u8]) -> io::Result<String> {
        let mut seq = self.paths.len();
        loop {
            let path = format!("/tmp/.chronolog-input-{seq}");
            match fs::File::create_new(&path) {
                Ok(mut file) => {
                    self.paths.push(path.clone());
                    file.write_all(bytes)?;
                    return Ok(path);
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => seq += 1,
                Err(e) => return Err(e),
            }
        }
    }
}

impl Drop for ProcessFiles {
    fn drop(&mut self) {
        for path in &self.paths {
            let _ = fs::remove_file(path);
        }
    }
}
