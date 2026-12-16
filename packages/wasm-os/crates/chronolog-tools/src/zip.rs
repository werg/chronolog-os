use crc32fast::Hasher as Crc32;
use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

fn safe_rel_path(raw: &str) -> Result<PathBuf, String> {
    if raw.is_empty() || raw.starts_with('/') || raw.starts_with('\\') || raw.contains('\0') {
        return Err(format!("unsafe archive path: {raw}"));
    }
    let norm = raw.replace('\\', "/");
    let mut out = PathBuf::new();
    for comp in Path::new(&norm).components() {
        match comp {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            _ => return Err(format!("unsafe archive path: {raw}")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("unsafe archive path: {raw}"));
    }
    Ok(out)
}

fn collect_inputs(cwd: &Path, input: &str, recursive: bool, out: &mut Vec<(String, PathBuf)>) -> Result<(), String> {
    let full = if Path::new(input).is_absolute() { PathBuf::from(input) } else { cwd.join(input) };
    let md = fs::metadata(&full).map_err(|e| format!("{input}: {e}"))?;
    let rel_base = input.trim_start_matches("./").trim_start_matches('/').to_string();
    if md.is_dir() {
        if !recursive {
            return Ok(());
        }
        let mut entries: Vec<String> = fs::read_dir(&full)
            .map_err(|e| format!("{input}: {e}"))?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        entries.sort();
        for name in entries {
            let child_in = if input.ends_with('/') { format!("{input}{name}") } else { format!("{input}/{name}") };
            collect_inputs(cwd, &child_in, true, out)?;
        }
    } else if !rel_base.is_empty() {
        out.push((rel_base, full));
    }
    Ok(())
}

pub fn create_zip(archive_path: &Path, files: &[(String, Vec<u8>)]) -> Result<(), String> {
    let mut out = Vec::new();
    let mut central = Vec::new();
    let mut count = 0u16;
    for (name, raw) in files {
        let mut crc = Crc32::new();
        crc.update(raw);
        let crc32 = crc.finalize();
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).map_err(|e| e.to_string())?;
        let deflated = enc.finish().map_err(|e| e.to_string())?;
        let (method, body): (u16, &[u8]) = if deflated.len() < raw.len() { (8, &deflated) } else { (0, raw) };
        let offset = out.len() as u32;
        let name_b = name.as_bytes();
        // Local file header
        out.extend_from_slice(&0x04034b50u32.to_le_bytes());
        out.extend_from_slice(&20u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&method.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&crc32.to_le_bytes());
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        out.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(name_b);
        out.extend_from_slice(body);
        // Central directory header
        central.extend_from_slice(&0x02014b50u32.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&20u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&method.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&crc32.to_le_bytes());
        central.extend_from_slice(&(body.len() as u32).to_le_bytes());
        central.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        central.extend_from_slice(&(name_b.len() as u16).to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u16.to_le_bytes());
        central.extend_from_slice(&0u32.to_le_bytes());
        central.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(name_b);
        count = count.saturating_add(1);
    }
    let cd_offset = out.len() as u32;
    let cd_size = central.len() as u32;
    out.extend_from_slice(&central);
    // EOCD
    out.extend_from_slice(&0x06054b50u32.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&count.to_le_bytes());
    out.extend_from_slice(&cd_size.to_le_bytes());
    out.extend_from_slice(&cd_offset.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    if let Some(p) = archive_path.parent() {
        if !p.as_os_str().is_empty() { let _ = fs::create_dir_all(p); }
    }
    fs::write(archive_path, out).map_err(|e| format!("write {}: {e}", archive_path.display()))
}

fn u16_le(b: &[u8], i: usize) -> u16 { u16::from_le_bytes([b[i], b[i + 1]]) }
fn u32_le(b: &[u8], i: usize) -> u32 { u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) }

pub fn read_zip(data: &[u8]) -> Result<Vec<(String, Vec<u8>)>, String> {
    if data.len() < 22 { return Err("zip: truncated archive".to_string()); }
    let min_pos = data.len().saturating_sub(65557);
    let mut eocd = None;
    let mut pos = data.len() - 22;
    loop {
        if u32_le(data, pos) == 0x06054b50 { eocd = Some(pos); break; }
        if pos == min_pos { break; }
        pos -= 1;
    }
    let eocd_pos = eocd.ok_or_else(|| "zip: missing end-of-central-directory".to_string())?;
    let total = u16_le(data, eocd_pos + 10) as usize;
    let cd_offset = u32_le(data, eocd_pos + 16) as usize;
    let mut cur = cd_offset;
    let mut out = Vec::with_capacity(total);
    for _ in 0..total {
        if cur + 46 > data.len() || u32_le(data, cur) != 0x02014b50 {
            return Err("zip: corrupt central directory".to_string());
        }
        let method = u16_le(data, cur + 10);
        let expected_crc = u32_le(data, cur + 16);
        let comp_size = u32_le(data, cur + 20) as usize;
        let name_len = u16_le(data, cur + 28) as usize;
        let extra_len = u16_le(data, cur + 30) as usize;
        let comment_len = u16_le(data, cur + 32) as usize;
        let lfh_offset = u32_le(data, cur + 42) as usize;
        let name_end = cur + 46 + name_len;
        if name_end > data.len() { return Err("zip: truncated entry name".to_string()); }
        let name = String::from_utf8_lossy(&data[cur + 46..name_end]).into_owned();
        cur = name_end + extra_len + comment_len;
        if name.ends_with('/') { continue; }
        if lfh_offset + 30 > data.len() || u32_le(data, lfh_offset) != 0x04034b50 {
            return Err("zip: corrupt local file header".to_string());
        }
        let lfh_name_len = u16_le(data, lfh_offset + 26) as usize;
        let lfh_extra_len = u16_le(data, lfh_offset + 28) as usize;
        let data_start = lfh_offset + 30 + lfh_name_len + lfh_extra_len;
        let data_end = data_start + comp_size;
        if data_end > data.len() { return Err("zip: truncated entry data".to_string()); }
        let comp = &data[data_start..data_end];
        let raw = match method {
            0 => comp.to_vec(),
            8 => {
                let mut dec = DeflateDecoder::new(comp);
                let mut buf = Vec::new();
                dec.read_to_end(&mut buf).map_err(|e| format!("zip: deflate {name}: {e}"))?;
                buf
            }
            m => return Err(format!("zip: unsupported compression method {m}")),
        };
        let mut crc = Crc32::new();
        crc.update(&raw);
        if crc.finalize() != expected_crc {
            return Err(format!("zip: CRC mismatch for {name}"));
        }
        out.push((name, raw));
    }
    Ok(out)
}

pub fn run_zip(args: &[String], cwd: &Path) -> i32 {
    let (mut quiet, mut recursive) = (false, false);
    let mut pos = Vec::new();
    for a in args {
        if a == "-h" || a == "--help" {
            println!("Usage: zip [-rq] archive.zip file...");
            return 0;
        }
        if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'q' => quiet = true,
                    'r' => recursive = true,
                    _ => {}
                }
            }
        } else {
            pos.push(a.clone());
        }
    }
    if pos.len() < 2 {
        eprintln!("zip: usage: zip [-rq] archive.zip file...");
        return 1;
    }
    let archive_raw = &pos[0];
    let archive_name = if archive_raw.ends_with(".zip") { archive_raw.clone() } else { format!("{archive_raw}.zip") };
    let archive_path = if Path::new(&archive_name).is_absolute() { PathBuf::from(&archive_name) } else { cwd.join(&archive_name) };
    let mut collected = Vec::new();
    for p in &pos[1..] {
        if let Err(e) = collect_inputs(cwd, p, recursive, &mut collected) {
            eprintln!("zip: {e}");
            return 1;
        }
    }
    let mut entries = Vec::with_capacity(collected.len());
    for (rel, full) in collected {
        match fs::read(&full) {
            Ok(b) => {
                if !quiet { println!("  adding: {rel}"); }
                entries.push((rel, b));
            }
            Err(e) => { eprintln!("zip: {rel}: {e}"); return 1; }
        }
    }
    if let Err(e) = create_zip(&archive_path, &entries) {
        eprintln!("zip: {e}");
        return 1;
    }
    0
}

pub fn run_unzip(args: &[String], cwd: &Path) -> i32 {
    let (mut quiet, mut list_only) = (false, false);
    let mut dest = cwd.to_path_buf();
    let mut pos = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "-h" || a == "--help" {
            println!("Usage: unzip [-ql] [-d dir] archive.zip");
            return 0;
        } else if a == "-d" && i + 1 < args.len() {
            i += 1;
            dest = if Path::new(&args[i]).is_absolute() { PathBuf::from(&args[i]) } else { cwd.join(&args[i]) };
        } else if a.starts_with('-') && a.len() > 1 {
            for c in a[1..].chars() {
                match c {
                    'q' => quiet = true,
                    'l' => list_only = true,
                    'o' | 'n' => {}
                    _ => {}
                }
            }
        } else {
            pos.push(a.clone());
        }
        i += 1;
    }
    if pos.is_empty() {
        eprintln!("unzip: missing archive");
        return 1;
    }
    let archive_path = if Path::new(&pos[0]).is_absolute() { PathBuf::from(&pos[0]) } else { cwd.join(&pos[0]) };
    let bytes = match fs::read(&archive_path) {
        Ok(b) => b,
        Err(e) => { eprintln!("unzip: {}: {e}", pos[0]); return 1; }
    };
    let entries = match read_zip(&bytes) {
        Ok(e) => e,
        Err(e) => { eprintln!("unzip: {e}"); return 1; }
    };
    if list_only {
        for (name, raw) in &entries {
            println!("{:>9}  {name}", raw.len());
        }
        return 0;
    }
    for (name, raw) in &entries {
        let rel = match safe_rel_path(name) {
            Ok(r) => r,
            Err(e) => { eprintln!("unzip: {e}"); return 1; }
        };
        let target = dest.join(rel);
        if let Some(parent) = target.parent() {
            if let Err(e) = fs::create_dir_all(parent) {
                eprintln!("unzip: mkdir: {e}");
                return 1;
            }
        }
        if let Err(e) = fs::write(&target, raw) {
            eprintln!("unzip: write {name}: {e}");
            return 1;
        }
        if !quiet { println!("  inflating: {}", target.display()); }
    }
    0
}
