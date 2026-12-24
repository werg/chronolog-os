//! Lex nested shell expressions before recognizing outer pipes or redirections.
use super::{Shell, Token};
use std::fs;
use std::io::{self, Write};

/// The parenthesis that closes the one at `start`.
pub(super) fn close_paren(bytes: &[u8], start: usize) -> Option<usize> {
    let mut quotes = vec![0u8];
    let mut i = start + 1;
    while i < bytes.len() {
        let quote = *quotes.last()?;
        match bytes[i] {
            b'\\' if quote != b'\'' => i += 1,
            c if c == quote => *quotes.last_mut()? = 0,
            c @ (b'\'' | b'"') if quote == 0 => *quotes.last_mut()? = c,
            // A comment may hold a lone quote or parenthesis
            b'#' if quote == 0 && matches!(bytes[i - 1], b' ' | b'\t' | b'\n' | b';') => {
                while i + 1 < bytes.len() && bytes[i + 1] != b'\n' { i += 1; }
            }
            b'(' if quote == 0 || (quote == b'"' && bytes[i - 1] == b'$') => quotes.push(0),
            b')' if quote == 0 => {
                quotes.pop();
                if quotes.is_empty() {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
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

/// The first `wanted` in `raw` that no quote or expansion holds.
pub(super) fn find_unquoted(raw: &str, wanted: u8) -> Option<usize> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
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
        "while" | "until" | "for" => Some("done"),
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
                matches!(w.as_str(), "then" | "else" | "elif" | "do" | "!") || w.ends_with("()") || (in_case && w.ends_with(')'))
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

/// The command that defines a function, as `type` and `declare -f` print it: what its commands say,
/// not how they were laid out.
pub(super) fn definition(name: &str, body: &[Token]) -> String {
    let mut out = format!("{name} () \n{{ \n    ");
    let mut bodies = String::new();
    let mut fresh = true;
    let body = &body[body.iter().take_while(|t| matches!(t, Token::Newline)).count()..];
    let end = body.iter().rposition(|t| !matches!(t, Token::Newline | Token::Semi)).map_or(0, |at| at + 1);
    for token in &body[..end] {
        let text = match token {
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
            Token::Word(word) => word.clone(),
            Token::Group(script) => format!("({script})"),
            Token::Condition(test) => format!("[[{test}]]"),
            Token::Arithmetic(expr) => format!("(({expr}))"),
            Token::Process(script) => format!("<({script})"),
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
            Token::RedirAppend => ">>".into(),
            Token::RedirIn => "<".into(),
            Token::RedirErr => "2>".into(),
            Token::RedirErrAppend => "2>>".into(),
            Token::RedirBoth => "&>".into(),
            Token::RedirBothAppend => "&>>".into(),
            Token::ErrToOut => "2>&1".into(),
            Token::OutToErr => "1>&2".into(),
            Token::OpenFd { fd, reads, append } => format!("{fd}{}", if *reads { "<" } else if *append { ">>" } else { ">" }),
            Token::DupFd { fd, from } => {
                let sign = if *fd == super::Fd::Number(0) { "<&" } else { ">&" };
                match from {
                    super::Dup::Close => format!("{fd}{sign}-"),
                    super::Dup::Number(from) => format!("{fd}{sign}{from}"),
                    // Its word follows at once
                    super::Dup::Word => {
                        if !fresh { out.push(' '); }
                        out.push_str(&format!("{fd}{sign}"));
                        fresh = true;
                        continue;
                    }
                }
            }
            Token::HereString => "<<<".into(),
            Token::Heredoc { body, expand } => {
                let end = (0..).map(|n| format!("EOF{n}")).find(|end| !body.lines().any(|line| line == end)).unwrap_or_default();
                bodies.push_str(&format!("{body}{end}\n"));
                if *expand { format!("<<{end}") } else { format!("<<'{end}'") }
            }
            Token::Invalid => continue,
        };
        if !fresh { out.push(' '); }
        out.push_str(&text);
        fresh = false;
    }
    out.push('\n');
    out.push_str(&bodies);
    out.push('}');
    out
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
// in the scratch mount so tools with path-only interfaces can consume <(...).
#[derive(Default)]
pub(super) struct ProcessFiles(Vec<String>);

impl ProcessFiles {
    pub(super) fn prepare(
        &mut self,
        sh: &Shell,
        tokens: &mut [Token],
        stdin: &[u8],
        stderr: &mut Vec<u8>,
    ) -> io::Result<()> {
        for token in tokens {
            if let Token::Process(script) = token {
                let mut bytes = Vec::new();
                let mut child = sh.child();
                child.merged = false;
                child.run_script(script, stdin, &mut bytes, stderr);
                let mut seq = self.0.len();
                let path = loop {
                    let path = format!("/tmp/.chronolog-input-{seq}");
                    match fs::File::create_new(&path) {
                        Ok(mut file) => {
                            self.0.push(path.clone());
                            file.write_all(&bytes)?;
                            break path;
                        }
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => seq += 1,
                        Err(e) => return Err(e),
                    }
                };
                *token = Token::Word(path);
            }
        }
        Ok(())
    }
}

impl Drop for ProcessFiles {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}
