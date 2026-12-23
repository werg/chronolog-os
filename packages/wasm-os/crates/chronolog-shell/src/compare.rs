//! Byte-wise and sorted-line comparisons for checking generated outputs.
use crate::input::Input;
use crate::coreutils::resolve_path;
use std::borrow::Cow;
use std::cmp::Ordering;
use std::fs;
use std::io::Write;

pub fn run(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &Input,
    out: &mut Vec<u8>,
    err: &mut Vec<u8>,
) -> i32 {
    match compare(cmd, args, cwd, stdin, out, err) {
        Ok(status) => status,
        Err(msg) => {
            let _ = writeln!(err, "{cmd}: {msg}");
            2
        }
    }
}

fn compare(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &Input,
    out: &mut Vec<u8>,
    err: &mut Vec<u8>,
) -> Result<i32, String> {
    let mut quiet = false;
    let mut hide = [false; 3];
    let mut files = Vec::new();
    let mut positional = false;
    for arg in args {
        match arg.as_str() {
            "--" if !positional => positional = true,
            "-s" | "--silent" | "--quiet" if !positional && cmd == "cmp" => quiet = true,
            s if !positional && s.len() > 1 && s.starts_with('-') => {
                for byte in s[1..].bytes() {
                    if cmd != "comm" || !(b'1'..=b'3').contains(&byte) {
                        return Err(crate::support::unsupported(format!("unsupported option {s}")));
                    }
                    hide[(byte - b'1') as usize] = true;
                }
            }
            s => files.push(s),
        }
    }
    if cmd == "cmp" && files.len() == 1 {
        files.push("-");
    }
    if files.len() != 2 || files == ["-", "-"] {
        return Err("expected two inputs".into());
    }
    let load = |file: &str| {
        if file == "-" {
            Ok(Cow::Borrowed(&**stdin))
        } else {
            fs::read(resolve_path(cwd, file))
                .map(Cow::Owned)
                .map_err(|e| format!("{file}: {}", crate::coreutils::reason(&e)))
        }
    };
    let left = load(files[0])?;
    let right = load(files[1])?;
    if cmd == "cmp" {
        if quiet {
            return Ok(i32::from(left != right));
        }
        if let Some(pos) = left.iter().zip(right.iter()).position(|(a, b)| a != b) {
            let line = 1 + left[..pos].iter().filter(|&&b| b == b'\n').count();
            let _ = writeln!(
                out,
                "{} {} differ: byte {}, line {line}",
                files[0],
                files[1],
                pos + 1
            );
            return Ok(1);
        }
        if left.len() != right.len() {
            let (name, data) = if left.len() > right.len() { (files[1], &right) } else { (files[0], &left) };
            let lines = data.iter().filter(|&&b| b == b'\n').count();
            let _ = match data.last() {
                None => writeln!(err, "cmp: EOF on '{name}' which is empty"),
                Some(b'\n') => writeln!(err, "cmp: EOF on '{name}' after byte {}, line {lines}", data.len()),
                Some(_) => writeln!(err, "cmp: EOF on '{name}' after byte {}, in line {}", data.len(), lines + 1),
            };
            return Ok(1);
        }
        return Ok(0);
    }

    // Bytewise C locale ordering. Keep only a lookahead per input and
    // advance both on a match so duplicate records preserve multiplicity.
    fn lines(data: &[u8]) -> impl Iterator<Item = &[u8]> {
        data.split_inclusive(|&b| b == b'\n')
            .map(|s| s.strip_suffix(b"\n").unwrap_or(s))
    }
    for (data, name) in [(&left, files[0]), (&right, files[1])] {
        if !lines(data).is_sorted() {
            return Err(format!("{name}: not sorted"));
        }
    }
    let mut a = lines(&left).peekable();
    let mut b = lines(&right).peekable();
    loop {
        let order = match (a.peek(), b.peek()) {
            (Some(a), Some(b)) => a.cmp(b),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => break,
        };
        let (col, line) = match order {
            Ordering::Less => (0, a.next().unwrap()),
            Ordering::Greater => (1, b.next().unwrap()),
            Ordering::Equal => {
                b.next();
                (2, a.next().unwrap())
            }
        };
        if !hide[col] {
            for hidden in &hide[..col] {
                if !hidden {
                    out.push(b'\t');
                }
            }
            out.extend_from_slice(line);
            out.push(b'\n');
        }
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use crate::input::Input;

    #[test]
    fn missing_newline_and_duplicates() {
        let mut out = Vec::new();
        let dir = std::env::temp_dir().join(format!("chronolog-comm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("left"), b"a\na\nb\nx").unwrap();
        let args = ["-12".into(), "left".into(), "-".into()];
        assert_eq!(
            super::run(
                "comm",
                &args,
                dir.to_str().unwrap(),
                &Input::Given(b"a\nc\nx\n"),
                &mut out,
                &mut Vec::new()
            ),
            0
        );
        assert_eq!(out, b"a\nx\n");
        std::fs::remove_file(dir.join("left")).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
