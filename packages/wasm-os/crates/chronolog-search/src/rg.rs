//! `rg.wasm` (`/pkg/rg`): deterministic `.gitignore`-aware fast regex code search for Chronolog `wasi-proc-v3`.

mod ignore;
mod search;

use std::env;
use std::io;

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let cwd = chronolog_proc_sdk::start_directory("/");
    let code = match search::run(&args, &cwd, &mut io::stdin(), false, &mut io::stdout().lock(), &mut io::stderr()) {
        Ok(code) => code,
        Err(search::Stop::Help) => {
            println!("usage: rg [OPTIONS] PATTERN [PATH...]");
            0
        }
        Err(search::Stop::Unsupported(message)) => {
            eprintln!("rg: {message}");
            2
        }
    };
    std::process::exit(code);
}
