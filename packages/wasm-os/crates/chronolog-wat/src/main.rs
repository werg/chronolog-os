//! A small, core-module-only frontend for the Bytecode Alliance wasm-tools crates.
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::path::PathBuf;

const MAX_INPUT: usize = 4 * 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const USAGE: &str = "usage: wasm-tools <parse|print|validate> [FILE|-] [-o OUTPUT|-]";

struct Text(Vec<u8>);
impl wasmprinter::Print for Text {
    fn write_str(&mut self, s: &str) -> io::Result<()> {
        if s.len() > MAX_OUTPUT - self.0.len() {
            return Err(io::Error::other("output exceeds 8 MiB"));
        }
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }
}

fn convert(action: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let bytes = wat::parse_bytes(data).map_err(|e| e.to_string())?;
    wasmparser::Validator::new()
        .validate_all(&bytes)
        .map_err(|e| e.to_string())?;
    match action {
        "parse" => Ok(bytes.into_owned()),
        "print" => {
            let mut text = Text(Vec::new());
            wasmprinter::Config::new()
                .print(&bytes, &mut text)
                .map_err(|e| e.to_string())?;
            Ok(text.0)
        }
        "validate" => Ok(Vec::new()),
        _ => Err(USAGE.into()),
    }
}

fn read_input(reader: impl Read) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    reader
        .take(MAX_INPUT as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    if data.len() > MAX_INPUT {
        return Err("input exceeds 4 MiB".into());
    }
    Ok(data)
}

fn run() -> Result<(), String> {
    let mut args = env::args().skip(1);
    let action = args.next().ok_or(USAGE)?;
    match action.as_str() {
        "--help" | "-h" | "help" => {
            println!("{USAGE}");
            return Ok(());
        }
        "--version" => {
            println!(
                "chronolog-wat {} (wasm-tools 1.264.0)",
                env!("CARGO_PKG_VERSION")
            );
            return Ok(());
        }
        "parse" | "print" | "validate" => {}
        _ => return Err(USAGE.into()),
    }
    let mut src = None;
    let mut dst = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--output" | "-o" if dst.is_none() && action != "validate" => {
                dst = Some(args.next().ok_or(USAGE)?)
            }
            name if src.is_none() && (name == "-" || !name.starts_with('-')) => src = Some(arg),
            _ => return Err(USAGE.into()),
        }
    }
    let cwd = PathBuf::from(env::var("PWD").unwrap_or_else(|_| "/mnt".into()));
    let data = match src.as_deref() {
        None | Some("-") => read_input(io::stdin().lock())?,
        Some(name) => {
            read_input(fs::File::open(cwd.join(name)).map_err(|e| format!("{name}: {e}"))?)?
        }
    };
    // Finish conversion and validation before touching the destination.
    let output = convert(&action, &data)?;
    if output.len() > MAX_OUTPUT {
        return Err("output exceeds 8 MiB".into());
    }
    match dst.as_deref() {
        None | Some("-") => io::stdout()
            .lock()
            .write_all(&output)
            .map_err(|e| e.to_string()),
        Some(name) => fs::write(cwd.join(name), output).map_err(|e| format!("{name}: {e}")),
    }
}

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() {
    if let Err(e) = run() {
        eprintln!("wasm-tools: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrip() {
        let source = br#"(module (func (export "answer") (result i32) i32.const 42))"#;
        let binary = convert("parse", source).unwrap();
        assert_eq!(&binary[..4], b"\0asm");
        assert_eq!(
            convert("parse", &convert("print", &binary).unwrap()).unwrap(),
            binary
        );
        assert!(convert("validate", &binary).unwrap().is_empty());
    }
    #[test]
    fn syntax_and_type_errors_are_distinct_failures() {
        assert!(convert("parse", b"(module").is_err());
        assert!(convert("validate", b"(module (func (result i32)))").is_err());
        assert!(convert("validate", b"\0asm\x01\0").is_err());
        assert!(read_input(io::repeat(0)).is_err());
    }
}
