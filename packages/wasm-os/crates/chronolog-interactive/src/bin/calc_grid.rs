use chronolog_interactive::{mounted_path, next_event, present, quoted, wait, write_quoted, Event};
use std::fmt::Write;
use std::fs;

const COLS: usize = 8;
const ROWS: usize = 16;
const SIZE: usize = ROWS * COLS;
type Result<T> = std::result::Result<T, &'static str>;
const ERR: &str = "#ERR!";

fn write_address(out: &mut String, index: usize) {
    out.push((b'A' + (index % COLS) as u8) as char);
    let _ = write!(out, "{}", index / COLS + 1);
}

fn cell(text: &str) -> Option<usize> {
    let (&col, row) = text.as_bytes().split_first()?;
    let col = col.to_ascii_uppercase().checked_sub(b'A')? as usize;
    let row = std::str::from_utf8(row)
        .ok()?
        .parse::<usize>()
        .ok()?
        .checked_sub(1)?;
    (col < COLS && row < ROWS).then(|| row * COLS + col)
}

enum Expr {
    Number(f64),
    Cell(usize),
    Range(usize, usize),
    Neg(Box<Expr>),
    Binary(&'static str, Box<Expr>, Box<Expr>),
    Call(String, Vec<Expr>),
}

struct Parser<'a>(&'a str);

impl Parser<'_> {
    fn take(&mut self, token: &str) -> bool {
        self.0 = self.0.trim_start();
        if let Some(rest) = self.0.strip_prefix(token) {
            self.0 = rest;
            true
        } else {
            false
        }
    }

    fn expression(&mut self, level: usize, depth: usize) -> Result<Expr> {
        if depth > 64 {
            return Err(ERR);
        }
        const OPERATORS: &[&[&str]] =
            &[&["!=", "<=", ">=", "=", "<", ">"], &["+", "-"], &["*", "/"]];
        if level == OPERATORS.len() {
            return self.atom(depth);
        }
        let mut lhs = self.expression(level + 1, depth)?;
        let mut operations = 0;
        while let Some(op) = OPERATORS[level].iter().find(|op| self.take(op)) {
            operations += 1;
            if operations > 64 {
                return Err(ERR);
            }
            lhs = Expr::Binary(
                op,
                Box::new(lhs),
                Box::new(self.expression(level + 1, depth)?),
            );
        }
        Ok(lhs)
    }

    fn atom(&mut self, depth: usize) -> Result<Expr> {
        if self.take("-") {
            return Ok(Expr::Neg(Box::new(self.expression(3, depth + 1)?)));
        }
        if self.take("+") {
            return self.expression(3, depth + 1);
        }
        if self.take("(") {
            let expr = self.expression(0, depth + 1)?;
            return self.take(")").then_some(expr).ok_or(ERR);
        }
        let first = *self.0.as_bytes().first().ok_or(ERR)?;
        if first.is_ascii_alphabetic() {
            let name = self.word().to_ascii_uppercase();
            if self.take("(") {
                let mut args = Vec::new();
                if !self.take(")") {
                    loop {
                        args.push(self.expression(0, depth + 1)?);
                        if self.take(")") {
                            break;
                        }
                        if !self.take(",") {
                            return Err(ERR);
                        }
                    }
                }
                Ok(Expr::Call(name, args))
            } else {
                let from = cell(&name).ok_or(ERR)?;
                if self.take(":") {
                    let to = cell(self.word()).ok_or(ERR)?;
                    Ok(Expr::Range(from, to))
                } else {
                    Ok(Expr::Cell(from))
                }
            }
        } else {
            let end = self
                .0
                .bytes()
                .take_while(|c| c.is_ascii_digit() || *c == b'.')
                .count();
            let number = self.0[..end].parse().map_err(|_| ERR)?;
            self.0 = &self.0[end..];
            Ok(Expr::Number(number))
        }
    }

    fn word(&mut self) -> &str {
        let end = self.0.bytes().take_while(u8::is_ascii_alphanumeric).count();
        let (word, rest) = self.0.split_at(end);
        self.0 = rest;
        word
    }
}

#[derive(Clone)]
enum Value {
    Empty,
    Number(f64),
    Text(String),
    Error(&'static str),
}

impl Value {
    fn number(&self) -> Result<f64> {
        match self {
            Self::Number(n) => Ok(*n),
            Self::Empty => Ok(0.0),
            Self::Text(_) => Err(ERR),
            Self::Error(error) => Err(error),
        }
    }
}

struct Evaluation<'a> {
    cells: &'a [String; SIZE],
    active: [bool; SIZE],
    cache: [Option<Value>; SIZE],
}

impl Evaluation<'_> {
    fn cell(&mut self, index: usize) -> Value {
        if let Some(value) = &self.cache[index] {
            return value.clone();
        }
        if self.active[index] {
            return Value::Error("#CYCLE!");
        }
        self.active[index] = true;
        let text = &self.cells[index];
        let value = if let Some(formula) = text.strip_prefix('=') {
            let mut parser = Parser(formula);
            match parser.expression(0, 0) {
                Ok(expr) if parser.0.trim().is_empty() => match self.number(&expr) {
                    Ok(n) if n.is_finite() => Value::Number(n),
                    Ok(_) => Value::Error(ERR),
                    Err(error) => Value::Error(error),
                },
                _ => Value::Error(ERR),
            }
        } else if text.is_empty() {
            Value::Empty
        } else {
            match text.trim().parse::<f64>() {
                Ok(n) if n.is_finite() => Value::Number(n),
                _ => Value::Text(text.clone()),
            }
        };
        self.active[index] = false;
        self.cache[index] = Some(value.clone());
        value
    }

    fn number(&mut self, expr: &Expr) -> Result<f64> {
        match expr {
            Expr::Number(n) => Ok(*n),
            Expr::Cell(index) => self.cell(*index).number(),
            Expr::Neg(expr) => Ok(-self.number(expr)?),
            Expr::Range(..) => Err(ERR),
            Expr::Binary(op, lhs, rhs) => {
                let (a, b) = (self.number(lhs)?, self.number(rhs)?);
                Ok(match *op {
                    "+" => a + b,
                    "-" => a - b,
                    "*" => a * b,
                    "/" if b == 0.0 => return Err("#DIV/0!"),
                    "/" => a / b,
                    "=" => (a == b) as u8 as f64,
                    "!=" => (a != b) as u8 as f64,
                    "<" => (a < b) as u8 as f64,
                    ">" => (a > b) as u8 as f64,
                    "<=" => (a <= b) as u8 as f64,
                    ">=" => (a >= b) as u8 as f64,
                    _ => return Err(ERR),
                })
            }
            Expr::Call(name, args) if name == "IF" => {
                let [condition, yes, no] = args.as_slice() else {
                    return Err(ERR);
                };
                let branch = if self.number(condition)? != 0.0 {
                    yes
                } else {
                    no
                };
                self.number(branch)
            }
            Expr::Call(name, args) => self.aggregate(name, args),
        }
    }

    fn aggregate(&mut self, name: &str, args: &[Expr]) -> Result<f64> {
        let mut numbers = Vec::new();
        for arg in args {
            match arg {
                Expr::Range(a, b) => {
                    let (r1, r2) = (a / COLS, b / COLS);
                    let (c1, c2) = (a % COLS, b % COLS);
                    for row in r1.min(r2)..=r1.max(r2) {
                        for col in c1.min(c2)..=c1.max(c2) {
                            push_number(self.cell(row * COLS + col), &mut numbers)?;
                        }
                    }
                }
                Expr::Cell(index) => push_number(self.cell(*index), &mut numbers)?,
                expr => numbers.push(self.number(expr)?),
            }
        }
        Ok(match name {
            "SUM" => numbers.iter().sum(),
            "COUNT" => numbers.len() as f64,
            "AVG" if numbers.is_empty() => return Err("#DIV/0!"),
            "AVG" => numbers.iter().sum::<f64>() / numbers.len() as f64,
            "MIN" => numbers.into_iter().reduce(f64::min).unwrap_or(0.0),
            "MAX" => numbers.into_iter().reduce(f64::max).unwrap_or(0.0),
            _ => return Err(ERR),
        })
    }
}

fn push_number(value: Value, numbers: &mut Vec<f64>) -> Result<()> {
    match value {
        Value::Number(n) => numbers.push(n),
        Value::Error(error) => return Err(error),
        _ => {}
    }
    Ok(())
}

fn fits_cell(entry: &str) -> bool {
    quoted(entry).len() <= 1024
}

fn blank() -> [String; SIZE] {
    std::array::from_fn(|_| String::new())
}

fn sample() -> [String; SIZE] {
    let mut cells = blank();
    for (row, entries) in [
        ["Category", "Budget", "Actual", "Remaining"],
        ["Hosting", "240", "160", "=B2-C2"],
        ["Support", "500", "410", "=B3-C3"],
        ["Research", "400", "275", "=B4-C4"],
        ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=B5-C5"],
        ["Average", "=AVG(B2:B4)", "=AVG(C2:C4)", "=AVG(D2:D4)"],
    ]
    .iter()
    .enumerate()
    {
        for (c, entry) in entries.iter().enumerate() {
            cells[row * COLS + c] = (*entry).into();
        }
    }
    cells
}

fn csv_export(cells: &[String; SIZE]) -> String {
    let mut csv = String::new();
    for row in cells.chunks(COLS) {
        for (index, field) in row.iter().enumerate() {
            if index > 0 {
                csv.push(',');
            }
            if field.contains([',', '"', '\r', '\n']) {
                csv.push('"');
                csv.push_str(&field.replace('"', "\"\""));
                csv.push('"');
            } else {
                csv.push_str(field);
            }
        }
        csv.push('\n');
    }
    csv
}

fn csv_import(text: &str) -> Result<[String; SIZE]> {
    let mut cells = blank();
    let mut chars = text.chars().peekable();
    let (mut row, mut col) = (0, 0);
    while chars.peek().is_some() {
        if row >= ROWS || col >= COLS {
            return Err("CSV exceeds the grid");
        }
        let field = &mut cells[row * COLS + col];
        if chars.peek() == Some(&'"') {
            chars.next();
            loop {
                match chars.next().ok_or("Unterminated quoted CSV field")? {
                    '"' if chars.peek() == Some(&'"') => {
                        chars.next();
                        field.push('"');
                    }
                    '"' => break,
                    c => field.push(c),
                }
            }
        } else {
            while let Some(c) = chars.next_if(|c| !matches!(c, ',' | '\r' | '\n')) {
                field.push(c);
            }
        }
        match chars.next() {
            Some(',') => col += 1,
            Some('\r') => {
                chars.next_if_eq(&'\n');
                row += 1;
                col = 0;
            }
            Some('\n') => {
                row += 1;
                col = 0;
            }
            None => break,
            _ => return Err("Invalid CSV separator"),
        }
    }
    Ok(cells)
}

struct Grid {
    cells: [String; SIZE],
    values: [Value; SIZE],
    dirty: bool,
    selected: usize,
    step: u64,
    status: String,
    frame_buf: String,
}

impl Grid {
    fn apply(&mut self, event: &Event) -> std::result::Result<(), String> {
        let index = || cell(event.get("cell")).ok_or_else(|| "Invalid cell".to_string());
        let path = || {
            mounted_path(event.get("path"))
                .ok_or_else(|| "Expected a CSV file under /mnt".to_string())
        };
        match event.action() {
            "set_cell" => {
                let expr = event.get("expr");
                if !fits_cell(expr) {
                    return Err("Cell expression exceeds 1024 bytes".into());
                }
                self.cells[index()?] = expr.into();
                self.dirty = true;
            }
            "select" => self.selected = index()?,
            "clear_cell" => {
                self.cells[index()?].clear();
                self.dirty = true;
            }
            "export_csv" => {
                fs::write(path()?, csv_export(&self.cells)).map_err(|err| err.to_string())?
            }
            "import_csv" => {
                let data = fs::read_to_string(path()?).map_err(|err| err.to_string())?;
                let imported = csv_import(&data)?;
                if imported.iter().any(|entry| !fits_cell(entry)) {
                    return Err("CSV field exceeds 1024 bytes".into());
                }
                self.cells = imported;
                self.dirty = true;
            }
            "clear" => {
                self.cells = blank();
                self.dirty = true;
            }
            "load_sample" => {
                self.cells = sample();
                self.dirty = true;
            }
            _ => return Err("Unknown grid operation".into()),
        }
        self.step += 1;
        Ok(())
    }

    fn draw(&mut self) {
        if self.dirty {
            let mut evaluation = Evaluation {
                cells: &self.cells,
                active: [false; SIZE],
                cache: std::array::from_fn(|_| None),
            };
            for index in 0..SIZE {
                self.values[index] = evaluation.cell(index);
            }
            self.dirty = false;
        }
        let count = self.cells.iter().filter(|value| !value.is_empty()).count();
        let frame = &mut self.frame_buf;
        frame.clear();
        frame.push_str(r#"{"format":"chronolog-canvas/v2","app":"calc-grid","width":960,"height":520,"selected":""#);
        write_address(frame, self.selected);
        frame.push_str(r#"","selectedExpr":"#);
        write_quoted(frame, &self.cells[self.selected]);
        let _ = write!(frame, r#","step":{},"count":{count},"status":"#, self.step);
        write_quoted(frame, &self.status);
        frame.push_str(r#","values":{"#);
        for (index, value) in self.values.iter().enumerate() {
            if index != 0 {
                frame.push(',');
            }
            frame.push('"');
            write_address(frame, index);
            frame.push_str(r#"":"#);
            match value {
                Value::Number(n) => {
                    let _ = write!(frame, "{n}");
                }
                Value::Empty => frame.push_str("null"),
                Value::Text(text) => write_quoted(frame, text),
                Value::Error(error) => write_quoted(frame, error),
            }
        }
        frame.push_str(
            r##"},"ops":[{"op":"roundRect","x":0,"y":0,"w":960,"h":520,"r":12,"fill":"#0b1020"}"##,
        );
        for col in 0..COLS {
            let x = 64 + col * 110;
            let name = (b'A' + col as u8) as char;
            let _ = write!(
                frame,
                r##",{{"op":"text","x":{},"y":40,"text":"{name}","color":"#93c5fd"}},{{"op":"line","x1":{x},"y1":48,"x2":{x},"y2":496,"color":"#334155","width":1}}"##,
                x + 8
            );
        }
        let mut scratch = String::with_capacity(24);
        for row in 0..ROWS {
            let y = 48 + row * 28;
            let _ = write!(
                frame,
                r##",{{"op":"text","x":20,"y":{},"text":"{}","color":"#93c5fd"}},{{"op":"line","x1":64,"y1":{y},"x2":944,"y2":{y},"color":"#334155","width":1}}"##,
                y + 19,
                row + 1
            );
            for col in 0..COLS {
                let index = row * COLS + col;
                let x = 64 + col * 110;
                if index == self.selected {
                    let _ = write!(
                        frame,
                        r##",{{"op":"rect","x":{x},"y":{y},"w":110,"h":28,"fill":"#1e3a5f"}}"##
                    );
                }
                let text_slice: &str = match &self.values[index] {
                    Value::Empty => continue,
                    Value::Number(n) => {
                        scratch.clear();
                        let _ = write!(scratch, "{n}");
                        &scratch
                    }
                    Value::Text(t) => t.as_str(),
                    Value::Error(e) => e,
                };
                if !text_slice.is_empty() {
                    let end = text_slice
                        .char_indices()
                        .nth(15)
                        .map_or(text_slice.len(), |(idx, _)| idx);
                    let _ = write!(
                        frame,
                        r#",{{"op":"text","x":{},"y":{},"text":"#,
                        x + 8,
                        y + 19
                    );
                    write_quoted(frame, &text_slice[..end]);
                    frame.push_str(r##","color":"#e2e8f0"}"##);
                }
            }
        }
        frame.push_str("]}");
        present(frame);
    }
}

fn main() {
    let mut grid = Grid {
        cells: sample(),
        values: std::array::from_fn(|_| Value::Empty),
        dirty: true,
        selected: 0,
        step: 0,
        status: String::new(),
        frame_buf: String::with_capacity(8192),
    };
    grid.draw();
    loop {
        wait();
        let mut saw_event = false;
        while let Some(event) = next_event() {
            if matches!(event.signal(), "SIGTERM" | "SIGINT" | "SIGKILL") {
                return;
            }
            grid.status = grid.apply(&event).err().unwrap_or_default();
            saw_event = true;
        }
        if saw_event {
            grid.draw();
        }
    }
}
