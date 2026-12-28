mod http;
mod ld_so;
mod npm;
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
        "npm" => npm::run_npm(rest, &cwd),
        "npx" => npm::run_npx(rest, &cwd),
        "ld.so" => ld_so::run(rest),
        _ => {
            eprintln!("Usage: chronolog-tools <curl|wget|npm|npx|zip|unzip|git-https|ld.so> [args...]");
            2
        }
    };
    std::process::exit(rc);
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::collections::BTreeMap;
    use std::fs;
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_command_called_by_its_path_is_that_command() {
        for (arg0, name) in [("curl", "curl"), ("/bin/curl", "curl"), ("/pkg/zip/bin/zip.wasm", "zip"), ("npm.wasm", "npm"), ("/bin/ld.so", "ld.so")] { assert_eq!(name_of(arg0), name); }
    }

    static SEQ: AtomicUsize = AtomicUsize::new(0);
    fn temp_dir(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("chronolog-tools-test-{tag}-{}-{}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn make_tgz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar_buf = Vec::new();
        {
            let mut tb = tar::Builder::new(&mut tar_buf);
            for (name, bytes) in entries {
                let mut hdr = tar::Header::new_gnu();
                hdr.set_size(bytes.len() as u64);
                hdr.set_mode(0o644);
                hdr.set_cksum();
                tb.append_data(&mut hdr, *name, *bytes).unwrap();
            }
            tb.finish().unwrap();
        }
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        gz.write_all(&tar_buf).unwrap();
        gz.finish().unwrap()
    }

    #[test]
    fn sha512_matches_nist_vectors() {
        let hex = |b: [u8; 64]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        assert_eq!(
            hex(npm::sha512(b"")),
            "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e"
        );
        assert_eq!(
            hex(npm::sha512(b"abc")),
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
        );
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
    fn npm_installs_what_the_lock_file_names_and_rejects_tampered_and_escaping_archives() {
        let dir = temp_dir("npm");
        let good = make_tgz(&[
            ("package/package.json", br#"{"name":"tiny","version":"1.2.3","bin":{"tiny":"./cli.js"}}"#),
            ("package/index.js", b"export const x = 42;\n"),
        ]);
        let sri_good = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(npm::sha512(&good)));
        // The folder of `@types/node` in its archive is `node`; an add-on is a file like any other
        let types = make_tgz(&[("node/index.d.ts", b"declare"), ("node/build/addon.node", b"ELF")]);
        let sri_types = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(npm::sha512(&types)));

        let packument = serde_json::json!({
            "name": "tiny",
            "dist-tags": { "latest": "1.2.3" },
            "versions": {
                "1.2.3": { "version": "1.2.3", "bin": { "tiny": "./cli.js" }, "dist": { "tarball": "https://r/tiny.tgz", "integrity": sri_good } }
            }
        }).to_string().into_bytes();

        let rc = npm::run_npm_with(
            &["install".into(), "tiny@^1.0.0".into()],
            &dir,
            |urls: &[String], _: &str, each: &mut http::Each| urls.iter().enumerate().try_for_each(|(at, url)| {
                let body = if url.ends_with("/tiny") { packument.clone() } else { good.clone() };
                each(at, Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body }))
            }),
            |_, _| Ok(0),
        );
        assert_eq!(rc, 0);
        assert!(dir.join("node_modules/tiny/index.js").exists());
        assert_eq!(fs::read_to_string(dir.join("node_modules/.bin/tiny")).unwrap(), "#!/bin/sh\nexec node \"$(dirname \"$0\")/../tiny/cli.js\" \"$@\"\n");
        // From the lock file: the archive alone is asked for, and a folder that is right is left as it is
        let ci = |asked: &mut Vec<String>, args: &[&str]| npm::run_npm_with(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>(), &dir, |urls: &[String], _: &str, each: &mut http::Each| urls.iter().enumerate().try_for_each(|(at, url)| {
            asked.push(url.to_string());
            each(at, Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body: good.clone() }))
        }), |_, _| Ok(0));
        let mut asked = Vec::new();
        assert_eq!((ci(&mut asked, &["ci"]), ci(&mut asked, &["install"])), (0, 0));
        assert_eq!(asked, ["https://r/tiny.tgz"]);
        let project = fs::read_to_string(dir.join("package.json")).unwrap();
        fs::write(dir.join("package.json"), project.replace("^1.0.0", "^2.0.0")).unwrap();
        assert_eq!((ci(&mut asked, &["ci"]), asked.len()), (1, 1), "npm ci takes no lock file that does not fit");
        fs::write(dir.join("package.json"), project).unwrap();
        assert_eq!(ci(&mut asked, &["uninstall", "tiny"]), 0);
        assert!(!dir.join("node_modules/tiny").exists() && !dir.join("node_modules/.bin/tiny").exists());
        assert!(!fs::read_to_string(dir.join("package-lock.json")).unwrap().contains("tiny"));
        assert_eq!(ci(&mut asked, &["instal"]), 1, "a command npm does not have fails");

        fs::write(dir.join("package.json"), r#"{"scripts":{"prebuild":"echo a","build":"tiny","postbuild":"echo b","bad":"no"}}"#).unwrap();
        let mut ran = Vec::new();
        let mut npm = |args: &[&str]| npm::run_npm_with(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>(), &dir, |_: &[String], _: &str, _: &mut http::Each| Err("no network".into()), |script, _| {
            ran.push(script.to_string());
            Ok(if script == "no" { 3 } else { 0 })
        });
        assert_eq!((npm(&["run", "build", "--", "--mode", "it's"]), npm(&["run", "bad"]), npm(&["run", "none"])), (0, 3, 1));
        assert_eq!(ran, ["echo a", "tiny '--mode' 'it'\\''s'", "echo b", "no"]);

        let bad_sri = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode([0u8; 64]));
        assert!(npm::extract_npm_tarball(&good, &bad_sri, &[dir.join("t1")]).unwrap_err().contains("NPM_INTEGRITY_MISMATCH"));
        assert_eq!(npm::extract_npm_tarball(&types, &sri_types, &[dir.join("t2")]), Ok(2));
        assert!(dir.join("t2/index.d.ts").is_file() && dir.join("t2/build/addon.node").is_file());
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
