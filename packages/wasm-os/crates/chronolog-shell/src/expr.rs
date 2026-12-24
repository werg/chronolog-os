//! `expr`: arithmetic, comparisons and matches of its arguments, each a word of the expression.
use crate::text::regex_of;
use std::io::Write;

type Answer = Result<String, String>;

struct Words<'a> {
    words: &'a [String],
    at: usize,
}

/// From the loosest to the tightest.
const LEVELS: [&[&str]; 6] = [&["|"], &["&"], &["=", "==", "!=", "<", ">", "<=", ">="], &["+", "-"], &["*", "/", "%"], &[":"]];

fn nothing(text: &str) -> bool {
    text.is_empty() || text.parse() == Ok(0i64)
}

fn matched(text: &str, pattern: &str) -> Answer {
    let regex = regex::Regex::new(&format!("^(?:{})", regex_of(pattern, false))).map_err(|e| e.to_string())?;
    let found = regex.captures(text);
    if regex.captures_len() > 1 { return Ok(found.and_then(|c| Some(c.get(1)?.as_str().to_string())).unwrap_or_default()); }
    Ok(found.map_or(0, |c| c[0].chars().count()).to_string())
}

fn apply(op: &str, a: String, b: String) -> Answer {
    match op {
        "|" => return Ok(if !nothing(&a) { a } else if !nothing(&b) { b } else { "0".into() }),
        "&" => return Ok(if nothing(&a) || nothing(&b) { "0".into() } else { a }),
        ":" => return matched(&a, &b),
        _ => {}
    }
    let numbers = (a.parse::<i64>(), b.parse::<i64>());
    if LEVELS[2].contains(&op) {
        let order = if let (Ok(a), Ok(b)) = &numbers { a.cmp(b) } else { a.cmp(&b) };
        let holds = match op { "=" | "==" => order.is_eq(), "!=" => order.is_ne(), "<" => order.is_lt(), ">" => order.is_gt(), "<=" => order.is_le(), _ => order.is_ge() };
        return Ok(i32::from(holds).to_string());
    }
    let (Ok(a), Ok(b)) = numbers else { return Err("non-integer argument".into()) };
    if b == 0 && matches!(op, "/" | "%") { return Err("division by zero".into()); }
    let value = match op { "+" => a.checked_add(b), "-" => a.checked_sub(b), "*" => a.checked_mul(b), "/" => a.checked_div(b), _ => a.checked_rem(b) };
    value.map(|n| n.to_string()).ok_or_else(|| "integer result too large".into())
}

impl Words<'_> {
    fn next(&mut self) -> Result<&str, String> {
        self.at += 1;
        let before = self.at.checked_sub(2).and_then(|at| self.words.get(at)).map_or("expr", String::as_str);
        self.words.get(self.at - 1).map(String::as_str).ok_or_else(|| format!("syntax error: missing argument after '{before}'"))
    }

    fn level(&mut self, level: usize) -> Answer {
        let Some(ops) = LEVELS.get(level) else { return self.single() };
        let mut value = self.level(level + 1)?;
        while let Some(op) = self.words.get(self.at).filter(|op| ops.contains(&op.as_str())).cloned() {
            self.at += 1;
            let right = self.level(level + 1)?;
            value = apply(&op, value, right)?;
        }
        Ok(value)
    }

    fn single(&mut self) -> Answer {
        let word = self.next()?.to_string();
        // Before an operator or alone, a name of these is a text
        let named = self.words.get(self.at).is_some_and(|next| !LEVELS.concat().contains(&next.as_str()) && next != ")");
        match word.as_str() {
            "(" => {
                let value = self.level(0)?;
                if self.next()? != ")" { return Err("syntax error: expecting ')'".into()); }
                Ok(value)
            }
            "+" => self.next().map(str::to_string),
            "length" if named => Ok(self.single()?.chars().count().to_string()),
            "match" if named => {
                let (text, pattern) = (self.single()?, self.single()?);
                matched(&text, &pattern)
            }
            "index" if named => {
                let (text, any) = (self.single()?, self.single()?);
                Ok(text.chars().position(|c| any.contains(c)).map_or(0, |at| at + 1).to_string())
            }
            "substr" if named => {
                let (text, from, len) = (self.single()?, self.single()?, self.single()?);
                let (Some(from), Some(len)) = (from.parse::<usize>().ok().filter(|n| *n > 0), len.parse().ok()) else { return Ok(String::new()) };
                Ok(text.chars().skip(from - 1).take(len).collect())
            }
            _ => Ok(word),
        }
    }
}

/// The status is 1 for 0 and for nothing.
pub fn run(args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let words = args.strip_prefix(&["--".to_string()]).unwrap_or(args);
    let mut words = Words { words, at: 0 };
    let value = if words.words.is_empty() { Err("missing operand".into()) } else { words.level(0) };
    match value {
        Ok(_) if words.at < words.words.len() => {
            let _ = writeln!(stderr, "expr: syntax error: unexpected argument '{}'", words.words[words.at]);
            2
        }
        Ok(value) => {
            let _ = writeln!(stdout, "{value}");
            i32::from(nothing(&value))
        }
        Err(e) => {
            let _ = writeln!(stderr, "expr: {e}");
            2
        }
    }
}
