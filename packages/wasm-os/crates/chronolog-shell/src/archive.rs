//! Deterministic archives and compression over the WASI VFS. No host tools,
//! permissions, owners, filesystem clocks or ambient paths in the output.
use crate::coreutils::resolve_path;
use crate::patch::{relative, target};
use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use ruzstd::{
    decoding::StreamingDecoder,
    encoding::{compress_to_vec, CompressionLevel},
};
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const LIMIT: usize = 8 * 1024 * 1024;
const MAX_MEMBERS: usize = 4096;

#[derive(Clone, Copy, PartialEq)]
enum Codec {
    Plain,
    Gzip,
    Zstd,
}

fn read_bounded(r: impl Read) -> io::Result<Vec<u8>> {
    let mut data = Vec::new();
    r.take(LIMIT as u64 + 1).read_to_end(&mut data)?;
    if data.len() > LIMIT {
        return Err(io::Error::other("data exceeds 8 MiB"));
    }
    Ok(data)
}

fn input<'a>(cwd: &str, path: &str, stdin: &'a [u8]) -> io::Result<Cow<'a, [u8]>> {
    if path == "-" {
        if stdin.len() > LIMIT {
            return Err(io::Error::other("input exceeds 8 MiB"));
        }
        Ok(Cow::Borrowed(stdin))
    } else {
        read_bounded(fs::File::open(resolve_path(cwd, path))?).map(Cow::Owned)
    }
}

fn encode(data: &[u8], codec: Codec) -> io::Result<Cow<'_, [u8]>> {
    Ok(match codec {
        Codec::Plain => Cow::Borrowed(data),
        Codec::Gzip => {
            let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
            gz.write_all(data)?;
            Cow::Owned(gz.finish()?)
        }
        Codec::Zstd => Cow::Owned(compress_to_vec(data, CompressionLevel::Fastest)),
    })
}

fn decode(data: &[u8], codec: Codec) -> io::Result<Cow<'_, [u8]>> {
    Ok(match codec {
        Codec::Plain => Cow::Borrowed(data),
        Codec::Gzip => Cow::Owned(read_bounded(MultiGzDecoder::new(data))?),
        Codec::Zstd => {
            let mut decoder = StreamingDecoder::new_with_max_window_size(data, LIMIT as u64)
                .map_err(io::Error::other)?;
            let bytes = read_bounded(&mut decoder)?;
            let (rest, decoder) = decoder.into_parts();
            if !rest.is_empty() {
                return Err(io::Error::other("expected a single zstd frame"));
            }
            if let Some(checksum) = decoder.get_checksum_from_data() {
                if Some(checksum) != decoder.get_calculated_checksum() {
                    return Err(io::Error::other("zstd checksum mismatch"));
                }
            }
            Cow::Owned(bytes)
        }
    })
}

fn filter(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &[u8],
    out: &mut Vec<u8>,
) -> io::Result<()> {
    let codec = if matches!(cmd, "gzip" | "gunzip" | "zcat") {
        Codec::Gzip
    } else {
        Codec::Zstd
    };
    let mut decompress = !matches!(cmd, "gzip" | "zstd");
    let mut test = false;
    let mut source = None;
    let mut dest = None;
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "-o" if dest.is_none() => {
                dest = Some(
                    args.next()
                        .ok_or_else(|| io::Error::other("expected output file"))?,
                )
            }
            "--decompress" => decompress = true,
            "--test" => test = true,
            "--stdout" | "--keep" => (),
            s if s.starts_with('-') && s != "-" => {
                for flag in s[1..].chars() {
                    match flag {
                        'c' | 'k' => (),
                        'd' => decompress = true,
                        't' => test = true,
                        _ => return Err(io::Error::other(format!("unsupported option -{flag}"))),
                    }
                }
            }
            name if source.is_none() => source = Some(name),
            _ => return Err(io::Error::other("expected one input file")),
        }
    }
    let data = input(cwd, source.unwrap_or("-"), stdin)?;
    let result = if decompress || test {
        decode(&data, codec)?
    } else {
        encode(&data, codec)?
    };
    if !test {
        match dest {
            None | Some("-") => out.extend_from_slice(&result),
            Some(path) => fs::write(resolve_path(cwd, path), result)?,
        }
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
    };
    let mut args = args.iter().map(String::as_str).peekable();
    let mut first = true;
    while let Some(s) = args.next() {
        if s == "--" {
            t.operands.extend(args);
            break;
        }
        if s == "--zstd" {
            t.codec = Codec::Zstd;
        } else if s == "--gzip" {
            t.codec = Codec::Gzip;
        } else if let Some(n) = s.strip_prefix("--strip-components=") {
            t.strip = n.parse().map_err(|_| "expected component count")?;
        } else if first || (s.starts_with('-') && s != "-") {
            for flag in s.strip_prefix('-').unwrap_or(s).chars() {
                match flag {
                    'c' | 'x' | 't' if t.action == ' ' => t.action = flag,
                    'f' => t.file = args.next().ok_or("expected archive path")?,
                    'C' => {
                        t.dir = resolve_path(cwd, args.next().ok_or("expected directory")?).into()
                    }
                    'O' => t.to_stdout = true,
                    'z' => t.codec = Codec::Gzip,
                    'v' => t.verbose = true,
                    _ => return Err(format!("unsupported or repeated option -{flag}")),
                }
            }
        } else {
            t.operands.push(s);
        }
        first = false;
    }
    if t.action == ' ' {
        return Err("specify -c, -t or -x".into());
    }
    if t.action == 'c' && t.operands.is_empty() {
        return Err("missing file operand".into());
    }
    if t.action == 'c' && (t.to_stdout || t.strip > 0) {
        return Err("invalid create option".into());
    }
    Ok(t)
}

fn create(t: &Tar, cwd: &str, out: &mut Vec<u8>, err: &mut Vec<u8>) -> Result<(), String> {
    let mut writer = tar::Builder::new(Vec::new());
    let archive = (t.file != "-").then(|| PathBuf::from(resolve_path(cwd, t.file)));
    let mut pending: Vec<String> = t.operands.iter().rev().map(|s| s.to_string()).collect();
    let mut count = 0;
    while let Some(name) = pending.pop() {
        count += 1;
        if count > MAX_MEMBERS {
            return Err("too many members".into());
        }
        let name = name.trim_end_matches('/');
        let name = if name == "." { "." } else { relative(name, 0)? };
        let path = target(&t.dir, name)?;
        if Some(&path) == archive.as_ref() {
            continue;
        }
        let meta = fs::metadata(&path).map_err(|e| format!("{name}: {e}"))?;
        let mut header = tar::Header::new_gnu();
        header.set_mtime(0);
        header.set_uid(0);
        header.set_gid(0);
        if meta.is_dir() {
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
                if children.len() + pending.len() + count > MAX_MEMBERS {
                    return Err("too many members".into());
                }
            }
            children.sort_unstable_by(|a, b| b.cmp(a));
            pending.extend(children);
            header.set_entry_type(tar::EntryType::Directory);
            header.set_mode(0o755);
            header.set_size(0);
            writer
                .append_data(&mut header, name, io::empty())
                .map_err(|e| e.to_string())?;
        } else if meta.is_file() {
            let left = LIMIT.saturating_sub(writer.get_ref().len() + 1536);
            if meta.len() > left as u64 {
                return Err("archive exceeds 8 MiB".into());
            }
            header.set_entry_type(tar::EntryType::Regular);
            header.set_mode(0o644);
            header.set_size(meta.len());
            let file = fs::File::open(&path).map_err(|e| e.to_string())?;
            writer
                .append_data(&mut header, name, file)
                .map_err(|e| e.to_string())?;
        } else {
            return Err(format!("unsupported entry {name}"));
        }
        if t.verbose {
            let _ = writeln!(err, "{name}");
        }
    }
    let data = writer.into_inner().map_err(|e| e.to_string())?;
    if data.len() > LIMIT {
        return Err("archive exceeds 8 MiB".into());
    }
    let result = encode(&data, t.codec).map_err(|e| e.to_string())?;
    if let Some(path) = archive {
        fs::write(path, result).map_err(|e| e.to_string())?;
    } else {
        out.extend_from_slice(&result);
    }
    Ok(())
}

fn unpack(t: &Tar, input: &[u8], out: &mut Vec<u8>, err: &mut Vec<u8>) -> Result<(), String> {
    let codec = match t.codec {
        Codec::Plain if input.starts_with(&[31, 139]) => Codec::Gzip,
        Codec::Plain if input.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) => Codec::Zstd,
        c => c,
    };
    let data = decode(input, codec).map_err(|e| e.to_string())?;
    if data.len() < 512 {
        return Err("truncated archive".into());
    }
    let mut reader = tar::Archive::new(&data[..]);
    // Validate paths/types, bounds and conflicts before extracting. Borrow
    // payload slices, avoiding a second archive-sized allocation.
    let mut members = BTreeMap::<PathBuf, Option<&[u8]>>::new();
    let mut found = vec![false; t.operands.len()];
    for (i, entry) in reader.entries().map_err(|e| e.to_string())?.enumerate() {
        if i >= MAX_MEMBERS {
            return Err("too many members".into());
        }
        let entry = entry.map_err(|e| e.to_string())?;
        let raw_name = entry.path_bytes();
        let name = std::str::from_utf8(&raw_name)
            .map_err(|_| "invalid UTF-8 name")?
            .trim_end_matches('/');
        let kind = entry.header().entry_type();
        if !kind.is_dir() && !kind.is_file() {
            return Err(format!("unsupported entry: {name}"));
        }
        if kind.is_dir() && name == "." {
            continue;
        }
        let name = relative(name, 0)?;
        let offset = usize::try_from(entry.raw_file_position()).map_err(|_| "invalid offset")?;
        let size = usize::try_from(entry.size()).map_err(|_| "invalid file size")?;
        let end = offset.checked_add(size).ok_or("invalid file size")?;
        let payload = data.get(offset..end).ok_or("truncated archive")?;
        if !t.operands.is_empty() {
            let mut include = false;
            for (i, operand) in t.operands.iter().enumerate() {
                if Path::new(name).starts_with(operand) {
                    found[i] = true;
                    include = true;
                }
            }
            if !include {
                continue;
            }
        }
        if t.action == 't' {
            let _ = writeln!(out, "{name}");
            continue;
        }
        if name.split('/').count() <= t.strip {
            continue;
        }
        let name = relative(name, t.strip)?;
        if t.verbose {
            let _ = writeln!(err, "{name}");
        }
        if t.to_stdout {
            out.extend_from_slice(payload);
            continue;
        }
        let path = target(&t.dir, name)?;
        if path.exists() && path.is_dir() != kind.is_dir() {
            return Err(format!("type mismatch: {name}"));
        }
        if members
            .insert(path, kind.is_file().then_some(payload))
            .is_some()
        {
            return Err(format!("duplicate destination: {name}"));
        }
    }
    if found.contains(&false) {
        return Err("requested member missing".into());
    }
    for path in members.keys() {
        if path
            .ancestors()
            .skip(1)
            .any(|p| matches!(members.get(p), Some(Some(_))) || p.is_file())
        {
            return Err(format!("file blocks extraction: {}", path.display()));
        }
    }
    for (path, body) in members {
        let result = if let Some(bytes) = body {
            fs::create_dir_all(path.parent().unwrap()).and_then(|_| fs::write(&path, bytes))
        } else {
            fs::create_dir_all(&path)
        };
        result.map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(())
}

pub fn run(
    cmd: &str,
    args: &[String],
    cwd: &str,
    stdin: &[u8],
    out: &mut Vec<u8>,
    err: &mut Vec<u8>,
) -> i32 {
    let result = if cmd == "tar" {
        parse(args, cwd).and_then(|t| {
            if t.action == 'c' {
                return create(&t, cwd, out, err);
            }
            let data = input(cwd, t.file, stdin).map_err(|e| e.to_string())?;
            unpack(&t, &data, out, err)
        })
    } else {
        filter(cmd, args, cwd, stdin, out).map_err(|e| e.to_string())
    };
    if let Err(e) = result {
        let _ = writeln!(err, "{cmd}: {e}");
        return 1;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bound_expansion_and_reject_bad_frames() {
        let data = vec![0u8; LIMIT + 1];
        let gz = encode(&data, Codec::Gzip).unwrap();
        assert!(decode(&gz, Codec::Gzip).is_err());
        for codec in [Codec::Zstd, Codec::Gzip] {
            let encoded = encode(b"hello", codec).unwrap();
            assert_eq!(&decode(&encoded, codec).unwrap()[..], b"hello");
            assert!(decode(&encoded[..encoded.len() - 2], codec).is_err());
        }
    }

    #[test]
    fn reject_links_before_extracting() {
        let mut b = tar::Builder::new(Vec::new());
        let mut h = tar::Header::new_gnu();
        h.set_size(0);
        h.set_mode(0o644);
        h.set_entry_type(tar::EntryType::Symlink);
        b.append_link(&mut h, "link", "../other").unwrap();
        let data = b.into_inner().unwrap();
        let t = parse(&[], ".").err().unwrap();
        assert!(t.contains("specify"));
        let args = ["-xf".into(), "-".into()];
        let opts = parse(&args, ".").unwrap();
        assert!(unpack(&opts, &data, &mut Vec::new(), &mut Vec::new())
            .unwrap_err()
            .contains("unsupported entry"));
    }
}
