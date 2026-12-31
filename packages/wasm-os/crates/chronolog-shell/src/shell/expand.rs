//! Word expansion as POSIX orders it: parameters, commands and arithmetic, then field splitting of
//! what an unquoted expansion gave, then pathnames. Also the brace lists, `$'...'`, substrings and
//! replacements that scripts written for bash use.
use crate::input::Input;
use std::rc::Rc;
use crate::glob::Glob;
use super::{syntax, Shell};
use crate::coreutils;
use std::borrow::Cow;
use std::fs;
use std::io::Write;

pub(super) const DEFAULT_IFS: &str = " \t\n";

/// What the text being expanded stands in.
#[derive(Clone, Copy, PartialEq)]
enum Within {
    /// A word: quotes and backslashes count.
    Word,
    /// The word of an unquoted `${x:-word}`: its own text is split too.
    Value,
    /// Double quotes, or `${x:-word}` inside them.
    Quotes,
    /// A here-document: `"` and `'` are ordinary characters.
    Heredoc,
}

impl Within {
    fn quoted(self) -> bool {
        matches!(self, Within::Quotes | Within::Heredoc)
    }
}

#[derive(Default)]
struct Field {
    text: String,
    /// The same with the characters that were quoted escaped, to match pathnames with.
    pattern: String,
    magic: bool,
}

/// The fields a word becomes. Without `ifs` it stays one, as in an assignment.
struct Fields {
    done: Vec<Field>,
    now: Field,
    /// `now` is an argument even when its text is empty.
    started: bool,
    ifs: Option<Cow<'static, str>>,
    /// IFS white space ended the last field, so one other separator after it still belongs to it.
    spaced: bool,
    /// Whether the pattern of each field is kept: a word without a pattern's characters, and none
    /// from an expansion, can name no files.
    matching: bool,
    /// `@(a|b)` is a pattern.
    lists: bool,
}

impl Fields {
    fn new(ifs: Option<Cow<'static, str>>) -> Self {
        Self { done: Vec::new(), now: Field::default(), started: false, ifs, spaced: false, matching: true, lists: false }
    }

    fn quoted(&mut self, text: &str) {
        if text.is_empty() { return; }
        self.now.text.push_str(text);
        if self.matching {
            for c in text.chars() {
                if matches!(c, '*' | '?' | '[' | ']' | '\\' | '-' | '!' | '^' | '+' | '@' | '(' | ')' | '|') { self.now.pattern.push('\\'); }
                self.now.pattern.push(c);
            }
        }
        self.started = true;
        self.spaced = false;
    }

    fn literal(&mut self, text: &str) {
        if text.is_empty() { return; }
        self.now.text.push_str(text);
        if self.matching {
            self.now.pattern.push_str(text);
            self.now.magic |= text.contains(['*', '?', '[']) || self.lists && text.contains('(');
        }
        self.started = true;
        self.spaced = false;
    }

    /// The result of an unquoted expansion.
    fn value(&mut self, text: &str) {
        // Borrowed, unless the script set its own
        let Some(ifs) = self.ifs.clone() else { return self.literal(text) };
        for part in text.split_inclusive(|c| ifs.contains(c)) {
            let separator = part.chars().next_back().filter(|&c| ifs.contains(c));
            self.literal(&part[..part.len() - separator.map_or(0, char::len_utf8)]);
            match separator {
                Some(c) if c.is_ascii_whitespace() => {
                    if self.started {
                        self.end_field();
                        self.spaced = true;
                    }
                }
                Some(_) if self.spaced => self.spaced = false,
                Some(_) => self.end_field(),
                None => {}
            }
        }
    }

    fn end_field(&mut self) {
        self.done.push(std::mem::take(&mut self.now));
        self.started = false;
        self.spaced = false;
    }

    fn finish(mut self) -> Vec<Field> {
        if self.started { self.end_field(); }
        self.done
    }
}

/// The value a parameter names.
enum Value {
    One(Option<String>),
    /// `$@` or `$*` (`star`), or an array's.
    List { items: Vec<String>, star: bool },
}

impl Shell {
    /// The arguments a word of a command becomes: none, one or many.
    pub(super) fn expand_word_into(&mut self, raw: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>, out: &mut Vec<String>) {
        if raw.contains('{') {
            if let Some(words) = braces(raw) {
                for word in words { self.expand_word_into(&word, stdin, stderr, out); }
                return;
            }
        }
        // `[` alone is a command and no pattern
        if plain(raw) || raw == "[" {
            out.push(raw.to_string());
            return;
        }
        let ifs = self.env.get("IFS").map_or(Cow::Borrowed(DEFAULT_IFS), |ifs| Cow::Owned(ifs.clone()));
        let mut fields = Fields::new(Some(ifs));
        fields.lists = self.shopts.extglob;
        fields.matching = !self.noglob && (raw.contains(['*', '?', '(', '$', '`']) || raw.contains('[') && raw.contains(']'));
        let rest = self.home(raw, &mut fields);
        self.expand(rest, Within::Word, &mut fields, stdin, stderr);
        for field in fields.finish() {
            // A word with a `[` that nothing closes is no pattern either: it stands for itself, whether there is such a file or not
            if field.magic && !self.noglob && self.pattern(&field.pattern).literal().is_none() {
                let paths = pathnames(&self.cwd, &field.pattern, self.shopts);
                if !paths.is_empty() || self.shopts.nullglob {
                    out.extend(paths);
                    continue;
                }
            }
            out.push(field.text);
        }
    }

    /// A word that stays one: an assignment's value, a redirection's file, `case`'s subject.
    pub(super) fn expand_single(&mut self, raw: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> String {
        if plain(raw) { return raw.to_string(); }
        let mut fields = Fields::new(None);
        fields.matching = false;
        let rest = self.home(raw, &mut fields);
        self.expand(rest, Within::Word, &mut fields, stdin, stderr);
        fields.now.text
    }

    /// A pattern to match text with: what was quoted stands for itself.
    pub(super) fn expand_pattern(&mut self, raw: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> String {
        let mut fields = Fields::new(None);
        self.expand(raw, Within::Word, &mut fields, stdin, stderr);
        fields.now.pattern
    }

    pub(super) fn expand_heredoc(&mut self, body: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> String {
        if !body.contains(['\\', '$', '`']) { return body.to_string(); }
        let mut fields = Fields::new(None);
        self.expand(body, Within::Heredoc, &mut fields, stdin, stderr);
        fields.now.text
    }

    /// `~` and `~/...` at the start of a word name the home directory. The rest is still to expand.
    fn home<'a>(&self, raw: &'a str, out: &mut Fields) -> &'a str {
        match (raw.strip_prefix('~'), self.env.get("HOME")) {
            (Some(rest), Some(home)) if rest.is_empty() || rest.starts_with('/') => {
                out.quoted(home);
                rest
            }
            _ => raw,
        }
    }

    fn expand(&mut self, raw: &str, within: Within, out: &mut Fields, stdin: &Rc<Input>, stderr: &mut Vec<u8>) {
        let bytes = raw.as_bytes();
        // Set while inside double quotes of this text: whether "$@" without parameters was all of it
        let mut opened: Option<(usize, usize, bool)> = None;
        let mut i = 0;
        while i < bytes.len() && self.exit_requested.is_none() {
            let quoted = within.quoted() || opened.is_some();
            match bytes[i] {
                b'"' if within == Within::Quotes => i += 1,
                b'"' if within != Within::Heredoc => {
                    i += 1;
                    match opened.take() {
                        None => opened = Some((out.done.len(), out.now.text.len(), false)),
                        Some((fields, len, no_parameters)) => {
                            let nothing = no_parameters && fields == out.done.len() && len == out.now.text.len();
                            out.started |= !nothing;
                        }
                    }
                }
                b'\'' if !quoted => {
                    let end = raw[i + 1..].find('\'').map_or(bytes.len(), |n| i + 1 + n);
                    out.quoted(&raw[i + 1..end]);
                    out.started = true;
                    i = end + 1;
                }
                b'\\' if i + 1 < bytes.len() => {
                    let next = raw[i + 1..].chars().next().unwrap_or('\\');
                    let escapes = !quoted || matches!(next, '\\' | '$' | '`' | '\n') || (next == '"' && within != Within::Heredoc);
                    if !escapes {
                        out.quoted("\\");
                        i += 1;
                        continue;
                    }
                    if next != '\n' { out.quoted(&raw[i + 1..i + 1 + next.len_utf8()]); }
                    i += 1 + next.len_utf8();
                }
                b'`' => {
                    let end = syntax::close_backquote(bytes, i).unwrap_or(bytes.len());
                    let mut script = String::new();
                    let mut chars = raw[i + 1..end].chars().peekable();
                    while let Some(c) = chars.next() {
                        let escaped = c == '\\' && chars.peek().is_some_and(|&n| matches!(n, '`' | '\\' | '$') || (n == '"' && quoted));
                        script.push(if escaped { chars.next().unwrap_or(c) } else { c });
                    }
                    let text = self.substitute(&script, stdin, stderr);
                    emit(out, &text, quoted);
                    i = end + 1;
                }
                b'$' => {
                    let mut none = false;
                    i = self.dollar(raw, i, quoted, &mut none, out, stdin, stderr);
                    if let Some(opened) = &mut opened { opened.2 |= none; }
                }
                _ => {
                    let start = i;
                    i += 1;
                    while i < bytes.len() && !matches!(bytes[i], b'\'' | b'"' | b'\\' | b'$' | b'`') { i += 1; }
                    let text = &raw[start..i];
                    match within {
                        _ if quoted => out.quoted(text),
                        Within::Value => out.value(text),
                        _ => out.literal(text),
                    }
                }
            }
        }
    }

    /// Expand what begins with the `$` at `at`, and give where the text goes on. `none` is set by
    /// `$@` without parameters.
    fn dollar(&mut self, raw: &str, at: usize, quoted: bool, none: &mut bool, out: &mut Fields, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> usize {
        let bytes = raw.as_bytes();
        let end = match bytes.get(at + 1) {
            Some(b'(') => {
                let Some(close) = syntax::close_paren(bytes, at + 1) else {
                    self.exit_requested = Some(2);
                    return bytes.len();
                };
                if let Some(expr) = syntax::arithmetic(raw, at + 1, close) {
                    let value = self.arithmetic(expr, stdin, stderr).unwrap_or(0);
                    emit(out, &value.to_string(), quoted);
                } else {
                    let text = self.substitute(&raw[at + 2..close], stdin, stderr);
                    emit(out, &text, quoted);
                }
                return close + 1;
            }
            Some(b'{') => {
                let Some(close) = syntax::close_brace(bytes, at + 1, quoted) else {
                    self.fail(2, "bad substitution", stderr);
                    return bytes.len();
                };
                self.parameter(&raw[at + 2..close], quoted, none, out, stdin, stderr);
                return close + 1;
            }
            Some(b'\'') if !quoted => {
                let close = syntax::close_ansi(bytes, at + 1).unwrap_or(bytes.len());
                out.quoted(&String::from_utf8_lossy(&coreutils::escapes(&raw[at + 2..close], coreutils::Escapes::Quotes).0));
                out.started = true;
                return close + 1;
            }
            Some(b'@' | b'*' | b'?' | b'#' | b'$' | b'!' | b'-' | b'0'..=b'9') => at + 2,
            Some(b) if b.is_ascii_alphabetic() || *b == b'_' =>
                at + 1 + bytes[at + 1..].iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'_').count(),
            _ => {
                emit(out, "$", true);
                return at + 1;
            }
        };
        self.parameter(&raw[at + 1..end], quoted, none, out, stdin, stderr);
        end
    }

    /// The output of `script` run in a child, without the newlines it ends with.
    fn substitute(&mut self, script: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> String {
        let mut bytes = Vec::new();
        let (status, clock) = {
            let _dir = super::sdk::DirGuard::save();
            let mut child = self.child();
            child.capture();
            child.errexit &= self.shopts.inherit_errexit;
            let status = child.run_script(script, stdin, &mut bytes, stderr);
            (status, child.clock)
        };
        self.sync_cwd();
        self.substitution_status = Some(status);
        self.clock = clock;
        let text = String::from_utf8_lossy(&bytes);
        text.trim_end_matches('\n').to_string()
    }

    /// Expand `expr`'s parameters and commands, then calculate it.
    pub(super) fn arithmetic(&mut self, expr: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Option<i64> {
        let mut fields = Fields::new(None);
        self.expand(expr, Within::Quotes, &mut fields, stdin, stderr);
        if self.exit_requested.is_some() { return None; }
        match self.calculate(&fields.now.text) {
            Ok(value) => Some(value),
            Err(e) if e.ends_with(super::arith::READONLY) => {
                let _ = writeln!(stderr, "sh: {e}");
                None
            }
            Err(e) => {
                self.fail(1, &format!("{}: {e}", expr.trim()), stderr);
                None
            }
        }
    }

    pub(super) fn fail(&mut self, status: i32, message: &str, stderr: &mut Vec<u8>) {
        let _ = writeln!(stderr, "sh: {message}");
        self.exit_requested.get_or_insert(status);
    }

    /// A parameter that must be set is not.
    fn unset_parameter(&mut self, message: &str, stderr: &mut Vec<u8>) {
        self.fail(if self.command_string && !self.errexit { 127 } else { 1 }, message, stderr);
    }

    /// The first character of IFS joins `$*`.
    fn joiner(&self) -> String {
        self.env.get("IFS").map_or(" ".into(), |ifs| ifs.chars().take(1).collect())
    }

    /// `name` with an optional `[subscript]` after it, as a parameter.
    fn read(&mut self, name: &str, subscript: Option<&str>, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Value {
        let one = |s: String| Value::One(Some(s));
        let target = self.target(name);
        let name = target.as_deref().unwrap_or(name);
        if let Some(items) = self.computed(name) {
            return match subscript {
                Some(star @ ("@" | "*")) => Value::List { items, star: star == "*" },
                _ => {
                    let index = subscript.map_or(Some(0), |s| self.arithmetic(s, stdin, stderr));
                    Value::One(index.and_then(|i| usize::try_from(i).ok()).and_then(|i| items.get(i).cloned()))
                }
            };
        }
        if let Some(subscript) = subscript {
            if matches!(subscript, "@" | "*") {
                let items = match (self.arrays.get(name), self.assocs.get(name)) {
                    (Some(array), _) => array.values().cloned().collect(),
                    (_, Some(assoc)) => assoc.values().cloned().collect(),
                    _ => self.env.get(name).cloned().into_iter().collect(),
                };
                return Value::List { items, star: subscript == "*" };
            }
            if self.assocs.contains_key(name) {
                let key = self.expand_single(subscript, stdin, stderr);
                return Value::One(self.assocs.get(name).and_then(|a| a.get(&key)).cloned());
            }
            let index = self.arithmetic(subscript, stdin, stderr).unwrap_or(0);
            let array = self.arrays.get(name);
            // A negative subscript counts from the end
            let last = array.and_then(|a| a.last_key_value()).map_or(0, |(&k, _)| k as i64 + 1);
            let index = usize::try_from(if index < 0 { index + last } else { index }).ok();
            return Value::One(match array {
                Some(array) => index.and_then(|i| array.get(&i)).cloned(),
                None => self.env.get(name).filter(|_| index == Some(0)).cloned(),
            });
        }
        match name {
            "@" | "*" => Value::List { items: self.pos_args.clone(), star: name == "*" },
            "?" => one(self.last_status.to_string()),
            "#" => one(self.pos_args.len().to_string()),
            "$" => one(self.ids()[0].to_string()),
            "PPID" => one(self.ids()[1].to_string()),
            "!" => Value::One(self.last_job.filter(|_| self.monitor).or_else(|| self.background.last().map(|job| job.pid)).map(|pid| pid.to_string())),
            "-" => one(self.flags()),
            "_" => one(self.last_word.clone()),
            "0" => one(self.arg0.clone()),
            "PWD" => one(self.cwd.clone()),
            _ if name.starts_with(|c: char| c.is_ascii_digit()) =>
                Value::One(name.parse::<usize>().ok().and_then(|i| self.pos_args.get(i.wrapping_sub(1))).cloned()),
            _ => Value::One(self.dynamic(name).or_else(|| self.env.get(name)
                .or_else(|| self.arrays.get(name)?.get(&0))
                .or_else(|| self.assocs.get(name)?.get("0"))
                .cloned()).or_else(|| self.standard(name))),
        }
    }

    /// The arrays that the shell itself keeps: what the last pipeline and the functions that run are.
    fn computed(&self, name: &str) -> Option<Vec<String>> {
        // The script's own frame has a name only while something runs from it
        let named = self.frames.iter().any(|frame| &*frame.name != "main");
        Some(match name {
            "PIPESTATUS" => self.pipe_status.iter().map(i32::to_string).collect(),
            "FUNCNAME" => self.frames.iter().rev().filter(|_| named).map(|frame| frame.name.to_string()).collect(),
            "BASH_LINENO" => self.frames.iter().rev().map(|frame| frame.line.to_string()).collect(),
            "BASH_SOURCE" => self.frames.iter().rev().map(|frame| frame.source.to_string()).collect(),
            _ => return None,
        })
    }

    /// What is between the braces of `${...}`, or the name after a bare `$`.
    fn parameter(&mut self, expr: &str, quoted: bool, none: &mut bool, out: &mut Fields, stdin: &Rc<Input>, stderr: &mut Vec<u8>) {
        let (length, body) = match expr.strip_prefix('#') {
            // `${#}`, `${#-word}` and `${#%pattern}` are about `$#` itself
            Some(rest) if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '*' | '?')) => (true, rest),
            _ => (false, expr),
        };
        let keys = if length { None } else { body.strip_prefix('!').filter(|b| !b.is_empty()) };
        let body = keys.unwrap_or(body);
        let name_len = match body.as_bytes().first() {
            Some(b'0'..=b'9') => body.bytes().take_while(u8::is_ascii_digit).count(),
            Some(b) if b.is_ascii_alphabetic() || *b == b'_' => body.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count(),
            Some(b'@' | b'*' | b'?' | b'#' | b'$' | b'!' | b'-') => 1,
            _ => return self.fail(1, &format!("${{{expr}}}: bad substitution"), stderr),
        };
        let (name, mut op) = body.split_at(name_len);
        let mut subscript = None;
        if op.starts_with('[') && super::builtins::identifier(name) {
            let Some(close) = close_bracket(op) else { return self.fail(1, &format!("${{{expr}}}: bad substitution"), stderr) };
            subscript = Some(&op[1..close]);
            op = &op[close + 1..];
        }
        let value = if keys.is_some() && matches!(subscript, Some("@" | "*")) {
            let target = self.target(name);
            let name = target.as_deref().unwrap_or(name);
            let items = match self.assocs.get(name) {
                Some(assoc) => assoc.keys().cloned().collect(),
                None => match self.arrays.get(name) {
                    Some(array) => array.keys().map(usize::to_string).collect(),
                    None => (0..self.computed(name).map_or(usize::from(self.env.contains_key(name)), |items| items.len())).map(|i| i.to_string()).collect(),
                },
            };
            Value::List { items, star: subscript == Some("*") }
        } else if let Some(target) = keys.filter(|_| subscript.is_none()).and_then(|_| self.target(name)) {
            // `${!reference}`: the name it stands for
            Value::One(Some(target))
        } else {
            let value = self.read(name, subscript, stdin, stderr);
            match (keys, value) {
                // `${!name}`: the parameter whose name, or `name[subscript]`, the value is
                (Some(_), Value::One(Some(target))) => {
                    let element = target.strip_suffix(']').and_then(|t| t.split_once('[')).filter(|(name, _)| super::builtins::identifier(name));
                    match element {
                        Some((name, subscript)) => self.read(name, Some(subscript), stdin, stderr),
                        None => self.read(&target, None, stdin, stderr),
                    }
                }
                (_, value) => value,
            }
        };
        if length {
            let n = match &value {
                Value::List { items, .. } => items.len(),
                Value::One(v) => {
                    if v.is_none() && self.nounset { return self.unset_parameter(&format!("{name}: unbound variable"), stderr) }
                    v.as_deref().unwrap_or("").chars().count()
                }
            };
            return if op.is_empty() { emit(out, &n.to_string(), quoted) } else { self.fail(1, &format!("${{{expr}}}: bad substitution"), stderr) };
        }

        // `:` also counts an empty value as unset
        let (test_empty, test) = match op.strip_prefix(':') {
            Some(rest) => (true, rest),
            None => (false, op),
        };
        if let Some(kind @ ('-' | '+' | '=' | '?')) = test.chars().next() {
            let word = &test[1..];
            let set = match &value {
                Value::One(v) => v.as_deref().is_some_and(|v| !test_empty || !v.is_empty()),
                Value::List { items, .. } => !items.is_empty() && !(test_empty && items.iter().all(String::is_empty)),
            };
            let nested = if quoted { Within::Quotes } else { Within::Value };
            match (kind, set) {
                ('+', false) => return,
                ('+', true) | ('-', false) => return self.expand(word, nested, out, stdin, stderr),
                ('=', false) => {
                    let text = self.expand_single(word, stdin, stderr);
                    let _ = self.assign_or_say(name, text.clone(), stderr);
                    return emit(out, &text, quoted);
                }
                ('?', false) => {
                    let text = self.expand_single(word, stdin, stderr);
                    let text = if text.is_empty() { "parameter not set" } else { &text };
                    return self.unset_parameter(&format!("{name}: {text}"), stderr);
                }
                _ => {}
            }
            return self.emit_value(value, quoted, none, out);
        }
        if matches!(value, Value::One(None)) && self.nounset {
            return self.unset_parameter(&format!("{name}: unbound variable"), stderr);
        }
        let value = if op.is_empty() { value } else {
            match self.modify(name, value, op, stdin, stderr) {
                Some(value) => value,
                None => return self.fail(1, &format!("${{{expr}}}: bad substitution"), stderr),
            }
        };
        self.emit_value(value, quoted, none, out);
    }

    fn emit_value(&mut self, value: Value, quoted: bool, none: &mut bool, out: &mut Fields) {
        match value {
            Value::One(text) => emit(out, text.as_deref().unwrap_or(""), quoted),
            Value::List { items, star } if out.ifs.is_none() || (quoted && star) => {
                let text = items.join(&if star { self.joiner() } else { " ".into() });
                emit(out, &text, quoted);
            }
            Value::List { items, .. } => {
                *none |= items.is_empty();
                for (i, item) in items.iter().enumerate() {
                    if i > 0 && (quoted || out.started) { out.end_field(); }
                    emit(out, item, quoted);
                    out.started |= quoted;
                }
            }
        }
    }

    /// `#`, `%`, `/`, `^`, `,` and `:offset:length` after a parameter's name; None when `op` is none of them.
    fn modify(&mut self, name: &str, value: Value, op: &str, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Option<Value> {
        let each = |value: Value, f: &dyn Fn(&str) -> String| match value {
            Value::One(text) => Value::One(Some(f(text.as_deref().unwrap_or("")))),
            Value::List { items, star } => Value::List { items: items.iter().map(|i| f(i)).collect(), star },
        };
        let c = op.chars().next()?;
        let twice = op[1..].starts_with(c);
        let rest = &op[1 + usize::from(twice)..];
        Some(match c {
            '#' | '%' => {
                let glob = Glob::extended(&self.expand_pattern(rest, stdin, stderr), self.shopts.extglob);
                each(value, &|text| trim(text, &glob, c == '%', twice).to_string())
            }
            '/' => {
                let (anchor, rest) = match rest.chars().next() {
                    Some(a @ ('#' | '%')) if !twice => (Some(a), &rest[1..]),
                    _ => (None, rest),
                };
                let split = syntax::find_unquoted(rest, b'/').unwrap_or(rest.len());
                let pattern = self.expand_pattern(&rest[..split], stdin, stderr);
                let with = rest.get(split + 1..).map(|w| self.expand_single(w, stdin, stderr)).unwrap_or_default();
                let glob = self.pattern(&pattern);
                if pattern.is_empty() {
                    // An anchor alone is where the text goes
                    return Some(each(value, &|text| match anchor {
                        Some('#') => format!("{with}{text}"),
                        Some(_) => format!("{text}{with}"),
                        None => text.to_string(),
                    }));
                }
                each(value, &|text| replace(text, &glob, &with, anchor, twice))
            }
            '^' | ',' | '~' => {
                // A pattern after it says which letters
                let which = (!rest.is_empty()).then(|| {
                    Glob::extended(&self.expand_pattern(rest, stdin, stderr), self.shopts.extglob)
                });
                each(value, &|text| change_case(text, twice, |c| {
                    if which.as_ref().is_some_and(|which| !which.matches(c.encode_utf8(&mut [0; 4]))) { return c.to_string(); }
                    if op.starts_with('^') || op.starts_with('~') && c.is_lowercase() { c.to_uppercase().collect() } else { c.to_lowercase().collect() }
                }))
            }
            ':' => {
                let range = &op[1..];
                let split = syntax::find_unquoted(range, b':').unwrap_or(range.len());
                let offset = self.arithmetic(&range[..split], stdin, stderr)?;
                let length = match range.get(split + 1..) {
                    Some(length) => Some(self.arithmetic(length, stdin, stderr)?),
                    None => None,
                };
                match value {
                    Value::One(text) => {
                        let text = text.unwrap_or_default();
                        if text.is_ascii() {
                            let (from, to) = span(text.len(), offset, length);
                            return Some(Value::One(Some(text[from..to].into())));
                        }
                        let chars: Vec<char> = text.chars().collect();
                        let (from, to) = span(chars.len(), offset, length);
                        Value::One(Some(chars[from..to].iter().collect()))
                    }
                    Value::List { mut items, star } => {
                        // `${@:0}` begins with `$0`
                        if matches!(name, "@" | "*") { items.insert(0, self.arg0.clone()); }
                        let (from, to) = span(items.len(), offset, length);
                        Value::List { items: items[from..to].to_vec(), star }
                    }
                }
            }
            '@' if rest == "Q" => match value {
                Value::One(None) => Value::One(None),
                value => each(value, &|text| if text.contains(char::is_control) { crate::format::shell_word(text) } else {
                    format!("'{}'", text.replace('\'', "'\\''"))
                }),
            },
            _ => return None,
        })
    }
}

fn emit(out: &mut Fields, text: &str, quoted: bool) {
    if quoted { out.quoted(text) } else { out.value(text) }
}

/// Nothing in the word expands.
fn plain(raw: &str) -> bool {
    !raw.starts_with('~') && !raw.bytes().any(|b| matches!(b, b'\'' | b'"' | b'\\' | b'$' | b'`' | b'*' | b'?' | b'[' | b'('))
}

fn span(len: usize, offset: i64, length: Option<i64>) -> (usize, usize) {
    let len = len as i64;
    let from = if offset < 0 { len + offset } else { offset };
    if from < 0 || from > len { return (0, 0); }
    let to = match length {
        None => len,
        Some(n) if n < 0 => (len + n).max(from),
        Some(n) => from.saturating_add(n).min(len),
    };
    (from as usize, to as usize)
}

/// The `]` that ends the subscript `op` begins with.
pub(super) fn close_bracket(op: &str) -> Option<usize> {
    let bytes = op.as_bytes();
    let (mut depth, mut i) = (0, 0);
    while i < bytes.len() {
        match bytes[i] {
            b'\\' | b'\'' | b'"' | b'`' | b'$' => {
                i = syntax::skip_quoted(bytes, i, false)?;
                continue;
            }
            b'[' => depth += 1,
            b']' => {
                depth -= 1;
                if depth == 0 { return Some(i); }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// `text` without the shortest or longest start (or end) that matches.
fn trim<'a>(text: &'a str, glob: &Glob, end: bool, longest: bool) -> &'a str {
    if end { &text[..text.len() - glob.end(text, longest).unwrap_or(0)] } else { &text[glob.start(text, longest).unwrap_or(0)..] }
}

/// `text` with the first (or each) longest part that matches, at `anchor` if there is one, as `with`. No part is empty.
fn replace(text: &str, glob: &Glob, with: &str, anchor: Option<char>, all: bool) -> String {
    match anchor {
        Some('#') => return glob.start(text, true).filter(|len| *len > 0).map_or_else(|| text.into(), |len| format!("{with}{}", &text[len..])),
        Some(_) => return glob.end(text, true).filter(|len| *len > 0).map_or_else(|| text.into(), |len| format!("{}{with}", &text[..text.len() - len])),
        None => {}
    }
    if let Some(exact) = glob.exact().filter(|exact| !exact.is_empty()) {
        return if all { text.replace(&exact, with) } else { text.replacen(&exact, with, 1) };
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        if let Some(len) = glob.start(rest, true).filter(|len| *len > 0) {
            out.push_str(with);
            rest = &rest[len..];
            if !all { break; }
        } else {
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
    }
    out + rest
}

fn change_case(text: &str, all: bool, change: impl Fn(char) -> String) -> String {
    text.chars().enumerate().map(|(i, c)| if all || i == 0 { change(c) } else { c.to_string() }).collect()
}

/// The words of the first `{a,b}` or `{1..5}` in `raw`, or None when there is no such list.
fn braces(raw: &str) -> Option<Vec<String>> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' | b'\'' | b'"' | b'`' | b'$' => i = syntax::skip_quoted(bytes, i, false)?,
            b'{' => {
                let mut commas = Vec::new();
                let (mut depth, mut j) = (1, i + 1);
                while j < bytes.len() {
                    match bytes[j] {
                        b'\\' | b'\'' | b'"' | b'`' | b'$' => {
                            j = syntax::skip_quoted(bytes, j, false)?;
                            continue;
                        }
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 { break; }
                        }
                        b',' if depth == 1 => commas.push(j),
                        _ => {}
                    }
                    j += 1;
                }
                if depth != 0 { return None; }
                let (before, inner, after) = (&raw[..i], &raw[i + 1..j], &raw[j + 1..]);
                let items: Vec<String> = if commas.is_empty() { sequence(inner).unwrap_or_default() } else {
                    let starts = std::iter::once(i + 1).chain(commas.iter().map(|c| c + 1));
                    starts.zip(commas.iter().copied().chain([j])).map(|(a, b)| raw[a..b].to_string()).collect()
                };
                if !items.is_empty() {
                    return Some(items.iter().map(|item| format!("{before}{item}{after}")).collect());
                }
                i = j + 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// `1..5`, `a..e`, `10..0..5`, `01..10`.
fn sequence(inner: &str) -> Option<Vec<String>> {
    const MOST: i64 = 1_000_000;
    let parts: Vec<&str> = inner.split("..").collect();
    let (first, last) = (*parts.first()?, *parts.get(1)?);
    let step = match parts.get(2) {
        Some(step) => step.parse::<i64>().ok()?.checked_abs()?.max(1),
        None => 1,
    };
    if parts.len() > 3 { return None; }
    let letter = |s: &str| (s.len() == 1 && s.as_bytes()[0].is_ascii_alphabetic()).then(|| i64::from(s.as_bytes()[0]));
    let letters = letter(first).zip(letter(last));
    let (a, b) = match letters {
        Some(ends) => ends,
        None => (first.parse().ok()?, last.parse().ok()?),
    };
    if a.checked_sub(b)?.checked_abs()? / step > MOST { return None; }
    let padded = |s: &str| s.trim_start_matches('-').starts_with('0') && s.trim_start_matches('-').len() > 1;
    let width = if padded(first) || padded(last) { first.len().max(last.len()) } else { 0 };
    let mut out = Vec::new();
    let mut n = a;
    while if a <= b { n <= b } else { n >= b } {
        out.push(if letters.is_some() { char::from(n as u8).to_string() } else { format!("{n:0width$}") });
        n += if a <= b { step } else { -step };
    }
    Some(out)
}

/// Every directory below `base`, each ending in `/`; with `files`, every path, as it stands.
fn below(cwd: &str, base: &str, files: bool, dots: bool, found: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(coreutils::resolve_path(cwd, if base.is_empty() { "." } else { base })) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') && !dots { continue; }
        // A link is not followed, so that none leads back up
        let directory = entry.file_type().is_ok_and(|t| t.is_dir());
        let path = format!("{base}{name}");
        if files { found.push(path.clone()); }
        if directory {
            let path = path + "/";
            if !files { found.push(path.clone()); }
            below(cwd, &path, files, dots, found);
        }
    }
}

/// The paths that match `pattern`, sorted; a name that begins with a dot only when the pattern's
/// does, or with `shopt -s dotglob`.
pub(super) fn pathnames(cwd: &str, pattern: &str, options: super::session::Shopts) -> Vec<String> {
    let mut found = vec![if pattern.starts_with('/') { "/".to_string() } else { String::new() }];
    let parts: Vec<&str> = pattern.split('/').filter(|p| !p.is_empty()).collect();
    for (at, part) in parts.iter().enumerate() {
        let last = at + 1 == parts.len();
        let glob = Glob::extended(part, options.extglob).any_case(options.nocaseglob);
        let mut next = Vec::new();
        for base in &found {
            // `**` is any number of directories, and at the end also what they hold
            if options.globstar && *part == "**" {
                let files = last && !pattern.ends_with('/');
                if !last || !base.is_empty() { next.push(base.clone()); }
                below(cwd, base, files, options.dotglob, &mut next);
                continue;
            }
            let mut take = |name: &str| {
                let path = format!("{base}{name}");
                let Ok(meta) = fs::metadata(coreutils::resolve_path(cwd, &path)) else { return };
                if !last && meta.is_dir() {
                    next.push(path + "/");
                } else if last && (!pattern.ends_with('/') || meta.is_dir()) {
                    next.push(if pattern.ends_with('/') { path + "/" } else { path });
                }
            };
            if let Some(name) = glob.literal() {
                take(&name);
                continue;
            }
            let Ok(entries) = fs::read_dir(coreutils::resolve_path(cwd, if base.is_empty() { "." } else { base })) else { continue };
            let mut names: Vec<String> = entries.flatten().map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| (options.dotglob || !n.starts_with('.') || part.starts_with('.') || part.starts_with("\\.")) && glob.matches(n)).collect();
            names.sort();
            names.iter().for_each(|n| take(n));
        }
        found = next;
    }
    found.retain(|p| !p.is_empty());
    found.sort();
    found.dedup();
    found
}
