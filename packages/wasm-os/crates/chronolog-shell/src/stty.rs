//! `stty` and `tty` on the terminal, with GNU's words and its way of writing a mode.
use crate::coreutils::resolve_path;
use crate::input::Input;
use chronolog_proc_sdk as sdk;
use chronolog_proc_sdk::TtyMode;
use std::io::Write;
use std::os::fd::AsRawFd;

#[derive(Clone, Copy, PartialEq)]
enum Part { Control, Input, Output, Local }
use Part::*;

/// A flag, or one value of a field of bits.
struct Flag {
    name: &'static str,
    part: Part,
    bits: u32,
    /// The field it is a value of; 0 for a flag of its own.
    field: u32,
    /// Set, or clear, in the sane mode.
    sane: Option<bool>,
    /// `-name` clears it.
    off: bool,
}

const fn flag(name: &'static str, part: Part, bits: u32, sane: Option<bool>) -> Flag { Flag { name, part, bits, field: 0, sane, off: true } }
const fn value(name: &'static str, part: Part, bits: u32, field: u32, sane: Option<bool>) -> Flag { Flag { name, part, bits, field, sane, off: false } }
const ON: Option<bool> = Some(true);
const OFF: Option<bool> = Some(false);

/// In the order that GNU lists them.
const FLAGS: &[Flag] = &[
    flag("parenb", Control, 0o400, None), flag("parodd", Control, 0o1000, None), flag("cmspar", Control, 0o10000000000, None),
    value("cs5", Control, 0, 0o60, None), value("cs6", Control, 0o20, 0o60, None), value("cs7", Control, 0o40, 0o60, None), value("cs8", Control, 0o60, 0o60, None),
    flag("hupcl", Control, 0o2000, None), flag("cstopb", Control, 0o100, None), flag("cread", Control, 0o200, ON), flag("clocal", Control, 0o4000, None), flag("crtscts", Control, 0o20000000000, None),
    flag("ignbrk", Input, 0o1, OFF), flag("brkint", Input, 0o2, ON), flag("ignpar", Input, 0o4, None), flag("parmrk", Input, 0o10, None), flag("inpck", Input, 0o20, None),
    flag("istrip", Input, 0o40, None), flag("inlcr", Input, 0o100, OFF), flag("igncr", Input, 0o200, OFF), flag("icrnl", Input, 0o400, ON), flag("ixon", Input, 0o2000, None),
    flag("ixoff", Input, 0o10000, OFF), flag("iuclc", Input, 0o1000, OFF), flag("ixany", Input, 0o4000, OFF), flag("imaxbel", Input, 0o20000, ON), flag("iutf8", Input, 0o40000, OFF),
    flag("opost", Output, 0o1, ON), flag("olcuc", Output, 0o2, OFF), flag("ocrnl", Output, 0o10, OFF), flag("onlcr", Output, 0o4, ON), flag("onocr", Output, 0o20, OFF),
    flag("onlret", Output, 0o40, OFF), flag("ofill", Output, 0o100, None), flag("ofdel", Output, 0o200, None),
    value("nl1", Output, 0o400, 0o400, None), value("nl0", Output, 0, 0o400, ON),
    value("cr3", Output, 0o3000, 0o3000, None), value("cr2", Output, 0o2000, 0o3000, None), value("cr1", Output, 0o1000, 0o3000, None), value("cr0", Output, 0, 0o3000, ON),
    value("tab3", Output, 0o14000, 0o14000, None), value("tab2", Output, 0o10000, 0o14000, None), value("tab1", Output, 0o4000, 0o14000, None), value("tab0", Output, 0, 0o14000, ON),
    value("bs1", Output, 0o20000, 0o20000, None), value("bs0", Output, 0, 0o20000, ON), value("vt1", Output, 0o40000, 0o40000, None), value("vt0", Output, 0, 0o40000, ON),
    value("ff1", Output, 0o100000, 0o100000, None), value("ff0", Output, 0, 0o100000, ON),
    flag("isig", Local, 0o1, ON), flag("icanon", Local, 0o2, ON), flag("iexten", Local, 0o100000, ON), flag("echo", Local, 0o10, ON), flag("echoe", Local, 0o20, ON),
    flag("echok", Local, 0o40, ON), flag("echonl", Local, 0o100, OFF), flag("noflsh", Local, 0o200, OFF), flag("xcase", Local, 0o4, OFF), flag("tostop", Local, 0o400, OFF),
    flag("echoprt", Local, 0o2000, OFF), flag("echoctl", Local, 0o1000, ON), flag("echoke", Local, 0o4000, ON), flag("flusho", Local, 0o10000, OFF), flag("extproc", Local, 0o200000, None),
];

/// The control characters: name, place in `cc`, and what it is when sane.
const CHARS: &[(&str, usize, u8)] = &[
    ("intr", 0, 3), ("quit", 1, 28), ("erase", 2, 127), ("kill", 3, 21), ("eof", 4, 4), ("eol", 11, 0), ("eol2", 16, 0), ("swtch", 7, 0),
    ("start", 8, 17), ("stop", 9, 19), ("susp", 10, 26), ("rprnt", 12, 18), ("werase", 14, 23), ("lnext", 15, 22), ("discard", 13, 15),
];

const SPEEDS: &[(u32, u32)] = &[(0, 0), (1, 50), (2, 75), (3, 110), (4, 134), (5, 150), (6, 200), (7, 300), (0o10, 600), (0o11, 1200), (0o12, 1800),
    (0o13, 2400), (0o14, 4800), (0o15, 9600), (0o16, 19200), (0o17, 38400), (0o10001, 57600), (0o10002, 115200), (0o10003, 230400)];

fn word(mode: &mut TtyMode, part: Part) -> &mut u32 {
    match part { Control => &mut mode.cflag, Input => &mut mode.iflag, Output => &mut mode.oflag, Local => &mut mode.lflag }
}

fn speed(mode: &TtyMode) -> u32 {
    SPEEDS.iter().find(|(code, _)| *code == mode.cflag & 0o10017).map_or(0, |s| s.1)
}

fn shown(c: u8) -> String {
    match c {
        0 => "<undef>".into(),
        1..32 => format!("^{}", (c + 64) as char),
        127 => "^?".into(),
        32..127 => (c as char).to_string(),
        128..160 => format!("M-^{}", (c - 64) as char),
        255 => "M-^?".into(),
        _ => format!("M-{}", (c - 128) as char),
    }
}

/// `erase X`: a character, `^X`, `^-` or `undef`, or its number.
fn character(text: &str) -> Option<u8> {
    match text.as_bytes() {
        [c] => Some(*c),
        b"^-" | b"undef" => Some(0),
        b"^?" => Some(127),
        [b'^', c] => Some(c & 0x1f),
        _ => text.strip_prefix("0x").map_or_else(|| text.parse().ok(), |hex| u8::from_str_radix(hex, 16).ok()),
    }
}

/// Words in lines no longer than `width`.
struct Lines<'a> {
    out: &'a mut Vec<u8>,
    at: usize,
    width: usize,
}

impl Lines<'_> {
    fn put(&mut self, text: &str) {
        if self.at > 0 {
            if self.width.saturating_sub(self.at) <= text.len() { self.end(); } else {
                self.out.push(b' ');
                self.at += 1;
            }
        }
        self.out.extend_from_slice(text.as_bytes());
        self.at += text.len();
    }

    fn end(&mut self) {
        if self.at > 0 { self.out.push(b'\n'); }
        self.at = 0;
    }
}

/// What differs from the sane mode, or with `all` everything.
fn display(mode: &TtyMode, all: bool, width: usize, out: &mut Vec<u8>) {
    let mut lines = Lines { out, at: 0, width };
    lines.put(&format!("speed {} baud;", speed(mode)));
    if all { lines.put(&format!("rows {}; columns {};", mode.rows, mode.cols)); }
    lines.put("line = 0;");
    lines.end();
    for &(name, at, sane) in CHARS {
        if all || mode.cc[at] != sane { lines.put(&format!("{name} = {};", shown(mode.cc[at]))); }
    }
    if all || mode.lflag & sdk::ICANON == 0 {
        lines.put(&format!("min = {}; time = {};", mode.cc[sdk::VMIN], mode.cc[sdk::VTIME]));
    }
    lines.end();
    let mut part = Control;
    let mut now = *mode;
    for flag in FLAGS {
        if flag.part != part {
            lines.end();
            part = flag.part;
        }
        let have = *word(&mut now, flag.part);
        let set = have & if flag.field != 0 { flag.field } else { flag.bits } == flag.bits;
        if set && (all || flag.sane == OFF) {
            lines.put(flag.name);
        } else if !set && flag.off && (all || flag.sane == ON) {
            lines.put(&format!("-{}", flag.name));
        }
    }
    lines.end();
}

/// The mode as `-g` writes it and takes it.
fn saved(mode: &TtyMode) -> String {
    let flags = [mode.iflag, mode.oflag, mode.cflag, mode.lflag].into_iter();
    flags.chain(mode.cc.iter().map(|&c| u32::from(c))).map(|v| format!("{v:x}")).collect::<Vec<_>>().join(":")
}

fn restored(text: &str, mode: &mut TtyMode) -> bool {
    let Some(values) = text.split(':').map(|v| u32::from_str_radix(v, 16).ok()).collect::<Option<Vec<_>>>() else { return false };
    if values.len() != 36 || values[4..].iter().any(|&c| c > 255) { return false; }
    (mode.iflag, mode.oflag, mode.cflag, mode.lflag) = (values[0], values[1], values[2], values[3]);
    for (to, &from) in mode.cc.iter_mut().zip(&values[4..]) { *to = from as u8; }
    true
}

/// A mode with the settings `words` in order; the size asked for; and what of them is printed.
fn settings(words: &[&str], mode: &mut TtyMode, size: &mut [Option<u16>; 2], out: &mut Vec<u8>) -> Result<bool, String> {
    let mut words = words.iter().copied();
    let mut changed = false;
    while let Some(word_) = words.next() {
        let mut argument = || words.next().ok_or_else(|| format!("missing argument to '{word_}'"));
        let invalid = || format!("invalid argument '{word_}'");
        if word_ == "size" {
            let _ = writeln!(out, "{} {}", size[1].unwrap_or(mode.rows), size[0].unwrap_or(mode.cols));
            continue;
        }
        if word_ == "speed" {
            let _ = writeln!(out, "{}", speed(mode));
            continue;
        }
        if matches!(word_, "rows" | "cols" | "columns") {
            let value = argument()?;
            let number = value.parse().map_err(|_| format!("invalid integer argument: '{value}'"))?;
            size[usize::from(word_ == "rows")] = Some(number);
            continue;
        }
        changed = true;
        let (name, off) = word_.strip_prefix('-').map_or((word_, false), |name| (name, true));
        if let Some(flag) = FLAGS.iter().find(|f| f.name == name) {
            if off && !flag.off { return Err(invalid()); }
            let field = if flag.field != 0 { flag.field } else { flag.bits };
            let have = word(mode, flag.part);
            *have = *have & !field | if off { 0 } else { flag.bits };
        } else if let Some(&(_, at, _)) = CHARS.iter().find(|c| c.0 == word_) {
            let value = argument()?;
            mode.cc[at] = character(value).ok_or_else(|| format!("invalid integer argument: '{value}'"))?;
        } else if matches!(word_, "min" | "time") {
            let value = argument()?;
            mode.cc[if word_ == "min" { sdk::VMIN } else { sdk::VTIME }] = value.parse().map_err(|_| format!("invalid integer argument: '{value}'"))?;
        } else if word_ == "sane" {
            for flag in FLAGS {
                let Some(on) = flag.sane else { continue };
                let field = if flag.field != 0 { flag.field } else { flag.bits };
                let have = word(mode, flag.part);
                *have = *have & !field | if on { flag.bits } else { 0 };
            }
            for &(_, at, sane) in CHARS { mode.cc[at] = sane; }
            (mode.cc[sdk::VMIN], mode.cc[sdk::VTIME]) = (1, 0);
        } else if word_ == "raw" || word_ == "-cooked" {
            // ignbrk brkint ignpar parmrk inpck istrip inlcr igncr icrnl ixon ixoff iuclc ixany imaxbel
            mode.iflag &= !0o37777;
            mode.oflag &= !0o1;
            mode.lflag &= !0o7;
            (mode.cc[sdk::VMIN], mode.cc[sdk::VTIME]) = (1, 0);
        } else if word_ == "cooked" || word_ == "-raw" {
            mode.iflag |= 0o2 | 0o4 | 0o40 | 0o400 | 0o2000;
            mode.oflag |= 0o1;
            mode.lflag |= 0o3;
            (mode.cc[4], mode.cc[11]) = (4, 0);
        } else if word_ == "cbreak" || word_ == "-cbreak" {
            mode.lflag = mode.lflag & !sdk::ICANON | if off { sdk::ICANON } else { 0 };
        } else if word_ == "ek" {
            (mode.cc[2], mode.cc[3]) = (127, 21);
        } else if word_ == "nl" || word_ == "-nl" {
            if off {
                mode.iflag = mode.iflag & !(0o100 | 0o200) | 0o400;
                mode.oflag = mode.oflag & !(0o10 | 0o40) | 0o4;
            } else {
                mode.iflag &= !0o400;
                mode.oflag &= !0o4;
            }
        } else if let Some(&(code, _)) = SPEEDS.iter().find(|s| word_.parse() == Ok(s.1)) {
            mode.cflag = mode.cflag & !0o10017 | code;
        } else if !restored(word_, mode) {
            return Err(invalid());
        }
    }
    Ok(changed)
}

/// The descriptor of the terminal that `stdin` is.
fn terminal(stdin: &Input) -> Option<i32> {
    stdin.fd().filter(|&fd| sdk::tty_get(fd).is_some())
}

pub fn tty(args: &[String], stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let mut silent = false;
    for arg in args {
        match arg.as_str() {
            "-s" | "--silent" | "--quiet" => silent = true,
            _ => {
                let _ = writeln!(stderr, "tty: extra operand '{arg}'\nTry 'tty --help' for more information.");
                return 2;
            }
        }
    }
    let name = terminal(stdin).and_then(sdk::tty_name);
    if !silent { let _ = writeln!(stdout, "{}", name.as_deref().unwrap_or("not a tty")); }
    i32::from(name.is_none())
}

pub fn stty(args: &[String], cwd: &str, columns: Option<usize>, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (mut all, mut save, mut file, mut words) = (false, false, None, Vec::new());
    let mut fail = |message: &str, usage: bool| {
        let _ = writeln!(stderr, "stty: {message}");
        if usage { let _ = writeln!(stderr, "Try 'stty --help' for more information."); }
        1
    };
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "-a" | "--all" => all = true,
            "-g" | "--save" => save = true,
            "-F" | "--file" => file = args.next(),
            _ => match arg.strip_prefix("--file=").or_else(|| arg.strip_prefix("-F").filter(|path| !path.is_empty())) {
                Some(path) => file = Some(path),
                None => words.push(arg),
            },
        }
    }
    if all && save { return fail("the options for verbose and stty-readable output styles are mutually exclusive", false); }
    if (all || save) && !words.is_empty() { return fail("when specifying an output style, modes may not be set", false); }
    let named = file.unwrap_or("standard input");
    let found = match file {
        Some(path) => std::fs::File::open(resolve_path(cwd, path)).ok().map(|f| (f.as_raw_fd(), Some(f))),
        None => terminal(stdin).map(|fd| (fd, None)),
    };
    let Some((fd, _open)) = found else { return fail(&format!("'{named}': Inappropriate ioctl for device"), false) };
    let Some(mut mode) = sdk::tty_get(fd) else { return fail(&format!("'{named}': Inappropriate ioctl for device"), false) };
    if save {
        let _ = writeln!(stdout, "{}", saved(&mode));
    } else if words.is_empty() {
        display(&mode, all, columns.filter(|&c| c > 0).unwrap_or(80), stdout);
    } else {
        let mut size = [None, None];
        match settings(&words, &mut mode, &mut size, stdout) {
            Err(message) => return fail(&message, true),
            Ok(true) => if !sdk::tty_set(fd, &mode, false) { return fail(&format!("'{named}': unable to perform all requested operations"), false); },
            Ok(false) => {}
        }
        if size != [None, None] && !sdk::tty_set_size(fd, size[0].unwrap_or(mode.cols), size[1].unwrap_or(mode.rows)) {
            return fail(&format!("'{named}': Operation not permitted"), false);
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usual() -> TtyMode {
        let mut mode = TtyMode { rows: 24, cols: 80, cflag: 0o277, ..TtyMode::default() };
        settings(&["sane"], &mut mode, &mut [None, None], &mut Vec::new()).unwrap();
        mode
    }

    fn after(words: &[&str]) -> String {
        let (mut mode, mut out) = (usual(), Vec::new());
        settings(words, &mut mode, &mut [None, None], &mut out).unwrap();
        display(&mode, false, 80, &mut out);
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn modes_are_set_and_shown_as_gnu_writes_them() {
        assert_eq!(after(&[]), "speed 38400 baud; line = 0;\n");
        assert_eq!(after(&["-echo", "-icanon"]), "speed 38400 baud; line = 0;\nmin = 1; time = 0;\n-icanon -echo\n");
        assert_eq!(after(&["raw"]), "speed 38400 baud; line = 0;\nmin = 1; time = 0;\n-brkint -icrnl -imaxbel\n-opost\n-isig -icanon\n");
        assert_eq!(after(&["raw", "cooked"]), "speed 38400 baud; line = 0;\n-imaxbel\n");
        assert_eq!(after(&["erase", "^H", "intr", "^-"]), "speed 38400 baud; line = 0;\nintr = <undef>; erase = ^H;\n");
    }

    #[test]
    fn what_g_writes_is_taken_back_and_a_wrong_word_is_refused() {
        let mode = usual();
        let mut other = TtyMode::default();
        assert!(settings(&[&saved(&mode)], &mut other, &mut [None, None], &mut Vec::new()).unwrap());
        assert_eq!(saved(&other), saved(&mode));
        let mut size = [None, None];
        assert!(!settings(&["rows", "30", "cols", "90"], &mut other, &mut size, &mut Vec::new()).unwrap());
        assert_eq!(size, [Some(90), Some(30)]);
        for (words, message) in [(&["bogus"][..], "invalid argument 'bogus'"), (&["rows"], "missing argument to 'rows'"), (&["-cs8"], "invalid argument '-cs8'"), (&["1:2"], "invalid argument '1:2'")] {
            assert_eq!(settings(words, &mut usual(), &mut [None, None], &mut Vec::new()), Err(message.to_string()));
        }
    }
}
