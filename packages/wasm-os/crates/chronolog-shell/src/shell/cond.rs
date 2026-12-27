//! `[[ ... ]]`: its words are not split, and the right side of `==` is a pattern.
use crate::input::Input;
use super::{syntax, Shell};
use crate::coreutils;
use std::rc::Rc;

struct Test<'a> {
    shell: &'a mut Shell,
    words: Vec<&'a str>,
    at: usize,
    stdin: &'a Rc<Input>,
}

fn words(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        i += match bytes[i] {
            b' ' | b'\t' | b'\n' | b'\r' => {
                i += 1;
                continue;
            }
            // A line that goes on in the next one
            b'\\' if bytes.get(i + 1) == Some(&b'\n') => {
                i += 2;
                continue;
            }
            b'&' | b'|' if bytes.get(i + 1) == Some(&bytes[i]) => 2,
            b'(' | b')' | b'<' | b'>' => 1,
            _ => {
                // A regular expression has parentheses and bars of its own
                let regex = out.last() == Some(&"=~");
                let mut end = i;
                let mut depth = 0;
                while end < bytes.len() {
                    // `@(a|b)`; `!(` negates unless a pattern is expected
                    if !regex && (bytes[end] != b'!' || end > start || matches!(out.last(), Some(&("=" | "==" | "!=")))) {
                        if let Some(close) = syntax::list_end(bytes, end) {
                            end = close + 1;
                            continue;
                        }
                    }
                    match bytes[end] {
                        b'\\' | b'\'' | b'"' | b'`' | b'$' => {
                            end = syntax::skip_quoted(bytes, end, false).unwrap_or(bytes.len());
                            continue;
                        }
                        b'(' if regex => depth += 1,
                        b')' if depth > 0 => depth -= 1,
                        b if b.is_ascii_whitespace() && depth == 0 => break,
                        b'(' | b')' | b'<' | b'>' if !regex => break,
                        b'&' | b'|' if !regex && bytes.get(end + 1) == Some(&bytes[end]) => break,
                        _ => {}
                    }
                    end += 1;
                }
                end - start
            }
        };
        out.push(&text[start..i]);
    }
    out
}

impl Shell {
    pub(super) fn condition(&mut self, text: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> i32 {
        let mut test = Test { shell: self, words: words(text), at: 0, stdin };
        let result = test.or(true, stderr);
        let left = test.words.get(test.at).map(|w| w.to_string());
        match (result, left) {
            (Ok(result), None) => i32::from(!result),
            (Ok(_), Some(word)) => {
                self.fail(2, &format!("[[: syntax error near {word}"), stderr);
                2
            }
            (Err(e), _) => {
                self.fail(2, &format!("[[: {e}"), stderr);
                2
            }
        }
    }
}

impl<'a> Test<'a> {
    fn eat(&mut self, word: &str) -> bool {
        let found = self.words.get(self.at) == Some(&word);
        self.at += usize::from(found);
        found
    }

    fn next(&mut self) -> Result<&'a str, String> {
        let word = self.words.get(self.at).copied().ok_or("syntax error: operand expected")?;
        self.at += 1;
        Ok(word)
    }

    /// `run` is false where the result is already decided: nothing expands there.
    fn or(&mut self, run: bool, stderr: &mut Vec<u8>) -> Result<bool, String> {
        let mut value = self.and(run, stderr)?;
        while self.eat("||") { value |= self.and(run && !value, stderr)?; }
        Ok(value)
    }

    fn and(&mut self, run: bool, stderr: &mut Vec<u8>) -> Result<bool, String> {
        let mut value = self.not(run, stderr)?;
        while self.eat("&&") { value &= self.not(run && value, stderr)?; }
        Ok(value)
    }

    fn not(&mut self, run: bool, stderr: &mut Vec<u8>) -> Result<bool, String> {
        if self.eat("!") { return Ok(!self.not(run, stderr)?); }
        if self.eat("(") {
            let value = self.or(run, stderr)?;
            return if self.eat(")") { Ok(value) } else { Err("syntax error: expected )".into()) };
        }
        self.primary(run, stderr)
    }

    fn text(&mut self, raw: &str, stderr: &mut Vec<u8>) -> String {
        self.shell.expand_single(raw, self.stdin, stderr)
    }

    fn primary(&mut self, run: bool, stderr: &mut Vec<u8>) -> Result<bool, String> {
        let first = self.next()?;
        let following = self.words.get(self.at).copied().filter(|w| !matches!(*w, "&&" | "||" | ")"));
        if first.len() == 2 && first.starts_with('-') && following.is_some() {
            let operand = self.next()?;
            if !run { return Ok(false); }
            let operand = self.text(operand, stderr);
            if first == "-v" { return Ok(self.shell.is_set(&operand)); }
            if first == "-t" { return Ok(self.shell.is_terminal_fd(&operand, self.stdin)); }
            if first == "-o" { return Ok(self.shell.set_slot(&operand).is_some_and(|on| *on)); }
            return coreutils::test_unary(first, &operand, &self.shell.cwd);
        }
        if following.is_none() { return Ok(run && !self.text(first, stderr).is_empty()); }
        let (op, second) = (self.next()?, self.next()?);
        if !run { return Ok(false); }
        let left = self.text(first, stderr);
        Ok(match op {
            "=" | "==" | "!=" => {
                let pattern = self.shell.expand_pattern(second, self.stdin, stderr);
                // Lists are patterns here whatever `shopt` says
                let glob = crate::glob::Glob::extended(&pattern, true).any_case(self.shell.shopts.nocasematch);
                glob.matches(&left) == (op != "!=")
            }
            "=~" => self.matches(&left, second, stderr)?,
            "-eq" | "-ne" | "-lt" | "-le" | "-gt" | "-ge" => {
                // Both sides are arithmetic here
                let right = self.text(second, stderr);
                let (a, b) = (self.shell.calculate(&left)?, self.shell.calculate(&right)?);
                coreutils::compare(op, a, b)
            }
            _ => {
                let right = self.text(second, stderr);
                coreutils::test_binary(&left, op, &right, &self.shell.cwd)?
            }
        })
    }

    /// `=~`: an extended regular expression, whose quoted parts stand for themselves.
    fn matches(&mut self, text: &str, raw: &str, stderr: &mut Vec<u8>) -> Result<bool, String> {
        let pattern = if raw.starts_with(['"', '\'']) { regex::escape(&self.text(raw, stderr)) } else if raw.contains('$') && !raw.ends_with('$') || raw.starts_with('$') {
            self.text(raw, stderr)
        } else {
            raw.to_string()
        };
        let regex = regex::RegexBuilder::new(&pattern).case_insensitive(self.shell.shopts.nocasematch).build().map_err(|_| format!("{pattern}: invalid regular expression"))?;
        let found = regex.captures(text);
        let groups = found.iter().flat_map(|c| c.iter()).map(|g| g.map_or(String::new(), |g| g.as_str().to_string())).enumerate().collect();
        Rc::make_mut(&mut self.shell.arrays).insert("BASH_REMATCH".into(), groups);
        Ok(found.is_some())
    }
}
