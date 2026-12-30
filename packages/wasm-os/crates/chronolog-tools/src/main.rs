mod http;
mod ld_so;
mod zip;

use std::path::PathBuf;

#[global_allocator]
static HEAP: chronolog_heap::Heap = chronolog_heap::Heap::new();

/// The command that the first argument names, which may be a path.
fn name_of(arg0: &str) -> &str {
    let name = arg0.rsplit('/').next().unwrap_or(arg0);
    name.strip_suffix(".wasm").unwrap_or(name)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cwd = PathBuf::from(chronolog_proc_sdk::start_directory("/"));

    let raw0 = args.first().map(String::as_str).unwrap_or("chronolog-tools");
    let prog = name_of(raw0);

    let (cmd, rest): (&str, &[String]) = if prog == "chronolog-tools" && args.len() >= 2 {
        (args[1].as_str(), &args[2..])
    } else {
        (prog, if args.len() > 1 { &args[1..] } else { &[] })
    };

    let rc = match cmd {
        "curl" => http::run_curl(rest, &cwd),
        "wget" => http::run_wget(rest, &cwd),
        "git-https" => http::run_git_https(rest, &cwd),
        "zip" => zip::run_zip(rest, &cwd),
        "unzip" => zip::run_unzip(rest, &cwd),
        "ld.so" => ld_so::run(rest),
        _ => {
            eprintln!("Usage: chronolog-tools <curl|wget|zip|unzip|git-https|ld.so> [args...]");
            2
        }
    };
    std::process::exit(rc);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_command_called_by_its_path_is_that_command() {
        for (arg0, name) in [("curl", "curl"), ("/bin/curl", "curl"), ("/pkg/zip/bin/zip.wasm", "zip"), ("/bin/ld.so", "ld.so")] { assert_eq!(name_of(arg0), name); }
    }

    static SEQ: AtomicUsize = AtomicUsize::new(0);
    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("chronolog-tools-test-{tag}-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn zip_roundtrip_and_zipslip_rejection() {
        let dir = temp_dir("zip");
        fs::write(dir.join("a.txt"), b"hello wasm zip\n").unwrap();
        assert_eq!(zip::run_zip(&["-q".into(), "out.zip".into(), "a.txt".into()], &dir), 0);
        let dest = dir.join("unpacked");
        assert_eq!(zip::run_unzip(&["-q".into(), "-d".into(), dest.to_string_lossy().into(), "out.zip".into()], &dir), 0);
        assert_eq!(fs::read(dest.join("a.txt")).unwrap(), b"hello wasm zip\n");

        // Zip-slip traversal must be rejected
        let evil = dir.join("evil.zip");
        zip::create_zip(&evil, &[("../escape.txt".to_string(), b"nope".to_vec())]).unwrap();
        assert_eq!(zip::run_unzip(&["-q".into(), "-d".into(), dest.to_string_lossy().into(), evil.to_string_lossy().into()], &dir), 1);
        assert!(!dir.join("escape.txt").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn curl_wget_and_git_https_pktline_packfile() {
        let dir = temp_dir("http");
        let mock = |url: &str, m: &str, _b: Option<&[u8]>| -> Result<http::HttpResponse, String> {
            if url.contains("404") { return Ok(http::HttpResponse { status: 404, headers: BTreeMap::new(), body: b"no".to_vec() }); }
            Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body: format!("ok:{m}").into_bytes() })
        };
        assert_eq!(http::run_curl_with(&["-s".into(), "-X".into(), "POST".into(), "-d".into(), "a".into(), "-o".into(), "c.txt".into(), "https://e.test/x".into()], &dir, mock), 0);
        assert_eq!(fs::read(dir.join("c.txt")).unwrap(), b"ok:POST");
        assert_eq!(http::run_curl_with(&["-f".into(), "https://e.test/404".into()], &dir, mock), 22);
        assert_eq!(http::run_wget_with(&["-q".into(), "-O".into(), "w.txt".into(), "https://e.test/y".into()], &dir, mock), 0);
        assert_eq!(fs::read(dir.join("w.txt")).unwrap(), b"ok:GET");

        let pack = http::encode_git_packfile(&[(3, b"hello".to_vec())]).unwrap();
        assert!(pack.starts_with(b"PACK\0\0\0\x02\0\0\0\x01"));
        let pkts = http::parse_pkt_lines(&[http::pkt_line(b"abc\n"), b"0000".to_vec()].concat());
        assert_eq!(pkts, vec![b"abc\n".to_vec()]);
        let _ = fs::remove_dir_all(&dir);
    }
}
