// SPDX-License-Identifier: MIT
//! Assemble `access.wat`, the program `test -r|-w|-x` starts (src/access.rs).
use std::{env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=access.wat");
    let wasm = wat::parse_file("access.wat").expect("access.wat assembles");
    fs::write(Path::new(&env::var("OUT_DIR").expect("cargo sets OUT_DIR")).join("access.wasm"), wasm).expect("OUT_DIR is writable");
}
