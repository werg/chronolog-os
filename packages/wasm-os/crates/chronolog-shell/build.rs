// SPDX-License-Identifier: MIT
//! Write the time zones `TZ` names into the compact table src/zone.rs reads.
use std::{collections::HashMap, env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    // The runtime hands a signal from the terminal to this (`raise` in src/main.rs)
    if env::var("CARGO_CFG_TARGET_ARCH").is_ok_and(|arch| arch == "wasm32") { println!("cargo:rustc-link-arg-bins=--export=raise"); }
    let out = env::var("OUT_DIR").expect("cargo sets OUT_DIR");
    fs::write(Path::new(&out).join("zones.bin"), zones()).expect("OUT_DIR is writable");
}

fn push_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push((v as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn push_delta(out: &mut Vec<u8>, delta: i64) {
    if delta >= 0 && delta % 3600 == 0 {
        push_varint(out, ((delta / 3600) as u64) << 1);
    } else {
        let zig = ((delta << 1) ^ (delta >> 63)) as u64;
        push_varint(out, (zig << 1) | 1);
    }
}

/// The IANA database (jiff-tzdb's TZif files) as src/zone.rs reads it: the number of names and
/// index length, each prefix-compressed name with its zone offset, then the zones. A zone is its
/// types (offset, daylight flag, abbreviation), its delta-varint changes and the rule for later
/// times. Names that are one zone share its bytes.
fn zones() -> Vec<u8> {
    let mut names: Vec<&str> = jiff_tzdb::available().collect();
    names.sort_unstable();
    let (mut data, mut seen) = (Vec::new(), HashMap::new());
    let mut entries = Vec::new();
    let mut prev: &[u8] = b"";
    for name in &names {
        let zone = compact(jiff_tzdb::get(name).expect("a listed zone").1);
        let at = *seen.entry(zone).or_insert_with_key(|zone| {
            let at = data.len() as u32;
            data.extend_from_slice(zone);
            at
        });
        let bytes = name.as_bytes();
        let common = prev.iter().zip(bytes).take_while(|(a, b)| a == b).count().min(255);
        let tail = &bytes[common..];
        entries.push(common as u8);
        entries.push(tail.len() as u8);
        entries.extend_from_slice(tail);
        push_varint(&mut entries, u64::from(at));
        prev = bytes;
    }
    let mut out = Vec::with_capacity(8 + entries.len() + data.len());
    out.extend_from_slice(&(names.len() as u32).to_le_bytes());
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    out.extend_from_slice(&entries);
    out.extend_from_slice(&data);
    out
}

/// The second part of a TZif file, with its 64-bit times (RFC 8536).
fn compact(file: &[u8]) -> Vec<u8> {
    // isut, isstd, leap, times, types, characters
    let counts = |at: usize| -> [usize; 6] {
        std::array::from_fn(|i| u32::from_be_bytes(file[at + 20 + 4 * i..at + 24 + 4 * i].try_into().unwrap()) as usize)
    };
    let [isut, isstd, leap, times, types, chars] = counts(0);
    let second = 44 + times * 5 + types * 6 + chars + leap * 8 + isstd + isut;
    let [isut, isstd, leap, times, types, chars] = counts(second);
    let changes = second + 44;
    let of = changes + times * 8;
    let records = of + times;
    let letters = &file[records + types * 6..records + types * 6 + chars];
    let mut out = vec![types as u8];
    for record in file[records..records + types * 6].chunks(6) {
        out.extend(i32::from_be_bytes(record[..4].try_into().unwrap()).to_le_bytes());
        out.push(record[4]);
        let name = letters[record[5] as usize..].split(|b| *b == 0).next().unwrap();
        out.push(name.len() as u8);
        out.extend_from_slice(name);
    }
    push_varint(&mut out, times as u64);
    let mut prev = 0i64;
    for i in 0..times {
        let at = i64::from_be_bytes(file[changes + i * 8..changes + i * 8 + 8].try_into().unwrap()).max(-(1 << 39));
        push_delta(&mut out, at - prev);
        prev = at;
        out.push(file[of + i]);
    }
    let footer = file[records + types * 6 + chars + leap * 12 + isstd + isut..].split(|b| *b == b'\n').nth(1).unwrap_or_default();
    out.push(footer.len() as u8);
    out.extend_from_slice(footer);
    out
}
