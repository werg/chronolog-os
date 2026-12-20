mod http;
mod make;
mod npm;
mod zip;

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cwd = std::env::var("PWD")
        .map(PathBuf::from)
        .or_else(|_| std::env::current_dir())
        .unwrap_or_else(|_| PathBuf::from("/mnt"));

    let raw0 = args.first().map(String::as_str).unwrap_or("chronolog-tools");
    let prog = raw0.rsplit('/').next().unwrap_or(raw0).strip_suffix(".wasm").unwrap_or(raw0);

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
        "make" => make::run_make(rest, &cwd),
        "npm" => npm::run_npm(rest, &cwd),
        "npx" => npm::run_npx(rest, &cwd),
        _ => {
            eprintln!("Usage: chronolog-tools <curl|wget|npm|npx|make|zip|unzip|git-https> [args...]");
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
    fn make_parses_vars_phony_and_auto_vars() {
        let dir = temp_dir("make");
        fs::write(dir.join("Makefile"), "MSG := ok\n.PHONY: all\nall: out.txt\nout.txt: in.txt\n\t@echo $(MSG) > $@\n").unwrap();
        fs::write(dir.join("in.txt"), b"seed\n").unwrap();
        let mut ran = Vec::new();
        let rc = make::run_make_with(&[], &dir, |cmd, d| {
            ran.push(cmd.to_string());
            fs::write(d.join("out.txt"), b"ok\n").unwrap();
            Ok(0)
        });
        assert_eq!(rc, 0);
        assert_eq!(ran, vec!["echo ok > out.txt"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn npm_resolves_verifies_sri_and_rejects_tamper_and_native_addons() {
        let dir = temp_dir("npm");
        let good = make_tgz(&[
            ("package/package.json", br#"{"name":"tiny","version":"1.2.3","bin":{"tiny":"./cli.js"}}"#),
            ("package/index.js", b"export const x = 42;\n"),
        ]);
        let sri_good = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(npm::sha512(&good)));
        let native = make_tgz(&[("package/addon.node", b"ELF")]);
        let sri_native = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(npm::sha512(&native)));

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
            |url, _m, _b| {
                let body = if url.ends_with("/tiny") { packument.clone() } else { good.clone() };
                Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body })
            },
            |_, _| Ok(0),
        );
        assert_eq!(rc, 0);
        assert!(dir.join("node_modules/tiny/index.js").exists());
        assert!(dir.join("node_modules/.bin/tiny.json").exists());

        let bad_sri = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode([0u8; 64]));
        assert!(npm::extract_npm_tarball(&good, &bad_sri, &dir.join("t1")).unwrap_err().contains("NPM_INTEGRITY_MISMATCH"));
        assert!(npm::extract_npm_tarball(&native, &sri_native, &dir.join("t2")).unwrap_err().contains("NPM_INVALID_FILE"));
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

    #[test]
    fn npm_uses_direct_latest_endpoint_and_abbreviated_packument_accept_header() {
        let dir = temp_dir("npm_slim");
        let good = make_tgz(&[("package/index.js", b"export const ok = 1;\n")]);
        let sri = format!("sha512-{}", base64::engine::general_purpose::STANDARD.encode(npm::sha512(&good)));
        let direct_doc = serde_json::json!({
            "name": "slim",
            "version": "2.3.4",
            "dist": { "tarball": "https://r.test/slim-2.3.4.tgz", "integrity": sri },
        }).to_string().into_bytes();
        let abbrev_doc = serde_json::json!({
            "dist-tags": { "latest": "2.3.4" },
            "versions": {
                "2.3.4": { "dist": { "tarball": "https://r.test/slim-2.3.4.tgz", "integrity": sri } }
            }
        }).to_string().into_bytes();

        let mut seen_urls = Vec::new();
        let mut seen_accepts = Vec::new();
        let rc1 = npm::run_npm_with_headers(
            &["install".into(), "slim".into()],
            &dir,
            |url, _m, hdrs, _b| {
                seen_urls.push(url.to_string());
                for &(k, v) in hdrs { if k.eq_ignore_ascii_case("accept") { seen_accepts.push(v.to_string()); } }
                let body = if url.ends_with("/slim/latest") { direct_doc.clone() } else { good.clone() };
                Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body })
            },
            |_, _| Ok(0),
        );
        assert_eq!(rc1, 0);
        assert!(seen_urls.iter().any(|u| u.ends_with("/slim/latest")), "expected direct /latest fetch, got {seen_urls:?}");

        let mut range_accepts = Vec::new();
        let rc2 = npm::run_npm_with_headers(
            &["install".into(), "slim@^2.0.0".into()],
            &dir,
            |url, _m, hdrs, _b| {
                for &(k, v) in hdrs { if k.eq_ignore_ascii_case("accept") { range_accepts.push(v.to_string()); } }
                let body = if url.ends_with("/slim") { abbrev_doc.clone() } else { good.clone() };
                Ok(http::HttpResponse { status: 200, headers: BTreeMap::new(), body })
            },
            |_, _| Ok(0),
        );
        assert_eq!(rc2, 0);
        assert!(range_accepts.iter().any(|a| a == "application/vnd.npm.install-v1+json"), "expected abbreviated corgi Accept header, got {range_accepts:?}");
        let _ = fs::remove_dir_all(&dir);
    }
}
