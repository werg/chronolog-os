mod git_push;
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

    fn args(line: &[&str]) -> Vec<String> { line.iter().map(|a| a.to_string()).collect() }

    #[test]
    fn unzip_keeps_files_takes_members_and_refuses_what_it_does_not_know() {
        let dir = temp_dir("unzip");
        let files = [("a.txt", "new a"), ("sub/b.txt", "new b"), ("ü.md", "c")].map(|(n, b)| (n.to_string(), b.as_bytes().to_vec()));
        zip::create_zip(&dir.join("x.zip"), &files).unwrap();
        fs::write(dir.join("a.txt"), "mine").unwrap();
        assert_eq!(zip::run_unzip(&args(&["-qn", "x.zip"]), &dir), 0);
        assert_eq!(fs::read(dir.join("a.txt")).unwrap(), b"mine");
        assert_eq!(fs::read(dir.join("ü.md")).unwrap(), b"c");
        assert_eq!(zip::run_unzip(&args(&["-q", "x.zip", "sub/*", "-d", "only"]), &dir), 0);
        assert!(dir.join("only/sub/b.txt").exists() && !dir.join("only/a.txt").exists());
        assert_eq!(zip::run_unzip(&args(&["-p", "x.zip", "sub/b.txt", "-d", "printed"]), &dir), 0);
        assert!(!dir.join("printed").exists());
        assert_eq!(zip::run_unzip(&args(&["x.zip", "gone"]), &dir), 11);
        assert_eq!(zip::run_unzip(&args(&["-Z", "x.zip"]), &dir), 10);
        // An offset near the end of what 32 bits count is an error, not the end of the program
        let mut bad = fs::read(dir.join("x.zip")).unwrap();
        let entry = bad.windows(4).position(|w| w == [0x50, 0x4b, 1, 2]).unwrap();
        bad[entry + 42..entry + 46].copy_from_slice(&[0xff; 4]);
        assert!(zip::read_zip(&bad).unwrap_err().contains("local file header"));
        let _ = fs::remove_dir_all(&dir);
    }

    fn answer(status: u16, body: &[u8]) -> Result<http::HttpResponse, String> {
        Ok(http::HttpResponse { status, headers: BTreeMap::new(), body: body.to_vec(), url: None })
    }

    /// What curl asks for, with its exit status.
    fn asked(line: &[&str], dir: &std::path::Path) -> (i32, String) {
        let mut seen = String::new();
        let rc = http::run_curl_with(&args(line), dir, |url, method, headers, body| {
            seen = format!("{method} {url}");
            for (k, v) in headers { seen.push_str(&format!(" {k}:{v}")); }
            if let Some(body) = body { seen.push_str(&format!(" [{}]", String::from_utf8_lossy(body))); }
            answer(200, b"body")
        });
        (rc, seen)
    }

    #[test]
    fn curl_reads_its_options_as_curl_does() {
        let dir = temp_dir("curl");
        let url = "https://e.test/x";
        let form = "Content-Type:application/x-www-form-urlencoded";
        assert_eq!(asked(&["-sSLo", "out.txt", url, "-m", "10", "--retry", "3"], &dir), (0, format!("GET {url}")));
        assert_eq!(fs::read(dir.join("out.txt")).unwrap(), b"body");
        assert_eq!(asked(&["-d", "a=1", "-db=2", "--data-urlencode", "c=x &ü", url], &dir), (0, format!("POST {url} {form} [a=1&b=2&c=x%20%26%C3%BC]")));
        assert_eq!(asked(&["-G", "-d", "q=1", "https://e.test/x?a=b#top"], &dir), (0, "GET https://e.test/x?a=b&q=1".to_string()));
        assert_eq!(asked(&["--json", "{}", url], &dir), (0, format!("POST {url} Content-Type:application/json Accept:application/json [{{}}]")));
        assert_eq!(asked(&["-H", "Content-Type:", "-d", "a", url], &dir), (0, format!("POST {url} [a]")));
        assert_eq!(asked(&["-u", "me:pw", "-XPUT", url], &dir), (0, format!("PUT {url} Authorization:Basic bWU6cHc=")));
        fs::write(dir.join("in"), "a\r\nb\n").unwrap();
        assert_eq!(asked(&["-d", "@in", url], &dir).1, format!("POST {url} {form} [ab]"));
        assert_eq!(asked(&["--data-binary", "@in", url], &dir).1, format!("POST {url} {form} [a\r\nb\n]"));
        // Nothing is asked for where the command line is not understood
        for line in [&["-F", "f=@in", url][..], &["--cacert", "x", url], &[url, "https://e.test/y"], &[url, "-o"]] { assert_eq!(asked(line, &dir), (2, String::new())); }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn wget_sends_headers_and_writes_where_it_is_told() {
        let dir = temp_dir("wget");
        let mut sent = Vec::new();
        assert_eq!(http::run_wget_with(&args(&["-qO", "a", "--header=X-Key: 1", "https://e.test/f"]), &dir, |_, _, headers, _| { sent = headers.to_vec(); answer(200, b"new") }), 0);
        assert_eq!(sent, [("X-Key".to_string(), "1".to_string())]);
        assert_eq!(fs::read(dir.join("a")).unwrap(), b"new");
        assert_eq!(http::run_wget_with(&args(&["-qO-", "https://e.test/f"]), &dir, |_, _, _, _| answer(200, b"")), 0);
        assert!(!dir.join("f").exists() && !dir.join("-").exists());
        fs::write(dir.join("f"), "mine").unwrap();
        assert_eq!(http::run_wget_with(&args(&["-nc", "https://e.test/f"]), &dir, |_, _, _, _| unreachable!()), 0);
        assert_eq!(http::run_wget_with(&args(&["-r", "https://e.test/f"]), &dir, |_, _, _, _| unreachable!()), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn git_over_https_says_only_what_happened() {
        let dir = temp_dir("git");
        let (here, gone) = ("a".repeat(40), "b".repeat(40));
        fs::create_dir_all(dir.join(".git")).unwrap();
        let meta = format!(r#"{{"branches":{{"refs/heads/main":"{here}"}},"commits":{{"{here}":{{"raw":""}}}}}}"#);
        fs::write(dir.join(".git/chronolog.json"), &meta).unwrap();
        let url = "https://e.test/r.git";
        let refs = [http::pkt_line(format!("{here} refs/heads/main\0caps\n").as_bytes()), http::pkt_line(format!("{gone} refs/heads/next\n").as_bytes()), b"0000".to_vec()].concat();
        let mut serve = |_: &str, _: &str, _: &[(String, String)], _: http::Upload| answer(200, &refs);
        http::git_https_ls_remote_with(&args(&[url]), &dir, &mut serve).unwrap();
        assert_eq!(fs::read_to_string(dir.join(".git/chronolog.json")).unwrap(), meta);
        let error = http::git_https_fetch_with(&args(&[url]), &dir, &mut serve).unwrap_err();
        assert!(error.contains("refs/remotes/upstream/next") && !error.contains("upstream/main"), "{error}");
        let after = fs::read_to_string(dir.join(".git/chronolog.json")).unwrap();
        assert!(after.contains("refs/remotes/upstream/main") && !after.contains(&gone));

        // A clone takes the options' values for what they are, and leaves a directory with files alone
        let mut from = String::new();
        let _ = http::git_https_clone_with(&args(&["--depth", "1", "-b", "dev", "https://github.com/o/r.git", "new"]), &dir, |url, _, _| { from = url.to_string(); answer(404, b"") }, |_, _| Ok(0));
        assert_eq!(from, "https://codeload.github.com/o/r/tar.gz/dev");
        assert!(http::git_https_clone_with(&args(&["https://github.com/o/r", "."]), &dir, |_, _, _| unreachable!(), |_, _| Ok(0)).unwrap_err().contains("not an empty directory"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn curl_wget_and_pkt_lines() {
        let dir = temp_dir("http");
        let mock = |url: &str, m: &str, _h: &[(String, String)], _b: Option<&[u8]>| if url.contains("404") { answer(404, b"no") } else { answer(200, format!("ok:{m}").as_bytes()) };
        assert_eq!(http::run_curl_with(&["-s".into(), "-X".into(), "POST".into(), "-d".into(), "a".into(), "-o".into(), "c.txt".into(), "https://e.test/x".into()], &dir, mock), 0);
        assert_eq!(fs::read(dir.join("c.txt")).unwrap(), b"ok:POST");
        assert_eq!(http::run_curl_with(&["-f".into(), "https://e.test/404".into()], &dir, mock), 22);
        assert_eq!(http::run_wget_with(&["-q".into(), "-O".into(), "w.txt".into(), "https://e.test/y".into()], &dir, mock), 0);
        assert_eq!(fs::read(dir.join("w.txt")).unwrap(), b"ok:GET");

        let pkts = http::parse_pkt_lines(&[http::pkt_line(b"abc\n"), b"0000".to_vec()].concat());
        assert_eq!(pkts, vec![b"abc\n".to_vec()]);
        let _ = fs::remove_dir_all(&dir);
    }
}
