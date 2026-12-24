//! Backslash escapes, and `printf`.
use std::collections::BTreeMap;
use std::io::Write;

/// Whose escapes: `echo -e` and `%b` write octal as `\0nnn`, printf's format as `\nnn`, and
/// `$'...'` also has `\'` and `\"`.
#[derive(Clone, Copy, PartialEq)]
pub enum Escapes {
    Echo,
    Printf,
    Quotes,
}

/// `text` with its escapes replaced, and whether `\c` ended it.
pub fn escapes(text: &str, kind: Escapes) -> (Vec<u8>, bool) {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let (b, next) = (bytes[i], bytes.get(i + 1).copied());
        i += 1;
        let (true, Some(next)) = (b == b'\\', next) else {
            out.push(b);
            continue;
        };
        i += 1;
        let digits = |from: usize, most: usize, radix: u32| {
            let len = bytes[from..].iter().take(most).take_while(|b| (**b as char).is_digit(radix)).count();
            (len > 0).then(|| (u32::from_str_radix(&text[from..from + len], radix).unwrap_or(0), from + len))
        };
        match next {
            b'n' => out.push(b'\n'),
            b't' => out.push(b'\t'),
            b'r' => out.push(b'\r'),
            b'a' => out.push(7),
            b'b' => out.push(8),
            b'f' => out.push(12),
            b'v' => out.push(11),
            b'e' | b'E' => out.push(27),
            b'\\' => out.push(b'\\'),
            b'c' if kind == Escapes::Echo => return (out, true),
            b'\'' | b'"' if kind != Escapes::Echo => out.push(next),
            b'0'..=b'7' if kind != Escapes::Echo || next == b'0' => {
                let from = if kind == Escapes::Echo { i } else { i - 1 };
                let (value, end) = digits(from, 3, 8).unwrap_or((0, from));
                out.push(value as u8);
                i = end;
            }
            b'x' if digits(i, 2, 16).is_some() => {
                let (value, end) = digits(i, 2, 16).unwrap_or((0, i));
                out.push(value as u8);
                i = end;
            }
            b'u' | b'U' if digits(i, 8, 16).is_some() => {
                let (value, end) = digits(i, if next == b'u' { 4 } else { 8 }, 16).unwrap_or((0, i));
                out.extend(char::from_u32(value).unwrap_or('\u{fffd}').to_string().bytes());
                i = end;
            }
            _ => out.extend([b'\\', next]),
        }
    }
    (out, false)
}

/// A number as printf's arguments give them: decimal, `0x`, octal, or `'c` for a character.
fn integer(text: &str) -> Result<i64, i64> {
    let trimmed = text.trim_start();
    if let Some(c) = trimmed.strip_prefix(['\'', '"']) { return Ok(c.chars().next().map_or(0, |c| c as i64)); }
    let (sign, digits) = match trimmed.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, trimmed.strip_prefix('+').unwrap_or(trimmed)),
    };
    let (radix, digits) = if let Some(hex) = digits.strip_prefix("0x").or_else(|| digits.strip_prefix("0X")) {
        (16, hex)
    } else if digits.len() > 1 && digits.starts_with('0') {
        (8, &digits[1..])
    } else {
        (10, digits)
    };
    let len = digits.bytes().take_while(|b| (*b as char).is_digit(radix)).count();
    let value = sign * i64::from_str_radix(&digits[..len], radix).unwrap_or(0);
    if len == digits.len() && (len > 0 || text.is_empty()) { Ok(value) } else { Err(value) }
}

fn exponent(value: f64, precision: usize, upper: bool) -> String {
    let text = format!("{value:.precision$e}");
    let (digits, power) = text.split_once('e').unwrap_or((&text, "0"));
    let (sign, power) = power.strip_prefix('-').map_or(('+', power), |p| ('-', p));
    format!("{digits}{}{sign}{power:0>2}", if upper { 'E' } else { 'e' })
}

fn general(value: f64, precision: usize, upper: bool) -> String {
    let precision = precision.max(1);
    if value == 0.0 { return "0".into(); }
    // The power after rounding to that many digits
    let power: i32 = format!("{:.*e}", precision - 1, value).split_once('e').and_then(|(_, p)| p.parse().ok()).unwrap_or(0);
    let short = |text: &str| if text.contains('.') { text.trim_end_matches('0').trim_end_matches('.').to_string() } else { text.to_string() };
    if power < -4 || power >= precision as i32 {
        let text = exponent(value, precision - 1, upper);
        let at = text.find(['e', 'E']).unwrap_or(text.len());
        return format!("{}{}", short(&text[..at]), &text[at..]);
    }
    short(&format!("{value:.*}", (precision as i32 - 1 - power).max(0) as usize))
}

/// `%q`: the word as bash writes it, so that the shell reads it back.
pub fn shell_word(text: &str) -> String {
    if text.is_empty() { return "''".into(); }
    let mut out = String::new();
    if text.chars().any(char::is_control) {
        out.push_str("$'");
        for c in text.chars() {
            match c {
                '\n' => out.push_str("\\n"),
                '\t' => out.push_str("\\t"),
                '\r' => out.push_str("\\r"),
                '\x07' => out.push_str("\\a"),
                '\x08' => out.push_str("\\b"),
                '\x0b' => out.push_str("\\v"),
                '\x0c' => out.push_str("\\f"),
                '\x1b' => out.push_str("\\E"),
                '\\' | '\'' => out.extend(['\\', c]),
                c if c.is_control() => {
                    let mut bytes = [0; 4];
                    for b in c.encode_utf8(&mut bytes).bytes() { out.push_str(&format!("\\{b:03o}")); }
                }
                c => out.push(c),
            }
        }
        out.push('\'');
        return out;
    }
    let mut before = None;
    for c in text.chars() {
        let special = " '\"\\|&;()<>!{}*[]?^$`,".contains(c)
            || c == '#' && before.is_none()
            || c == '~' && matches!(before, None | Some('=' | ':'));
        if special { out.push('\\'); }
        out.push(c);
        before = Some(c);
    }
    out
}

pub fn printf(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let args = &args[usize::from(args.first().is_some_and(|a| a == "--"))..];
    let Some((format, args)) = args.split_first() else {
        let _ = writeln!(stderr, "printf: usage: printf format [arguments]");
        return 2;
    };
    let mut args = args.iter();
    let mut rc = 0;
    // The format is used again until no argument is left
    loop {
        let before = args.len();
        let mut rest = format.as_str();
        while let Some(at) = rest.find('%') {
            stdout.extend(escapes(&rest[..at], Escapes::Printf).0);
            rest = &rest[at + 1..];
            if let Some(after) = rest.strip_prefix('%') {
                stdout.push(b'%');
                rest = after;
                continue;
            }
            let flags = rest.bytes().take_while(|b| b"-+ 0#".contains(b)).count();
            let (flags, after) = rest.split_at(flags);
            rest = after;
            let mut left = flags.contains('-');
            let mut number = |rest: &mut &str| {
                if let Some(after) = rest.strip_prefix('*') {
                    *rest = after;
                    return args.next().and_then(|a| integer(a).ok()).unwrap_or(0);
                }
                let len = rest.bytes().take_while(u8::is_ascii_digit).count();
                let value = rest[..len].parse().unwrap_or(0);
                *rest = &rest[len..];
                value
            };
            let width = number(&mut rest);
            left |= width < 0;
            // No more than what a script means, whatever its arguments say
            let width = width.unsigned_abs().min(1 << 20) as usize;
            let mut precision = None;
            if let Some(after) = rest.strip_prefix('.') {
                rest = after;
                precision = usize::try_from(number(&mut rest)).ok().map(|p| p.min(1 << 16));
            }
            rest = rest.trim_start_matches(['l', 'h', 'j', 'z', 't']);
            // `%(%Y-%m-%d)T`: a time in seconds, -1 or none for now
            let time = rest.strip_prefix('(').and_then(|after| after.split_once(")T")).map(|(form, after)| {
                rest = after;
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
                let at = args.next().and_then(|a| integer(a).ok()).filter(|at| *at >= 0).unwrap_or(now.as_secs() as i64);
                crate::text::date_text(if form.is_empty() { "%T" } else { form }, at, 0, &crate::zone::Zone::of(env))
            });
            let Some(kind) = time.as_ref().map(|_| 's').or_else(|| rest.chars().next()) else {
                let _ = writeln!(stderr, "printf: missing format character");
                return 1;
            };
            if time.is_none() { rest = &rest[kind.len_utf8()..]; }
            let arg = if let Some(time) = &time { time } else if "sbcqdiuoxXeEfFgG".contains(kind) { args.next().map_or("", String::as_str) } else {
                let _ = writeln!(stderr, "printf: {kind}: invalid format character");
                return 1;
            };
            let mut stop = false;
            let mut number = true;
            let sign = |negative: bool| if negative { "-" } else if flags.contains('+') { "+" } else if flags.contains(' ') { " " } else { "" };
            let mut whole = || integer(arg).unwrap_or_else(|value| {
                let _ = writeln!(stderr, "printf: {arg}: invalid number");
                rc = 1;
                value
            });
            let (prefix, text): (String, Vec<u8>) = match kind {
                'd' | 'i' => {
                    let value = whole();
                    (sign(value < 0).into(), format!("{:0>1$}", value.unsigned_abs(), precision.unwrap_or(1)).into())
                }
                'u' | 'o' | 'x' | 'X' => {
                    let value = whole() as u64;
                    let digits = match kind {
                        'u' => value.to_string(),
                        'o' => format!("{value:o}"),
                        'x' => format!("{value:x}"),
                        _ => format!("{value:X}"),
                    };
                    let prefix = if !flags.contains('#') || value == 0 { "" } else { match kind { 'x' => "0x", 'X' => "0X", 'o' => "0", _ => "" } };
                    (prefix.into(), format!("{digits:0>0$}", precision.unwrap_or(1)).into())
                }
                'e' | 'E' | 'f' | 'F' | 'g' | 'G' => {
                    let value: f64 = if arg.is_empty() { 0.0 } else {
                        arg.trim().parse().unwrap_or_else(|_| {
                            let _ = writeln!(stderr, "printf: {arg}: invalid number");
                            rc = 1;
                            0.0
                        })
                    };
                    let (size, precision, upper) = (value.abs(), precision.unwrap_or(6), kind.is_ascii_uppercase());
                    let text = match kind {
                        _ if !size.is_finite() => size.to_string().to_lowercase(),
                        'f' | 'F' => format!("{size:.precision$}"),
                        'e' | 'E' => exponent(size, precision, upper),
                        _ => general(size, precision, upper),
                    };
                    (sign(value.is_sign_negative()).into(), text.into())
                }
                _ => {
                    number = false;
                    let text = match kind {
                        'b' => {
                            let (text, stops) = escapes(arg, Escapes::Echo);
                            stop = stops;
                            text
                        }
                        'c' => arg.chars().take(1).collect::<String>().into(),
                        'q' => shell_word(arg).into_bytes(),
                        _ => arg.as_bytes().to_vec(),
                    };
                    let kept = precision.unwrap_or(text.len()).min(text.len());
                    (String::new(), text[..kept].to_vec())
                }
            };
            // A width counts characters
            let len = prefix.len() + String::from_utf8_lossy(&text).chars().count();
            let fill = width.saturating_sub(len);
            let zeros = number && flags.contains('0') && !left && (precision.is_none() || !"diuoxX".contains(kind));
            if !left && !zeros { stdout.resize(stdout.len() + fill, b' '); }
            stdout.extend(prefix.bytes());
            if zeros { stdout.resize(stdout.len() + fill, b'0'); }
            stdout.extend(text);
            if left { stdout.resize(stdout.len() + fill, b' '); }
            if stop { return rc; }
        }
        stdout.extend(escapes(rest, Escapes::Printf).0);
        if args.len() == 0 || args.len() == before { return rc; }
    }
}
