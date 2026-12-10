//! Lex nested shell expressions before recognizing outer pipes or redirections.
use super::{Shell, Token};
use std::fs;
use std::io::{self, Write};

pub(super) fn close_paren(bytes: &[u8], start: usize) -> Option<usize> {
    let mut quotes = vec![0u8];
    let mut i = start + 1;
    while i < bytes.len() {
        let quote = *quotes.last()?;
        match bytes[i] {
            b'\\' if quote != b'\'' => i += 1,
            c if c == quote => *quotes.last_mut()? = 0,
            c @ (b'\'' | b'"') if quote == 0 => *quotes.last_mut()? = c,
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

fn block_end(word: &str) -> Option<&'static str> {
    match word {
        "if" => Some("fi"),
        "while" | "for" => Some("done"),
        "case" => Some("esac"),
        "{" => Some("}"),
        _ => None,
    }
}

// Return the first token *after* a compound command, excluding its
// redirections. Only recognize reserved words at the start of commands.
pub(super) fn compound_len(tokens: &[Token]) -> usize {
    let Some(Token::Word(word)) = tokens.first() else {
        return 0;
    };
    let Some(end) = block_end(word) else {
        return 0;
    };
    let mut pending = vec![end];
    let mut command = true;
    for (idx, tok) in tokens.iter().enumerate().skip(1) {
        command = match tok {
            Token::Word(w) if command && Some(&w.as_str()) == pending.last() => {
                pending.pop();
                if pending.is_empty() {
                    return idx + 1;
                }
                false
            }
            Token::Word(w) if command => {
                if let Some(end) = block_end(w) {
                    pending.push(end);
                    true
                } else {
                    matches!(w.as_str(), "then" | "else" | "elif" | "do" | "!")
                }
            }
            Token::Semi
            | Token::Newline
            | Token::DoubleSemi
            | Token::AndIf
            | Token::OrIf
            | Token::Pipe => true,
            _ => false,
        };
    }
    tokens.len()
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
                    | Token::DoubleSemi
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
                sh.child().run_script(script, stdin, &mut bytes, stderr);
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
