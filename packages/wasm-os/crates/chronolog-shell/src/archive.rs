//! Deterministic archives and compression over the WASI VFS. No host tools,
//! permissions, owners, filesystem clocks or ambient paths in the output. Files go through in
//! pieces: only what comes from or goes to another command is in memory as a whole.
use crate::input::Input;
use crate::coreutils::resolve_path;
use crate::patch::{relative, target};
use crate::support::unsupported;
use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use ruzstd::{
    decoding::StreamingDecoder,
    encoding::{compress_to_vec, CompressionLevel},
};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, BufRead, BufReader, BufWriter, Cursor, Read, Write};
use std::path::{Path, PathBuf};

const PIECE: usize = 128 * 1024;
/// As far back as a zstd frame may refer: what `zstd -d` takes without being asked for more.
const ZSTD_WINDOW: u64 = 128 * 1024 * 1024;

type Source<'a> = Box<dyn Read + 'a>;

#[derive(Clone, Copy, PartialEq)]
enum Codec {
    Plain,
    Gzip,
    Zstd,
    /// Of this program, which `tar` starts.
    Program(&'static str),
}

/// Runs a program with options over bytes, and answers what it writes.
pub type Through<'a> = &'a mut dyn FnMut(&str, &[&str], &[u8]) -> Result<Vec<u8>, String>;

fn input<'a>(cwd: &str, path: &str, stdin: &'a Input) -> io::Result<Source<'a>> {
    Ok(if path == "-" { Box::new(stdin.reader()) } else { Box::new(fs::File::open(resolve_path(cwd, path))?) })
}

/// Everything from `source` to `sink`, in whole pieces: each is a call of the host. Returns how much it was.
fn copy(source: &mut dyn Read, sink: &mut dyn Write, piece: &mut Vec<u8>) -> io::Result<u64> {
    let mut all = 0;
    loop {
        piece.clear();
        let n = source.take(PIECE as u64).read_to_end(piece)?;
        sink.write_all(piece)?;
        all += n as u64;
        if n < PIECE { return Ok(all); }
    }
}

/// The first `n` bytes of `source`, fewer where it is shorter, and all of it.
fn peek<'a>(mut source: Source<'a>, n: usize) -> io::Result<(Vec<u8>, Source<'a>)> {
    let mut head = Vec::new();
    (&mut source).take(n as u64).read_to_end(&mut head)?;
    Ok((head.clone(), Box::new(Cursor::new(head).chain(source))))
}

/// The content of zstd frames, one after the other, each with its checksum compared.
struct ZstdFrames<R: BufRead> {
    source: Option<R>,
    frame: Option<StreamingDecoder<R, ruzstd::decoding::FrameDecoder>>,
    began: bool,
}

impl<R: BufRead> Read for ZstdFrames<R> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        loop {
            if let Some(frame) = &mut self.frame {
                let n = frame.read(out)?;
                if n > 0 || out.is_empty() { return Ok(n); }
            }
            if let Some((source, decoder)) = self.frame.take().map(StreamingDecoder::into_parts) {
                self.source = Some(source);
                let checksum = decoder.get_checksum_from_data();
                if checksum.is_some() && checksum != decoder.get_calculated_checksum() {
                    return Err(io::Error::other("zstd checksum mismatch"));
                }
            }
            let Some(mut source) = self.source.take() else { return Ok(0) };
            if self.began && source.fill_buf()?.is_empty() { return Ok(0); }
            self.began = true;
            self.frame = Some(StreamingDecoder::new_with_max_window_size(source, ZSTD_WINDOW).map_err(io::Error::other)?);
        }
    }
}

fn decoded(source: Source, codec: Codec) -> Source {
    match codec {
        Codec::Plain => source,
        Codec::Gzip => Box::new(MultiGzDecoder::new(source)),
        Codec::Zstd => Box::new(ZstdFrames { source: Some(BufReader::with_capacity(PIECE, source)), frame: None, began: false }),
        Codec::Program(_) => unreachable!("tar starts it"),
    }
}

fn encode(mut source: Source, codec: Codec, sink: &mut dyn Write) -> io::Result<()> {
    match codec {
        Codec::Plain => copy(&mut source, sink, &mut Vec::new()).map(|_| ()),
        Codec::Gzip => {
            let mut gz = GzEncoder::new(sink, Compression::fast());
            copy(&mut source, &mut gz, &mut Vec::new())?;
            gz.finish().map(|_| ())
        }
        Codec::Zstd => sink.write_all(&compress_to_vec(source, CompressionLevel::Fastest)),
        Codec::Program(_) => unreachable!("tar starts it"),
    }
}

/// Have `fill` write the file at `path`. Where it fails there is none.
fn written(path: &Path, fill: impl FnOnce(&mut dyn Write) -> Result<(), String>) -> Result<(), String> {
    let mut file = BufWriter::with_capacity(PIECE, fs::File::create(path).map_err(|e| e.to_string())?);
    let done = fill(&mut file).and_then(|()| file.flush().map_err(|e| e.to_string()));
    if done.is_err() { let _ = fs::remove_file(path); }
    done
}

fn filter(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &Input,
    out: &mut Vec<u8>,
) -> io::Result<()> {
    let codec = if matches!(cmd, "gzip" | "gunzip" | "zcat") {
        Codec::Gzip
    } else {
        Codec::Zstd
    };
    let ends = if codec == Codec::Gzip { ".gz" } else { ".zst" };
    let mut decompress = !matches!(cmd, "gzip" | "zstd");
    let (mut test, mut force) = (false, false);
    // Where it goes: beside the file, unless the command or an option says to standard output
    let mut to_stdout = matches!(cmd, "zcat" | "zstdcat");
    let mut keep = codec == Codec::Zstd;
    let mut dest = None;
    let mut sources = Vec::new();
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "--" => sources.extend(args.by_ref()),
            "-o" if codec == Codec::Zstd => dest = Some(args.next().ok_or_else(|| io::Error::other("expected output file"))?),
            "--decompress" | "--uncompress" => decompress = true,
            "--test" => test = true,
            "--stdout" | "--to-stdout" => to_stdout = true,
            "--keep" => keep = true,
            "--rm" if codec == Codec::Zstd => keep = false,
            "--force" => force = true,
            "--fast" | "--best" | "--quiet" | "--no-name" => {}
            s if s.starts_with('-') && s != "-" => {
                for flag in s[1..].chars() {
                    match flag {
                        'c' => to_stdout = true,
                        'k' => keep = true,
                        'd' => decompress = true,
                        't' => test = true,
                        'f' => force = true,
                        'q' | '0'..='9' => {}
                        'n' if codec == Codec::Gzip => {}
                        _ => return Err(io::Error::other(unsupported(format!("unsupported option {s}")))),
                    }
                }
            }
            name => sources.push(name),
        }
    }
    if sources.is_empty() { sources.push("-"); }
    for source in sources {
        let convert = |sink: &mut dyn Write| {
            let mut data = input(cwd, source, stdin)?;
            if decompress || test { data = decoded(data, codec); }
            if decompress || test { copy(&mut data, sink, &mut Vec::new()).map(|_| ()) } else { encode(data, codec, sink) }
        };
        if test || to_stdout || dest == Some("-") || (source == "-" && dest.is_none()) {
            if test { convert(&mut io::sink())?; } else { convert(out)?; }
            continue;
        }
        let beside = match dest {
            Some(path) => path.to_string(),
            None if !decompress => format!("{source}{ends}"),
            None => match source.strip_suffix(ends) {
                Some(name) => name.to_string(),
                None => match source.strip_suffix(".tgz") {
                    Some(name) if codec == Codec::Gzip => format!("{name}.tar"),
                    _ => return Err(io::Error::other(format!("{source}: unknown suffix -- ignored"))),
                },
            },
        };
        let path = resolve_path(cwd, &beside);
        if !force && Path::new(&path).exists() { return Err(io::Error::other(format!("{beside} already exists"))); }
        written(Path::new(&path), |sink| convert(sink).map_err(|e| e.to_string())).map_err(io::Error::other)?;
        if !keep { fs::remove_file(resolve_path(cwd, source))?; }
    }
    Ok(())
}

struct Tar<'a> {
    action: char,
    codec: Codec,
    file: &'a str,
    dir: PathBuf,
    strip: usize,
    operands: Vec<&'a str>,
    to_stdout: bool,
    verbose: bool,
    /// `--format=ustar`, for a new archive.
    ustar: bool,
    /// `-h`: a new archive has the files that links lead to, and not the links.
    follow: bool,
}

fn parse<'a>(args: &'a [String], cwd: &str) -> Result<Tar<'a>, String> {
    let mut t = Tar {
        action: ' ',
        codec: Codec::Plain,
        file: "-",
        dir: cwd.into(),
        strip: 0,
        operands: vec![],
        to_stdout: false,
        verbose: false,
        ustar: false,
        follow: false,
    };
    let mut args = args.iter().map(String::as_str).peekable();
    let mut first = true;
    let mut mode_asked = false;
    while let Some(s) = args.next() {
        if s == "--" {
            t.operands.extend(args);
            break;
        }
        if s == "--zstd" {
            t.codec = Codec::Zstd;
        } else if s == "--gzip" {
            t.codec = Codec::Gzip;
        } else if let Some(program) = ["xz", "bzip2", "lzip"].into_iter().find(|name| s.strip_prefix("--") == Some(name)) {
            t.codec = Codec::Program(program);
        } else if let Some(n) = s.strip_prefix("--strip-components=") {
            t.strip = n.parse().map_err(|_| "expected component count")?;
        } else if let Some(format) = s.strip_prefix("--format=") {
            t.ustar = match format {
                "ustar" => true,
                "gnu" => false,
                _ => return Err(unsupported(format!("unsupported format {format}"))),
            };
        } else if s.starts_with("--warning=") {
            // Which warnings to show, and this shows none
        } else if s.starts_with("--mode=") {
            // GNU tar gives files their archive's modes all the same
            mode_asked = true;
        } else if !s.starts_with("--") && (first || (s.starts_with('-') && s != "-")) {
            for flag in s.strip_prefix('-').unwrap_or(s).chars() {
                match flag {
                    'c' | 'x' | 't' if t.action == ' ' => t.action = flag,
                    'f' => t.file = args.next().ok_or("expected archive path")?,
                    'C' => {
                        t.dir = resolve_path(cwd, args.next().ok_or("expected directory")?).into()
                    }
                    'O' => t.to_stdout = true,
                    'z' => t.codec = Codec::Gzip,
                    'J' => t.codec = Codec::Program("xz"),
                    'j' => t.codec = Codec::Program("bzip2"),
                    'v' => t.verbose = true,
                    'h' => t.follow = true,
                    _ => return Err(unsupported(format!("unsupported or repeated option -{flag}"))),
                }
            }
        } else if s.starts_with("--") {
            return Err(unsupported(format!("unsupported option {s}")));
        } else {
            t.operands.push(s);
        }
        first = false;
    }
    if t.action == ' ' {
        return Err("specify -c, -t or -x".into());
    }
    if t.action == 'c' && mode_asked {
        return Err(unsupported("--mode is not supported for a new archive".into()));
    }
    if t.action == 'c' && t.operands.is_empty() {
        return Err("missing file operand".into());
    }
    if t.action == 'c' && (t.to_stdout || t.strip > 0) {
        return Err("invalid create option".into());
    }
    Ok(t)
}

/// What a new archive has under a name.
enum Member {
    Directory,
    File(u64),
    Link(String),
}

fn members(t: &Tar, archive: Option<&PathBuf>, listing: &mut Vec<u8>) -> Result<Vec<(String, PathBuf, Member)>, String> {
    let mut found = Vec::new();
    let mut pending: Vec<String> = t.operands.iter().rev().map(|s| s.to_string()).collect();
    while let Some(name) = pending.pop() {
        let name = name.trim_end_matches('/');
        let name = if name == "." { "." } else { relative(name, 0)? };
        // Only the member itself may be a link, not a directory on the way to it
        let path = if t.follow { t.dir.join(name) } else {
            match name.rsplit_once('/') { Some((above, last)) => target(&t.dir, above)?.join(last), None => t.dir.join(name) }
        };
        if Some(&path) == archive {
            continue;
        }
        let meta = if t.follow || name == "." { fs::metadata(&path) } else { fs::symlink_metadata(&path) }.map_err(|e| format!("{name}: {e}"))?;
        let member = if meta.is_dir() {
            let mut children = Vec::new();
            for entry in fs::read_dir(&path).map_err(|e| e.to_string())? {
                let file = entry
                    .map_err(|e| e.to_string())?
                    .file_name()
                    .into_string()
                    .map_err(|_| "invalid UTF-8 name")?;
                if file.eq_ignore_ascii_case(".git") {
                    continue;
                }
                children.push(if name == "." {
                    file
                } else {
                    format!("{name}/{file}")
                });
            }
            children.sort_unstable_by(|a, b| b.cmp(a));
            pending.extend(children);
            Member::Directory
        } else if meta.is_symlink() {
            Member::Link(fs::read_link(&path).map_err(|e| format!("{name}: {e}"))?.to_string_lossy().into_owned())
        } else if meta.is_file() {
            Member::File(meta.len())
        } else {
            return Err(unsupported(format!("unsupported entry {name}")));
        };
        if t.verbose {
            let _ = writeln!(listing, "{name}{}", if meta.is_dir() { "/" } else { "" });
        }
        found.push((name.to_string(), path, member));
    }
    Ok(found)
}

fn write_members(t: &Tar, members: &[(String, PathBuf, Member)], sink: &mut dyn Write) -> Result<(), String> {
    // One question for all the modes; where there is no answer they are the usual one
    let files: Vec<String> = members.iter().filter(|(_, _, member)| matches!(member, Member::File(_))).map(|(_, path, _)| path.to_string_lossy().into_owned()).collect();
    let mut modes = if files.is_empty() { Vec::new() } else { crate::access::modes(&files).unwrap_or_default() }.into_iter();
    let mut writer = tar::Builder::new(sink);
    for (name, path, member) in members {
        let mut header = if t.ustar { tar::Header::new_ustar() } else { tar::Header::new_gnu() };
        if t.ustar && header.set_path(name).is_err() { return Err(format!("{name}: file name is too long for this format")); }
        header.set_mtime(0);
        header.set_uid(0);
        header.set_gid(0);
        header.set_size(0);
        match member {
            Member::Directory => {
                header.set_entry_type(tar::EntryType::Directory);
                header.set_mode(0o755);
                writer.append_data(&mut header, format!("{name}/"), io::empty())
            }
            Member::Link(to) => {
                header.set_entry_type(tar::EntryType::Symlink);
                header.set_mode(0o777);
                writer.append_link(&mut header, name, to)
            }
            Member::File(size) => {
                header.set_entry_type(tar::EntryType::Regular);
                header.set_mode(modes.next().flatten().map_or(0o644, |mode| mode & 0o777));
                header.set_size(*size);
                fs::File::open(path).and_then(|file| writer.append_data(&mut header, name, BufReader::with_capacity(PIECE, file)))
            }
        }.map_err(|e| format!("{name}: {e}"))?;
    }
    writer.finish().map_err(|e| e.to_string())
}

fn create(t: &Tar, cwd: &str, out: &mut Vec<u8>, err: &mut Vec<u8>, through: Through) -> Result<(), String> {
    let archive = (t.file != "-").then(|| PathBuf::from(resolve_path(cwd, t.file)));
    let members = members(t, archive.as_ref(), if archive.is_some() { &mut *out } else { err })?;
    let mut write = |sink: &mut dyn Write| {
        let text = |e: io::Error| e.to_string();
        match t.codec {
            Codec::Plain => write_members(t, &members, sink),
            Codec::Gzip => {
                let mut gz = GzEncoder::new(sink, Compression::fast());
                write_members(t, &members, &mut gz)?;
                gz.finish().map(|_| ()).map_err(text)
            }
            codec => {
                let mut data = Vec::new();
                write_members(t, &members, &mut data)?;
                match codec {
                    Codec::Program(name) => sink.write_all(&through(name, &[], &data)?).map_err(text),
                    codec => encode(Box::new(&data[..]), codec, sink).map_err(text),
                }
            }
        }
    };
    match archive {
        Some(path) => written(&path, write),
        None => write(out),
    }
}

/// Where the members of an archive go: below `root`, and never through a link.
struct Destination<'a> {
    root: &'a Path,
    /// Directories that are there, with none of their parents a link.
    safe: HashSet<PathBuf>,
}

impl Destination<'_> {
    /// The path for `name`, its directory made. A file or link there is gone, as the new one takes its place.
    fn at(&mut self, name: &str, directory: bool) -> Result<PathBuf, String> {
        let path = self.root.join(name);
        let above = if directory { Some(path.as_path()) } else { path.parent() }.unwrap_or(self.root).to_path_buf();
        if !self.safe.contains(&above) {
            if above != self.root {
                let below = above.strip_prefix(self.root).map_err(|e| e.to_string())?.to_string_lossy().into_owned();
                target(self.root, &below)?;
            }
            fs::create_dir_all(&above).map_err(|e| format!("{name}: {e}"))?;
            self.safe.insert(above);
        }
        if !directory {
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_dir() => return Err(format!("{name}: a directory is there")),
                Ok(meta) if meta.is_symlink() => fs::remove_file(&path).map_err(|e| format!("{name}: {e}"))?,
                _ => {}
            }
        }
        Ok(path)
    }
}

fn unpack(t: &Tar, source: Source, out: &mut Vec<u8>, err: &mut Vec<u8>, through: Through) -> Result<(), String> {
    let text = |e: io::Error| e.to_string();
    let (head, mut source) = peek(source, 6).map_err(text)?;
    let codec = match t.codec {
        Codec::Plain if head.starts_with(&[31, 139]) => Codec::Gzip,
        Codec::Plain if head.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) => Codec::Zstd,
        Codec::Plain if head.starts_with(b"\xfd7zXZ\0") => Codec::Program("xz"),
        Codec::Plain if head.starts_with(b"BZh") => Codec::Program("bzip2"),
        Codec::Plain if head.starts_with(b"LZIP") => Codec::Program("lzip"),
        c => c,
    };
    let data = match codec {
        Codec::Program(name) => {
            let mut all = Vec::new();
            source.read_to_end(&mut all).map_err(text)?;
            Box::new(Cursor::new(through(name, &["-d"], &all)?))
        }
        codec => decoded(source, codec),
    };
    let (head, data) = peek(data, 512).map_err(text)?;
    if head.len() < 512 {
        return Err("truncated archive".into());
    }
    let mut reader = tar::Archive::new(data);
    let mut to = Destination { root: &t.dir, safe: HashSet::new() };
    let mut found = vec![false; t.operands.len()];
    let mut modes = HashMap::<PathBuf, u32>::new();
    // `create` leaves the times out, and what has none keeps that of now
    let mut times: Vec<(PathBuf, u64)> = Vec::new();
    let mut piece = Vec::new();
    for entry in reader.entries().map_err(text)? {
        let mut entry = entry.map_err(text)?;
        let kind = entry.header().entry_type();
        // What `git archive` says of all its members
        if kind.is_pax_global_extensions() { continue; }
        let raw_name = entry.path_bytes().into_owned();
        let name = std::str::from_utf8(&raw_name)
            .map_err(|_| "invalid UTF-8 name")?
            .trim_end_matches('/');
        if !kind.is_dir() && !kind.is_file() && !kind.is_symlink() && !kind.is_hard_link() {
            return Err(unsupported(format!("unsupported entry: {name}")));
        }
        if kind.is_dir() && name == "." {
            continue;
        }
        let name = relative(name, 0)?;
        if !t.operands.is_empty() {
            let mut include = false;
            for (i, operand) in t.operands.iter().enumerate() {
                if Path::new(name).starts_with(operand.strip_prefix("./").unwrap_or(operand)) {
                    found[i] = true;
                    include = true;
                }
            }
            if !include {
                continue;
            }
        }
        if t.action == 't' {
            let _ = writeln!(out, "{name}{}", if kind.is_dir() { "/" } else { "" });
            continue;
        }
        if name.split('/').count() <= t.strip {
            continue;
        }
        let name = relative(name, t.strip)?;
        if t.verbose {
            let _ = writeln!(if t.to_stdout { &mut *err } else { &mut *out }, "{name}{}", if kind.is_dir() { "/" } else { "" });
        }
        let size = entry.size();
        let short = |copied: u64| if copied == size { Ok(()) } else { Err(format!("{name}: truncated archive")) };
        if t.to_stdout {
            if kind.is_file() { short(copy(&mut entry, out, &mut piece).map_err(text)?)?; }
            continue;
        }
        let path = to.at(name, kind.is_dir())?;
        let say = |e: io::Error| format!("{name}: {e}");
        let link = entry.link_name_bytes().map(|link| String::from_utf8(link.into_owned())).transpose().map_err(|_| "invalid UTF-8 name")?;
        let changed = entry.header().mtime().unwrap_or(0);
        let mode = if kind.is_symlink() {
            crate::links::symlink(&link.ok_or_else(|| format!("{name}: a link to nothing"))?, &path.to_string_lossy()).map_err(say)?;
            continue;
        } else if kind.is_dir() {
            0o644
        } else if kind.is_hard_link() {
            // There are none here: another name of a file is a copy of it
            let link = link.ok_or_else(|| format!("{name}: a link to nothing"))?;
            let from = target(&t.dir, relative(&link, t.strip)?)?;
            if from != path { fs::copy(&from, &path).map_err(|e| format!("{name}: cannot link to {link}: {e}"))?; }
            modes.get(&from).copied().unwrap_or(0o644)
        } else {
            let mut file = fs::File::create(&path).map_err(say)?;
            short(copy(&mut entry, &mut file, &mut piece).map_err(say)?)?;
            entry.header().mode().map_or(0o644, |mode| mode & 0o777)
        };
        if mode != 0o644 { modes.insert(path.clone(), mode); } else { modes.remove(&path); }
        if changed > 0 { times.push((path, changed)); }
    }
    // What follows the last member belongs to the archive too: a checksum may be wrong
    copy(&mut reader.into_inner(), &mut io::sink(), &mut piece).map_err(text)?;
    if found.contains(&false) {
        return Err("requested member missing".into());
    }
    // Where modes cannot be changed the files are still extracted
    let mut modes: Vec<(String, u32)> = modes.into_iter().map(|(path, mode)| (path.to_string_lossy().into_owned(), mode)).collect();
    modes.sort_unstable();
    let _ = crate::access::set_modes(&modes);
    // A directory's time comes after all that is put into it
    times.sort();
    for (path, changed) in times.iter().rev() {
        let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(*changed);
        crate::links::set_time(&path.to_string_lossy(), time).map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(())
}

/// `tar`, which gets at the archives of other programs by `through`.
pub fn tar(args: &[String], cwd: &str, stdin: &Input, out: &mut Vec<u8>, err: &mut Vec<u8>, through: Through) -> i32 {
    if args.first().is_some_and(|arg| arg == "--version") {
        let _ = writeln!(out, "tar (chronolog-shell)");
        return 0;
    }
    let result = parse(args, cwd).and_then(|t| {
        if t.action == 'c' {
            return create(&t, cwd, out, err, through);
        }
        let data = input(cwd, t.file, stdin).map_err(|e| e.to_string())?;
        unpack(&t, data, out, err, through)
    });
    if let Err(e) = result {
        let _ = writeln!(err, "tar: {e}");
        return 1;
    }
    0
}

/// `gzip`, `zstd` and their other names.
pub fn run(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &Input,
    out: &mut Vec<u8>,
    err: &mut Vec<u8>,
) -> i32 {
    if let Err(e) = filter(cmd, args, cwd, stdin, out).map_err(|e| e.to_string()) {
        let _ = writeln!(err, "{cmd}: {e}");
        // What gzip only warns of
        return if e.ends_with("already exists") || e.ends_with("ignored") { 2 } else { 1 };
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("chronolog-archive-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn encoded(data: &[u8], codec: Codec) -> Vec<u8> {
        let mut out = Vec::new();
        encode(Box::new(data), codec, &mut out).unwrap();
        out
    }

    fn decoded_all(data: &[u8], codec: Codec) -> io::Result<Vec<u8>> {
        let mut out = Vec::new();
        decoded(Box::new(data), codec).read_to_end(&mut out).map(|_| out)
    }

    fn run_tar(dir: &Path, args: &[&str], stdin: &[u8]) -> (i32, Vec<u8>, String) {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let status = tar(&args, dir.to_str().unwrap(), &Input::Given(stdin), &mut out, &mut err, &mut |_, _, _| unreachable!());
        (status, out, String::from_utf8(err).unwrap())
    }

    fn archive(entries: &[(tar::EntryType, &str, &str)]) -> Vec<u8> {
        let mut b = tar::Builder::new(Vec::new());
        for (kind, name, body) in entries {
            let mut h = tar::Header::new_gnu();
            h.set_mode(if name.ends_with(".sh") { 0o755 } else { 0o644 });
            h.set_entry_type(*kind);
            h.set_mtime(1000);
            h.set_size(0);
            if kind.is_symlink() || kind.is_hard_link() { b.append_link(&mut h, name, body).unwrap(); continue; }
            h.set_size(body.len() as u64);
            b.append_data(&mut h, name, body.as_bytes()).unwrap();
        }
        b.into_inner().unwrap()
    }

    #[test]
    fn content_comes_back_and_a_cut_or_wrong_one_is_refused() {
        for codec in [Codec::Zstd, Codec::Gzip] {
            let whole = encoded(b"hello", codec);
            assert_eq!(decoded_all(&whole, codec).unwrap(), b"hello");
            assert_eq!(decoded_all(&[whole.clone(), encoded(b" you", codec)].concat(), codec).unwrap(), b"hello you");
            assert!(decoded_all(&whole[..whole.len() - 2], codec).is_err());
        }
        let mut wrong = encoded(b"hello", Codec::Gzip);
        let at = wrong.len() - 8;
        wrong[at] ^= 1;
        assert!(decoded_all(&wrong, Codec::Gzip).is_err());
    }

    #[test]
    fn archives_have_no_size_that_is_too_large() {
        let dir = temp("large");
        // 20 MB that do not compress to nothing, and 5,000 members
        let mut seed = 1u32;
        let large: Vec<u8> = (0..20_000_000).map(|_| { seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223); (seed >> 28) as u8 }).collect();
        fs::create_dir_all(dir.join("t/many")).unwrap();
        fs::write(dir.join("t/large"), &large).unwrap();
        for i in 0..5000 { fs::write(dir.join(format!("t/many/{i}")), i.to_string()).unwrap(); }
        for name in ["a.tar", "a.tar.gz", "a.tar.zst"] {
            let how = match name { "a.tar" => "-cf", "a.tar.gz" => "-czf", _ => "--zstd" };
            let args = if how == "--zstd" { vec!["-c", how, "-f", name, "t"] } else { vec![how, name, "t"] };
            assert_eq!(run_tar(&dir, &args, b""), (0, vec![], String::new()));
            fs::create_dir(dir.join("x")).unwrap();
            assert_eq!(run_tar(&dir, &["-xf", name, "-C", "x"], b""), (0, vec![], String::new()));
            assert!(fs::read(dir.join("x/t/large")).unwrap() == large, "{name}");
            assert_eq!(fs::read(dir.join("x/t/many/4999")).unwrap(), b"4999");
            assert_eq!(fs::read_dir(dir.join("x/t/many")).unwrap().count(), 5000);
            fs::remove_dir_all(dir.join("x")).unwrap();
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn links_come_out_as_links_and_other_names_as_copies() {
        use tar::EntryType as T;
        let dir = temp("links");
        // As `git archive` begins, and with the top directory taken off as recipes do
        let data = archive(&[(T::XGlobalHeader, "pax_global_header", "17 comment=abcde\n"), (T::Directory, "p-1/", ""), (T::Regular, "p-1/run.sh", "echo hi"),
            (T::Symlink, "p-1/latest", "run.sh"), (T::Link, "p-1/again.sh", "p-1/run.sh"), (T::Symlink, "p-1/out", "../../elsewhere")]);
        assert_eq!(run_tar(&dir, &["xf", "-", "--strip-components=1"], &data), (0, vec![], String::new()));
        assert_eq!(fs::read_link(dir.join("latest")).unwrap(), Path::new("run.sh"));
        assert_eq!(fs::read_link(dir.join("out")).unwrap(), Path::new("../../elsewhere"));
        for name in ["run.sh", "again.sh"] {
            let meta = fs::symlink_metadata(dir.join(name)).unwrap();
            assert!(meta.is_file());
            assert_eq!(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777, 0o755);
            assert_eq!(fs::read(dir.join(name)).unwrap(), b"echo hi");
        }
        // And back into an archive, over which a second run changes nothing
        let (status, first, _) = run_tar(&dir, &["cf", "-", "latest", "run.sh"], b"");
        assert_eq!((status, run_tar(&dir, &["tf", "-"], &first).1), (0, b"latest\nrun.sh\n".to_vec()));
        assert_eq!(run_tar(&dir, &["xf", "-"], &first).0, 0);
        assert_eq!(run_tar(&dir, &["cf", "-", "latest", "run.sh"], b"").1, first);
        assert_eq!(fs::read_link(dir.join("latest")).unwrap(), Path::new("run.sh"));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn nothing_is_written_outside_or_through_a_link() {
        use tar::EntryType as T;
        let dir = temp("outside");
        fs::create_dir_all(dir.join("in")).unwrap();
        fs::write(dir.join("kept"), "kept").unwrap();
        let inside = dir.join("in");
        for entries in [
            &[(T::Symlink, "d", ".."), (T::Regular, "d/kept", "changed")][..],
            &[(T::Symlink, "d", ".."), (T::Directory, "d/new", "")],
            &[(T::Link, "k", "../kept")],
            &[(T::Symlink, "d", ".."), (T::Link, "k", "d/kept")],
            &[(T::Fifo, "pipe", "")],
        ] {
            let (status, _, err) = run_tar(&inside, &["xf", "-"], &archive(entries));
            assert_eq!(status, 1, "{err}");
            let _ = fs::remove_file(inside.join("d"));
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        assert!(!inside.join("k").exists());
        // A link in a file's place goes, and what it led to stays
        std::os::unix::fs::symlink("../kept", inside.join("f")).unwrap();
        assert_eq!(run_tar(&inside, &["xf", "-"], &archive(&[(T::Regular, "f", "new")])).0, 0);
        assert_eq!((fs::read(inside.join("f")).unwrap(), fs::read(dir.join("kept")).unwrap()), (b"new".to_vec(), b"kept".to_vec()));
        // Cut off in the middle of a file
        let data = archive(&[(T::Regular, "long", &"x".repeat(3000))]);
        let (status, _, err) = run_tar(&inside, &["xf", "-"], &data[..2000]);
        assert_eq!((status, err.contains("trunc") || err.contains("EOF") || err.contains("unexpected")), (1, true), "{err}");
        fs::remove_dir_all(&dir).unwrap();
    }
}
