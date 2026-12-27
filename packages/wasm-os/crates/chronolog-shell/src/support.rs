//! When a command that this shell has built in is left to the program of that name.
//!
//! The builtin answers wherever it supports what it is asked: that is faster than starting a
//! program. Where it does not it says so with `unsupported`, before it has changed anything, and the
//! shell drops its message and starts the installed program. Without one the message stands.
use std::borrow::Cow;
use std::cell::Cell;

thread_local! {
    static UNSUPPORTED: Cell<bool> = const { Cell::new(false) };
}

/// The builtin that runs now does not support what it was asked. Returns `message`, to be shown
/// where no program can answer instead.
pub fn unsupported<T>(message: T) -> T {
    UNSUPPORTED.set(true);
    message
}

/// Whether the builtin that ran said so.
pub fn take_unsupported() -> bool {
    UNSUPPORTED.replace(false)
}

thread_local! {
    /// The columns of the terminal that the builtin that runs now writes to, where it does.
    static TERMINAL: Cell<Option<usize>> = const { Cell::new(None) };
}

pub fn set_terminal(columns: Option<usize>) { TERMINAL.set(columns) }
pub fn terminal() -> Option<usize> { TERMINAL.get() }

thread_local! {
    /// `yes` wrote all it writes, and a pipeline has yet to see whether its reader wanted more.
    static ENDLESS: Cell<bool> = const { Cell::new(false) };
}

pub fn endless() { ENDLESS.set(true) }

pub fn take_endless() -> bool { ENDLESS.replace(false) }

/// Where the builtin only comes close to what the program prints or does, the program is first.
pub fn program_first(cmd: &str, args: &[String]) -> bool {
    let short = |letters: &[char]| args.iter().any(|a| a.starts_with('-') && !a.starts_with("--") && a.contains(letters));
    match cmd {
        "file" => true,
        "stat" => !short(&['c']) && !args.iter().any(|a| a.starts_with("--format") || a.starts_with("--printf")),
        _ => false,
    }
}

/// What a command says to `--version`: whose it is, and for some, which version it is written after,
/// since who starts them compares that.
pub fn version(cmd: &str) -> String {
    match cmd {
        "rg" => "ripgrep 14.1.1 (chronolog-shell)".into(),
        "jq" => "jq-1.7.1-chronolog".into(),
        "sh" | "bash" | "dash" | "ash" => "bash (chronolog-shell), version 5.3.0(1)-release".into(),
        _ => format!("{cmd} (chronolog-shell)"),
    }
}

/// Whether `/pkg/<name>` is this shell under a command's name, as the OS image has `/pkg/ls` for
/// programs that start `ls` themselves. To start it from here would be this program once more.
pub fn is_shell_name(name: &str) -> bool {
    std::path::Path::new("/pkg").join(name).join("bin/sh.wasm").exists() && (name != "sh" || is_this_shell())
}

/// Whether `/pkg/sh` is this shell: another one that is installed has its program under the same name. What a program
/// calls stands at its beginning, and no other shell calls the database.
fn is_this_shell() -> bool {
    thread_local! { static OWN: std::cell::OnceCell<bool> = const { std::cell::OnceCell::new() }; }
    OWN.with(|own| *own.get_or_init(|| {
        let mut head = Vec::new();
        let read = std::fs::File::open("/pkg/sh/bin/sh.wasm").and_then(|file| std::io::Read::read_to_end(&mut std::io::Read::take(file, 16 << 10), &mut head));
        read.is_ok() && head.windows(8).any(|bytes| bytes == b"sql_exec")
    }))
}

/// `args` with the long options of `cmd` as the short ones that its builtin reads; one that stands
/// for nothing here is left out. An option without an entry stays, for the builtin to refuse.
pub fn short_options<'a>(cmd: &str, args: &'a [String]) -> Cow<'a, [String]> {
    if !args.iter().any(|arg| arg.starts_with("--")) {
        return Cow::Borrowed(args);
    }
    let known: &[(&str, &str)] = match cmd {
        "cat" => &[("number", "-n"), ("number-nonblank", "-b"), ("squeeze-blank", "-s"), ("show-all", "-A"), ("show-ends", "-E"), ("show-tabs", "-T"), ("show-nonprinting", "-v")],
        "ls" => &[("quote-name", "-Q"), ("size", "-s"), ("kibibytes", "-k"), ("no-group", "-o"), ("all", "-a"), ("almost-all", "-A"), ("recursive", "-R"), ("reverse", "-r"), ("human-readable", "-h"), ("directory", "-d"),
            ("inode", "-i"), ("dereference", "-L"), ("classify", "-F"), ("width=", "-w"), ("tabsize=", "-T"), ("literal", "-N"),
            // Letters that nobody types
            ("color", "-\x01"), ("color=", "-\x02")],
        "mkfifo" | "mknod" => &[("mode=", "-m")],
        "mkdir" => &[("parents", "-p"), ("verbose", "-v"), ("mode=", "-m")],
        "rm" => &[("recursive", "-r"), ("force", "-f"), ("verbose", "-v"), ("dir", "-d")],
        "rmdir" => &[("parents", "-p"), ("verbose", "-v"), ("ignore-fail-on-non-empty", "-I")],
        "touch" => &[("no-create", "-c"), ("reference=", "-r"), ("date=", "-d")],
        "cp" => &[("recursive", "-r"), ("archive", "-a"), ("force", "-f"), ("no-clobber", "-n"), ("verbose", "-v"), ("target-directory=", "-t"),
            ("no-target-directory", "-T"), ("preserve", "-p"), ("preserve=", "-M"), ("no-dereference", "-P"), ("dereference", "-L"),
            // A copy of the blocks themselves is not to be had, and is only asked for where it is
            ("reflink=auto", ""), ("reflink=never", ""), ("update", "-u"), ("parents", "-K")],
        "mv" => &[("force", "-f"), ("no-clobber", "-n"), ("verbose", "-v"), ("target-directory=", "-t"), ("no-target-directory", "-T")],
        "ln" => &[("symbolic", "-s"), ("force", "-f"), ("no-dereference", "-n"), ("verbose", "-v"), ("relative", "-r"),
            ("target-directory=", "-t"), ("no-target-directory", "-T")],
        "head" | "tail" => &[("lines=", "-n"), ("bytes=", "-c"), ("quiet", "-q"), ("silent", "-q"), ("verbose", "-v"), ("follow", "-f"), ("zero-terminated", "-z")],
        "wc" => &[("lines", "-l"), ("words", "-w"), ("bytes", "-c"), ("chars", "-m"), ("max-line-length", "-L")],
        "sort" => &[("numeric-sort", "-n"), ("general-numeric-sort", "-g"), ("human-numeric-sort", "-h"), ("version-sort", "-V"), ("reverse", "-r"),
            ("unique", "-u"), ("stable", "-s"), ("ignore-case", "-f"), ("ignore-leading-blanks", "-b"), ("zero-terminated", "-z"), ("check", "-c"),
            ("key=", "-k"), ("field-separator=", "-t"), ("output=", "-o"), ("month-sort", "-M"), ("dictionary-order", "-d"), ("random-sort", "-R"), ("merge", "-m"), ("parallel=", ""),
            ("buffer-size=", "")],
        "uniq" => &[("count", "-c"), ("repeated", "-d"), ("unique", "-u"), ("ignore-case", "-i"), ("all-repeated", "-D"), ("skip-fields=", "-f"),
            ("skip-chars=", "-s"), ("check-chars=", "-w"), ("zero-terminated", "-z")],
        "tr" => &[("truncate-set1", "-t"), ("delete", "-d"), ("squeeze-repeats", "-s"), ("complement", "-c")],
        "paste" => &[("serial", "-s"), ("delimiters=", "-d")],
        // `-O` and `-C` are this table's own letters, as `-I` of rmdir, `-M` of cp and `-p` of stat are
        "cut" => &[("fields=", "-f"), ("delimiter=", "-d"), ("characters=", "-c"), ("bytes=", "-b"), ("only-delimited", "-s"), ("output-delimiter=", "-O"),
            ("complement", "-C"), ("zero-terminated", "-z")],
        "nl" => &[("body-numbering=", "-b"), ("number-width=", "-w"), ("number-separator=", "-s"), ("starting-line-number=", "-v"), ("line-increment=", "-i"),
            ("number-format=", "-n")],
        "tee" => &[("append", "-a"), ("ignore-interrupts", "-i")],
        "stat" => &[("format=", "-c"), ("printf=", "-p"), ("dereference", "-L")],
        "uname" => &[("all", "-a"), ("kernel-name", "-s"), ("nodename", "-n"), ("kernel-release", "-r"), ("kernel-version", "-v"), ("machine", "-m"), ("operating-system", "-o")],
        "id" => &[("user", "-u"), ("name", "-n"), ("group", "-g"), ("groups", "-G")],
        "mktemp" => &[("directory", "-d"), ("quiet", "-q"), ("dry-run", "-u"), ("tmpdir=", "-p"), ("tmpdir", "-t"), ("suffix=", "-S")],
        "readlink" => &[("canonicalize", "-f"), ("canonicalize-existing", "-e"), ("canonicalize-missing", "-m"), ("no-newline", "-n")],
        "realpath" => &[("canonicalize-existing", "-e"), ("canonicalize-missing", "-m"), ("no-symlinks", "-s"), ("strip", "-s"), ("quiet", "-q"), ("zero", "-z"),
            ("relative-to=", "-R"), ("relative-base=", "-B")],
        "md5sum" | "sha1sum" | "sha224sum" | "sha256sum" | "sha384sum" | "sha512sum" => &[("check", "-c"), ("quiet", "-q"), ("status", "-S"), ("binary", "-b"), ("text", "-t"),
            ("tag", "-g"), ("zero", "-z")],
        "date" => &[("date=", "-d"), ("reference=", "-r")],
        "getconf" | "hostname" => &[("short", "-s"), ("fqdn", "-f"), ("long", "-f")],
        "tty" => &[("silent", "-s"), ("quiet", "-s")],
        "envsubst" => &[("variables", "-v")],
        "chown" | "chgrp" => &[("recursive", "-R"), ("no-dereference", "-h"), ("silent", "-f"), ("quiet", "-f")],
        "truncate" => &[("size=", "-s"), ("no-create", "-c"), ("reference=", "-r")],
        "install" => &[("directory", "-d"), ("mode=", "-m"), ("target-directory=", "-t"), ("no-target-directory", "-T"), ("owner=", "-o"),
            ("group=", "-g"), ("verbose", "-v"), ("compare", "-C"), ("preserve-timestamps", "-p")],
        "split" => &[("lines=", "-l"), ("bytes=", "-b"), ("number=", "-n"), ("numeric-suffixes", "-d"), ("hex-suffixes", "-x"),
            ("suffix-length=", "-a"), ("elide-empty-files", "-e")],
        "csplit" => &[("prefix=", "-f"), ("digits=", "-n"), ("keep-files", "-k"), ("silent", "-s"), ("quiet", "-q"), ("elide-empty-files", "-z")],
        "fmt" => &[("width=", "-w"), ("goal=", "-g"), ("crown-margin", "-c"), ("uniform-spacing", "-u"), ("split-only", "-s")],
        "pr" => &[("omit-header", "-t"), ("header=", "-h"), ("length=", "-l"), ("number-lines", "-n"), ("double-space", "-d"), ("indent=", "-o")],
        "expand" => &[("tabs=", "-t"), ("initial", "-i")],
        "unexpand" => &[("tabs=", "-t"), ("all", "-a")],
        "fold" => &[("width=", "-w"), ("bytes", "-b"), ("spaces", "-s")],
        "strings" => &[("all", "-a"), ("print-file-name", "-f"), ("bytes=", "-n"), ("radix=", "-t")],
        "du" => &[("summarize", "-s"), ("human-readable", "-h"), ("all", "-a"), ("total", "-c"), ("bytes", "-b"), ("max-depth=", "-d"), ("apparent-size", "")],
        "column" => &[("table", "-t"), ("separator=", "-s"), ("output-separator=", "-o")],
        "od" => &[("address-radix=", "-A"), ("format=", "-t"), ("skip-bytes=", "-j"), ("read-bytes=", "-N"), ("width=", "-w"),
            ("output-duplicates", "-v")],
        "xxd" => &[("plain", "-p"), ("ps", "-p"), ("postscript", "-p"), ("revert", "-r"), ("bits", "-b"), ("include", "-i"), ("len=", "-l"), ("seek=", "-s"), ("cols=", "-c")],
        "hexdump" | "hd" => &[("canonical", "-C"), ("length=", "-n"), ("skip=", "-s"), ("no-squeezing", "-v")],
        "shuf" => &[("echo", "-e"), ("input-range=", "-i"), ("head-count=", "-n"), ("output=", "-o"), ("repeat", "-r"), ("zero-terminated", "-z")],
        "base64" => &[("decode", "-d"), ("ignore-garbage", "-i"), ("wrap=", "-w")],
        "basename" => &[("multiple", "-a"), ("suffix=", "-s")],
        "seq" => &[("separator=", "-s"), ("equal-width", "-w"), ("format=", "-f")],
        "diff" => &[("unified", "-u"), ("unified=", "-U"), ("brief", "-q"), ("report-identical-files", "-s"), ("recursive", "-r"), ("new-file", "-N"),
            ("exclude=", "-x"), ("label=", "-L"), ("text", "-a"), ("ignore-case", "-i"), ("ignore-space-change", "-b"), ("ignore-all-space", "-w"),
            ("ignore-blank-lines", "-B"), ("ignore-trailing-space", "-Z"), ("show-c-function", "-p")],
        "cmp" => &[("silent", "-s"), ("quiet", "-s")],
        "jq" => &[("raw-output", "-r"), ("compact-output", "-c")],
        "xargs" => &[("null", "-0"), ("no-run-if-empty", "-r"), ("max-args=", "-n"), ("max-procs=", "-P"), ("max-lines=", "-L"), ("replace=", "-I"),
            ("delimiter=", "-d")],
        "grep" => &[("quiet", "-q"), ("silent", "-q"), ("ignore-case", "-i"), ("count", "-c"), ("line-number", "-n"), ("only-matching", "-o"),
            ("recursive", "-r"), ("extended-regexp", "-E"), ("basic-regexp", "-G"), ("perl-regexp", "-P"), ("fixed-strings", "-F"), ("invert-match", "-v"),
            ("files-with-matches", "-l"), ("files-without-match", "-L"), ("word-regexp", "-w"), ("line-regexp", "-x"), ("no-filename", "-h"),
            ("with-filename", "-H"), ("no-messages", "-s"), ("regexp=", "-e"), ("file=", "-f"), ("max-count=", "-m"), ("context=", "-C"),
            ("after-context=", "-A"), ("before-context=", "-B"), ("text", "-a"), ("null-data", "-z"), ("null", "-Z"), ("line-buffered", ""), ("color", ""), ("color=", ""), ("colour=", "")],
        _ => return Cow::Borrowed(args),
    };
    let mut out = Vec::with_capacity(args.len());
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let Some(long) = arg.strip_prefix("--").filter(|long| !long.is_empty()) else {
            out.push(arg.clone());
            if arg == "--" { break; }
            continue;
        };
        let (name, value) = long.split_once('=').map_or((long, None), |(name, value)| (name, Some(value)));
        let short = |valued: bool| known.iter().find(|(n, _)| n.strip_suffix('=') == Some(name) && valued || *n == name && !valued).map(|(_, short)| *short);
        // `--reflink=auto`: this value and no other
        let whole = known.iter().find(|(n, _)| value.is_some() && *n == long).map(|(_, short)| *short);
        match (value, whole.or_else(|| short(value.is_some()))) {
            (_, Some("")) => {}
            (None, Some(short)) => out.push(short.into()),
            (Some(value), Some(short)) => out.extend([short.to_string(), value.to_string()]),
            // `--lines 3`: its value is the next argument
            (None, None) if short(true).is_some_and(|short| !short.is_empty()) => {
                out.push(short(true).unwrap_or_default().into());
                out.extend(args.next().cloned());
            }
            _ => out.push(arg.clone()),
        }
    }
    out.extend(args.cloned());
    Cow::Owned(out)
}
