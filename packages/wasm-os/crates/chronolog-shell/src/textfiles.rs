// SPDX-License-Identifier: MIT
//! The commands that cut, join and lay out text, and `shuf`, `od`, `strings` and `cal`.
use crate::coreutils::{parse_size, read_inputs, reason, resolve_path, source, Given};
use crate::input::Input;
use crate::support::unsupported;
use crate::text::{civil, date_text, days_of, regex_of};
use crate::zone::Zone;
use std::collections::{BTreeMap, VecDeque};
use crate::files as fs;
use std::io::{Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn run(cmd: &str, args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Option<i32> {
    Some(match cmd {
        "split" => split(args, cwd, stdin, stdout, stderr),
        "csplit" => csplit(args, cwd, stdin, stdout, stderr),
        "join" => join(args, cwd, stdin, stdout, stderr),
        "fmt" => fmt(args, cwd, stdin, stdout, stderr),
        "pr" => pr(args, cwd, env, stdin, stdout, stderr),
        "expand" | "unexpand" => tabs(cmd, args, cwd, stdin, stdout, stderr),
        "fold" => fold(args, cwd, stdin, stdout, stderr),
        "strings" => strings(args, cwd, stdin, stdout, stderr),
        "od" => od(args, cwd, stdin, stdout, stderr),
        "xxd" => crate::hex::xxd(args, cwd, stdin, stdout, stderr),
        "hexdump" | "hd" => crate::hex::hexdump(cmd == "hd", args, cwd, stdin, stdout, stderr),
        "shuf" => shuf(args, cwd, stdin, stdout, stderr),
        "cal" => cal(args, env, stdout, stderr),
        "column" => column(args, cwd, stdin, stdout, stderr),
        _ => return None,
    })
}

/// The lines of `data`, each with its newline.
fn lines(data: &[u8]) -> impl Iterator<Item = &[u8]> {
    data.split_inclusive(|b| *b == b'\n')
}

/// The name of the n-th of `split`'s files. With no length asked for the names grow: after `yz`
/// comes `zaaa`, so that they stay in order.
fn suffix(mut n: u64, alphabet: &[u8], length: Option<usize>) -> Option<String> {
    let base = alphabet.len() as u64;
    let mut width = length.unwrap_or(2);
    let mut lead = 0;
    if length.is_none() {
        loop {
            let room = base.saturating_pow(width as u32 - 1).saturating_mul(base - 1);
            if n < room { break; }
            n -= room;
            width += 1;
            lead += 1;
        }
    }
    let mut digits = Vec::with_capacity(width);
    for _ in 0..width {
        digits.push(alphabet[(n % base) as usize]);
        n /= base;
    }
    digits.reverse();
    let last = char::from(alphabet[alphabet.len() - 1]);
    (n == 0).then(|| std::iter::repeat_n(last, lead).chain(digits.iter().map(|&b| char::from(b))).collect())
}

fn split(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let verbose = args.iter().any(|a| a == "--verbose");
    let mut extra = "";
    let mut kept = Vec::new();
    for arg in args {
        match arg.strip_prefix("--additional-suffix=") {
            Some(end) => extra = end,
            None if arg != "--verbose" => kept.push(arg.clone()),
            None => {}
        }
    }
    let Some(given) = Given::read("split", &kept, "dxe", "lbna", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "split: {message}");
        1
    };
    if let Some(more) = given.names.get(2) { return fail(format!("extra operand '{more}'")); }
    let input = given.names.first().map_or("-", String::as_str);
    let prefix = given.names.get(1).map_or("x", String::as_str);
    let mut data = Vec::new();
    let read = if input == "-" { data.extend_from_slice(stdin); Ok(0) } else { source(cwd, input).and_then(|mut f| f.read_to_end(&mut data)) };
    if let Err(e) = read { return fail(format!("cannot open '{input}' for reading: {}", reason(&e))); }
    let pieces: Vec<&[u8]> = if let Some(size) = given.value('b') {
        match parse_size(size).filter(|n| *n > 0) {
            Some(n) => data.chunks(n as usize).collect(),
            None => return fail(format!("invalid number of bytes: '{size}'")),
        }
    } else if let Some(chunks) = given.value('n') {
        let by_line = chunks.starts_with("l/");
        let Some(n) = chunks.trim_start_matches("l/").parse::<usize>().ok().filter(|n| *n > 0) else {
            return fail(unsupported(format!("invalid number of chunks: '{chunks}'")));
        };
        if n > 100_000 { return fail(unsupported("too many chunks".to_string())); }
        // The first chunks take what is left over
        let ends: Vec<usize> = (1..=n).map(|k| k * (data.len() / n) + k.min(data.len() % n)).collect();
        let mut at = 0;
        let mut starts = lines(&data).scan(0, |s, line| { let start = *s; *s += line.len(); Some((start, line.len())) }).peekable();
        ends.iter().map(|&end| {
            let from = at;
            if by_line {
                // A line belongs to the chunk it begins in
                while let Some((start, length)) = starts.next_if(|(start, _)| *start < end) { at = start + length; }
            } else {
                at = end;
            }
            &data[from..at]
        }).filter(|piece| !(given.has('e') && piece.is_empty())).collect()
    } else {
        let count = given.value('l').unwrap_or("1000");
        let Some(n) = count.parse::<usize>().ok().filter(|n| *n > 0) else { return fail(format!("invalid number of lines: '{count}'")) };
        let mut pieces = Vec::new();
        let (mut from, mut at, mut held) = (0, 0, 0);
        for line in lines(&data) {
            at += line.len();
            held += 1;
            if held == n {
                pieces.push(&data[from..at]);
                (from, held) = (at, 0);
            }
        }
        if from < at { pieces.push(&data[from..at]); }
        pieces
    };
    let alphabet: &[u8] = if given.has('d') { b"0123456789" } else if given.has('x') { b"0123456789abcdef" } else { b"abcdefghijklmnopqrstuvwxyz" };
    let length = given.value('a').and_then(|a| a.parse::<usize>().ok()).filter(|n| (1..=64).contains(n));
    for (i, piece) in pieces.iter().enumerate() {
        let Some(end) = suffix(i as u64, alphabet, length) else { return fail("output file suffixes exhausted".into()) };
        let name = format!("{prefix}{end}{extra}");
        if verbose { let _ = writeln!(stdout, "creating file '{name}'"); }
        if let Err(e) = fs::write(resolve_path(cwd, &name), piece) { return fail(format!("{name}: {}", reason(&e))); }
    }
    0
}

/// `csplit [-f prefix] [-n digits] [-ksz] file pattern...`
fn csplit(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("csplit", args, "kszq", "fn", stderr) else { return 1 };
    let [file, patterns @ ..] = given.names.as_slice() else {
        let _ = writeln!(stderr, "csplit: missing operand");
        return 1;
    };
    if patterns.is_empty() {
        let _ = writeln!(stderr, "csplit: missing operand after '{file}'");
        return 1;
    }
    let data = match read_inputs(std::slice::from_ref(file), cwd, stdin, stderr, "csplit") {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    let all: Vec<&[u8]> = lines(&data).collect();
    let prefix = given.value('f').unwrap_or("xx");
    let digits = given.value('n').and_then(|n| n.parse().ok()).unwrap_or(2usize).min(20);
    let quiet = given.has('s') || given.has('q');
    let mut made: Vec<String> = Vec::new();
    let write = |from: usize, to: usize, made: &mut Vec<String>, stdout: &mut Vec<u8>| -> std::io::Result<()> {
        let piece: Vec<u8> = all[from..to.max(from)].concat();
        if given.has('z') && piece.is_empty() { return Ok(()); }
        let path = resolve_path(cwd, &format!("{prefix}{:0digits$}", made.len()));
        fs::write(&path, &piece)?;
        made.push(path);
        if !quiet { let _ = writeln!(stdout, "{}", piece.len()); }
        Ok(())
    };
    // The first line not yet in a piece, and whether a pattern matched it, which is not again
    let (mut at, mut matched, mut i) = (0, false, 0);
    let failed: Option<String> = 'split: {
        while i < patterns.len() {
            let pattern = &patterns[i];
            i += 1;
            let repeats = patterns.get(i).and_then(|p| p.strip_prefix('{')?.strip_suffix('}'));
            let times: Option<usize> = match repeats {
                Some("*") => { i += 1; None }
                Some(n) => { i += 1; Some(match n.parse::<usize>() { Ok(n) => n + 1, Err(_) => break 'split Some(format!("'{{{n}}}': invalid repeat count")) }) }
                None => Some(1),
            };
            let delimiter = pattern.chars().next().filter(|c| matches!(c, '/' | '%'));
            let search = match delimiter {
                Some(d) => {
                    let Some((body, offset)) = pattern[1..].rsplit_once(d) else { break 'split Some(format!("{pattern}: closing delimiter '{d}' missing")) };
                    let Ok(offset) = (if offset.is_empty() { Ok(0) } else { offset.parse::<i64>() }) else { break 'split Some(format!("{pattern}: integer expected after delimiter")) };
                    match regex::Regex::new(&regex_of(body, false)) {
                        Ok(regex) => Some((regex, offset, d == '%')),
                        Err(_) => break 'split Some(format!("{pattern}: invalid regular expression")),
                    }
                }
                None => None,
            };
            let line: Option<usize> = match &search {
                Some(_) => None,
                None => match pattern.parse::<usize>() { Ok(n) if n > 0 => Some(n), _ => break 'split Some(format!("{pattern}: invalid pattern")) },
            };
            let mut done = 0;
            while times.is_none_or(|n| done < n) {
                let (to, skip) = match &search {
                    Some((regex, offset, skip)) => {
                        let from = at + usize::from(matched);
                        let found = (from..all.len()).find(|&n| {
                            let line = all[n].strip_suffix(b"\n").unwrap_or(all[n]);
                            regex.is_match(&String::from_utf8_lossy(line))
                        });
                        let Some(found) = found else {
                            if times.is_none() {
                                if *skip { at = all.len(); }
                                break;
                            }
                            break 'split Some(format!("'{pattern}': match not found{}", if done > 0 { format!(" on repetition {done}") } else { String::new() }));
                        };
                        let to = found as i64 + offset;
                        if to < at as i64 || to > all.len() as i64 { break 'split Some(format!("'{pattern}': line number out of range")); }
                        (to as usize, *skip)
                    }
                    None => {
                        let to = line.unwrap_or(1) * (done + 1) - 1;
                        if to >= all.len() {
                            if times.is_none() { break; }
                            break 'split Some(format!("'{pattern}': line number out of range"));
                        }
                        (to, false)
                    }
                };
                if !skip {
                    if let Err(e) = write(at, to, &mut made, stdout) { break 'split Some(reason(&e)); }
                }
                // Where the piece ends at the match, the next search starts after it
                matched = search.as_ref().is_some_and(|(_, offset, _)| *offset <= 0);
                at = to;
                done += 1;
            }
        }
        None
    };
    // What is left is the last piece, also before an error is told
    let written = write(at, all.len(), &mut made, stdout);
    let failed = failed.or_else(|| written.err().map(|e| reason(&e)));
    let Some(why) = failed else { return 0 };
    let _ = writeln!(stderr, "csplit: {why}");
    if !given.has('k') {
        for path in made { let _ = fs::remove_file(path); }
    }
    1
}

/// `join [-1 F] [-2 F] [-t C] [-a N] [-v N] [-o LIST] [-e TEXT] [-i] file1 file2`
fn join(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let header = args.iter().any(|a| a == "--header");
    let (check, nocheck) = (args.iter().any(|a| a == "--check-order"), args.iter().any(|a| a == "--nocheck-order"));
    let kept: Vec<String> = args.iter().filter(|a| !matches!(a.as_str(), "--header" | "--check-order" | "--nocheck-order")).cloned().collect();
    let Some(given) = Given::read("join", &kept, "i", "12jtaveo", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "join: {message}");
        1
    };
    let [first, second] = given.names.as_slice() else { return fail("expected two files".into()) };
    let mut field = [1usize, 1];
    let mut unpaired = [false, false];
    let mut paired = true;
    for (flag, value) in given.all() {
        match flag {
            '1' | '2' | 'j' => {
                let Some(n) = value.parse::<usize>().ok().filter(|n| *n > 0) else { return fail(format!("invalid field number: '{value}'")) };
                if flag != '2' { field[0] = n; }
                if flag != '1' { field[1] = n; }
            }
            'a' | 'v' => {
                let Some(n) = value.parse::<usize>().ok().filter(|n| matches!(n, 1 | 2)) else { return fail(format!("invalid file number: '{value}'")) };
                unpaired[n - 1] = true;
                if flag == 'v' { paired = false; }
            }
            _ => {}
        }
    }
    let separator = match given.value('t') {
        Some(t) if t.len() != 1 => return fail(unsupported(format!("multi-character tab '{t}'"))),
        t => t.map(|t| t.as_bytes()[0]),
    };
    let empty = given.value('e').unwrap_or_default().as_bytes();
    // None for the key, else the file and the field
    let mut list: Vec<Option<(usize, usize)>> = Vec::new();
    let auto = given.value('o') == Some("auto");
    for item in given.value('o').filter(|_| !auto).unwrap_or_default().split([',', ' ']).filter(|i| !i.is_empty()) {
        if item == "0" {
            list.push(None);
            continue;
        }
        let parsed = item.split_once('.').and_then(|(file, field)| Some((file.parse::<usize>().ok()?, field.parse::<usize>().ok()?)));
        match parsed {
            Some((file @ (1 | 2), field)) if field > 0 => list.push(Some((file - 1, field - 1))),
            _ => return fail(format!("invalid field specifier: '{item}'")),
        }
    }
    let (a, b) = (read_inputs(std::slice::from_ref(first), cwd, stdin, stderr, "join"), read_inputs(std::slice::from_ref(second), cwd, stdin, stderr, "join"));
    let (Ok(a), Ok(b)) = (a, b) else { return 1 };
    fn fields(line: &[u8], separator: Option<u8>) -> Vec<&[u8]> {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        match separator {
            _ if line.is_empty() => Vec::new(),
            Some(s) => line.split(|c| *c == s).collect(),
            None => line.split(|c| matches!(c, b' ' | b'\t')).filter(|f| !f.is_empty()).collect(),
        }
    }
    let rows: [Vec<Vec<&[u8]>>; 2] = [&a, &b].map(|data| lines(data).map(|line| fields(line, separator)).collect());
    let key = |side: usize, row: usize| -> Vec<u8> {
        let key = rows[side][row].get(field[side] - 1).copied().unwrap_or_default();
        if given.has('i') { key.to_ascii_lowercase() } else { key.to_vec() }
    };
    // The formats `-o auto` takes from the first lines
    let widths = [0, 1].map(|s| rows[s].first().map_or(0, Vec::len));
    let glue = [separator.unwrap_or(b' ')];
    let show = |one: Option<&Vec<&[u8]>>, two: Option<&Vec<&[u8]>>, stdout: &mut Vec<u8>| {
        let sides = [one, two];
        let filled = |v: Option<&[u8]>| v.filter(|v| !v.is_empty()).unwrap_or(empty).to_vec();
        let joined = one.map(|r| (r, 0)).or(two.map(|r| (r, 1))).map(|(r, s)| r.get(field[s] - 1).copied());
        let mut out: Vec<Vec<u8>> = Vec::new();
        if !list.is_empty() {
            for item in &list {
                out.push(match item {
                    None => filled(joined.flatten()),
                    Some((side, at)) => filled(sides[*side].and_then(|r| r.get(*at).copied())),
                });
            }
        } else {
            out.push(filled(joined.flatten()));
            for side in 0..2 {
                let count = if auto { widths[side] } else { sides[side].map_or(0, Vec::len) };
                for at in (0..count).filter(|at| *at != field[side] - 1) {
                    out.push(filled(sides[side].and_then(|r| r.get(at).copied())));
                }
            }
        }
        stdout.extend(out.join(&glue[..]));
        stdout.push(b'\n');
    };
    let start = usize::from(header);
    if header && !(rows[0].is_empty() && rows[1].is_empty()) { show(rows[0].first(), rows[1].first(), stdout); }
    let mut at = [start.min(rows[0].len()), start.min(rows[1].len())];
    let mut disorder = [None, None];
    let mut unpaired_seen = false;
    for side in 0..2 {
        disorder[side] = (start + 1..rows[side].len()).find(|&n| key(side, n) < key(side, n - 1));
    }
    while at[0] < rows[0].len() || at[1] < rows[1].len() {
        let order = match (at[0] < rows[0].len(), at[1] < rows[1].len()) {
            (true, true) => key(0, at[0]).cmp(&key(1, at[1])),
            (true, false) => std::cmp::Ordering::Less,
            _ => std::cmp::Ordering::Greater,
        };
        if order.is_ne() {
            let side = usize::from(order.is_gt());
            unpaired_seen = true;
            if unpaired[side] {
                let row = &rows[side][at[side]];
                if side == 0 { show(Some(row), None, stdout); } else { show(None, Some(row), stdout); }
            }
            at[side] += 1;
            continue;
        }
        let shared = key(0, at[0]);
        let end = [0, 1].map(|s| (at[s]..rows[s].len()).find(|&n| key(s, n) != shared).unwrap_or(rows[s].len()));
        if paired {
            for one in at[0]..end[0] {
                for two in at[1]..end[1] { show(Some(&rows[0][one]), Some(&rows[1][two]), stdout); }
            }
        }
        at = end;
    }
    // As GNU: disorder matters where it may have lost a pair
    if !nocheck && (check || unpaired_seen) {
        let mut wrong = false;
        for (side, name) in [first, second].into_iter().enumerate() {
            let Some(n) = disorder[side] else { continue };
            let line = if side == 0 { &a } else { &b };
            let line = lines(line).nth(n).unwrap_or_default();
            let _ = writeln!(stderr, "join: {name}:{}: is not sorted: {}", n + 1, String::from_utf8_lossy(line.strip_suffix(b"\n").unwrap_or(line)));
            wrong = true;
        }
        if wrong {
            let _ = writeln!(stderr, "join: input is not in sorted order");
            return 1;
        }
    }
    0
}

/// A word of a paragraph, as GNU fmt weighs it.
#[derive(Default, Clone)]
struct Word {
    text: Vec<u8>,
    width: i64,
    space: i64,
    paren: bool,
    period: bool,
    punct: bool,
    last: bool,
}

/// GNU fmt's choice of line breaks: those of least cost, lines near `goal` wide and alike.
fn breaks(words: &[Word], first_indent: i64, other_indent: i64, width: i64, goal: i64) -> Vec<usize> {
    let square = |n: i64| n * n;
    let count = words.len();
    let (mut best, mut next, mut length) = (vec![0i64; count + 1], vec![count; count + 1], vec![0i64; count + 1]);
    for start in (0..count).rev() {
        let mut cheapest = i64::MAX;
        let mut wide = if start == 0 { first_indent } else { other_indent } + words[start].width;
        let mut end = start;
        loop {
            end += 1;
            // A line of the given length costs by how far it is from the goal and from the next
            let mut cost = best[end];
            if end != count {
                cost += square((goal - wide) * 10);
                if next[end] != count { cost += square((wide - length[end]) * 10) / 2; }
            }
            if cost < cheapest {
                (cheapest, next[start], length[start]) = (cost, end, wide);
            }
            if end == count { break; }
            wide += words[end - 1].space + words[end].width;
            if wide >= width { break; }
        }
        // What it costs to break before this word
        let mut cost = square(70);
        if start > 0 {
            let before = &words[start - 1];
            if before.period {
                cost += if before.last { -square(50) } else { square(600) };
            } else if before.punct {
                cost -= square(40);
            } else if start > 1 && words[start - 2].last {
                cost += square(200) / (before.width + 2);
            }
        }
        if words[start].paren {
            cost -= square(40);
        } else if words[start].last {
            cost += square(150) / (words[start].width + 2);
        }
        best[start] = cheapest + cost;
    }
    let mut ends = Vec::new();
    let mut at = 0;
    while at < count {
        at = next[at];
        ends.push(at);
    }
    ends
}

/// `fmt [-w N] [-g N] [-cus]`, of files or stdin.
fn fmt(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    // `-72` is `-w72`
    let args: Vec<String> = args.iter().enumerate().map(|(i, a)| match a.strip_prefix('-') {
        Some(n) if i == 0 && n.starts_with(|c: char| c.is_ascii_digit()) => format!("-w{n}"),
        _ => a.clone(),
    }).collect();
    let Some(given) = Given::read("fmt", &args, "cus", "wg", stderr) else { return 1 };
    let number = |flag| given.value(flag).map(|v| v.parse::<i64>().ok().filter(|n| (0..=2500).contains(n)).ok_or(v));
    let (width, goal) = match (number('w'), number('g')) {
        (Some(Err(bad)), _) | (_, Some(Err(bad))) => {
            let _ = writeln!(stderr, "fmt: invalid width: '{bad}'");
            return 1;
        }
        (width, Some(Ok(goal))) => (width.and_then(Result::ok).unwrap_or(goal + 10), goal),
        (width, None) => {
            let width = width.and_then(Result::ok).unwrap_or(75);
            (width, width * 187 / 200)
        }
    };
    let data = match read_inputs(&given.names, cwd, stdin, stderr, "fmt") {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    let (crown, uniform, split_only) = (given.has('c'), given.has('u'), given.has('s'));
    let column = |from: i64, text: &[u8]| text.iter().fold(from, |at, b| match b { b'\t' => at / 8 * 8 + 8, _ => at + i64::from(*b & 0xc0 != 0x80) });
    // The indent of each line and its words with the blanks after them
    let parsed: Vec<(i64, Vec<(&[u8], &[u8])>)> = lines(&data).map(|line| {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let blank = |b: &u8| matches!(b, b' ' | b'\t' | b'\r' | 0x0b | 0x0c);
        let start = line.iter().position(|b| !blank(b)).unwrap_or(line.len());
        let mut words = Vec::new();
        let mut at = start;
        while at < line.len() {
            let end = line[at..].iter().position(blank).map_or(line.len(), |n| at + n);
            let after = line[end..].iter().position(|b| !blank(b)).map_or(line.len(), |n| end + n);
            words.push((&line[at..end], &line[end..after]));
            at = after;
        }
        (column(0, &line[..start]), words)
    }).collect();
    let tabs = lines(&data).any(|line| line.iter().take_while(|b| matches!(b, b' ' | b'\t')).any(|b| *b == b'\t'));
    let indented = |to: i64, out: &mut Vec<u8>| {
        let mut at = 0;
        if tabs {
            while at / 8 * 8 + 8 <= to && to > 1 {
                out.push(b'\t');
                at = at / 8 * 8 + 8;
            }
        }
        out.extend(std::iter::repeat_n(b' ', (to - at).max(0) as usize));
    };
    let mut i = 0;
    while i < parsed.len() {
        let (first, ref start) = parsed[i];
        if start.is_empty() {
            stdout.push(b'\n');
            i += 1;
            continue;
        }
        // The lines of one paragraph: those of the same indent, with -c after the second line's
        let mut end = i + 1;
        let mut other = first;
        if !split_only {
            if crown {
                if parsed.get(end).is_some_and(|l| !l.1.is_empty()) {
                    other = parsed[end].0;
                    end += 1;
                }
            }
            while parsed.get(end).is_some_and(|l| !l.1.is_empty() && l.0 == other) { end += 1; }
        }
        let mut words: Vec<Word> = Vec::new();
        for (_, line) in &parsed[i..end] {
            for (n, (text, blanks)) in line.iter().enumerate() {
                let ends_line = n + 1 == line.len();
                let spaces = column(0, blanks);
                let final_byte = text.iter().rev().find(|b| !b")]'\"".contains(b)).copied().unwrap_or(0);
                let period = b".?!".contains(&final_byte);
                let last = period && (ends_line || spaces > 1);
                words.push(Word {
                    text: text.to_vec(),
                    width: column(0, text),
                    space: if ends_line || uniform { if last { 2 } else { 1 } } else { spaces },
                    paren: b"([`'\"".contains(&text[0]),
                    period,
                    punct: text.last().is_some_and(u8::is_ascii_punctuation),
                    last,
                });
            }
        }
        if let Some(word) = words.last_mut() { word.period = true; word.last = true; }
        let mut from = 0;
        for to in breaks(&words, first, other, width, goal) {
            indented(if from == 0 { first } else { other }, stdout);
            for (n, word) in words[from..to].iter().enumerate() {
                stdout.extend_from_slice(&word.text);
                if from + n + 1 < to { stdout.extend(std::iter::repeat_n(b' ', word.space as usize)); }
            }
            stdout.push(b'\n');
            from = to;
        }
        i = end;
    }
    0
}

/// `pr [-t] [-h TEXT] [-l LINES] [-n] [-d] [-o MARGIN]`: pages of one column.
fn pr(args: &[String], cwd: &str, env: &BTreeMap<String, String>, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("pr", args, "tnd", "hlo", stderr) else { return 1 };
    let number = |flag, usual: usize| given.value(flag).map_or(Some(usual), |v| v.parse().ok());
    let (Some(length), Some(margin)) = (number('l', 66), number('o', 0)) else {
        let _ = writeln!(stderr, "pr: invalid number");
        return 1;
    };
    let margin = " ".repeat(margin.min(1000));
    // Too short for a header and a trailer
    let plain = given.has('t') || length <= 10;
    let body = if plain { length.max(1) } else { length - 10 };
    let zone = Zone::of(env);
    let names = if given.names.is_empty() { vec!["-".to_string()] } else { given.names.clone() };
    let mut rc = 0;
    for name in &names {
        let data = match read_inputs(std::slice::from_ref(name), cwd, stdin, stderr, "pr") {
            Ok(data) => data,
            Err(code) => {
                rc = code;
                continue;
            }
        };
        let changed = Some(name).filter(|n| *n != "-").and_then(|n| fs::metadata(resolve_path(cwd, n)).ok()?.modified().ok()).unwrap_or_else(SystemTime::now);
        let date = date_text("%Y-%m-%d %H:%M", changed.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64), 0, &zone);
        let title = given.value('h').unwrap_or(if name == "-" { "" } else { name });
        let all: Vec<&[u8]> = lines(&data).collect();
        let step = if given.has('d') { 2 } else { 1 };
        for (page, rows) in all.chunks((body / step).max(1)).enumerate() {
            if !plain {
                let number = format!("Page {}", page + 1);
                let room = 72usize.saturating_sub(date.len() + number.len() + title.chars().count());
                let _ = write!(stdout, "\n\n{margin}{date}{:left$}{title}{:right$}{number}\n\n\n", "", "", left = (room / 2).max(1), right = (room - room / 2).max(1));
            }
            for (n, row) in rows.iter().enumerate() {
                stdout.extend(margin.bytes());
                if given.has('n') { let _ = write!(stdout, "{:5}\t", page * (body / step).max(1) + n + 1); }
                stdout.extend_from_slice(row.strip_suffix(b"\n").unwrap_or(row));
                stdout.extend(std::iter::repeat_n(b'\n', step));
            }
            // The rest of the page, and five lines of trailer
            if !plain { stdout.extend(std::iter::repeat_n(b'\n', body - (rows.len() * step).min(body) + 5)); }
        }
    }
    rc
}

/// `expand [-i] [-t N]` and `unexpand [-a] [-t N] [--first-only]`.
fn tabs(cmd: &str, args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let first_only = args.iter().any(|a| a == "--first-only");
    let kept: Vec<String> = args.iter().filter(|a| *a != "--first-only").cloned().collect();
    let Some(given) = Given::read(cmd, &kept, if cmd == "expand" { "i" } else { "a" }, "t", stderr) else { return 1 };
    let stop = match given.value('t').map(|v| v.parse::<usize>().ok().filter(|n| *n > 0).ok_or(v)) {
        None => 8,
        Some(Ok(n)) => n,
        Some(Err(v)) => {
            let _ = writeln!(stderr, "{cmd}: {}", unsupported(format!("unsupported tab size '{v}'")));
            return 1;
        }
    };
    let data = match read_inputs(&given.names, cwd, stdin, stderr, cmd) {
        Ok(data) => data,
        Err(rc) => return rc,
    };
    // Whether only the blanks that begin a line are changed
    let initial = if cmd == "expand" { given.has('i') } else { first_only || !(given.has('a') || given.value('t').is_some()) };
    for line in lines(&data) {
        let (mut column, mut at, mut leading) = (0, 0, true);
        while at < line.len() {
            let byte = line[at];
            let blank = matches!(byte, b' ' | b'\t');
            if !blank || initial && !leading {
                leading &= blank;
                column = match byte { b'\t' => column / stop * stop + stop, 8 => column.saturating_sub(1), _ => column + usize::from(byte & 0xc0 != 0x80) };
                stdout.push(byte);
                at += 1;
                continue;
            }
            if cmd == "expand" {
                let next = if byte == b'\t' { column / stop * stop + stop } else { column + 1 };
                stdout.extend(std::iter::repeat_n(b' ', next - column));
                column = next;
                at += 1;
                continue;
            }
            // A run of blanks: tabs up to the last stop it reaches, then what is left
            let run = line[at..].iter().take_while(|b| matches!(b, b' ' | b'\t')).count();
            let end = line[at..at + run].iter().fold(column, |c, b| if *b == b'\t' { c / stop * stop + stop } else { c + 1 });
            // One space that happens to end at a stop stays a space
            if run == 1 && byte == b' ' && !(leading && end % stop == 0) {
                stdout.push(b' ');
            } else {
                let mut to = column;
                while to / stop * stop + stop <= end {
                    stdout.push(b'\t');
                    to = to / stop * stop + stop;
                }
                stdout.extend(std::iter::repeat_n(b' ', end - to));
            }
            column = end;
            at += run;
        }
    }
    0
}

/// `fold [-w N] [-b] [-s]`
fn fold(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("fold", args, "bs", "w", stderr) else { return 1 };
    let Some(width) = given.value('w').map_or(Some(80), |v| v.parse::<usize>().ok().filter(|n| *n > 0)) else {
        let _ = writeln!(stderr, "fold: invalid number of columns");
        return 1;
    };
    let advance = |column: usize, byte: u8| match byte {
        _ if given.has('b') => column + 1,
        8 => column.saturating_sub(1),
        b'\r' => 0,
        b'\t' => column / 8 * 8 + 8,
        _ => column + 1,
    };
    let mut each = |data: &[u8], stdout: &mut Vec<u8>| {
        let mut held: Vec<u8> = Vec::new();
        let mut column = 0;
        for &byte in data {
            if byte == b'\n' {
                stdout.append(&mut held);
                stdout.push(b'\n');
                column = 0;
                continue;
            }
            while advance(column, byte) > width && !held.is_empty() {
                // With -s the line ends after its last blank
                let cut = given.has('s').then(|| held.iter().rposition(|b| matches!(b, b' ' | b'\t'))).flatten().map_or(held.len(), |i| i + 1);
                stdout.extend(held.drain(..cut));
                stdout.push(b'\n');
                column = held.iter().fold(0, |c, &b| advance(c, b));
            }
            column = advance(column, byte);
            held.push(byte);
        }
        stdout.append(&mut held);
        None
    };
    if crate::stream::takes(stdin, &given.names) {
        crate::stream::lines(stdin, b'\n', stdout, &mut each);
        return 0;
    }
    match read_inputs(&given.names, cwd, stdin, stderr, "fold") {
        Ok(data) => { each(&data, stdout); 0 }
        Err(rc) => rc,
    }
}

/// `strings [-a] [-f] [-n N] [-t o|d|x]`: the runs of printable characters.
fn strings(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let args: Vec<String> = args.iter().map(|a| match a.strip_prefix('-') {
        Some(n) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => format!("-n{n}"),
        _ => a.clone(),
    }).collect();
    let Some(given) = Given::read("strings", &args, "afo", "nt", stderr) else { return 1 };
    let Some(least) = given.value('n').map_or(Some(4), |v| v.parse::<usize>().ok().filter(|n| *n > 0)) else {
        let _ = writeln!(stderr, "strings: invalid minimum string length");
        return 1;
    };
    let radix = given.value('t').or(given.has('o').then_some("o"));
    if radix.is_some_and(|r| !matches!(r, "o" | "d" | "x")) {
        let _ = writeln!(stderr, "strings: invalid radix");
        return 1;
    }
    let names = if given.names.is_empty() { vec!["-".to_string()] } else { given.names.clone() };
    let mut rc = 0;
    for name in &names {
        let data = match read_inputs(std::slice::from_ref(name), cwd, stdin, stderr, "strings") {
            Ok(data) => data,
            Err(code) => {
                rc = code;
                continue;
            }
        };
        let mut at = 0;
        for run in data.split(|b| !matches!(b, 0x20..=0x7e | b'\t')) {
            if run.len() >= least {
                if given.has('f') { let _ = write!(stdout, "{}: ", if name == "-" { "{standard input}" } else { name }); }
                let _ = match radix {
                    Some("o") => write!(stdout, "{at:7o} "),
                    Some("d") => write!(stdout, "{at:7} "),
                    Some(_) => write!(stdout, "{at:7x} "),
                    None => Ok(()),
                };
                stdout.extend_from_slice(run);
                stdout.push(b'\n');
            }
            at += run.len() + 1;
        }
    }
    rc
}

/// `od [-A d|o|x|n] [-t a|c|x1|o2|d4|u1...] [-j N] [-N N] [-w N] [-v]`: one type at a time.
fn od(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("od", args, "bcdxov", "AtjNw", stderr) else { return 1 };
    let types: Vec<&str> = given.all().filter_map(|(flag, value)| match flag {
        't' => Some(value),
        'b' => Some("o1"),
        'c' => Some("c"),
        'd' => Some("u2"),
        'x' => Some("x2"),
        'o' => Some("o2"),
        _ => None,
    }).collect();
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "od: {message}");
        1
    };
    if types.len() > 1 { return fail(unsupported("unsupported: more than one output type".to_string())); }
    let kind = types.first().copied().unwrap_or("o2");
    let (format, size) = kind.split_at(1.min(kind.len()));
    let size: usize = match (format, size) {
        ("a" | "c", "") => 1,
        ("x" | "o" | "d" | "u", "1" | "2" | "4") => size.parse().unwrap_or(1),
        _ => return fail(unsupported(format!("unsupported type string '{kind}'"))),
    };
    // The widest value of the type, and the blank before it
    let field = match (format, size) {
        ("x", n) => 2 * n + 1,
        ("o", 1) => 4,
        ("o", 2) => 7,
        ("o", _) => 12,
        ("u", 1) => 4,
        ("u", 2) => 6,
        ("u", _) => 11,
        ("d", 1) => 5,
        ("d", 2) => 7,
        ("d", _) => 12,
        _ => 4,
    };
    let radix = given.value('A').unwrap_or("o");
    if !matches!(radix, "d" | "o" | "x" | "n") { return fail(format!("invalid output address radix '{radix}'")); }
    let number = |flag| given.value(flag).map(|v: &str| v.strip_prefix("0x").map_or_else(|| parse_size(v), |hex| u64::from_str_radix(hex, 16).ok()));
    let (skip, limit, width) = (number('j'), number('N'), number('w'));
    if [skip, limit, width].contains(&Some(None)) { return fail("invalid number".into()); }
    let width = width.flatten().map_or(16, |n| n as usize);
    if width == 0 || width % size != 0 || width > 4096 { return fail(format!("invalid line width {width}")); }
    let skip = skip.flatten().unwrap_or(0);
    let names = if given.names.is_empty() { vec!["-".to_string()] } else { given.names.clone() };
    let mut readers: VecDeque<Box<dyn Read + '_>> = VecDeque::new();
    let mut rc = 0;
    for name in &names {
        if name == "-" {
            readers.push_back(Box::new(stdin.reader()));
            continue;
        }
        match source(cwd, name) {
            Ok(reader) => readers.push_back(reader),
            Err(e) => {
                let _ = writeln!(stderr, "od: {name}: {}", reason(&e));
                rc = 1;
            }
        }
    }
    let mut all: Box<dyn Read + '_> = Box::new(std::io::empty());
    for reader in readers { all = Box::new(all.chain(reader)); }
    let skipped = std::io::copy(&mut (&mut all).take(skip), &mut std::io::sink()).unwrap_or(0);
    if skipped < skip {
        let _ = writeln!(stderr, "od: cannot skip past end of combined input");
        return 1;
    }
    let mut data = Vec::new();
    // `/dev/zero` has no end
    let most = limit.flatten().unwrap_or(16 << 20);
    if let Err(e) = all.take(most).read_to_end(&mut data) {
        let _ = writeln!(stderr, "od: {}", reason(&e));
        return 1;
    }
    let address = |at: u64, stdout: &mut Vec<u8>| {
        let _ = match radix {
            "d" => write!(stdout, "{at:07}"),
            "o" => write!(stdout, "{at:07o}"),
            "x" => write!(stdout, "{at:06x}"),
            _ => Ok(()),
        };
    };
    const NAMES: [&str; 33] = ["nul", "soh", "stx", "etx", "eot", "enq", "ack", "bel", "bs", "ht", "nl", "vt", "ff", "cr", "so", "si",
        "dle", "dc1", "dc2", "dc3", "dc4", "nak", "syn", "etb", "can", "em", "sub", "esc", "fs", "gs", "rs", "us", "sp"];
    let (mut previous, mut starred): (&[u8], bool) = (&[], false);
    for (i, row) in data.chunks(width).enumerate() {
        if !given.has('v') && row == previous && row.len() == width {
            if !std::mem::replace(&mut starred, true) { stdout.extend_from_slice(b"*\n"); }
            continue;
        }
        (previous, starred) = (row, false);
        address(skip + (i * width) as u64, stdout);
        for word in row.chunks(size) {
            let mut bytes = [0; 4];
            bytes[..word.len()].copy_from_slice(word);
            let value = u32::from_le_bytes(bytes);
            let signed = ((value << (32 - 8 * size as u32)) as i32) >> (32 - 8 * size as u32);
            let text = match format {
                "x" => format!("{value:0w$x}", w = 2 * size),
                "o" => format!("{value:0w$o}", w = field - 1),
                "u" => value.to_string(),
                "d" => signed.to_string(),
                "a" => match value & 0x7f {
                    n @ 0..=32 => NAMES[n as usize].into(),
                    127 => "del".into(),
                    n => char::from(n as u8).to_string(),
                },
                _ => match value as u8 {
                    0 => "\\0".into(),
                    7 => "\\a".into(),
                    8 => "\\b".into(),
                    b'\t' => "\\t".into(),
                    b'\n' => "\\n".into(),
                    11 => "\\v".into(),
                    12 => "\\f".into(),
                    b'\r' => "\\r".into(),
                    b @ 0x20..=0x7e => char::from(b).to_string(),
                    b => format!("{b:03o}"),
                },
            };
            let _ = write!(stdout, "{text:>field$}");
        }
        stdout.push(b'\n');
    }
    if radix != "n" {
        address(skip + data.len() as u64, stdout);
        stdout.push(b'\n');
    }
    rc
}

/// GNU's numbers from a source of bytes (gnulib randint.c): what is left of a draw is kept for the
/// next, so `--random-source` gives its order.
struct Choices<'a> {
    bytes: Box<dyn Read + 'a>,
    number: u64,
    most: u64,
}

impl Choices<'_> {
    /// A number below `n`, which is not 0.
    fn below(&mut self, n: u64) -> std::io::Result<u64> {
        let top = n - 1;
        loop {
            if self.most < top {
                while self.most < top {
                    let mut byte = [0];
                    self.bytes.read_exact(&mut byte)?;
                    self.number = (self.number << 8).wrapping_add(byte[0].into());
                    self.most = (self.most << 8).wrapping_add(255);
                }
            }
            if self.most == top {
                self.most = 0;
                return Ok(std::mem::take(&mut self.number));
            }
            let excess = self.most - top;
            let unusable = excess % n;
            let chosen = self.number % n;
            if self.number <= self.most - unusable {
                self.number /= n;
                self.most = excess / n;
                return Ok(chosen);
            }
            self.number = chosen;
            self.most = unusable - 1;
        }
    }
}

/// `shuf [-ez] [-i LO-HI] [-n N] [-o FILE] [-r] [--random-source=FILE]`
fn shuf(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut random = "/dev/urandom";
    let mut kept = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if arg == "--random-source" {
            random = rest.next().map_or("", String::as_str);
        } else if let Some(file) = arg.strip_prefix("--random-source=") {
            random = file;
        } else {
            kept.push(arg.clone());
        }
    }
    let Some(given) = Given::read("shuf", &kept, "erz", "ino", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "shuf: {message}");
        1
    };
    let end = if given.has('z') { 0 } else { b'\n' };
    let count = match given.value('n').map(|v| v.parse::<usize>().map_err(|_| v)) {
        None => None,
        Some(Ok(n)) => Some(n),
        Some(Err(v)) => return fail(format!("invalid line count: '{v}'")),
    };
    let data;
    let items: Vec<Vec<u8>> = if let Some(range) = given.value('i') {
        let parsed = range.split_once('-').and_then(|(lo, hi)| Some((lo.parse::<u64>().ok()?, hi.parse::<u64>().ok()?)));
        let Some((lo, hi)) = parsed.filter(|(lo, hi)| *lo <= hi.saturating_add(1)) else { return fail(format!("invalid input range: '{range}'")) };
        if !given.names.is_empty() { return fail(format!("extra operand '{}'", given.names[0])); }
        if hi.saturating_add(1) - lo > 1 << 22 { return fail(unsupported("input range too large".to_string())); }
        (lo..hi.saturating_add(1)).map(|n| n.to_string().into_bytes()).collect()
    } else if given.has('e') {
        given.names.iter().map(|n| n.clone().into_bytes()).collect()
    } else {
        if let Some(extra) = given.names.get(1) { return fail(format!("extra operand '{extra}'")); }
        data = match read_inputs(&given.names, cwd, stdin, stderr, "shuf") {
            Ok(data) => data,
            Err(rc) => return rc,
        };
        data.split_inclusive(|b| *b == end).map(|line| line.strip_suffix(&[end]).unwrap_or(line).to_vec()).collect()
    };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "shuf: {message}");
        1
    };
    let bytes = match source(cwd, random) {
        Ok(bytes) => bytes,
        Err(e) => return fail(format!("{random}: {}", reason(&e))),
    };
    let mut choices = Choices { bytes: Box::new(std::io::BufReader::with_capacity(1, bytes)), number: 0, most: 0 };
    let ran_out = || format!("'{random}': end of file");
    let mut out = Vec::new();
    let mut put = |item: &[u8]| {
        out.extend_from_slice(item);
        out.push(end);
    };
    if given.has('r') {
        let Some(count) = count else { return fail(unsupported("-r without -n has no end".to_string())) };
        if items.is_empty() && count > 0 { return fail("no lines to repeat".into()); }
        let total: usize = items.iter().map(Vec::len).max().unwrap_or(0).saturating_add(1).saturating_mul(count);
        if total > 16 << 20 { return fail(unsupported("too much output".to_string())); }
        for _ in 0..count {
            let Ok(at) = choices.below(items.len() as u64) else { return fail(ran_out()) };
            put(&items[at as usize]);
        }
    } else {
        let mut order: Vec<usize> = (0..items.len()).collect();
        for i in 0..count.map_or(items.len(), |n| n.min(items.len())) {
            let Ok(j) = choices.below((items.len() - i) as u64) else { return fail(ran_out()) };
            order.swap(i, i + j as usize);
            put(&items[order[i]]);
        }
    }
    match given.value('o') {
        Some(file) => if let Err(e) = fs::write(resolve_path(cwd, file), out) { return fail(format!("{file}: {}", reason(&e))) },
        None => stdout.append(&mut out),
    }
    0
}

/// `cal [-m] [-y] [[month] year]`, as util-linux draws it, for the Gregorian years from 1753.
fn cal(args: &[String], env: &BTreeMap<String, String>, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("cal", args, "my", "", stderr) else { return 1 };
    let mut fail = |message: String| {
        let _ = writeln!(stderr, "cal: {message}");
        1
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let (year, month, _) = civil((now + Zone::of(env).at(now).offset).div_euclid(86_400));
    let numbers: Option<Vec<i64>> = given.names.iter().map(|n| n.parse().ok()).collect();
    let (year, month) = match numbers.as_deref() {
        Some([]) => (year, (!given.has('y')).then_some(month)),
        Some([year]) => (*year, None),
        Some([month, year]) if (1..=12).contains(month) && !given.has('y') => (*year, Some(*month)),
        _ => return fail(unsupported(format!("unsupported date '{}'", given.names.join(" ")))),
    };
    if !(1753..=9999).contains(&year) { return fail(unsupported(format!("year {year} is not from 1753 to 9999"))); }
    let start = i64::from(given.has('m'));
    let week = if start == 1 { "Mo Tu We Th Fr Sa Su" } else { "Su Mo Tu We Th Fr Sa" };
    // What does not halve goes before, as util-linux has it
    let centred = |text: &str, width: usize| format!("{:<width$}", format!("{}{text}", " ".repeat((width - text.len() + 1) / 2)));
    // A month is its title, the days of the week and six lines of days
    let block = |month: i64, title: String| -> Vec<String> {
        let first = days_of(year, month, 1);
        let next = if month == 12 { days_of(year + 1, 1, 1) } else { days_of(year, month + 1, 1) };
        let mut cells = vec!["  ".to_string(); ((first + 4 - start).rem_euclid(7)) as usize];
        cells.extend((1..=next - first).map(|d| format!("{d:2}")));
        cells.resize(42, "  ".to_string());
        let mut lines = vec![centred(&title, 20), week.to_string()];
        lines.extend(cells.chunks(7).map(|c| c.join(" ")));
        lines
    };
    const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    if let Some(month) = month {
        for line in block(month, format!("{} {year}", MONTHS[month as usize - 1])) { let _ = writeln!(stdout, "{line}"); }
        return 0;
    }
    let _ = writeln!(stdout, "{}\n", centred(&year.to_string(), 66));
    for row in 0..4 {
        let three: Vec<Vec<String>> = (row * 3 + 1..=row * 3 + 3).map(|m| block(m, MONTHS[m as usize - 1].to_string())).collect();
        for i in 0..8 { let _ = writeln!(stdout, "{}", [&three[0][i], &three[1][i], &three[2][i]].map(String::as_str).join("   ")); }
    }
    0
}

/// `column -t [-s separators] [-o between] [file...]`: the fields of the lines as a table.
fn column(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(given) = Given::read("column", args, "t", "so", stderr) else { return 1 };
    if !given.has('t') {
        let _ = writeln!(stderr, "column: {}", unsupported("not supported without -t: there is no terminal whose width to fill"));
        return 1;
    }
    let names = if given.names.is_empty() { vec!["-".to_string()] } else { given.names.clone() };
    let data = match read_inputs(&names, cwd, stdin, stderr, "column") {
        Ok(data) => data,
        Err(code) => return code,
    };
    let text = String::from_utf8_lossy(&data);
    let separators = given.value('s');
    let between = given.value('o').unwrap_or("  ");
    let rows: Vec<Vec<&str>> = text.lines().filter(|line| !line.trim().is_empty()).map(|line| match separators {
        // Each of the named characters ends a field; blanks run together
        Some(set) => line.split(|c| set.contains(c)).collect(),
        None => line.split_whitespace().collect(),
    }).collect();
    let mut widths: Vec<usize> = Vec::new();
    for row in &rows {
        widths.resize(widths.len().max(row.len()), 0);
        for (width, cell) in widths.iter_mut().zip(row) { *width = (*width).max(cell.chars().count()); }
    }
    for row in &rows {
        for (at, &width) in widths.iter().enumerate() {
            let cell = row.get(at).copied().unwrap_or("");
            let _ = if at + 1 == widths.len() { write!(stdout, "{cell}") } else { write!(stdout, "{cell:<width$}{between}") };
        }
        stdout.push(b'\n');
    }
    0
}
