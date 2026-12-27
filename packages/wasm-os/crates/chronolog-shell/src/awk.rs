//! `awk`: the POSIX language. What is printed to a command is kept until the command is closed or the
//! program ends, and the command then runs with all of it.
use crate::input::Input;
use crate::coreutils::{escapes, resolve_path, Escapes};
use crate::format::printf;
use crate::text::{date_text, days_of, regex_of};
use crate::zone::Zone;
use regex::Regex;
use crate::support::unsupported;
use std::collections::{BTreeMap, HashMap};
use crate::files as fs;
use std::io::Write;
use std::rc::Rc;

#[derive(Clone, Debug, PartialEq)]
enum Token {
    Number(f64),
    Text(String),
    Regex(String),
    Name(String),
    /// A name with its `(` right behind it: a function's call
    Call(String),
    Word(&'static str),
    Op(&'static str),
    Newline,
}

const WORDS: [&str; 19] = ["BEGIN", "END", "function", "func", "if", "else", "while", "do", "for", "in", "break", "continue", "next", "exit", "return",
    "delete", "print", "printf", "getline"];
const OPS: [&str; 42] = ["**=", ">>", "&&", "||", "++", "--", "+=", "-=", "*=", "/=", "%=", "^=", "**", "==", "<=", ">=", "!=", "!~", "{", "}", "(", ")",
    "[", "]", ";", ",", "+", "-", "*", "/", "%", "^", "!", ">", "<", "|", "?", ":", "~", "$", "=", "&"];

fn tokens(source: &str) -> Result<Vec<Token>, String> {
    let bytes = source.as_bytes();
    let mut out: Vec<Token> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &source[i..];
        match bytes[i] {
            b' ' | b'\t' | b'\r' => i += 1,
            b'\\' if rest.starts_with("\\\n") => i += 2,
            b'\n' => {
                out.push(Token::Newline);
                i += 1;
            }
            b'#' => i += rest.find('\n').unwrap_or(rest.len()),
            b'"' => {
                let mut end = i + 1;
                while end < bytes.len() && bytes[end] != b'"' { end += 1 + usize::from(bytes[end] == b'\\'); }
                if end >= bytes.len() { return Err("unterminated string".into()); }
                out.push(Token::Text(text_of(&source[i + 1..end])));
                i = end + 1;
            }
            // Where a value ended, `/` divides
            b'/' if !matches!(out.last(), Some(Token::Number(_) | Token::Text(_) | Token::Name(_) | Token::Regex(_) | Token::Op(")" | "]" | "$" | "++" | "--"))) => {
                let mut end = i + 1;
                let mut set = false;
                while end < bytes.len() && (bytes[end] != b'/' || set) {
                    match bytes[end] {
                        b'\\' => end += 1,
                        b'\n' => return Err("unterminated regular expression".into()),
                        b'[' if !set => {
                            set = true;
                            // `[]...]` and `[^]...]` hold the bracket
                            if bytes.get(end + 1) == Some(&b'^') { end += 1; }
                            if bytes.get(end + 1) == Some(&b']') { end += 1; }
                        }
                        b']' => set = false,
                        _ => {}
                    }
                    end += 1;
                }
                if end >= bytes.len() { return Err("unterminated regular expression".into()); }
                out.push(Token::Regex(source[i + 1..end].replace("\\/", "/")));
                i = end + 1;
            }
            b if b.is_ascii_digit() || (b == b'.' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit)) => {
                let len = number_len(rest);
                out.push(Token::Number(rest[..len].parse().unwrap_or(0.0)));
                i += len;
            }
            b if b.is_ascii_alphabetic() || b == b'_' => {
                let len = rest.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
                let name = &rest[..len];
                i += len;
                out.push(match WORDS.iter().find(|w| **w == name) {
                    Some(word) => Token::Word(word),
                    None if bytes.get(i) == Some(&b'(') => Token::Call(name.into()),
                    // Only a function of awk itself may stand apart from its parenthesis
                    None if BUILTINS.contains(&name) && source[i..].trim_start_matches([' ', '\t']).starts_with('(') => {
                        i += source[i..].len() - source[i..].trim_start_matches([' ', '\t']).len();
                        Token::Call(name.into())
                    }
                    None => Token::Name(name.into()),
                });
            }
            _ => {
                let op = OPS.iter().find(|op| rest.starts_with(**op)).ok_or_else(|| format!("syntax error near {}", rest.chars().take(20).collect::<String>()))?;
                out.push(Token::Op(match *op { "**" => "^", "**=" => "^=", op => op }));
                i += op.len();
            }
        }
    }
    Ok(out)
}

fn text_of(raw: &str) -> String {
    String::from_utf8_lossy(&escapes(&raw.replace("\\/", "/"), Escapes::Printf).0).into_owned()
}

/// The number `text` is, of which `number_len` has found that it is one, or nothing.
fn parsed(text: &str) -> f64 {
    // Fifteen digits are exact as they are
    if text.len() <= 15 && text.bytes().all(|b| b.is_ascii_digit()) {
        return text.bytes().fold(0u64, |n, b| n * 10 + u64::from(b - b'0')) as f64;
    }
    text.parse().unwrap_or(0.0)
}

/// How much of the start of `text` is a number.
fn number_len(text: &str) -> usize {
    let bytes = text.as_bytes();
    let digits = |from: usize| bytes[from.min(bytes.len())..].iter().take_while(|b| b.is_ascii_digit()).count();
    let mut at = usize::from(matches!(bytes.first(), Some(b'+' | b'-')));
    let whole = digits(at);
    at += whole;
    let mut fraction = 0;
    if bytes.get(at) == Some(&b'.') {
        fraction = digits(at + 1);
        if whole + fraction > 0 { at += 1 + fraction; }
    }
    if whole + fraction == 0 { return 0; }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        let sign = usize::from(matches!(bytes.get(at + 1), Some(b'+' | b'-')));
        let power = digits(at + 1 + sign);
        if power > 0 { at += 1 + sign + power; }
    }
    at
}

#[derive(Clone, Debug)]
enum Value {
    Number(f64),
    Text(Rc<str>),
    /// Input that looks like a number compares as one
    Input(Rc<str>),
    Unset,
}

impl Value {
    fn text(text: impl Into<Rc<str>>) -> Self {
        Value::Text(text.into())
    }

    fn number(&self) -> f64 {
        match self {
            Value::Number(n) => *n,
            Value::Text(s) | Value::Input(s) => {
                let s = s.trim_start();
                parsed(&s[..number_len(s)])
            }
            Value::Unset => 0.0,
        }
    }

    /// Input whose whole text is a number.
    fn numeric(&self) -> Option<f64> {
        match self {
            Value::Number(n) => Some(*n),
            Value::Input(s) => {
                let s = s.trim();
                let len = number_len(s);
                (len > 0 && len == s.len()).then(|| parsed(s))
            }
            Value::Unset => Some(0.0),
            Value::Text(_) => None,
        }
    }

    fn truth(&self) -> bool {
        match (self, self.numeric()) {
            (_, Some(n)) => n != 0.0,
            (Value::Text(s) | Value::Input(s), None) => !s.is_empty(),
            _ => false,
        }
    }
}

type Place = usize;

enum Expr {
    Value(Value),
    Regex(Rc<Regex>),
    Field(Box<Expr>),
    Variable(Place),
    Element(Place, Vec<Expr>),
    In(Vec<Expr>, Place),
    Assign(&'static str, Box<Expr>, Box<Expr>),
    /// `++x`, `x++`: the step and whether the value is the old one
    Step(f64, bool, Box<Expr>),
    Not(Box<Expr>),
    Minus(Box<Expr>),
    Plus(Box<Expr>),
    Binary(&'static str, Box<Expr>, Box<Expr>),
    Concat(Box<Expr>, Box<Expr>),
    Match(bool, Box<Expr>, Box<Expr>),
    Choose(Box<Expr>, Box<Expr>, Box<Expr>),
    Builtin(&'static str, Vec<Expr>),
    Call(usize, Vec<Expr>),
    /// Into what, and from which file or command
    Getline(Option<Box<Expr>>, Option<(From, Box<Expr>)>),
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum From {
    File,
    Command,
}

/// Where `print` writes.
#[derive(Clone, Copy, PartialEq)]
enum Onto {
    File,
    End,
    Command,
}

enum Statement {
    Expr(Expr),
    /// Values, and where they go if not to the output
    Print(Vec<Expr>, Option<(Onto, Expr)>),
    Printf(Vec<Expr>, Option<(Onto, Expr)>),
    If(Expr, Block, Block),
    While(Expr, Block),
    Do(Block, Expr),
    For(Block, Option<Expr>, Block, Block),
    ForIn(Expr, Place, Block),
    Break,
    Continue,
    Next,
    Exit(Option<Expr>),
    Return(Option<Expr>),
    Delete(Place, Option<Vec<Expr>>),
}

type Block = Vec<Statement>;

enum Pattern {
    Begin,
    End,
    Always,
    When(Expr),
    /// From one to the other; whether it is inside is kept by the rule's number
    Range(Expr, Expr),
}

#[derive(Default)]
struct Program {
    rules: Vec<(Pattern, Option<Block>)>,
    functions: Vec<(usize, Block)>,
    globals: Vec<String>,
}

const BUILTINS: [&str; 25] = ["length", "substr", "index", "split", "sub", "gsub", "match", "sprintf", "sin", "cos", "atan2", "exp", "log", "sqrt",
    "int", "rand", "srand", "tolower", "toupper", "systime", "strftime", "mktime", "fflush", "system", "close"];
/// A function's own variables are numbered from here.
const LOCAL: usize = 1 << 30;
/// How deep functions and expressions may nest before the program is refused.
const MAX_DEPTH: usize = 200;

struct Parser {
    tokens: Vec<Token>,
    at: usize,
    program: Program,
    locals: Vec<String>,
    functions: HashMap<String, usize>,
    /// Inside `print`'s list `>` is a redirection
    no_greater: bool,
    depth: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.at)
    }

    fn op(&mut self, op: &str) -> bool {
        let found = matches!(self.peek(), Some(Token::Op(o)) if *o == op);
        self.at += usize::from(found);
        found
    }

    fn word(&mut self, word: &str) -> bool {
        let found = matches!(self.peek(), Some(Token::Word(w)) if *w == word);
        self.at += usize::from(found);
        found
    }

    fn need(&mut self, op: &str) -> Result<(), String> {
        if self.op(op) { Ok(()) } else { Err(format!("syntax error: expected {op}, got {}", self.shown())) }
    }

    fn shown(&self) -> String {
        match self.peek() {
            None => "the end of the program".into(),
            Some(Token::Newline) => "the end of the line".into(),
            Some(Token::Number(n)) => n.to_string(),
            Some(Token::Text(s) | Token::Regex(s) | Token::Name(s) | Token::Call(s)) => s.clone(),
            Some(Token::Word(s) | Token::Op(s)) => s.to_string(),
        }
    }

    fn newlines(&mut self) {
        while matches!(self.peek(), Some(Token::Newline)) { self.at += 1; }
    }

    fn ends(&mut self) {
        while matches!(self.peek(), Some(Token::Newline | Token::Op(";"))) { self.at += 1; }
    }

    fn place(&mut self, name: &str) -> Place {
        if let Some(at) = self.locals.iter().position(|l| l == name) { return LOCAL + at; }
        global(&mut self.program.globals, name)
    }

    fn program(&mut self) -> Result<(), String> {
        // Functions may be called before they are defined
        for i in 0..self.tokens.len() {
            if matches!(self.tokens[i], Token::Word("function" | "func")) {
                if let Some(Token::Name(name) | Token::Call(name)) = self.tokens.get(i + 1) {
                    let next = self.functions.len();
                    self.functions.insert(name.clone(), next);
                }
            }
        }
        self.ends();
        while self.peek().is_some() {
            if self.word("function") || self.word("func") {
                let Some(Token::Name(_) | Token::Call(_)) = self.peek() else { return Err(format!("syntax error: expected a function's name, got {}", self.shown())) };
                self.at += 1;
                self.need("(")?;
                self.locals.clear();
                while !self.op(")") {
                    let Some(Token::Name(name)) = self.peek().cloned() else { return Err(format!("syntax error: expected a parameter, got {}", self.shown())) };
                    self.at += 1;
                    self.locals.push(name);
                    self.op(",");
                    self.newlines();
                }
                self.newlines();
                let count = self.locals.len();
                let body = self.block()?;
                self.program.functions.push((count, body));
                self.locals.clear();
            } else {
                let pattern = if self.word("BEGIN") { Pattern::Begin } else if self.word("END") { Pattern::End } else if matches!(self.peek(), Some(Token::Op("{"))) { Pattern::Always } else {
                    let from = self.expr()?;
                    if self.op(",") {
                        self.newlines();
                        Pattern::Range(from, self.expr()?)
                    } else { Pattern::When(from) }
                };
                let action = if matches!(self.peek(), Some(Token::Op("{"))) { Some(self.block()?) } else { None };
                if action.is_none() && matches!(pattern, Pattern::Begin | Pattern::End) { return Err("syntax error: BEGIN and END need an action".into()); }
                self.program.rules.push((pattern, action));
            }
            if !matches!(self.peek(), None | Some(Token::Newline | Token::Op(";"))) && !matches!(self.tokens.get(self.at - 1), Some(Token::Op("}"))) {
                return Err(format!("syntax error near {}", self.shown()));
            }
            self.ends();
        }
        Ok(())
    }

    fn block(&mut self) -> Result<Block, String> {
        self.need("{")?;
        let mut out = Vec::new();
        self.ends();
        while !self.op("}") {
            if self.peek().is_none() { return Err("syntax error: expected }".into()); }
            out.push(self.statement()?);
            self.ends();
        }
        Ok(out)
    }

    /// The body of an `if` or a loop.
    fn body(&mut self) -> Result<Block, String> {
        self.newlines();
        if matches!(self.peek(), Some(Token::Op("{"))) { return self.block(); }
        if self.op(";") { return Ok(Vec::new()); }
        Ok(vec![self.statement()?])
    }

    fn statement(&mut self) -> Result<Statement, String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH { return Err("the program nests too deeply".into()); }
        let statement = self.one();
        self.depth -= 1;
        statement
    }

    fn one(&mut self) -> Result<Statement, String> {
        if matches!(self.peek(), Some(Token::Op("{"))) {
            return Ok(Statement::If(Expr::Value(Value::Number(1.0)), self.block()?, Vec::new()));
        }
        let Some(Token::Word(word)) = self.peek().cloned().filter(|t| *t != Token::Word("getline")) else { return self.simple() };
        self.at += 1;
        let statement = match word {
            "if" => {
                self.need("(")?;
                let test = self.expr()?;
                self.need(")")?;
                let yes = self.body()?;
                let before = self.at;
                self.ends();
                let no = if self.word("else") { self.body()? } else {
                    self.at = before;
                    Vec::new()
                };
                return Ok(Statement::If(test, yes, no));
            }
            "while" => {
                self.need("(")?;
                let test = self.expr()?;
                self.need(")")?;
                return Ok(Statement::While(test, self.body()?));
            }
            "do" => {
                let body = self.body()?;
                self.ends();
                if !self.word("while") { return Err(format!("syntax error: expected while, got {}", self.shown())); }
                self.need("(")?;
                let test = self.expr()?;
                self.need(")")?;
                Statement::Do(body, test)
            }
            "for" => {
                self.need("(")?;
                if let (Some(Token::Name(name)), Some(Token::Word("in")), Some(Token::Name(array)), Some(Token::Op(")"))) =
                    (self.tokens.get(self.at).cloned(), self.tokens.get(self.at + 1), self.tokens.get(self.at + 2).cloned(), self.tokens.get(self.at + 3))
                {
                    self.at += 4;
                    let (name, array) = (self.place(&name), self.place(&array));
                    return Ok(Statement::ForIn(Expr::Variable(name), array, self.body()?));
                }
                let first = if self.op(";") { Vec::new() } else {
                    let first = self.simple()?;
                    self.need(";")?;
                    vec![first]
                };
                self.newlines();
                let test = if self.op(";") { None } else {
                    let test = self.expr()?;
                    self.need(";")?;
                    Some(test)
                };
                self.newlines();
                let step = if self.op(")") { Vec::new() } else {
                    let step = self.simple()?;
                    self.need(")")?;
                    vec![step]
                };
                return Ok(Statement::For(first, test, step, self.body()?));
            }
            "break" => Statement::Break,
            "continue" => Statement::Continue,
            "next" => Statement::Next,
            "exit" | "return" => {
                let value = if self.at_end() { None } else { Some(self.expr()?) };
                if word == "exit" { Statement::Exit(value) } else { Statement::Return(value) }
            }
            _ => {
                self.at -= 1;
                self.simple()?
            }
        };
        self.ended()?;
        Ok(statement)
    }

    fn at_end(&self) -> bool {
        matches!(self.peek(), None | Some(Token::Newline | Token::Op(";" | "}" | ")" | ">" | ">>" | "|")))
    }

    fn ended(&self) -> Result<(), String> {
        if matches!(self.peek(), None | Some(Token::Newline | Token::Op(";" | "}"))) { Ok(()) } else { Err(format!("syntax error near {}", self.shown())) }
    }

    /// A statement `for` also takes in its parentheses.
    fn simple(&mut self) -> Result<Statement, String> {
        if self.word("delete") {
            let Some(Token::Name(name)) = self.peek().cloned() else { return Err("syntax error: delete needs an array".into()) };
            self.at += 1;
            let array = self.place(&name);
            let keys = if self.op("[") { Some(self.list("]")?) } else { None };
            return Ok(Statement::Delete(array, keys));
        }
        let prints = if self.word("print") { "print" } else if self.word("printf") { "printf" } else { return Ok(Statement::Expr(self.expr()?)) };
        let mut values = Vec::new();
        self.no_greater = true;
        if !self.at_end() {
            // `print (a, b) > file`, but `print (a)(b)` and `print (a) + 1` are expressions
            let start = self.at;
            let grouped = self.op("(").then(|| self.unrestricted(|p| p.list(")"))).transpose().ok().flatten().filter(|_| self.at_end());
            values = match grouped {
                Some(values) => values,
                None => {
                    self.at = start;
                    let mut values = vec![self.expr()?];
                    while self.op(",") {
                        self.newlines();
                        values.push(self.expr()?);
                    }
                    values
                }
            };
        }
        self.no_greater = false;
        let onto = [(">>", Onto::End), (">", Onto::File), ("|", Onto::Command)].into_iter().find(|(op, _)| self.op(op));
        let file = match onto { Some((_, onto)) => Some((onto, self.concat()?)), None => None };
        if prints == "print" { return Ok(Statement::Print(values, file)); }
        if values.is_empty() { return Err("syntax error: printf needs a format".into()); }
        Ok(Statement::Printf(values, file))
    }

    fn list(&mut self, end: &str) -> Result<Vec<Expr>, String> {
        let mut out = Vec::new();
        self.newlines();
        while !self.op(end) {
            out.push(self.expr()?);
            self.newlines();
            if !self.op(",") && !matches!(self.peek(), Some(Token::Op(o)) if *o == end) { return Err(format!("syntax error near {}", self.shown())); }
            self.newlines();
        }
        Ok(out)
    }

    /// Between brackets `>` compares again.
    fn unrestricted<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        let outer = std::mem::take(&mut self.no_greater);
        let value = f(self);
        self.no_greater = outer;
        value
    }

    fn expr(&mut self) -> Result<Expr, String> {
        self.depth += 1;
        if self.depth > MAX_DEPTH { return Err("the program nests too deeply".into()); }
        let value = self.ternary();
        self.depth -= 1;
        let value = value?;
        if matches!(value, Expr::Variable(_) | Expr::Element(..) | Expr::Field(_)) {
            for op in ["=", "+=", "-=", "*=", "/=", "%=", "^="] {
                if self.op(op) {
                    self.newlines();
                    return Ok(Expr::Assign(op, Box::new(value), Box::new(self.expr()?)));
                }
            }
        }
        Ok(value)
    }

    fn ternary(&mut self) -> Result<Expr, String> {
        let test = self.or()?;
        if !self.op("?") { return Ok(test); }
        self.newlines();
        let yes = self.expr()?;
        self.newlines();
        self.need(":")?;
        self.newlines();
        Ok(Expr::Choose(Box::new(test), Box::new(yes), Box::new(self.expr()?)))
    }

    fn or(&mut self) -> Result<Expr, String> {
        let mut value = self.and()?;
        while self.op("||") {
            self.newlines();
            value = Expr::Binary("||", Box::new(value), Box::new(self.and()?));
        }
        Ok(value)
    }

    fn and(&mut self) -> Result<Expr, String> {
        let mut value = self.within()?;
        while self.op("&&") {
            self.newlines();
            value = Expr::Binary("&&", Box::new(value), Box::new(self.within()?));
        }
        Ok(value)
    }

    fn within(&mut self) -> Result<Expr, String> {
        let mut value = self.matching()?;
        while self.word("in") {
            let Some(Token::Name(name)) = self.peek().cloned() else { return Err("syntax error: expected an array after in".into()) };
            self.at += 1;
            value = Expr::In(vec![value], self.place(&name));
        }
        Ok(value)
    }

    fn matching(&mut self) -> Result<Expr, String> {
        let mut value = self.comparison()?;
        loop {
            let negated = matches!(self.peek(), Some(Token::Op("!~")));
            if !self.op("~") && !self.op("!~") { return Ok(value); }
            value = Expr::Match(negated, Box::new(value), Box::new(self.comparison()?));
        }
    }

    /// `"command" | getline`, whose command is all that is put together before it.
    fn piped(&mut self) -> Result<Expr, String> {
        let mut value = self.concat()?;
        while matches!((self.peek(), self.tokens.get(self.at + 1)), (Some(Token::Op("|")), Some(Token::Word("getline")))) {
            self.at += 2;
            value = Expr::Getline(self.getline_to()?, Some((From::Command, Box::new(value))));
        }
        Ok(value)
    }

    fn getline_to(&mut self) -> Result<Option<Box<Expr>>, String> {
        Ok(if matches!(self.peek(), Some(Token::Name(_) | Token::Op("$"))) { Some(Box::new(self.primary()?)) } else { None })
    }

    fn comparison(&mut self) -> Result<Expr, String> {
        let value = self.piped()?;
        for op in ["<=", "<", "==", "!=", ">=", ">"] {
            if op == ">" && self.no_greater { continue; }
            if self.op(op) { return Ok(Expr::Binary(op, Box::new(value), Box::new(self.piped()?))); }
        }
        Ok(value)
    }

    fn concat(&mut self) -> Result<Expr, String> {
        let mut value = self.sum()?;
        while match self.peek() {
            Some(Token::Number(_) | Token::Text(_) | Token::Regex(_) | Token::Name(_) | Token::Call(_)) => true,
            Some(Token::Op(op)) => matches!(*op, "(" | "$" | "!" | "-" | "+" | "++" | "--"),
            _ => false,
        } {
            value = Expr::Concat(Box::new(value), Box::new(self.sum()?));
        }
        Ok(value)
    }

    fn sum(&mut self) -> Result<Expr, String> {
        let mut value = self.product()?;
        while let Some(Token::Op(op @ ("+" | "-"))) = self.peek().cloned() {
            self.at += 1;
            value = Expr::Binary(op, Box::new(value), Box::new(self.product()?));
        }
        Ok(value)
    }

    fn product(&mut self) -> Result<Expr, String> {
        let mut value = self.unary()?;
        while let Some(Token::Op(op @ ("*" | "/" | "%"))) = self.peek().cloned() {
            self.at += 1;
            value = Expr::Binary(op, Box::new(value), Box::new(self.unary()?));
        }
        Ok(value)
    }

    fn unary(&mut self) -> Result<Expr, String> {
        if self.op("!") { return Ok(Expr::Not(Box::new(self.unary()?))); }
        if self.op("-") { return Ok(Expr::Minus(Box::new(self.unary()?))); }
        if self.op("+") { return Ok(Expr::Plus(Box::new(self.unary()?))); }
        self.power()
    }

    fn power(&mut self) -> Result<Expr, String> {
        let base = self.postfix()?;
        if !self.op("^") { return Ok(base); }
        // The exponent may have a sign, and powers group from the right
        let exponent = if self.op("-") { Expr::Minus(Box::new(self.power()?)) } else { self.power()? };
        Ok(Expr::Binary("^", Box::new(base), Box::new(exponent)))
    }

    fn postfix(&mut self) -> Result<Expr, String> {
        let value = self.primary()?;
        if matches!(value, Expr::Variable(_) | Expr::Element(..) | Expr::Field(_)) {
            if self.op("++") { return Ok(Expr::Step(1.0, true, Box::new(value))); }
            if self.op("--") { return Ok(Expr::Step(-1.0, true, Box::new(value))); }
        }
        Ok(value)
    }

    fn primary(&mut self) -> Result<Expr, String> {
        let shown = self.shown();
        let Some(token) = self.peek().cloned() else { return Err("syntax error at the end of the program".into()) };
        self.at += 1;
        Ok(match token {
            Token::Number(n) => Expr::Value(Value::Number(n)),
            Token::Text(s) => Expr::Value(Value::text(s)),
            Token::Regex(s) => Expr::Regex(Rc::new(compile(&s)?)),
            Token::Op("$") => {
                let step = if self.op("++") { Some(1.0) } else if self.op("--") { Some(-1.0) } else { None };
                let of = self.primary()?;
                Expr::Field(Box::new(match step { Some(by) => Expr::Step(by, false, Box::new(of)), None => of }))
            }
            Token::Op(op @ ("++" | "--")) => Expr::Step(if op == "++" { 1.0 } else { -1.0 }, false, Box::new(self.primary()?)),
            Token::Op("(") => {
                let mut values = self.unrestricted(|p| p.list(")"))?;
                if values.len() == 1 {
                    // A group is a value of its own: `(x) = 1` is none, and `(x)++` neither
                    let value = values.remove(0);
                    return Ok(if matches!(value, Expr::Variable(_) | Expr::Element(..)) { Expr::Choose(Box::new(Expr::Value(Value::Number(1.0))), Box::new(value), Box::new(Expr::Value(Value::Unset))) } else { value });
                }
                if values.is_empty() || !self.word("in") { return Err("syntax error: expected one value in ( )".into()); }
                let Some(Token::Name(name)) = self.peek().cloned() else { return Err("syntax error: expected an array after in".into()) };
                self.at += 1;
                Expr::In(values, self.place(&name))
            }
            Token::Name(name) if name == "length" => Expr::Builtin("length", Vec::new()),
            Token::Name(name) => {
                let place = self.place(&name);
                if self.op("[") { Expr::Element(place, self.unrestricted(|p| p.list("]"))?) } else { Expr::Variable(place) }
            }
            Token::Call(name) => {
                self.at += 1;
                let args = self.unrestricted(|p| p.list(")"))?;
                if let Some(at) = self.functions.get(&name) { Expr::Call(*at, args) } else if let Some(builtin) = BUILTINS.iter().find(|b| **b == name) {
                    let least = match *builtin { "substr" | "index" | "split" | "sub" | "gsub" | "match" | "atan2" => 2, "length" | "rand" | "srand" | "systime" | "strftime" | "fflush" => 0, _ => 1 };
                    if args.len() < least { return Err(format!("{name}: expected {least} arguments")); }
                    if *builtin == "split" && !matches!(args[1], Expr::Variable(_)) { return Err("split: the second argument is an array".into()); }
                    Expr::Builtin(builtin, args)
                } else {
                    return Err(format!("{name}: no such function"));
                }
            }
            Token::Word("getline") => {
                let to = self.getline_to()?;
                let from = if self.op("<") { Some((From::File, Box::new(self.primary()?))) } else { None };
                Expr::Getline(to, from)
            }
            _ => return Err(format!("syntax error near {shown}")),
        })
    }
}

fn global(names: &mut Vec<String>, name: &str) -> Place {
    names.iter().position(|n| n == name).unwrap_or_else(|| {
        names.push(name.into());
        names.len() - 1
    })
}

fn compile(pattern: &str) -> Result<Regex, String> {
    Regex::new(&regex_of(pattern, true)).map_err(|_| format!("invalid regular expression /{pattern}/"))
}

type Array = BTreeMap<Rc<str>, Value>;

#[derive(Clone)]
enum Cell {
    Value(Value),
    Array(Array),
}

enum Flow {
    On,
    Break,
    Continue,
    Next,
    Exit,
    Return(Value),
}

/// Why a program ends early.
type Fault = String;

/// Where the variables awk itself reads are.
struct Special {
    nr: Place, nf: Place, fnr: Place, fs: Place, ofs: Place, ors: Place, rs: Place, subsep: Place, filename: Place, rstart: Place, rlength: Place, convfmt: Place,
}

/// Runs a command as `sh -c` does, with the input it is given or else the program's own.
pub type Commands<'a> = dyn FnMut(&str, Option<Vec<u8>>, &mut Vec<u8>, &mut Vec<u8>) -> i32 + 'a;

/// A file or a command that is printed to, and what it has not been given yet.
struct Written {
    name: String,
    /// None for a command
    file: Option<fs::File>,
    held: Vec<u8>,
}

impl Written {
    fn flush(&mut self) -> Result<(), Fault> {
        let Some(file) = &mut self.file else { return Ok(()) };
        file.write_all(&self.held).map_err(|e| format!("{}: {}", self.name, crate::coreutils::reason(&e)))?;
        self.held.clear();
        Ok(())
    }
}

struct Machine<'a> {
    program: &'a Program,
    special: Special,
    globals: Vec<Cell>,
    frames: Vec<Vec<Cell>>,
    record: Rc<str>,
    fields: Vec<Value>,
    split: bool,
    /// NF or a field changed since `$0` was last put together
    stale: bool,
    /// The files that are read, by name: opened once their turn comes. `name=value` sets a variable then.
    inputs: Vec<String>,
    /// The text of the one that is read now.
    text: Option<String>,
    stdin: &'a Input,
    /// Where the input that is read is still coming: whether it has ended, and what of a character has
    coming: Option<(bool, Vec<u8>)>,
    argv: [Place; 2],
    unread: bool,
    /// The input that is read, how far, and the files `getline < file` reads
    input: usize,
    offset: usize,
    /// and what commands said, with how they ended
    reading: HashMap<(From, String), (String, usize, i32)>,
    /// The files and commands that are printed to, as they were opened
    written: Vec<Written>,
    commands: &'a mut Commands<'a>,
    /// All of the program's own input is taken
    drained: bool,
    regexes: HashMap<Rc<str>, Rc<Regex>>,
    seed: u64,
    /// Of `TZ`, for `strftime` and `mktime`
    zone: Zone,
    status: i32,
    inside: Vec<bool>,
    cwd: &'a str,
    out: &'a mut Vec<u8>,
    err: &'a mut Vec<u8>,
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

/// `YYYY MM DD HH MM SS [DST]`, out of range fields carried over, on the clocks of `zone` or in UTC.
fn mktime(spec: &str, zone: Option<&Zone>) -> Option<i64> {
    let fields: Vec<i64> = spec.split_whitespace().map_while(|f| f.parse::<i32>().ok().map(i64::from)).collect();
    let [year, month, day, hour, minute, second, ..] = fields[..] else { return None };
    let month = month - 1;
    let days = days_of(year + month.div_euclid(12), month.rem_euclid(12) + 1, 1) + day - 1;
    let local = days * 86_400 + hour * 3600 + minute * 60 + second;
    let Some(zone) = zone else { return Some(local) };
    // Whether summer time is meant: the offset of that kind from around then
    if let Some(&dst) = fields.get(6).filter(|d| **d >= 0) {
        let near = [0, -183, 183].iter().map(|days| zone.at(local + days * 86_400)).find(|l| l.dst == (dst > 0));
        if let Some(found) = near { return Some(local - found.offset); }
    }
    // A time the clocks skipped is read with the offset from before
    Some(zone.moment(local).unwrap_or_else(|| local - zone.at(local - 86_400).offset))
}

fn shown(n: f64, format: &str) -> String {
    if n == n.trunc() && n.abs() < 1e16 { return format!("{}", n as i64); }
    if n.is_nan() { return "nan".into(); }
    if n.is_infinite() { return if n > 0.0 { "inf" } else { "-inf" }.into(); }
    let mut out = Vec::new();
    printf(&[format.to_string(), n.to_string()], &BTreeMap::new(), &mut out, &mut Vec::new());
    String::from_utf8_lossy(&out).into_owned()
}

impl Machine<'_> {
    fn text(&self, value: &Value) -> Rc<str> {
        match value {
            Value::Text(s) | Value::Input(s) => s.clone(),
            Value::Number(n) if *n == n.trunc() && n.abs() < 1e16 => (*n as i64).to_string().into(),
            Value::Number(n) => {
                let format = self.value(self.special.convfmt);
                shown(*n, &if let Value::Text(s) = format { s } else { "%.6g".into() }).into()
            }
            Value::Unset => "".into(),
        }
    }

    fn cell(&mut self, place: Place) -> &mut Cell {
        if place < LOCAL { return &mut self.globals[place]; }
        let frame = self.frames.last_mut().expect("a local variable is inside a function");
        &mut frame[place - LOCAL]
    }

    fn value(&self, place: Place) -> Value {
        let cell = if place < LOCAL { self.globals.get(place) } else { self.frames.last().and_then(|f| f.get(place - LOCAL)) };
        match cell { Some(Cell::Value(v)) => v.clone(), _ => Value::Unset }
    }

    fn array(&mut self, place: Place) -> Result<&mut Array, Fault> {
        let cell = self.cell(place);
        if matches!(cell, Cell::Value(Value::Unset)) { *cell = Cell::Array(Array::new()); }
        match cell { Cell::Array(array) => Ok(array), Cell::Value(_) => Err("a variable is used as an array".into()) }
    }

    fn separator(&self, place: Place) -> Rc<str> {
        self.text(&self.value(place))
    }

    fn set_record(&mut self, text: &str) {
        self.record = text.into();
        self.split = false;
        self.stale = false;
        self.fields.clear();
    }

    fn parts(&mut self, text: &str, separator: &str) -> Result<Vec<Value>, Fault> {
        let value = |s: &str| Value::Input(s.into());
        if text.is_empty() { return Ok(Vec::new()); }
        if separator == " " { return Ok(text.split_ascii_whitespace().map(value).collect()); }
        if separator.is_empty() { return Ok(text.chars().map(|c| value(&c.to_string())).collect()); }
        if let Some(c) = lone(separator) { return Ok(text.split(c).map(value).collect()); }
        let regex = self.regex(&separator.into())?;
        Ok(regex.split(text).map(value).collect())
    }

    /// Split `$0` when something asks for its fields.
    fn need_fields(&mut self) -> Result<(), Fault> {
        if self.split { return Ok(()); }
        self.split = true;
        let separator = self.separator(self.special.fs);
        let record = self.record.clone();
        self.fields = self.parts(&record, &separator)?;
        self.globals[self.special.nf] = Cell::Value(Value::Number(self.fields.len() as f64));
        Ok(())
    }

    fn field(&mut self, at: usize) -> Result<Value, Fault> {
        if at == 0 {
            if self.stale {
                let join = self.separator(self.special.ofs);
                let texts: Vec<Rc<str>> = self.fields.iter().map(|f| self.text(f)).collect();
                self.record = texts.join(&*join).into();
                self.stale = false;
            }
            return Ok(Value::Input(self.record.clone()));
        }
        self.need_fields()?;
        Ok(self.fields.get(at - 1).cloned().unwrap_or(Value::Unset))
    }

    fn set_field(&mut self, at: usize, value: Value) -> Result<(), Fault> {
        const MOST: usize = 1_000_000;
        if at == 0 {
            let text = self.text(&value);
            self.set_record(&text);
            return Ok(());
        }
        if at > MOST { return Err(format!("${at}: too many fields")); }
        self.need_fields()?;
        if self.fields.len() < at { self.fields.resize(at, Value::Unset); }
        self.fields[at - 1] = value;
        self.globals[self.special.nf] = Cell::Value(Value::Number(self.fields.len() as f64));
        self.stale = true;
        Ok(())
    }

    fn regex(&mut self, pattern: &Rc<str>) -> Result<Rc<Regex>, Fault> {
        if let Some(regex) = self.regexes.get(pattern) { return Ok(regex.clone()); }
        let regex = Rc::new(compile(pattern)?);
        self.regexes.insert(pattern.clone(), regex.clone());
        Ok(regex)
    }

    /// The regular expression an operand of `~` stands for.
    fn pattern(&mut self, expr: &Expr) -> Result<Rc<Regex>, Fault> {
        if let Expr::Regex(regex) = expr { return Ok(Rc::clone(regex)); }
        let value = self.eval(expr)?;
        let text = self.text(&value);
        self.regex(&text)
    }

    fn key(&mut self, keys: &[Expr]) -> Result<Rc<str>, Fault> {
        if let [key] = keys {
            let value = self.eval(key)?;
            return Ok(self.text(&value));
        }
        let join = self.separator(self.special.subsep);
        let mut parts = Vec::new();
        for key in keys {
            let value = self.eval(key)?;
            parts.push(self.text(&value));
        }
        Ok(parts.join(&*join).into())
    }

    fn index(&mut self, expr: &Expr) -> Result<usize, Fault> {
        let at = self.eval(expr)?.number();
        if at < 0.0 { Err(format!("${at}: no such field")) } else { Ok(at as usize) }
    }

    fn set(&mut self, target: &Expr, value: Value) -> Result<(), Fault> {
        match target {
            Expr::Field(at) => {
                let at = self.index(at)?;
                self.set_field(at, value)
            }
            Expr::Element(array, keys) => {
                let key = self.key(keys)?;
                self.array(*array)?.insert(key, value);
                Ok(())
            }
            Expr::Variable(place) => {
                if *place == self.special.nf {
                    self.need_fields()?;
                    self.fields.resize((value.number().max(0.0) as usize).min(1_000_000), Value::Unset);
                    self.stale = true;
                }
                // The record that is read is split by the FS it was read with
                if *place == self.special.fs { self.need_fields()?; }
                let cell = self.cell(*place);
                if matches!(cell, Cell::Array(_)) { return Err("an array is used as a variable".into()); }
                *cell = Cell::Value(value);
                Ok(())
            }
            _ => Err("only a variable, a field or an element can be assigned".into()),
        }
    }

    fn compare(&self, op: &str, a: &Value, b: &Value) -> bool {
        let order = match (a.numeric(), b.numeric()) {
            (Some(x), Some(y)) if !matches!((a, b), (Value::Unset, Value::Text(_)) | (Value::Text(_), Value::Unset)) => x.partial_cmp(&y),
            _ => Some(self.text(a).as_ref().cmp(self.text(b).as_ref())),
        };
        order.is_some_and(|o| match op { "<" => o.is_lt(), "<=" => o.is_le(), "==" => o.is_eq(), "!=" => o.is_ne(), ">" => o.is_gt(), _ => o.is_ge() })
    }

    fn arithmetic(op: &str, a: f64, b: f64) -> Result<f64, Fault> {
        Ok(match op {
            "+" => a + b,
            "-" => a - b,
            "*" => a * b,
            "/" | "%" if b == 0.0 => return Err("division by zero".into()),
            "/" => a / b,
            "%" => a % b,
            _ => a.powf(b),
        })
    }

    fn eval(&mut self, expr: &Expr) -> Result<Value, Fault> {
        let truth = |b: bool| Value::Number(f64::from(u8::from(b)));
        Ok(match expr {
            Expr::Value(value) => value.clone(),
            Expr::Regex(regex) => {
                let record = self.field(0)?;
                truth(regex.is_match(&self.text(&record)))
            }
            Expr::Field(at) => {
                let at = self.index(at)?;
                self.field(at)?
            }
            Expr::Variable(place) => {
                if *place == self.special.nf { self.need_fields()?; }
                self.value(*place)
            }
            Expr::Element(array, keys) => {
                let key = self.key(keys)?;
                self.array(*array)?.entry(key).or_insert(Value::Unset).clone()
            }
            Expr::In(keys, array) => {
                let key = self.key(keys)?;
                truth(self.array(*array)?.contains_key(&key))
            }
            Expr::Assign(op, target, value) => {
                let mut value = self.eval(value)?;
                if *op != "=" {
                    let old = self.eval(target)?.number();
                    value = Value::Number(Self::arithmetic(&op[..1], old, value.number())?);
                }
                self.set(target, value.clone())?;
                value
            }
            Expr::Step(by, old, target) => {
                let before = self.eval(target)?.number();
                self.set(target, Value::Number(before + by))?;
                Value::Number(if *old { before } else { before + by })
            }
            Expr::Not(value) => truth(!self.eval(value)?.truth()),
            Expr::Minus(value) => Value::Number(-self.eval(value)?.number()),
            Expr::Plus(value) => Value::Number(self.eval(value)?.number()),
            Expr::Binary("&&", a, b) => truth(self.eval(a)?.truth() && self.eval(b)?.truth()),
            Expr::Binary("||", a, b) => truth(self.eval(a)?.truth() || self.eval(b)?.truth()),
            Expr::Binary(op, a, b) => {
                let (a, b) = (self.eval(a)?, self.eval(b)?);
                if op.contains(['<', '>', '=']) { truth(self.compare(op, &a, &b)) } else { Value::Number(Self::arithmetic(op, a.number(), b.number())?) }
            }
            Expr::Concat(a, b) => {
                let (a, b) = (self.eval(a)?, self.eval(b)?);
                Value::text(format!("{}{}", self.text(&a), self.text(&b)))
            }
            Expr::Match(negated, value, pattern) => {
                let value = self.eval(value)?;
                let regex = self.pattern(pattern)?;
                truth(regex.is_match(&self.text(&value)) != *negated)
            }
            Expr::Choose(test, yes, no) => {
                let branch = if self.eval(test)?.truth() { yes } else { no };
                self.eval(branch)?
            }
            Expr::Builtin(name, args) => self.builtin(name, args)?,
            Expr::Call(at, args) => self.call(*at, args)?,
            Expr::Getline(to, from) => {
                let line = match from {
                    Some((from, name)) => {
                        let name = self.eval(name)?;
                        let key = (*from, self.text(&name).to_string());
                        if !self.reading.contains_key(&key) {
                            let (bytes, status) = if *from == From::Command {
                                let mut said = Vec::new();
                                let status = self.command(&key.1, None, Some(&mut said))?;
                                (said, status)
                            } else {
                                let Ok(bytes) = fs::read(resolve_path(self.cwd, &key.1)) else { return Ok(Value::Number(-1.0)) };
                                (bytes, 0)
                            };
                            self.reading.insert(key.clone(), (String::from_utf8_lossy(&bytes).into_owned(), 0, status));
                        }
                        let separator = self.separator(self.special.rs);
                        let (text, offset, _) = self.reading.get_mut(&key).expect("it was just read");
                        let line = next_record(text, offset, &separator);
                        if *from == From::Command && line.is_some() { self.count(&[self.special.nr]); }
                        line
                    }
                    None => self.next_input(),
                };
                let Some(line) = line else { return Ok(Value::Number(0.0)) };
                match to {
                    Some(to) => self.set(to, Value::Input(line.into()))?,
                    None => self.set_record(&line),
                }
                Value::Number(1.0)
            }
        })
    }

    fn call(&mut self, at: usize, args: &[Expr]) -> Result<Value, Fault> {
        let program = self.program;
        let Some((count, body)) = program.functions.get(at) else { return Err("no such function".into()) };
        if args.len() > *count { return Err("a function is called with too many arguments".into()); }
        if self.frames.len() >= MAX_DEPTH { return Err("functions call each other too deeply".into()); }
        let mut frame = Vec::with_capacity(*count);
        for arg in args {
            // Arrays go by reference: moved in for the call, and back after it
            frame.push(match arg {
                Expr::Variable(place) => match self.cell(*place) {
                    cell @ Cell::Array(_) => std::mem::replace(cell, Cell::Array(Array::new())),
                    Cell::Value(_) => Cell::Value(self.eval(arg)?),
                },
                _ => Cell::Value(self.eval(arg)?),
            });
        }
        frame.resize(*count, Cell::Value(Value::Unset));
        self.frames.push(frame);
        let flow = self.run(body);
        let frame = self.frames.pop().unwrap_or_default();
        for (arg, cell) in args.iter().zip(frame) {
            if let (Expr::Variable(place), Cell::Array(_)) = (arg, &cell) {
                // An unset variable the function made an array is one from now on
                if !matches!(self.cell(*place), Cell::Value(Value::Number(_) | Value::Text(_) | Value::Input(_))) { *self.cell(*place) = cell; }
            }
        }
        match flow? {
            Flow::Return(value) => Ok(value),
            Flow::Exit => Err(String::new()),
            _ => Ok(Value::Unset),
        }
    }

    fn builtin(&mut self, name: &str, args: &[Expr]) -> Result<Value, Fault> {
        if name == "length" {
            if let Some(Expr::Variable(place)) = args.first() {
                if let Cell::Array(array) = self.cell(*place) { return Ok(Value::Number(array.len() as f64)); }
            }
            let value = match args.first() { Some(arg) => self.eval(arg)?, None => self.field(0)? };
            return Ok(Value::Number(self.text(&value).chars().count() as f64));
        }
        if name == "fflush" {
            if let Some(arg) = args.first() { self.eval(arg)?; }
            crate::stream::emit(self.out);
            self.flush()?;
            return Ok(Value::Number(0.0));
        }
        if matches!(name, "sub" | "gsub") {
            let regex = self.pattern(&args[0])?;
            let with = self.eval(&args[1])?;
            let with = self.text(&with);
            let whole = Expr::Field(Box::new(Expr::Value(Value::Number(0.0))));
            let target = args.get(2).unwrap_or(&whole);
            let old = self.eval(target)?;
            let old = self.text(&old);
            let (mut new, mut from, mut count) = (String::new(), 0, 0);
            for found in regex.find_iter(&old) {
                new.push_str(&old[from..found.start()]);
                let mut chars = with.chars().peekable();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' if matches!(chars.peek(), Some('&' | '\\')) => new.extend(chars.next()),
                        '&' => new.push_str(found.as_str()),
                        _ => new.push(c),
                    }
                }
                from = found.end();
                count += 1;
                if name == "sub" { break; }
            }
            if count > 0 {
                new.push_str(&old[from..]);
                self.set(target, Value::text(new))?;
            }
            return Ok(Value::Number(f64::from(count)));
        }
        if name == "match" {
            let text = self.eval(&args[0])?;
            let text = self.text(&text);
            let found = self.pattern(&args[1])?.find(&text).map(|m| (text[..m.start()].chars().count() as f64 + 1.0, m.as_str().chars().count() as f64));
            let (start, len) = found.unwrap_or((0.0, -1.0));
            self.globals[self.special.rstart] = Cell::Value(Value::Number(start));
            self.globals[self.special.rlength] = Cell::Value(Value::Number(len));
            return Ok(Value::Number(start));
        }
        if name == "split" {
            let text = self.eval(&args[0])?;
            let text = self.text(&text);
            let parts = match args.get(2) {
                Some(Expr::Regex(regex)) if !text.is_empty() => regex.split(&text).map(|s| Value::Input(s.into())).collect(),
                Some(separator) => {
                    let separator = self.eval(separator)?;
                    let separator = self.text(&separator);
                    self.parts(&text, &separator)?
                }
                None => {
                    let separator = self.separator(self.special.fs);
                    self.parts(&text, &separator)?
                }
            };
            let Expr::Variable(place) = args[1] else { return Err("split: the second argument is an array".into()) };
            let count = parts.len();
            *self.array(place)? = parts.into_iter().enumerate().map(|(i, part)| ((i + 1).to_string().into(), part)).collect();
            return Ok(Value::Number(count as f64));
        }
        let mut values = Vec::new();
        for arg in args { values.push(self.eval(arg)?); }
        let number = |i: usize| values.get(i).map_or(0.0, Value::number);
        let text = |i: usize| values.get(i).map_or("".into(), |v| self.text(v));
        Ok(match name {
            "substr" => {
                let chars: Vec<char> = text(0).chars().collect();
                // Rounded, and cut to what there is
                let from = number(1).round_ties_even();
                let to = if values.len() > 2 { from + number(2).round_ties_even() } else { f64::INFINITY };
                let from = from.max(1.0);
                let to = to.min(chars.len() as f64 + 1.0);
                if to > from { Value::text(chars[from as usize - 1..to as usize - 1].iter().collect::<String>()) } else { Value::text("") }
            }
            "index" => {
                let (text, wanted) = (text(0), text(1));
                Value::Number(text.find(&*wanted).map_or(0.0, |at| text[..at].chars().count() as f64 + 1.0))
            }
            "sprintf" => Value::text(self.formatted(&values)),
            "tolower" => Value::text(text(0).to_lowercase()),
            "toupper" => Value::text(text(0).to_uppercase()),
            "sin" => Value::Number(number(0).sin()),
            "cos" => Value::Number(number(0).cos()),
            "atan2" => Value::Number(number(0).atan2(number(1))),
            "exp" => Value::Number(number(0).exp()),
            "log" => Value::Number(number(0).ln()),
            "sqrt" => Value::Number(number(0).sqrt()),
            "int" => Value::Number(number(0).trunc()),
            "systime" => Value::Number(now() as f64),
            "system" => Value::Number(f64::from(self.command(&text(0), None, None)?)),
            "close" => Value::Number(f64::from(self.close(&text(0))?)),
            "strftime" => {
                let format = if values.is_empty() { "%a %b %e %H:%M:%S %Z %Y".to_string() } else { text(0).to_string() };
                let at = if values.len() > 1 { number(1) as i64 } else { now() };
                // As gawk, whose third argument asks for UTC
                let gmt = values.get(2).is_some_and(Value::truth).then(|| Zone::named("GMT"));
                Value::text(date_text(&format, at, 0, gmt.as_ref().unwrap_or(&self.zone)))
            }
            "mktime" => {
                let utc = values.get(1).is_some_and(Value::truth);
                Value::Number(mktime(&text(0), if utc { None } else { Some(&self.zone) }).map_or(-1.0, |at| at as f64))
            }
            "rand" => {
                self.seed ^= self.seed << 13;
                self.seed ^= self.seed >> 7;
                self.seed ^= self.seed << 17;
                Value::Number((self.seed >> 11) as f64 / (1u64 << 53) as f64)
            }
            _ => {
                let seed = number(0) as i64 as u64;
                self.seed = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
                Value::Number(0.0)
            }
        })
    }

    fn formatted(&self, values: &[Value]) -> String {
        let format = self.text(&values[0]);
        // What each conversion takes decides how its value is given; a `*` takes one as well
        let mut args = vec![format.replace('\\', "\\\\")];
        let mut values = values[1..].iter();
        let mut rest = &*format;
        while let Some(at) = rest.find('%') {
            rest = &rest[at + 1..];
            if let Some(after) = rest.strip_prefix('%') {
                rest = after;
                continue;
            }
            let end = rest.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(rest.len());
            for _ in rest[..end].matches('*') { args.push((values.next().map_or(0.0, Value::number) as i64).to_string()); }
            let value = values.next().cloned().unwrap_or(Value::Unset);
            args.push(match rest[end..].chars().next() {
                Some('d' | 'i' | 'o' | 'x' | 'X' | 'u') => (value.number().trunc() as i64).to_string(),
                Some('e' | 'E' | 'f' | 'F' | 'g' | 'G') => value.number().to_string(),
                Some('c') => match value {
                    Value::Number(n) => char::from_u32(n as u32).unwrap_or('\u{fffd}').to_string(),
                    _ => self.text(&value).chars().take(1).collect(),
                },
                _ => self.text(&value).to_string(),
            });
            rest = &rest[end..];
        }
        let mut out = Vec::new();
        printf(&args, &BTreeMap::new(), &mut out, &mut Vec::new());
        String::from_utf8_lossy(&out).into_owned()
    }

    fn write(&mut self, text: &str, onto: &Option<(Onto, Expr)>) -> Result<(), Fault> {
        const MOST: usize = 1 << 16;
        let Some((onto, name)) = onto else {
            self.out.extend(text.bytes());
            return Ok(());
        };
        let name = self.eval(name)?;
        let name = self.text(&name).to_string();
        let command = *onto == Onto::Command;
        match name.as_str() {
            "/dev/stdout" | "-" if !command => self.out.extend(text.bytes()),
            "/dev/stderr" if !command => self.err.extend(text.bytes()),
            "/dev/null" if !command => {}
            _ => {
                let at = match self.written.iter().position(|w| w.name == name && w.file.is_none() == command) {
                    Some(at) => at,
                    None => {
                        let mut how = fs::OpenOptions::new();
                        if *onto == Onto::End { how.append(true) } else { how.write(true).truncate(true) };
                        let file = (!command).then(|| fs::open(how.create(true), resolve_path(self.cwd, &name))).transpose()
                            .map_err(|e| format!("{name}: {}", crate::coreutils::reason(&e)))?;
                        self.written.push(Written { name, file, held: Vec::new() });
                        self.written.len() - 1
                    }
                };
                let to = &mut self.written[at];
                to.held.extend(text.bytes());
                if to.held.len() > MOST { to.flush()?; }
            }
        }
        Ok(())
    }

    /// What was printed to files is in them.
    fn flush(&mut self) -> Result<(), Fault> { self.written.iter_mut().try_for_each(Written::flush) }

    /// Run a command, which sees what was printed so far. It writes where the program does, or into `said`.
    fn command(&mut self, command: &str, given: Option<Vec<u8>>, said: Option<&mut Vec<u8>>) -> Result<i32, Fault> {
        self.flush()?;
        crate::stream::emit(self.out);
        let given = given.or_else(|| self.drained.then(Vec::new));
        Ok((self.commands)(command, given, said.unwrap_or(self.out), self.err))
    }

    /// -1 if nothing of this name is open, else how the command ended.
    fn close(&mut self, name: &str) -> Result<i32, Fault> {
        let mut status = -1;
        for from in [From::File, From::Command] {
            if let Some((.., ended)) = self.reading.remove(&(from, name.to_string())) { status = ended; }
        }
        while let Some(at) = self.written.iter().position(|w| w.name == name) { status = self.finish(at)?; }
        Ok(status)
    }

    fn finish(&mut self, at: usize) -> Result<i32, Fault> {
        let mut written = self.written.remove(at);
        if written.file.is_none() { return self.command(&written.name, Some(written.held), None); }
        written.flush()?;
        Ok(0)
    }

    fn run(&mut self, block: &[Statement]) -> Result<Flow, Fault> {
        for statement in block {
            match self.statement(statement)? {
                Flow::On => {}
                flow => return Ok(flow),
            }
        }
        Ok(Flow::On)
    }

    fn statement(&mut self, statement: &Statement) -> Result<Flow, Fault> {
        /// What a loop does after its body; the value ends the function around it.
        macro_rules! body {
            ($body:expr) => {
                match self.run($body)? {
                    Flow::On | Flow::Continue => {}
                    Flow::Break => break,
                    flow => return Ok(flow),
                }
            };
        }
        match statement {
            Statement::Expr(expr) => { self.eval(expr)?; }
            Statement::Print(values, file) => {
                let join = self.separator(self.special.ofs);
                let mut line = String::new();
                if values.is_empty() {
                    let record = self.field(0)?;
                    line.push_str(&self.text(&record));
                }
                for (i, value) in values.iter().enumerate() {
                    if i > 0 { line.push_str(&join); }
                    let value = self.eval(value)?;
                    line.push_str(&self.text(&value));
                }
                line.push_str(&self.separator(self.special.ors));
                self.write(&line, file)?;
            }
            Statement::Printf(values, file) => {
                let mut given = Vec::new();
                for value in values { given.push(self.eval(value)?); }
                let text = self.formatted(&given);
                self.write(&text, file)?;
            }
            Statement::If(test, yes, no) => {
                let branch = if self.eval(test)?.truth() { yes } else { no };
                return self.run(branch);
            }
            Statement::While(test, body) => while self.eval(test)?.truth() { body!(body); },
            Statement::Do(body, test) => loop {
                body!(body);
                if !self.eval(test)?.truth() { break; }
            },
            Statement::For(first, test, step, body) => {
                self.run(first)?;
                loop {
                    if let Some(test) = test { if !self.eval(test)?.truth() { break; } }
                    body!(body);
                    self.run(step)?;
                }
            }
            Statement::ForIn(name, array, body) => {
                let mut keys: Vec<Rc<str>> = self.array(*array)?.keys().cloned().collect();
                // Numbers in their order, as a list filled by `split` is read back
                keys.sort_by(|a, b| match (a.parse::<f64>(), b.parse::<f64>()) {
                    (Ok(x), Ok(y)) => x.total_cmp(&y),
                    (Ok(_), _) => std::cmp::Ordering::Less,
                    (_, Ok(_)) => std::cmp::Ordering::Greater,
                    _ => a.cmp(b),
                });
                for key in keys {
                    if !self.array(*array)?.contains_key(&key) { continue; }
                    self.set(name, Value::Input(key))?;
                    body!(body);
                }
            }
            Statement::Break => return Ok(Flow::Break),
            Statement::Continue => return Ok(Flow::Continue),
            Statement::Next => return Ok(Flow::Next),
            Statement::Exit(code) => {
                if let Some(code) = code { self.status = self.eval(code)?.number() as i32 & 255; }
                return Ok(Flow::Exit);
            }
            Statement::Return(value) => {
                let value = match value { Some(value) => self.eval(value)?, None => Value::Unset };
                return Ok(Flow::Return(value));
            }
            Statement::Delete(array, None) => self.array(*array)?.clear(),
            Statement::Delete(array, Some(keys)) => {
                let key = self.key(keys)?;
                self.array(*array)?.remove(&key);
            }
        }
        Ok(Flow::On)
    }

    /// What ARGV names now, which BEGIN may have changed.
    fn name_inputs(&mut self) -> Result<(), Fault> {
        let count = self.value(self.argv[0]).number() as usize;
        let names: Vec<String> = {
            let given = self.array(self.argv[1])?;
            let given: Vec<Value> = (1..count.min(1 << 20)).filter_map(|i| given.get(i.to_string().as_str()).cloned()).collect();
            given.iter().map(|value| self.text(value).to_string()).collect()
        };
        self.inputs = names.into_iter().filter(|name| !name.is_empty()).collect();
        // Without a file the input is read, after the variables are set
        if self.inputs.iter().all(|name| assignment(name).is_some()) { self.inputs.push(String::new()); }
        Ok(())
    }

    fn count(&mut self, places: &[Place]) {
        for &place in places {
            let count = self.value(place).number() + 1.0;
            self.globals[place] = Cell::Value(Value::Number(count));
        }
    }

    /// The next record of the inputs, counted in NR and FNR.
    fn next_input(&mut self) -> Option<String> {
        loop {
            let name = self.inputs.get(self.input)?.clone();
            if self.text.is_none() {
                if let Some((variable, value)) = assignment(&name) {
                    let program = self.program;
                    if let Some(at) = program.globals.iter().position(|global| global == variable) { self.globals[at] = Cell::Value(Value::Input(text_of(value).into())); }
                    self.input += 1;
                    continue;
                }
                let own = name.is_empty() || name == "-";
                self.coming = (own && self.stdin.live()).then(Default::default);
                self.drained |= own && self.coming.is_none();
                let bytes = if self.coming.is_some() { Ok(Vec::new()) } else if own { Ok(self.stdin.to_vec()) } else { fs::read(resolve_path(self.cwd, &name)) };
                let Ok(bytes) = bytes else {
                    let _ = writeln!(self.err, "awk: cannot open {name} (No such file or directory)");
                    self.unread = true;
                    self.input += 1;
                    continue;
                };
                self.text = Some(String::from_utf8_lossy(&bytes).into_owned());
                self.offset = 0;
                self.globals[self.special.filename] = Cell::Value(Value::text(name.as_str()));
                self.globals[self.special.fnr] = Cell::Value(Value::Number(0.0));
            }
            let separator = self.separator(self.special.rs);
            if self.coming.is_some() { self.wait_for_record(&separator); }
            if let Some(record) = next_record(self.text.as_deref()?, &mut self.offset, &separator) {
                self.count(&[self.special.nr, self.special.fnr]);
                return Some(record);
            }
            self.input += 1;
            self.text = None;
        }
    }

    /// Of an input that is still coming, wait until a whole record has, or its end. What there is
    /// to say goes out first.
    fn wait_for_record(&mut self, separator: &str) {
        let Some((ended, begun)) = &mut self.coming else { return };
        let Some(text) = &mut self.text else { return };
        while !*ended {
            let rest = &text[self.offset..];
            let whole = match lone(separator) {
                _ if separator.is_empty() => rest.trim_start_matches('\n').contains("\n\n"),
                Some(c) => rest.contains(c),
                None => compile(separator).ok().and_then(|regex| regex.find(rest).map(|m| m.end() < rest.len())).unwrap_or(false),
            };
            if whole { return; }
            crate::stream::emit(self.out);
            text.drain(..self.offset);
            self.offset = 0;
            *ended = self.stdin.piece(begun) == 0;
            // The last character may not be all there
            let all = match std::str::from_utf8(begun) {
                Err(e) if !*ended && e.error_len().is_none() => e.valid_up_to(),
                _ => begun.len(),
            };
            text.push_str(&String::from_utf8_lossy(&begun[..all]));
            begun.drain(..all);
        }
    }

    /// Run the rules of one kind; false once `exit` ran.
    fn rules(&mut self, begin: bool) -> Result<bool, Fault> {
        let program = self.program;
        for (pattern, action) in &program.rules {
            if matches!((pattern, begin), (Pattern::Begin, true) | (Pattern::End, false)) {
                if let Some(action) = action {
                    if matches!(self.run(action)?, Flow::Exit) { return Ok(false); }
                }
            }
        }
        Ok(true)
    }

    fn records(&mut self) -> Result<bool, Fault> {
        let program = self.program;
        while let Some(record) = self.next_input() {
            self.set_record(&record);
            for (i, (pattern, action)) in program.rules.iter().enumerate() {
                let holds = match pattern {
                    Pattern::Begin | Pattern::End => false,
                    Pattern::Always => true,
                    Pattern::When(test) => self.eval(test)?.truth(),
                    Pattern::Range(from, to) => {
                        let holds = self.inside[i] || self.eval(from)?.truth();
                        if holds { self.inside[i] = !self.eval(to)?.truth(); }
                        holds
                    }
                };
                if !holds { continue; }
                match action {
                    Some(action) => match self.run(action)? {
                        Flow::Next => break,
                        Flow::Exit => return Ok(false),
                        _ => {}
                    },
                    None => { self.statement(&Statement::Print(Vec::new(), None))?; }
                }
            }
        }
        Ok(true)
    }

    fn all(&mut self) -> Result<(), Fault> {
        // A function that ran `exit` ends the program with an empty fault
        let ran = |result: Result<bool, Fault>| match result { Err(e) if e.is_empty() => Ok(false), other => other };
        let program = self.program;
        let reads = program.rules.iter().any(|(p, _)| !matches!(p, Pattern::Begin));
        let mut goes_on = ran(self.rules(true))?;
        if goes_on && reads { self.name_inputs()?; }
        if goes_on && reads { goes_on = ran(self.records())?; }
        // `exit` in a rule still runs END, but not in BEGIN of a program that reads nothing
        if reads || goes_on { ran(self.rules(false))?; }
        Ok(())
    }
}

/// `name=value` among the files.
fn assignment(word: &str) -> Option<(&str, &str)> {
    let (name, value) = word.split_once('=')?;
    let first = name.bytes().next()?;
    (!first.is_ascii_digit() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')).then_some((name, value))
}

/// The next record of `text`, from `offset` on; an empty separator splits at blank lines.
/// The character that `text` is, if it is one.
fn lone(text: &str) -> Option<char> {
    let mut all = text.chars();
    all.next().filter(|_| all.as_str().is_empty())
}

fn next_record(text: &str, offset: &mut usize, separator: &str) -> Option<String> {
    let paragraphs = separator.is_empty();
    if paragraphs { *offset += text[*offset..].bytes().take_while(|b| *b == b'\n').count(); }
    let rest = &text[*offset..];
    if rest.is_empty() { return None; }
    let found = if paragraphs { rest.find("\n\n").map(|at| (at, 2)) } else if let Some(c) = lone(separator) { rest.find(c).map(|at| (at, separator.len())) } else {
        compile(separator).ok()?.find(rest).map(|m| (m.start(), m.len()))
    };
    let (len, skipped) = found.unwrap_or((rest.len(), 0));
    *offset += len + skipped;
    let record = &rest[..len];
    // The last line's newline ends no record of another kind
    Some(if found.is_none() { record.strip_suffix('\n').unwrap_or(record) } else { record }.to_string())
}

pub fn run(args: &[String], cwd: &str, env: &BTreeMap<String, String>, commands: &mut Commands, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "awk: {message}");
        2
    };
    let mut separator = None;
    let mut given: Vec<(String, String)> = Vec::new();
    let mut source: Option<String> = None;
    let mut i = 0;
    while let Some(arg) = args.get(i).filter(|a| a.len() > 1 && a.starts_with('-')) {
        i += 1;
        if arg == "--" { break; }
        let mut value = arg[2..].to_string();
        if value.is_empty() {
            value = args.get(i).cloned().unwrap_or_default();
            i += 1;
        }
        match arg.as_bytes()[1] {
            b'F' => separator = Some(if value == "t" { "\t".into() } else { text_of(&value) }),
            b'v' => match value.split_once('=') {
                Some((name, value)) => given.push((name.into(), text_of(value))),
                None => return fail(&format!("-v {value}: expected name=value")),
            },
            b'f' => match fs::read_to_string(resolve_path(cwd, &value)) {
                Ok(text) => source = Some(source.map_or(text.clone(), |s| format!("{s}\n{text}"))),
                Err(_) => return fail(&format!("{value}: No such file or directory")),
            },
            _ => return fail(&unsupported(format!("unsupported option {arg}"))),
        }
    }
    let source = match source {
        Some(source) => source,
        None => match args.get(i) {
            Some(source) => {
                i += 1;
                source.clone()
            }
            None => return fail("missing program"),
        },
    };
    let mut parser = match tokens(&source) {
        Ok(tokens) => Parser { tokens, at: 0, program: Program::default(), locals: Vec::new(), functions: HashMap::new(), no_greater: false, depth: 0 },
        Err(e) => return fail(&unsupported(e)),
    };
    // Also what only another awk knows
    if let Err(e) = parser.program() { return fail(&unsupported(e)); }
    let mut program = parser.program;
    let mut place = |name: &str| global(&mut program.globals, name);
    let special = Special {
        nr: place("NR"), nf: place("NF"), fnr: place("FNR"), fs: place("FS"), ofs: place("OFS"), ors: place("ORS"), rs: place("RS"), subsep: place("SUBSEP"),
        filename: place("FILENAME"), rstart: place("RSTART"), rlength: place("RLENGTH"), convfmt: place("CONVFMT"),
    };
    let environ = place("ENVIRON");
    let argv = [place("ARGC"), place("ARGV")];
    let operands: Vec<&String> = args.get(i..).unwrap_or_default().iter().collect();
    let given: Vec<(Place, String)> = given.into_iter().map(|(name, value)| (place(&name), value)).collect();
    let mut globals = vec![Cell::Value(Value::Unset); program.globals.len()];
    for (at, value) in [(special.fs, separator.as_deref().unwrap_or(" ")), (special.ofs, " "), (special.ors, "\n"), (special.rs, "\n"), (special.subsep, "\x1c"), (special.convfmt, "%.6g")] {
        globals[at] = Cell::Value(Value::text(value));
    }
    globals[special.nr] = Cell::Value(Value::Number(0.0));
    globals[environ] = Cell::Array(env.iter().map(|(k, v)| (k.as_str().into(), Value::Input(v.as_str().into()))).collect());
    for (at, value) in given { globals[at] = Cell::Value(Value::Input(value.into())); }
    globals[argv[0]] = Cell::Value(Value::Number(operands.len() as f64 + 1.0));
    globals[argv[1]] = Cell::Array(std::iter::once("awk").chain(operands.iter().map(|name| name.as_str())).enumerate()
        .map(|(i, name)| (i.to_string().as_str().into(), Value::Input(name.into()))).collect());
    let mut machine = Machine {
        program: &program, special, globals, frames: Vec::new(), record: "".into(), fields: Vec::new(), split: false, stale: false, inputs: Vec::new(), text: None, stdin, coming: None, argv, unread: false, input: 0, offset: 0,
        reading: HashMap::new(), written: Vec::new(), commands, drained: false, regexes: HashMap::new(), seed: 0x2545_f491_4f6c_dd1d, zone: Zone::of(env), status: 0,
        inside: vec![false; program.rules.len()], cwd, out: stdout, err: stderr,
    };
    let mut result = machine.all();
    // The files first, then the commands, the last one that was opened first
    result = result.and(machine.flush());
    while let Some(last) = machine.written.len().checked_sub(1) {
        let ended = machine.finish(last);
        result = result.and(ended.map(|_| ()));
    }
    // Ended without reading all of its input
    let from_stdin = machine.inputs.get(machine.input).is_some_and(|name| name.is_empty() || name == "-");
    if let Some(text) = machine.text.as_ref().filter(|_| from_stdin) {
        if machine.coming.is_some() { stdin.unread(&text.as_bytes()[machine.offset.min(text.len())..]); }
        else { stdin.leave(text.len().saturating_sub(machine.offset)); }
    }
    let (status, unread) = (machine.status, machine.unread);
    let mut fail = |message: &str| {
        let _ = writeln!(stderr, "awk: {message}");
        2
    };
    match result {
        Err(e) => fail(&e),
        Ok(()) if status == 0 && unread => 2,
        Ok(()) => status,
    }
}
