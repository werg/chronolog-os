//! `pkg build`: asks this device to build a package from its recipe. A build takes minutes, so it is
//! no part of the command that asks: the page that filed the request runs it by itself
//! (`servePackageBuilds`, src/pkg-build.mjs) and writes the answer beside it.

use serde_json::json;
use std::fs;
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

const BUILDS: &str = "/mnt/.chronolog/builds";
const USAGE: &str = "usage: pkg build [--check] [--from-source] <package of nixpkgs | directory | https://…tar.gz[#sha256=<hex>]>";

pub fn request(args: &[&str], cwd: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let (flags, args): (Vec<&str>, Vec<&str>) = args.iter().copied().partition(|arg| ["--check", "--from-source"].contains(arg));
    let [source] = args[..] else {
        let _ = writeln!(stderr, "{USAGE}");
        return 2;
    };
    if source.is_empty() || source.starts_with('-') || source.len() > 2048 || source.chars().any(char::is_control) || source.starts_with("http:") {
        let _ = writeln!(stderr, "{USAGE}");
        return 2;
    }
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let id = &chronolog_proc_sdk::sha256_hex(format!("{source}\0{cwd}\0{now}").as_bytes())[..16];
    let request = json!({ "format": "chronolog-pkg-build-request/v1", "source": source, "cwd": cwd, "check": flags.contains(&"--check"), "fromSource": flags.contains(&"--from-source") });
    let filed = fs::create_dir_all(BUILDS).and_then(|()| fs::write(format!("{BUILDS}/{id}.json"), request.to_string()));
    if let Err(error) = filed {
        let _ = writeln!(stderr, "pkg build: {error}");
        return 1;
    }
    let _ = writeln!(stdout, "pkg build: asked your page to build {source}; it says what came of it in {BUILDS}/{id}/result.json, and the build's output is in log.txt there");
    0
}
