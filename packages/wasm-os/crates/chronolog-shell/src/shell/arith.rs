//! Integer arithmetic of `$((...))` and `((...))`: C's operators on 64-bit numbers, with assignment.
use super::Shell;

type Number = Result<i64, String>;

/// Longest first, so that `<<=` is not read as `<`.
const OPERATORS: [&str; 41] = [
    "<<=", ">>=", "**", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "&=", "^=", "|=",
    "+", "-", "*", "/", "%", "<", ">", "=", "!", "~", "&", "^", "|", "?", ":", ",", "(", ")", "[", "]",
];
/// The binary operators by precedence, the loosest first. `&&` and `||` are apart: they skip.
const BINARY: [&[&str]; 8] = [&["|"], &["^"], &["&"], &["==", "!="], &["<=", ">=", "<", ">"], &["<<", ">>"], &["+", "-"], &["*", "/", "%"]];
/// What ends the message for an assignment to a read-only variable, which does not end the shell.
pub(super) const READONLY: &str = "readonly variable";
/// How often a variable may name another before it counts as a loop.
const MAX_DEPTH: usize = 32;

/// What a variable's `[...]` picks.
enum Sub {
    Whole,
    Index(usize),
    Key(String),
}

struct Parser<'a> {
    shell: &'a mut Shell,
    expr: &'a str,
    tokens: Vec<&'a str>,
    at: usize,
    /// In a branch that is not taken: nothing is assigned and nothing divides.
    skip: bool,
    depth: usize,
}

impl Shell {
    pub(super) fn calculate(&mut self, expr: &str) -> Number {
        calculate(self, expr, 0)
    }
}

fn calculate(shell: &mut Shell, expr: &str, depth: usize) -> Number {
    if depth > MAX_DEPTH { return Err("expression recursion level exceeded".into()); }
    let tokens = tokens(expr);
    if tokens.is_empty() { return Ok(0); }
    let mut parser = Parser { shell, expr, tokens, at: 0, skip: false, depth };
    let value = parser.comma()?;
    match parser.peek() {
        Some(token) => Err(format!("syntax error near {token}")),
        None => Ok(value),
    }
}

fn tokens(expr: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = expr.trim_start();
    while !rest.is_empty() {
        let word = rest.bytes().take_while(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'#')).count();
        let len = if word > 0 { word } else {
            // Another character is a key's, or a syntax error where it stands
            OPERATORS.iter().find(|op| rest.starts_with(**op)).map_or_else(|| rest.chars().next().map_or(1, char::len_utf8), |op| op.len())
        };
        out.push(&rest[..len]);
        rest = rest[len..].trim_start();
    }
    out
}

fn number(token: &str) -> Number {
    let (digits, base) = if let Some(hex) = token.strip_prefix("0x").or_else(|| token.strip_prefix("0X")) {
        (hex, 16)
    } else if let Some((base, digits)) = token.split_once('#') {
        (digits, base.parse().ok().filter(|b| (2..=36).contains(b)).ok_or_else(|| format!("{token}: invalid base"))?)
    } else if token.len() > 1 && token.starts_with('0') {
        (&token[1..], 8)
    } else {
        (token, 10)
    };
    i64::from_str_radix(digits, base).map_err(|_| format!("{token}: invalid number"))
}

fn apply(op: &str, a: i64, b: i64) -> Number {
    Ok(match op {
        "+" => a.wrapping_add(b),
        "-" => a.wrapping_sub(b),
        "*" => a.wrapping_mul(b),
        "/" | "%" if b == 0 => return Err("division by 0".into()),
        "/" => a.wrapping_div(b),
        "%" => a.wrapping_rem(b),
        "<<" => a.wrapping_shl(b as u32),
        ">>" => a.wrapping_shr(b as u32),
        "&" => a & b,
        "^" => a ^ b,
        "|" => a | b,
        "==" => i64::from(a == b),
        "!=" => i64::from(a != b),
        "<" => i64::from(a < b),
        "<=" => i64::from(a <= b),
        ">" => i64::from(a > b),
        ">=" => i64::from(a >= b),
        _ => return Err(format!("syntax error near {op}")),
    })
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a str> {
        self.tokens.get(self.at).copied()
    }

    fn eat(&mut self, token: &str) -> bool {
        let found = self.peek() == Some(token);
        self.at += usize::from(found);
        found
    }

    fn expect(&mut self, token: &str) -> Result<(), String> {
        if self.eat(token) { Ok(()) } else { Err(format!("syntax error: expected {token}")) }
    }

    /// The value of `f`, for its effects only when `run`.
    fn when(&mut self, run: bool, f: fn(&mut Self) -> Number) -> Number {
        let outer = self.skip;
        self.skip |= !run;
        let value = f(self);
        self.skip = outer;
        value
    }

    fn comma(&mut self) -> Number {
        let mut value = self.assignment()?;
        while self.eat(",") { value = self.assignment()?; }
        Ok(value)
    }

    fn assignment(&mut self) -> Number {
        let start = self.at;
        if let Some(name) = self.variable()? {
            if let Some(op) = self.peek().filter(|op| op.ends_with('=') && !matches!(*op, "==" | "!=" | "<=" | ">=")) {
                self.at += 1;
                let value = self.assignment()?;
                let value = match op.strip_suffix('=') {
                    Some("") | None => value,
                    Some(_) if self.skip => 0,
                    Some(op) => {
                        let old = self.get(&name)?;
                        apply(op, old, value)?
                    }
                };
                self.set(&name, value)?;
                return Ok(value);
            }
        }
        self.at = start;
        self.ternary()
    }

    fn ternary(&mut self) -> Number {
        let test = self.or()?;
        if !self.eat("?") { return Ok(test); }
        let yes = self.when(test != 0, Self::assignment)?;
        self.expect(":")?;
        let no = self.when(test == 0, Self::assignment)?;
        Ok(if test != 0 { yes } else { no })
    }

    fn or(&mut self) -> Number {
        let mut value = self.and()?;
        while self.eat("||") {
            let right = self.when(value == 0, Self::and)?;
            value = i64::from(value != 0 || right != 0);
        }
        Ok(value)
    }

    fn and(&mut self) -> Number {
        let mut value = self.binary(0)?;
        while self.eat("&&") {
            let right = self.when(value != 0, |p| p.binary(0))?;
            value = i64::from(value != 0 && right != 0);
        }
        Ok(value)
    }

    fn binary(&mut self, level: usize) -> Number {
        let Some(operators) = BINARY.get(level) else { return self.power() };
        let mut value = self.binary(level + 1)?;
        while let Some(op) = self.peek().filter(|op| operators.contains(op)) {
            self.at += 1;
            let right = self.binary(level + 1)?;
            value = if self.skip { 0 } else { apply(op, value, right)? };
        }
        Ok(value)
    }

    fn power(&mut self) -> Number {
        let base = self.unary()?;
        if !self.eat("**") { return Ok(base); }
        let exponent = self.power()?;
        let exponent = u32::try_from(exponent).map_err(|_| "exponent less than 0".to_string())?;
        Ok(base.wrapping_pow(exponent))
    }

    fn unary(&mut self) -> Number {
        for op in ["++", "--"] {
            if self.eat(op) {
                let start = self.at;
                if let Some(name) = self.variable()? {
                    let value = self.get(&name)?.wrapping_add(if op == "++" { 1 } else { -1 });
                    self.set(&name, value)?;
                    return Ok(value);
                }
                // `--1` is two signs
                self.at = start;
                return self.unary();
            }
        }
        if self.eat("-") { return Ok(self.unary()?.wrapping_neg()); }
        if self.eat("+") { return self.unary(); }
        if self.eat("!") { return Ok(i64::from(self.unary()? == 0)); }
        if self.eat("~") { return Ok(!self.unary()?); }
        self.primary()
    }

    fn primary(&mut self) -> Number {
        if self.eat("(") {
            let value = self.comma()?;
            self.expect(")")?;
            return Ok(value);
        }
        if let Some(name) = self.variable()? {
            let value = self.get(&name)?;
            for (op, by) in [("++", 1), ("--", -1)] {
                if self.eat(op) { self.set(&name, value.wrapping_add(by))?; }
            }
            return Ok(value);
        }
        let token = self.peek().ok_or("syntax error: operand expected")?;
        self.at += 1;
        if !token.starts_with(|c: char| c.is_ascii_digit()) { return Err(format!("syntax error near {token}")); }
        number(token)
    }

    /// A variable's name, or `name[index]`.
    fn variable(&mut self) -> Result<Option<(&'a str, Sub)>, String> {
        let Some(name) = self.peek().filter(|t| super::builtins::identifier(t)) else { return Ok(None) };
        self.at += 1;
        if !self.eat("[") { return Ok(Some((name, Sub::Whole))); }
        if self.shell.assocs.contains_key(self.shell.target(name).as_deref().unwrap_or(name)) {
            // The key is the text up to the `]`, as it stands
            let offset = |token: &str| token.as_ptr() as usize - self.expr.as_ptr() as usize;
            let start = offset(self.tokens[self.at - 1]) + 1;
            let mut depth = 0;
            while let Some(token) = self.peek() {
                self.at += 1;
                match token {
                    "[" => depth += 1,
                    "]" if depth == 0 => return Ok(Some((name, Sub::Key(self.expr[start..offset(token)].to_string())))),
                    "]" => depth -= 1,
                    _ => {}
                }
            }
            return Err("syntax error: expected ]".into());
        }
        let index = self.comma()?;
        self.expect("]")?;
        Ok(Some((name, Sub::Index(usize::try_from(index).map_err(|_| format!("{name}: bad array subscript"))?))))
    }

    fn get(&mut self, (name, sub): &(&str, Sub)) -> Number {
        if self.skip { return Ok(0); }
        let target = self.shell.target(name);
        let name = target.as_deref().unwrap_or(name);
        let text = match sub {
            Sub::Index(i) => self.shell.arrays.get(name).and_then(|a| a.get(i)).cloned().unwrap_or_default(),
            Sub::Key(key) => self.shell.assocs.get(name).and_then(|a| a.get(key)).cloned().unwrap_or_default(),
            Sub::Whole => self.shell.value_of(name).into_owned(),
        };
        let text = text.trim();
        if text.is_empty() { return Ok(0); }
        if let Ok(value) = text.parse() {
            if !text.starts_with('0') && !text.starts_with('+') { return Ok(value); }
        }
        calculate(self.shell, text, self.depth + 1)
    }

    fn set(&mut self, (name, sub): &(&str, Sub), value: i64) -> Result<(), String> {
        if self.skip { return Ok(()); }
        let value = value.to_string();
        let target = self.shell.target(name);
        let name = target.as_deref().unwrap_or(name);
        match sub {
            _ if self.shell.is_readonly(name) => Err(format!("{name}: {READONLY}")),
            Sub::Index(i) => {
                std::rc::Rc::make_mut(&mut self.shell.arrays).entry(name.to_string()).or_default().insert(*i, value);
                Ok(())
            }
            Sub::Key(key) => {
                std::rc::Rc::make_mut(&mut self.shell.assocs).entry(name.to_string()).or_default().insert(key.clone(), value);
                Ok(())
            }
            Sub::Whole => self.shell.assign(name, value),
        }
    }
}
