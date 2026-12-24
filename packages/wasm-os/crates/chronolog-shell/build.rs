// SPDX-License-Identifier: MIT
//! Assemble the programs the shell reads and sets modes with (src/access.rs), and write the time
//! zones `TZ` names into the compact table src/zone.rs reads.
use std::{collections::HashMap, env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    let out = env::var("OUT_DIR").expect("cargo sets OUT_DIR");
    for name in ["modes", "chmod"] {
        println!("cargo:rerun-if-changed={name}.wat");
        let wasm = wat::parse_file(format!("{name}.wat")).expect("the program assembles");
        fs::write(Path::new(&out).join(format!("{name}.wasm")), wasm).expect("OUT_DIR is writable");
    }
    fs::write(Path::new(&out).join("zones.bin"), zones()).expect("OUT_DIR is writable");
}

/// The IANA database (jiff-tzdb's TZif files) as src/zone.rs reads it: the number of names, each
/// name with a 0 and where its zone begins, then the zones. A zone is its types (offset, daylight
/// flag, abbreviation), its changes (a time of 5 bytes and a type) and the rule for later times.
/// Names that are one zone share its bytes.
fn zones() -> Vec<u8> {
    let mut names: Vec<&str> = jiff_tzdb::available().collect();
    names.sort_unstable();
    let (mut data, mut seen) = (Vec::new(), HashMap::new());
    let mut index = (names.len() as u32).to_le_bytes().to_vec();
    for name in names {
        let zone = compact(jiff_tzdb::get(name).expect("a listed zone").1);
        let at = *seen.entry(zone).or_insert_with_key(|zone| {
            let at = data.len() as u32;
            data.extend_from_slice(zone);
            at
        });
        index.extend_from_slice(name.as_bytes());
        index.push(0);
        index.extend_from_slice(&at.to_le_bytes());
    }
    index.extend(data);
    index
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
    out.extend((times as u16).to_le_bytes());
    for i in 0..times {
        let at = i64::from_be_bytes(file[changes + i * 8..changes + i * 8 + 8].try_into().unwrap());
        out.extend(&at.max(-(1 << 39)).to_le_bytes()[..5]);
        out.push(file[of + i]);
    }
    let footer = file[records + types * 6 + chars + leap * 12 + isstd + isut..].split(|b| *b == b'\n').nth(1).unwrap_or_default();
    out.push(footer.len() as u8);
    out.extend_from_slice(footer);
    out
}
