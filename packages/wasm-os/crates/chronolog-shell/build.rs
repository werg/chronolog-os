// SPDX-License-Identifier: MIT
//! Assemble `modes.wat`, the program the shell reads modes with (src/access.rs).
use std::{env, fs, path::Path};

fn main() {
    println!("cargo:rerun-if-changed=modes.wat");
    let wasm = wat::parse_file("modes.wat").expect("modes.wat assembles");
    fs::write(Path::new(&env::var("OUT_DIR").expect("cargo sets OUT_DIR")).join("modes.wasm"), wasm).expect("OUT_DIR is writable");
}
