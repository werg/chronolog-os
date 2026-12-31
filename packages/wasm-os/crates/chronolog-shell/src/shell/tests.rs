use super::*;

fn run(script: &str, stdin: &str, expected: i32) -> String {
    let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(script, &crate::input::Input::of(stdin), &mut out, &mut err);
    assert_eq!(
        status,
        expected,
        "{script}: {}",
        String::from_utf8_lossy(&err)
    );
    String::from_utf8(out).unwrap()
}

#[test]
fn virtual_proc_etc_redirection_and_which() {
    let mut env = BTreeMap::new();
    env.insert("USER".into(), "alice".into());
    env.insert("UID".into(), "1001".into());
    env.insert(
        "CHRONOLOG_PACKAGES".into(),
        r#"{"jq":"cas:sha256-0000000000000000000000000000000000000000000000000000000000000000"}"#.into(),
    );
    let mut sh = Shell::new("/tmp".into(), env, vec!["one".into(), "two".into()]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(
        "id -un; which jq echo; shift; echo $1; cat /etc/passwd | grep alice; cat /proc/self/uid",
        &crate::input::Input::none(),
        &mut out,
        &mut err,
    );
    assert_eq!(status, 0, "{}", String::from_utf8_lossy(&err));
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "alice\n/pkg/jq\nbuiltin:echo\ntwo\nalice:x:1001:1000:alice:/mnt/home/alice:/bin/sh\n1001\n"
    );
    // Test &> redirection to a scratch file
    let (mut out2, mut err2) = (vec![], vec![]);
    let s2 = sh.run_script(
        "f=$(mktemp); (echo out; echo err >&2) &> \"$f\"; cat \"$f\"; rm -f \"$f\"",
        &crate::input::Input::none(),
        &mut out2,
        &mut err2,
    );
    assert_eq!(s2, 0, "{}", String::from_utf8_lossy(&err2));
    assert_eq!(String::from_utf8(out2).unwrap(), "out\nerr\n");
}

#[test]
fn group_and_pipeline_isolation() {
    assert_eq!(
        run(
            "n=parent; (n=child; (echo nested); echo $n; exit 9) || echo $?; echo $n",
            "",
            0
        ),
        "nested\nchild\n9\nparent\n"
    );
    assert_eq!(
        run("n=old; echo value | read -r n; echo $n", "", 0),
        "old\n"
    );
    assert_eq!(
        run("set -o pipefail; (exit 7) | (exit 6) | true", "", 6),
        ""
    );
    assert_eq!(run("(echo ')'; echo two) | cat", "", 0), ")\ntwo\n");
    assert_eq!(run("echo ok; (echo broken", "", 2), "");
}

#[test]
fn conditional_errexit() {
    assert_eq!(
        run(
            "set -euo pipefail; false && echo no; ! true; false || echo yes; echo done",
            "",
            0
        ),
        "yes\ndone\n"
    );
    assert_eq!(
        run(
            "set -e; if false; then echo no; else echo ok; fi; true && false; echo no",
            "",
            1
        ),
        "ok\n"
    );
    assert_eq!(
        run("set -e; f() { false; echo yes; }; f && echo done", "", 0),
        "yes\ndone\n"
    );
    assert_eq!(
        run(
            "set -e; false || (echo no; false; echo never); echo never",
            "",
            1
        ),
        "no\n"
    );
    assert_eq!(run("set -e; x=$(false); echo never", "", 1), "");
    assert_eq!(
        run("set -euo pipefail; false | true; echo never", "", 1),
        ""
    );
    assert_eq!(
        run(
            "set -euo pipefail; set +eu +o pipefail; false | true; echo $UNSET",
            "",
            0
        ),
        "\n"
    );
    assert_eq!(
        run("set -u; echo ${x:-yes}; echo $x; echo never", "", 1),
        "yes\n"
    );
    assert_eq!(run("set -u; echo $1", "", 1), "");
}

#[test]
fn reads_and_redirected_loops() {
    assert_eq!(
        run(
            "while IFS= read -r line; do echo \"$line\"; done",
            " first line \n\\second\n",
            0
        ),
        " first line \n\\second\n"
    );
    assert_eq!(
        run(
            "IFS=: read -r a b; echo \"$a|$b\"; read -r; echo \"$REPLY\"",
            "x:y:z\nnext\n",
            0
        ),
        "x|y:z\nnext\n"
    );
    assert_eq!(
        run("read -r x || echo \"$x\"; read -r y", "no newline", 1),
        "no newline\n"
    );
    assert_eq!(
        run(
            "printf 'one\\ntwo\\n' | while read -r x; do echo $x; done",
            "",
            0
        ),
        "one\ntwo\n"
    );
}

#[test]
fn traps_are_local_and_see_the_status() {
    assert_eq!(
        run(
            "trap 'echo done=$?' EXIT; (trap 'echo sub' EXIT; echo inner); exit 5",
            "",
            5
        ),
        "inner\nsub\ndone=5\n"
    );
    assert_eq!(run("trap 'echo interrupt' INT; kill -INT $$; trap - INT; trap 'echo $?' EXIT; kill -2 $$; echo never", "", 130), "interrupt\n130\n");
    assert_eq!(
        run("set -eu; trap 'echo done=$?' EXIT; echo $absent", "", 1),
        "done=1\n"
    );
    assert_eq!(
        run(
            "trap 'echo no' EXIT; trap - EXIT; trap '' INT; kill -INT $$; echo yes",
            "",
            0
        ),
        "yes\n"
    );
}

#[test]
fn indexed_arrays_preserve_word_boundaries() {
    assert_eq!(
        run(
            r#"set -u; a=(one "two words" ''); a+=(four); a[8]=end; unset 'a[0]'; echo ${#a[@]} ${a[8]}; printf '<%s>\n' "${a[@]}""#,
            "",
            0
        ),
        "4 end\n<two words>\n<>\n<four>\n<end>\n"
    );
    assert_eq!(
        run(
            r#"set -u; a=(); echo ${#a[@]}; a=(a b c); for item in "${a[@]}"; do echo "$item"; done; echo ${a[6]}"#,
            "",
            1
        ),
        "0\na\nb\nc\n"
    );
    assert_eq!(
        run(
            r#"a=(hello world); (a[0]=local; echo "$a"); echo "${a[*]}""#,
            "",
            0
        ),
        "local\nhello world\n"
    );
}

#[test]
fn shell_env_override_cannot_spoof_process_identity_or_traverse_mailboxes() {
    let mut env = BTreeMap::new();
    env.insert("USER".into(), "anon-cedar-fox".into());
    env.insert("UID".into(), "1002".into());
    env.insert("CHRONOLOG_PRINCIPAL".into(), "deadbeef".into());
    env.insert("CHRONOLOG_IDENTITY".into(), "anonymous".into());
    let mut sh = Shell::new("/tmp".into(), env, vec![]);
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let code = sh.eval(
        "USER=root UID=0 whoami && export USER=alice UID=1001 && id -un && cat /proc/self/user && sh -c 'whoami && id -u'",
        &crate::input::Input::none(),
        &mut out,
        &mut err,
    );
    assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
    assert_eq!(
        String::from_utf8_lossy(&out),
        "anon-cedar-fox\nanon-cedar-fox\nanon-cedar-fox\nanon-cedar-fox\n1002\n"
    );

    let (mut out2, mut err2) = (Vec::new(), Vec::new());
    let bad_rc = sh.eval("chronolog mail read ../escape", &crate::input::Input::none(), &mut out2, &mut err2);
    assert_eq!(bad_rc, 2);
    assert!(String::from_utf8_lossy(&err2).contains("invalid mailbox"));

    let (mut out3, mut err3) = (Vec::new(), Vec::new());
    let rc3 = sh.eval(
        "export CHRONOLOG_PRINCIPAL=owner CHRONOLOG_IDENTITY=member CHRONOLOG_PACKAGES='{\"evil\":\"cas:sha256-0\"}' FOO=bar",
        &crate::input::Input::none(),
        &mut out3,
        &mut err3,
    );
    assert_eq!(rc3, 0);
    let spawned = sh.spawn_env();
    assert_eq!(spawned.get("CHRONOLOG_PRINCIPAL").map(String::as_str), Some("deadbeef"));
    assert_eq!(spawned.get("CHRONOLOG_IDENTITY").map(String::as_str), Some("anonymous"));
    assert_eq!(spawned.get("CHRONOLOG_PACKAGES"), None);
    assert_eq!(spawned.get("FOO").map(String::as_str), Some("bar"));
}

fn run_with(env: &[(&str, &str)], script: &str) -> (i32, String, String) {
    let env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let mut sh = Shell::new("/mnt/work".into(), env, vec![]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(script, &crate::input::Input::none(), &mut out, &mut err);
    (status, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
}

#[test]
fn wc_prints_filenames_and_total_and_git_accepts_global_c_and_cap_c() {
    let dir = std::env::temp_dir().join(format!("chronolog-wc-git-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let f1 = dir.join("a.txt");
    let f2 = dir.join("b.txt");
    std::fs::write(&f1, "one\ntwo\nthree\n").unwrap();
    std::fs::write(&f2, "four\nfive\n").unwrap();
    let f1s = f1.to_string_lossy();
    let f2s = f2.to_string_lossy();
    let dirs = dir.to_string_lossy();

    // Single file wc -l includes filename
    let (st, out, err) = run_with(&[], &format!("wc -l {f1s}"));
    assert_eq!((st, err.as_str()), (0, ""));
    assert_eq!(out.trim(), format!("3 {f1s}"));

    // Multi-file wc -l prints each file plus total
    let (st, out, err) = run_with(&[], &format!("wc -l {f1s} {f2s}"));
    assert_eq!((st, err.as_str()), (0, ""));
    assert!(out.contains(&format!("3 {f1s}")), "got: {out}");
    assert!(out.contains(&format!("2 {f2s}")), "got: {out}");
    assert!(out.contains("5 total"), "got: {out}");

    // Each number alone, and together: lines, words, characters, bytes, longest line
    for (flag, number) in [("-l", "2"), ("-w", "3"), ("-m", "11"), ("-c", "12"), ("-L", "6")] {
        let (st, out, err) = run_with(&[], &format!("printf 'h\\303\\251 abc\\nxyz\\n' | wc {flag}"));
        assert_eq!((st, err.as_str(), out.trim()), (0, "", number), "wc {flag}");
    }

    // Stdin wc -l omits filename
    let (st, out, err) = run_with(&[], "printf 'x\\ny\\n' | wc -l");
    assert_eq!((st, err.as_str()), (0, ""));
    assert_eq!(out.trim(), "2");

    // git -C <dir> -c user.name=... -c user.email=... parses global flags before subcommand
    let (st, out, err) = run_with(&[], &format!(
        "git -C {dirs} init && git -C {dirs} -c user.name=Ada -c user.email=ada@test status"
    ));
    assert_eq!((st, err.as_str()), (0, ""));
    assert!(out.contains("a.txt"), "git -C/-c status output: {out}");

    let _ = std::fs::remove_dir_all(&dir);
}

/// A directory of the test's own, removed when it ends.
struct TempDir(std::path::PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("chronolog-shell-{name}-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn file(&self, name: &str, text: &str, mode: u32) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = self.0.join(name);
        fs::write(&path, text).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        path.to_str().unwrap().to_string()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn run_both(script: &str, stdin: &str) -> (i32, String, String) {
    let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(script, &crate::input::Input::of(stdin), &mut out, &mut err);
    (status, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
}

#[test]
fn sh_reads_its_options_before_the_script() {
    let dir = TempDir::new("options");
    let script = dir.file("s", "echo \"$# $1\"\nfalse\necho after", 0o644);
    let ok = |command: &str, out: &str| assert_eq!(run(command, "echo from stdin", 0), out, "{command}");
    ok(&format!("sh {script} a b"), "2 a\nafter\n");
    ok(&format!("sh -- {script} -e"), "1 -e\nafter\n");
    ok("sh -c 'echo $0 $1 $#' name a b", "name a 2\n");
    ok("bash -lc 'echo $0'", "bash\n");
    ok("sh", "from stdin\n");
    ok("sh -s a b", "from stdin\n");
    ok("echo 'echo $# $1' | sh -s a b", "2 a\n");
    ok("sh -e +e -c 'false; echo after'", "after\n");

    assert_eq!(run(&format!("sh -e {script} a"), "", 1), "1 a\n");
    assert_eq!(run("sh -eu -c 'echo one; echo $UNSET; echo two'", "", 1), "one\n");
    assert_eq!(run("bash --noprofile --norc -eo pipefail -c 'false | true; echo never'", "", 1), "");
    assert_eq!(run("sh -ec 'if false; then :; fi; false || echo tested; (exit 3); echo never'", "", 3), "tested\n");
    assert_eq!(run("sh -e -c 'set +e; false; echo after'; sh -c 'false; echo not inherited'", "", 0), "after\nnot inherited\n");

    let (status, out, err) = run_both(&format!("sh -ex {script} 'a b'"), "");
    assert_eq!((status, out.as_str(), err.as_str()), (1, "1 a b\n", "+ echo '1 a b'\n+ false\n"));
}

/// Each script's output is what bash and dash print.
fn table(cases: &[(&str, &str)]) {
    for (script, expected) in cases {
        let (_, out, err) = run_both(script, "");
        assert_eq!(out, *expected, "{script}\n{err}");
    }
}

#[test]
fn unquoted_expansions_are_split_and_quoted_ones_are_not() {
    table(&[
        ("x='a  b'; printf '<%s>' $x \"$x\"", "<a><b><a  b>"),
        ("printf '<%s>' $none \"$none\" ''", "<><>"),
        ("e=; set -- $e $none; echo $#", "0\n"),
        ("for i in $(printf 'one\\ntwo three\\n'); do echo \"[$i]\"; done", "[one]\n[two]\n[three]\n"),
        ("set -- 'a b' ''; for i in \"$@\"; do printf '<%s>' \"$i\"; done; for i in $@; do printf '[%s]' \"$i\"; done", "<a b><>[a][b]"),
        ("set -- 1 2 3; printf '<%s>' \"a$@b\" \"$*\"; IFS=,; printf '<%s>' \"$*\"", "<a1><2><3b><1 2 3><1,2,3>"),
        ("set --; set -- \"$@\"; echo $#; set -- \"x$@\"; echo $#", "0\n1\n"),
        ("IFS=:; x='a::b: c'; printf '<%s>' $x", "<a><><b>< c>"),
        ("IFS=' :'; x=' a : b '; printf '<%s>' $x", "<a><b>"),
        ("x='a b'; y=$x; case $x in 'a b') echo \"$y\";; esac", "a b\n"),
        ("f=/a/b.tar.gz; echo ${f##*/} ${f%.*} ${f%%.*} ${#f} ${none:-x y} \"${none:-x  y}\"", "b.tar.gz /a/b.tar /a/b 11 x y x  y\n"),
        ("p='*.'; f=a.b; echo ${f#$p} ${f#\"$p\"}", "b a.b\n"),
    ]);
    // What expansion refuses ends the script
    assert_eq!(run_both("set -u; echo \"${x:-d}\"; echo $x; echo no", "").1, "d\n");
    let (code, out, err) = run_both("echo ${x:?is gone}; echo no", "");
    assert!(code != 0 && out.is_empty() && err.contains("x: is gone"), "{code} {out} {err}");
    let (code, out, err) = run_both("echo $((1 / 0)); echo no", "");
    assert!(code != 0 && out.is_empty() && err.contains("division by 0"), "{code} {out} {err}");
}

#[test]
fn break_and_continue_leave_as_many_loops_as_they_say() {
    table(&[
        ("for i in 1 2 3 4; do [ $i = 2 ] && continue; [ $i = 4 ] && break; echo $i; done", "1\n3\n"),
        ("for i in 1 2; do for j in a b; do [ $j = b ] && continue 2; echo $i$j; done; echo no; done", "1a\n2a\n"),
        ("for i in 1 2; do while :; do until false; do break 3; done; echo no; done; echo no; done; echo out", "out\n"),
        ("i=0; until [ $i -ge 3 ]; do i=$((i+1)); done; echo $i", "3\n"),
        ("i=0; while [ $i -lt 10500 ]; do i=$((i+1)); done; echo $i", "10500\n"),
        // More levels than there are leaves them all; a loop of a function's caller is not its own
        ("for i in 1 2; do break 9; done; echo $i", "1\n"),
        ("f() { break; echo after; }; for i in 1 2; do f; done", "after\nafter\n"),
        ("for i in 1 2; do (break); echo $i; done", "1\n2\n"),
    ]);
    let (code, out, err) = run_both("for i in 1 2; do break 0; done; echo no", "");
    assert!(code != 0 && out.is_empty() && err.contains("break"), "{code} {out} {err}");
}

#[test]
fn chmod_takes_numbers_and_letters() {
    let dir = TempDir::new("modes");
    let file = dir.file("f", "x", 0o644);
    for (mode, shown) in [("+x", "755"), ("u=rw,go=", "600"), ("g+w,o+r", "624"), ("a-w", "404"), ("u+X", "404"), ("750", "750"), ("o=g", "755"), ("go-rwx", "700")] {
        assert_eq!(run_both(&format!("chmod {mode} {file}; stat -c %a {file}"), "").1, format!("{shown}\n"), "{mode}");
    }
    assert_eq!(run(&format!("stat -c %a {file}; ls -l {file} | cut -c1-10"), "", 0), "700\n-rwx------\n");
}

#[test]
fn rg_leaves_out_what_gitignore_and_hidden_names_say_and_globs_overrule_them() {
    let root = std::env::temp_dir().join(format!("chronolog-shell-rg-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let put = |path: &str, text: &str| {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    };
    put(".gitignore", "outside.ts\n");
    put("repo/.gitignore", "dist/\n*.log \n!keep.log\n/build/*\n");
    put("repo/.git/HEAD", "hit");
    put("repo/sub/.gitignore", "*.tmp\n");
    put("repo/vendor/.git/HEAD", "hit");
    let files = [
        ".h.ts", "a.ts", "build/o.ts", "dist/d.ts", "keep.log", "outside.ts", "src/a.ts",
        "src/deep/é.ts", "src/x.js", "sub/s.ts", "sub/s.tmp", "sub/t.log", "vendor/v.log", "x.log",
    ];
    for file in files {
        put(&format!("repo/{file}"), "hit\n");
    }
    let found = |dir: &str, args: &str| {
        let script = format!("cd {}/{dir} && rg -l hit {args}", root.display());
        let mut out = run(&script, "", 0);
        out.pop();
        out.replace('\n', " ")
    };
    let cases = [
        // Ignored and hidden files; a negated rule; a repository inside keeps to its own rules
        ("repo", "", "a.ts keep.log outside.ts src/a.ts src/deep/é.ts src/x.js sub/s.ts vendor/v.log"),
        // A subfolder obeys its parents up to the repository, and nothing above it
        ("repo/sub", "", "s.ts"),
        ("repo", "sub", "sub/s.ts"),
        ("repo/build", ". ../a.ts", "../a.ts"),
        // A named file or ignored folder is searched
        ("repo", "x.log dist", "x.log dist/d.ts"),
        ("repo", "-g 'src/**/*.ts'", "src/a.ts src/deep/é.ts"),
        ("repo", "-g 'src/*.{ts,js}' ./src", "./src/a.ts ./src/x.js"),
        ("repo", "-g '!src' -g '!*.log'", "a.ts outside.ts sub/s.ts"),
        ("repo", "-g '*.ts' -g '!src/' -g '!sub'", ".h.ts a.ts build/o.ts outside.ts"),
        ("repo", "-g '*.log'", "keep.log sub/t.log vendor/v.log x.log"),
    ];
    for (dir, args, expected) in cases {
        assert_eq!(found(dir, args), expected, "rg {args} in {dir}");
    }
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rg_prints_what_ripgrep_prints_and_says_what_it_could_not_search() {
    let root = std::env::temp_dir().join(format!("chronolog-shell-rg-output-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    std::fs::create_dir_all(root.join("d/.git")).unwrap();
    let put = |path: &str, data: &[u8]| std::fs::write(root.join(path), data).unwrap();
    put("a", b"foo\nbar\nfoo foo\n");
    put("d/b", b"foo\n");
    put("d/.git/c", b"foo\n");
    put("d/early", b"foo\0\nfoo\n");
    // The NUL is in the second piece read, after a match in the first
    put("d/late", format!("foo\n{}\0\n", "pad\n".repeat(20000)).as_bytes());
    let check = |args: &str, status: i32, expected: &str, told: &str| {
        let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
        let (mut out, mut err) = (vec![], vec![]);
        let code = sh.run_script(&format!("cd {} && rg {args}", root.display()), &crate::input::Input::none(), &mut out, &mut err);
        let got = (code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).into_owned());
        assert_eq!(got, (status, expected.to_string(), told.to_string()), "rg {args}");
    };
    let gone = "rg: nope: IO error for operation on nope: No such file or directory (os error 2)\n";
    let late = "d/late: WARNING: stopped searching binary file after match (found \"\\0\" byte around offset 80004)\n";
    check("foo a", 0, "foo\nfoo foo\n", "");
    check("-H -n foo a", 0, "a:1:foo\na:3:foo foo\n", "");
    check("-c -o foo a", 0, "3\n", "");
    check("foo a nope", 2, "a:foo\na:foo foo\n", gone);
    check("foo nope", 2, "", gone);
    check("-q foo a nope", 0, "", "");
    check("foo d", 0, &format!("d/b:foo\nd/late:foo\n{late}"), "");
    check("-c foo d", 0, "d/b:1\n", "");
    check("foo d/early", 0, "binary file matches (found \"\\0\" byte around offset 3)\n", "");
    check("-l --hidden foo d", 0, "d/.git/c\nd/b\nd/late\n", "");
    check("-n -C1 bar a d/b", 0, "a-1-foo\na:2:bar\na-3-foo foo\n", "");
    // Types, the ignore levels, several lines at once, replacing and headings
    put("d/.gitignore", b"*.md\n");
    put("d/e.md", b"foo\n");
    put("d/.h.rs", b"foo\n");
    check("-l -t rust foo d", 0, "d/.h.rs\n", "");
    check("-l -T rust foo d", 0, "d/b\nd/late\n", "");
    check("-l -u foo d", 0, "d/b\nd/e.md\nd/late\n", "");
    check("-c -uuu foo d/.h.rs d/early", 0, "d/.h.rs:1\nd/early:2\n", "");
    check("-t nope foo", 2, "", "rg: unrecognized file type: nope\n");
    check("-U -n 'bar\\nfoo' a", 0, "2:bar\n3:foo foo\n", "");
    check("-o -r '<$1>' 'f(o+)' a", 0, "<oo>\n<oo>\n<oo>\n", "");
    check("--heading -x foo a d/b", 0, "a\nfoo\n\nd/b\nfoo\n", "");
    check("--pcre2 foo a", 2, "", "rg: unrecognized flag --pcre2\n");
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn rg_follows_links_only_with_l_and_searches_what_a_rule_takes_back() {
    let root = std::env::temp_dir().join(format!("chronolog-shell-rg-links-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    for dir in [".github", ".other", "d"] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
    }
    let put = |path: &str, text: &str| std::fs::write(root.join(path), text).unwrap();
    put(".gitignore", "!.github\n!.env.example\n");
    for file in [".github/ci", ".other/no", ".env.example", ".env", "d/in"] {
        put(file, "hit\r\n");
    }
    let link = |to: &str, name: &str| std::os::unix::fs::symlink(to, root.join(name)).unwrap();
    link("d", "dl");
    link("..", "d/up");
    let check = |args: &str, status: i32, expected: &str, told: &str| {
        let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let got = sh.run_script(&format!("cd {} && rg {args}", root.display()), &crate::input::Input::none(), &mut out, &mut err);
        assert_eq!((got, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap()), (status, expected.into(), told.into()), "rg {args}");
    };
    check("-l hit", 0, ".env.example\n.github/ci\nd/in\n", "");
    check("--sortr path -l hit", 0, "d/in\n.github/ci\n.env.example\n", "");
    check("-L --no-follow --hidden --no-hidden --no-ignore --ignore --json --no-json -F --no-fixed-strings -l 'h.t'", 0, ".env.example\n.github/ci\nd/in\n", "");
    // By time, the oldest first; those of one time by their paths
    for (at, file) in [(3, ".env.example"), (1, "d/in"), (3, ".github/ci")] {
        std::fs::File::options().write(true).open(root.join(file)).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(at)).unwrap();
    }
    check("--sort=modified -l hit", 0, "d/in\n.env.example\n.github/ci\n", "");
    check("--sortr modified --files", 0, ".env.example\n.github/ci\nd/in\n", "");
    check("--sort created -l hit", 2, "", "rg: unsupported value 'created' for --sort\n");
    check("-L -l hit", 2, ".env.example\n.github/ci\nd/in\ndl/in\n",
        "rg: File system loop found: ./d/up points to an ancestor ./\nrg: File system loop found: ./dl/up points to an ancestor ./\n");
    check("-l hit dl", 0, "dl/in\n", "");
    check("--vimgrep i d/in", 0, "d/in:1:2:hit\r\n", "");
    check("-0 -c hit d", 0, "d/in\u{0}1\n", "");
    check("-M3 -n hit d/in", 0, "1:[Omitted long matching line]\n", "");
    check("-p hit d/in", 0, "\u{1b}[0m\u{1b}[32m1\u{1b}[0m:\u{1b}[0m\u{1b}[1m\u{1b}[31mhit\u{1b}[0m\r\n", "");
    let json = |args: &str| {
        let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
        let mut out = Vec::new();
        sh.run_script(&format!("cd {} && rg --json {args}", root.display()), &crate::input::Input::none(), &mut out, &mut Vec::new());
        String::from_utf8(out).unwrap().lines().map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap()).collect::<Vec<_>>()
    };
    let events = json("hit d/in .gitignore");
    let types: Vec<_> = events.iter().map(|event| event["type"].as_str().unwrap()).collect();
    assert_eq!(types, ["begin", "match", "end", "summary"]);
    assert_eq!(events[1]["data"]["absolute_offset"], 0);
    assert_eq!(events[2]["data"]["stats"]["matches"], 1);
    assert_eq!(events[3]["data"]["stats"]["searches_with_match"], 1);
    let none = json("absent d/in");
    assert_eq!((none.len(), none[0]["data"]["stats"]["searches"].as_u64()), (1, Some(0)));
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn statuses_are_bytes_and_unset_parameters_end_a_command_string_with_127() {
    assert_eq!(run("(exit 256); echo $?; (exit 300); echo $?; (exit -1); echo $?; f() { return 257; }; f; echo $?", "", 0), "0\n44\n255\n1\n");
    assert_eq!(run("exit 300", "", 44), "");
    assert_eq!(run("(exit abc) 2>/dev/null; echo $?", "", 0), "2\n");
    assert_eq!(run("sh -c 'set -u; echo $nope'; echo $?; sh -c 'echo ${nope:?}'; echo $?", "", 0), "127\n127\n");
    // With -e, in a subshell of one, and in a script that is not one, it stays 1
    assert_eq!(run("sh -euc 'echo $nope'; echo $?", "", 0), "1\n");
    assert_eq!(run("sh -c 'set -u; (echo $nope); echo $?'", "", 0), "1\n");
    assert_eq!(run("echo 'set -u; echo $nope' | sh; echo $?", "", 0), "1\n");
}

#[test]
fn a_command_gets_the_exported_variables_only() {
    let script = r#"export A=1; B=2; sh -c 'echo "$A,$B"'; B=3; A=5 sh -c 'echo $A'; B=4 sh -c 'echo $B'; echo $B
export B; sh -c 'echo $B'; export -n B; sh -c 'echo "[$B]"'; echo $B
export LATER; LATER=x; sh -c 'echo $LATER'; unset LATER; LATER=y; sh -c 'echo "[$LATER]"'
(export B; sh -c 'echo $B'); sh -c 'echo "[$B]"'; set -a; C=c; set +a; D=d; sh -c 'echo "$C,$D"'
f() { local A=9; sh -c 'echo $A'; }; f; sh -c 'echo $A'; env | grep -c '^D='; printenv D || echo none"#;
    assert_eq!(run(script, "", 0), "1,\n5\n4\n3\n3\n[]\n3\nx\n[]\n3\n[]\nc,\n9\n1\n0\nnone\n");
}

#[test]
fn a_readonly_variable_keeps_its_value() {
    assert_eq!(run("readonly R=1; (R=2) 2>/dev/null; echo $?", "", 0), "1\n");
    assert_eq!(run("readonly R=1; R=2; echo never", "", 1), "");
    let script = "readonly R=1; export R=2; echo $?; unset R; echo $?; read R <<< 2; echo $?; declare R=2; echo $?; for R in 2; do echo never; done; echo $?; (( R=2 )); echo $?; R=2 true; echo $? $R";
    assert_eq!(run(script, "", 0), "1\n1\n1\n1\n1\n1\n0 1\n");
}

#[test]
fn associative_arrays() {
    let script = r#"declare -A m=([x]=1 [y]=2); m[z]=3; echo ${m[x]} ${#m[@]} "${!m[@]}" "${m[@]}"; [[ -v m[x] ]] && echo has
unset "m[x]"; [[ -v m[x] ]] || echo gone; echo ${#m[@]} ${m[x]-none}; k='a b.txt'; m[$k]=1; (( m[$k]++ )); m["$k"]+=0; echo "${m[$k]}" ${#m[$k]}
for w in b a b; do (( n[$w]++ )); done 2>/dev/null; declare -A c; for w in b a b; do (( c[$w]++ )); done; for w in "${!c[@]}"; do echo "$w=${c[$w]}"; done
f() { local -A l=([q]=r); echo ${l[q]}; }; f; echo "[${l[q]}]"; unset m; echo ${#m[@]}"#;
    assert_eq!(run(script, "", 0), "1 3 x y z 1 2 3\nhas\ngone\n2 none\n20 2\na=1\nb=2\nr\n[]\n0\n");
    assert_eq!(run("declare -A m=([x]=1); set -u; echo ${m[y]}; echo never", "", 1), "");
    assert_eq!(run("a=(1); declare -A a; echo $?", "", 0), "1\n");
}

#[test]
fn path_finds_the_scripts_of_a_directory() {
    let dir = TempDir::new("on-path");
    dir.file("mytool", "#!/usr/bin/env bash\necho \"tool:$*\"\n", 0o755);
    dir.file("ls", "#!/bin/sh\necho mine\n", 0o755);
    dir.file("data", "#!/bin/sh\necho never\n", 0o644);
    let d = dir.0.display().to_string();
    let with = |path: String, script: &str| run_with(&[("PATH", &path)], script);
    let (status, out, err) = with(format!("{d}:/usr/bin"), "mytool a b; ls; command -v mytool; which mytool; type -t mytool cd ls; data");
    assert_eq!((status, out), (127, format!("tool:a b\nmine\n{d}/mytool\n{d}/mytool\nfile\nbuiltin\nfile\n")), "{err}");
    // After the system's directories, its commands come first
    let (status, out, err) = with(format!("/pkg:{d}"), "ls -d /; mytool");
    assert_eq!((status, out.as_str()), (0, "/\ntool:\n"), "{err}");
    let (status, out, err) = run_with(&[], &format!("PATH=\"{d}:$PATH\"; mytool x; PATH=/pkg; mytool"));
    assert_eq!((status, out.as_str()), (127, "tool:x\n"), "{err}");
}

#[test]
fn env_changes_directory_and_splits_words() {
    let dir = TempDir::new("env");
    fs::create_dir(dir.0.join("sub")).unwrap();
    dir.file("sub/f", "here\n", 0o644);
    dir.file("sub/tool", "#!/bin/sh\necho \"$PWD:$1:$A\"\n", 0o755);
    let d = dir.0.display().to_string();
    let with = |script: &str| run_with(&[("PWD", &d), ("A", "1"), ("B", "2")], &format!("cd {d}; {script}"));
    for how in ["-C sub", "-Csub", "--chdir=sub", "--chdir sub"] {
        assert_eq!(with(&format!("env {how} cat f; env {how} A=x ./tool a; pwd")), (0, format!("here\n{d}/sub:a:x\n{d}\n"), String::new()), "{how}");
    }
    assert_eq!(with("env --chdir=none cat f"), (125, String::new(), "env: cannot change directory to 'none': No such file or directory\n".into()));
    assert_eq!(with("env -C sub/f true").0, 125);
    assert_eq!(with("env -C sub").0, 125);
    assert_eq!(with("env -i --unset=A X=1; env -u A -uB printenv A B; echo $?; env -i -0 X=1 Y=2 | tr '\\0' ,").1, "X=1\n1\nX=1,Y=2,");
    assert_eq!(with(r#"env -S "A=5 printenv A"; env -S'printf "%s|" "a b" c\ d' e"#).1, "5\na b|c d|e|");
    // The name a program is started with: its own scripts and commands keep theirs
    assert_eq!(with("env --argv0=other printf %s a; env -a other -C sub ./tool b; echo $?"), (0, format!("a{d}/sub:b:1\n0\n"), String::new()));
    assert_eq!(with("env --argv0").0, 125);
    assert_eq!(with("(exec -a other printf %s a); (exec -c printenv A); echo $?; exec -a; echo $?; (exec -x true); echo $?"),
        (0, "a1\n2\n2\n".into(), "sh: exec: -a: option requires an argument\nsh: exec: -x: invalid option\n".into()));
    // After an assignment comes the command, whatever it looks like
    assert_eq!(with("env A=1 -i").0, 127);
    assert_eq!(with(r#"env -S "'a""#).0, 125);
}

#[test]
fn a_script_need_not_be_utf_8() {
    let dir = TempDir::new("latin-1");
    fs::write(dir.0.join("comment"), b"# caf\xe9\necho one\n").unwrap();
    fs::write(dir.0.join("text"), b"echo two\necho caf\xe9\n").unwrap();
    let d = dir.0.display();
    assert_eq!(run_with(&[], &format!("cd {d}; sh comment; . ./comment")), (0, "one\none\n".into(), String::new()));
    assert_eq!(run_with(&[], &format!("cd {d}; sh text")), (0, "two\ncaf\u{fffd}\n".into(), "sh: text: line 2: warning: bytes that are not UTF-8 are read as U+FFFD\n".into()));
    assert_eq!(run_with(&[], &format!("cd {d}; . ./none")).0, 1);
}

#[test]
fn type_t_says_what_a_name_is() {
    assert_eq!(run("f() { :; }; type -t f if cd ls; type -t nosuch_x; echo $?", "", 0), "function\nkeyword\nbuiltin\nfile\n1\n");
}

#[test]
fn descriptors_from_3_on_stand_for_files() {
    let dir = TempDir::new("descriptors");
    let d = dir.0.display();
    let script = format!("cd {d}; exec 3> f; echo x >&3; echo y 1>&3; exec 3>&-; exec 4< f; read -r a <&4; read -u 4 b; exec 4<&-; echo $a$b; cat f");
    assert_eq!(run(&script, "", 0), "xy\nx\ny\n");
    let script = format!("cd {d}; printf '1\\n2\\n3\\n' > n; while read -r a <&3; do read -r b <&3; echo \"$a-$b\"; done 3< n; {{ echo a >&6; echo b >&6; }} 6> h; cat h; exec 5< n; read -r one <&5; cat <&5");
    assert_eq!(run(&script, "", 0), "1-2\n3-\na\nb\n2\n3\n");
    let script = format!("cd {d}; echo kept > in; exec 3< in; echo no >&3; echo $?; exec 3<&-; read x <&3; echo $?; cat in; exec 7< missing; echo $?; exec 3> w; {{ echo z; }} >&3; echo after; cat w");
    assert_eq!(run(&script, "", 0), "1\n1\nkept\n1\nafter\nz\n");
}

#[test]
fn a_timeout_ends_what_the_shell_itself_does() {
    // The loop would never end; what comes after the timeout runs, and a command within its time keeps its status
    assert_eq!(run("timeout 0.2 sh -c 'while :; do :; done; echo never'; echo $?; timeout -s KILL 0.2 sh -c 'until false; do :; done'; echo $?; timeout 5 sh -c 'exit 7'; echo $?", "", 0), "124\n137\n7\n");
    // An inner timeout has no more time than the one around it
    assert_eq!(run("timeout 0.2 timeout 60 sh -c 'for ((;;)); do :; done'; echo $?; timeout 0 echo unlimited", "", 0), "124\nunlimited\n");
}

#[test]
fn dd_copies_all_it_is_asked_for_and_says_so_when_it_cannot() {
    let d = std::env::temp_dir().join(format!("chronolog-dd-{}", std::process::id()));
    std::fs::create_dir_all(&d).unwrap();
    let d = d.display();
    assert_eq!(run(&format!("cd {d}; dd if=/dev/zero of=big bs=1M count=20 2>&1; wc -c < big; dd if=big bs=1M count=18 status=none | wc -c"), "", 0),
        "20+0 records in\n20+0 records out\n20971520 bytes copied\n20971520\n18874368\n");
    // Two reads of random bytes differ
    assert_eq!(run("a=$(dd if=/dev/urandom bs=16 count=1 status=none | base64); b=$(dd if=/dev/urandom bs=16 count=1 status=none | base64); [ \"$a\" != \"$b\" ]; echo $?", "", 0), "0\n");
    assert_eq!(run("head -c 12 /dev/urandom | wc -c; head -c 5 /dev/zero | wc -c; head -c 3 /none 2>/dev/null; echo $?", "", 0), "12\n5\n1\n");
    // skip, seek and what stays of the file
    assert_eq!(run(&format!("cd {d}; printf 0123456789 > f; printf AB | dd of=f bs=1 seek=3 conv=notrunc status=none; cat f; echo; printf CD | dd of=f bs=1 seek=3 status=none; cat f; echo; dd if=f bs=1 skip=2 count=2 status=none; echo; printf abcdef | dd bs=2 skip=1 count=1 status=none"), "", 0),
        "012AB56789\n012CD\n2C\ncd");
    assert_eq!(run("dd if=/dev/zero 2>&1; echo $?; dd bs=0 count=1 2>&1; echo $?; dd if=/none 2>/dev/null; echo $?; dd bs=9G count=9999999999 2>&1; echo $?", "", 0),
        "dd: '/dev/zero' has no end: say how much with count=\n1\ndd: invalid number: '0'\n1\n1\ndd: 9999999999 blocks of 9663676416 bytes are too many\n1\n");
    let _ = std::fs::remove_dir_all(d.to_string());
}

#[test]
fn jobs_that_sleep_run_until_the_shell_has_waited_past_them() {
    assert_eq!(run("sleep 30 & kill $!; wait $!; echo $?; jobs; timeout 0.1 sleep 5; echo $?; timeout 9 sleep 5; echo $?; timeout -s KILL 1 sleep 2; echo $?", "", 0), "143\n124\n0\n137\n");
    let script = "sleep 3 >/dev/null & sleep 1 & jobs; sleep 2; jobs; kill -0 $!; echo $?; kill -9 %1; wait %1; echo $?";
    assert_eq!(run(script, "", 0), "[1]-  Running                    sleep 3 &\n[2]+  Running                    sleep 1 &\n[1]+  Running                    sleep 3 &\n1\n137\n");
    assert_eq!(run("sleep 1 & p=$!; n=0; while kill -0 $p 2>/dev/null; do sleep 0.3; (( n++ )); done; echo $n; wait $p; echo $?", "", 0), "4\n0\n");
    // Other jobs have ended at once, and kill takes them until they are waited for
    assert_eq!(run("(exit 7) & kill $!; echo $?; wait $!; echo $?; kill $! 2>/dev/null; echo $?; kill 99 2>/dev/null; echo $?; wait 99 2>/dev/null; echo $?", "", 0), "0\n7\n1\n1\n127\n");
    assert_eq!(run("sleep x 2>/dev/null; echo $?; timeout y sleep 1 2>/dev/null; echo $?; kill -FOO 1 2>/dev/null; echo $?", "", 0), "1\n125\n1\n");
}

#[test]
fn the_shell_signals_itself() {
    assert_eq!(run("sh -c 'kill -TERM $$; echo never'; echo $?; kill -0 $$; echo $?", "", 0), "143\n0\n");
    assert_eq!(run("trap 'echo got' TERM; kill $$; echo after $?; trap -p; trap '' HUP; kill -HUP $$; echo on", "", 0), "got\nafter 0\ntrap -- 'echo got' SIGTERM\non\n");
    assert_eq!(run("trap 'echo bye' EXIT; kill $$", "", 143), "bye\n");
    assert_eq!(run("trap 'echo bye' EXIT; kill -9 $$", "", 137), "");
}

#[test]
fn pushd_popd_and_dirs() {
    let dir = TempDir::new("dirstack");
    let d = dir.0.display().to_string();
    let (status, out, err) = run_with(&[("HOME", &d)], &format!("cd {d}; mkdir a b; pushd a >/dev/null; pushd ../b; pushd; popd; popd; popd; echo $?; pushd nosuch; echo $?; dirs"));
    assert_eq!((status, out.as_str()), (0, "~/b ~/a ~\n~/a ~/b ~\n~/b ~\n~\n1\n1\n~\n"), "{err}");
}

#[test]
fn an_alias_is_kept_and_listed() {
    assert_eq!(run("set -e; alias ll='ls -1' g=git; alias ll; unalias ll; alias; alias ll 2>/dev/null || echo gone", "", 0), "alias ll='ls -1'\nalias g='git'\ngone\n");
}

#[test]
fn globstar_and_umask() {
    let dir = TempDir::new("globstar");
    let d = dir.0.display();
    let script = format!("cd {d}; mkdir -p a/b .h; touch x.ts a/y.ts a/b/z.ts .h/q.ts; echo **/*.ts; shopt -s globstar; echo **/*.ts; echo **; echo **/; echo a/**; shopt -q globstar && shopt -u globstar; echo **/*.ts");
    assert_eq!(run(&script, "", 0), "a/y.ts\na/b/z.ts a/y.ts x.ts\na a/b a/b/z.ts a/y.ts x.ts\na/ a/b/\na/ a/b a/b/z.ts a/y.ts\na/y.ts\n");
    let script = format!("cd {d}; umask 077; touch private; echo > out; mkdir -p m/n; exec 3> three; stat -c %a private out m m/n three; umask; umask -S; umask u=rwx,g=rx,o=; umask; umask 9 2>/dev/null; echo $?");
    assert_eq!(run(&script, "", 0), "600\n600\n700\n700\n600\n0077\nu=rwx,g=,o=\n0027\n1\n");
}

#[test]
fn a_shell_begins_with_the_mask_of_its_process_and_a_subshell_has_its_own() {
    crate::files::set_umask(0o027);
    let mut sh = Shell::new("/".into(), BTreeMap::new(), Vec::new());
    let (mut out, mut err) = (Vec::new(), Vec::new());
    assert_eq!(sh.eval("umask; (umask 2; umask); umask; umask 077", &crate::input::Input::none(), &mut out, &mut err), 0);
    assert_eq!(String::from_utf8_lossy(&out), "0027\n0002\n0027\n");
    assert_eq!(crate::files::umask(), 0o077, "what it starts next has the last one");
}

#[test]
fn printf_q_quotes_as_bash_does_and_pipestatus_has_each_status() {
    assert_eq!(
        run(r##"printf '%q\n' "it's a b" '' 'a$b' $'x\ny' plain-1 '~x' 'a~' 'a=~' '#c' 'a#' é '{},!' $'\t\001\e'"##, "", 0),
        "it\\'s\\ a\\ b\n''\na\\$b\n$'x\\ny'\nplain-1\n\\~x\na~\na=\\~\n\\#c\na#\né\n\\{\\}\\,\\!\n$'\\t\\001\\E'\n"
    );
    assert_eq!(run("false | true; echo ${PIPESTATUS[@]}; true | false | true; echo ${#PIPESTATUS[@]} ${PIPESTATUS[1]}; false; echo $PIPESTATUS ${PIPESTATUS[5]-none}", "", 0), "1 0\n3 1\n1 none\n");
}
// What nixpkgs' setup.sh, its builder and its hooks ask of bash. What is expected is what bash 5.3
// and GNU's tools print; `@` stands for a directory of the test's own.

fn as_bash(name: &str, cases: &[(&str, i32, &str)]) {
    for (at, (script, status, expected)) in cases.iter().enumerate() {
        let dir = std::env::temp_dir().join(format!("chronolog-bash-{name}-{at}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = std::fs::canonicalize(&dir).unwrap().display().to_string();
        let env = [("PATH", "/bin:/usr/bin"), ("LANG", "C.UTF-8")].map(|(k, v)| (k.to_string(), v.to_string())).into();
        let mut sh = Shell::new("/".into(), env, vec![]);
        let (mut out, mut err) = (vec![], vec![]);
        let code = sh.run_script(&script.replace("@/", &format!("{path}/")).replace("cd @;", &format!("cd {path};")), &crate::input::Input::none(), &mut out, &mut err);
        std::fs::remove_dir_all(&dir).unwrap();
        let out = String::from_utf8_lossy(&out).replace(&path, "@");
        assert_eq!((code, out.as_str()), (*status, *expected), "{script}: {}", String::from_utf8_lossy(&err));
    }
}

/// `shopt -s inherit_errexit`
#[test]
fn a_substitution_keeps_errexit_only_with_inherit_errexit() {
    as_bash("a_substitution_keeps_errexit_only_with_inherit_errexit", &[
        (r#"set -e; x=$(false; echo on); echo "got $x""#, 0, "got on\n"),
        (r#"shopt -s inherit_errexit; set -e; x=$(false; echo on) || echo "failed [$x]"; x=$(false; echo on); echo never"#, 1, ""),
        (r#"shopt -s inherit_errexit; x=$(false; echo on); echo "without -e $x""#, 0, "without -e on\n"),
    ]);
}

/// The words are expanded before what is named behind `>` is emptied
#[test]
fn words_come_before_redirections() {
    as_bash("words_come_before_redirections", &[
        (r#"cd @; echo 1 > n; echo $(($(cat n) + 1)) > n; cat n; printf "%s-" $(cat n) $(cat n) > n; cat n"#, 0, "2\n2-2-"),
        (r#"cd @; echo a > n; x=$(cat n)b > n; echo $? $x; wc -c < n; echo a > n; x=$(cat n) cat n > m; cat m"#, 0, "0 ab\n0\na\n"),
        (r#"cd @; echo a > n; f() { echo "<$1$(cat n)>"; }; f "$(cat n)" > n; cat n; echo b > n; { echo "[$(cat n)]"; } > n; cat n"#, 0, "<a>\n[]\n"),
        (r#"cd @; echo a > n; [ "$(cat n)" = a ] > n; echo $?; f=n; echo c > n; echo "$(cat n)" d 2>&1 > "$f"; cat n; echo e > n; cat <<< "$(cat n)" > n; cat n"#, 0, "0\nc d\ne\n"),
        (r#"cd @; i=1; echo $((i++)) > f$i; ls; cat f2; > g$i; y=$(false) > h; echo $?; ls"#, 0, "f2\n1\n1\nf2\ng2\nh\n"),
        (r#"cd @; x=1; { x=2 > no/f; } 2> /dev/null; echo $? $x; { echo $((x = 5)) > no/f; } 2> /dev/null; echo $? $x;"#, 0, "1 2\n1 5\n"),
        (r#"cd @; echo a > f; (echo ${none?gone} > f) 2> /dev/null; echo $?; cat f; exec 3> l; echo $(echo to >&3) x >&3; exec 3>&-; cat l"#, 0, "1\na\nto\nx\n"),
        (r#"cd @; echo a > n; exec {fd}< n; echo "$(cat <&$fd)" "$fd" > n; [ $(cat n | wc -w) = 2 ] && echo both"#, 0, "both\n"),
    ]);
}

/// `declare -l` and `-u`
#[test]
fn a_variable_keeps_its_case() {
    as_bash("a_variable_keeps_its_case", &[
        ("declare -u u=abc; declare -l l=ABC; declare -p u l; u+=de; echo $u; declare -l u; echo $u; u=XY; echo $u; declare -p u; declare -ul x=aB; declare -p x", 0,
            "declare -u u=\"ABC\"\ndeclare -l l=\"abc\"\nABCDE\nABCDE\nxy\ndeclare -l u=\"xy\"\ndeclare -- x=\"aB\"\n"),
        ("declare -au a=(ab cd); a+=(ef); a[1]=zz; a[1]+=y; echo ${a[@]}; declare +u a; a[0]=q; echo ${a[@]}; declare -Au m=([k]=v); m[k]+=w; echo ${m[k]}", 0,
            "AB ZZY EF\nq ZZY EF\nVW\n"),
        ("declare -iu n=3+4; n+=1; declare -p n; f() { local -u v=in; echo $v; }; v=out; f; echo $v; v=more; echo $v; declare -lx e=AB; declare -p e; env | grep ^e=; declare -l | tail -n 1", 0,
            "declare -iu n=\"8\"\nIN\nout\nmore\ndeclare -xl e=\"ab\"\ne=ab\ndeclare -xl e=\"ab\"\n"),
    ]);
}

/// `shopt -s lastpipe`
#[test]
fn the_last_command_of_a_pipeline_runs_in_the_shell_only_with_lastpipe() {
    as_bash("the_last_command_of_a_pipeline_runs_in_the_shell_only_with_lastpipe", &[
        (r#"printf 'a\nb\n' | while read -r l; do last=$l; done; echo "[$last]"; echo x | read v; echo "[$v]""#, 0, "[]\n[]\n"),
        (r#"shopt -s lastpipe; printf 'a\nb\n' | while read -r l; do last=$l; done; echo "[$last]"; echo x | tr x y | read v; echo "[$v] ${PIPESTATUS[*]}""#, 0, "[b]\n[y] 0 0 0\n"),
        (r#"shopt -s lastpipe; false | true; echo ${PIPESTATUS[*]}; echo in | { cat; echo err >&2; } 2>&1 | mapfile -t l; echo ${#l[@]} ${l[1]}; cd /; echo | cd /tmp; pwd"#, 0, "1 0\n2 err\n/tmp\n"),
        ("shopt -s lastpipe; echo | exit 3; echo never", 3, ""),
        ("echo | exit 3; echo $?", 0, "3\n"),
    ]);
}

/// An unknown option is refused, and those beside it still count.
#[test]
fn shopt_lists_sets_and_refuses_what_it_does_not_have() {
    as_bash("shopt_lists_sets_and_refuses_what_it_does_not_have", &[
        ("shopt nullglob dotglob; echo $?; shopt -s nullglob; shopt -p nullglob dotglob; echo $?; shopt -q nullglob; echo $?; shopt -q nullglob dotglob; echo $?", 0, "nullglob            \toff\ndotglob             \toff\n1\nshopt -s nullglob\nshopt -u dotglob\n1\n0\n1\n"),
        (r#"shopt -s nosuchoption nullglob 2>&1 | sed "s/.*shopt/shopt/"; shopt -s nosuchoption nullglob 2> /dev/null; echo $?; shopt nullglob"#, 0, "shopt: nosuchoption: invalid shell option name\n1\nnullglob            \ton\n"),
        ("shopt -u promptvars; shopt -s histappend checkwinsize; echo $?; shopt promptvars histappend; shopt -s sourcepath; shopt -u failglob; echo $?; shopt -p | grep -c .", 0, "0\npromptvars          \toff\nhistappend          \ton\n0\n57\n"),
        ("set -u; shopt -qo nounset; echo $?; shopt -o errexit; shopt -po nounset; shopt -so nosuch 2> /dev/null; shopt -su nullglob 2> /dev/null; echo $?; shopt -x 2> /dev/null; echo $?", 0, "0\nerrexit             \toff\nset -o nounset\n1\n2\n"),
    ]);
}

/// Not for `test`, `${x#pattern}` or pathnames.
#[test]
fn nocasematch_is_for_case_conditions_and_replacements() {
    as_bash("nocasematch_is_for_case_conditions_and_replacements", &[
        (r#"shopt -s nocasematch; case ABC in a[b]c) echo case;; esac; [[ ABC == a*C ]] && echo pattern; [[ ABC != abc ]] || echo unequal; [[ ABC =~ ^a(b)c$ ]] && echo "${BASH_REMATCH[1]}"; x=ABab; echo "${x//b/-}"; case B in [^b]) echo no;; *) echo set;; esac"#, 0, "case\npattern\nunequal\nB\nA-a-\nset\n"),
        (r#"shopt -s nocasematch; [ ABC = abc ] || echo test; x=ABab; echo "${x#a}"; shopt -u nocasematch; case ABC in abc) echo no;; *) echo off;; esac; [[ ABC == abc ]] || echo off"#, 0, "test\nABab\noff\noff\n"),
    ]);
}

#[test]
fn dotglob_takes_names_that_begin_with_a_dot() {
    as_bash("dotglob_takes_names_that_begin_with_a_dot", &[
        ("cd @; mkdir a; touch a/.hidden a/shown; echo a/*; shopt -s dotglob; echo a/*; shopt -u dotglob; echo a/*", 0, "a/shown\na/.hidden a/shown\na/shown\n"),
    ]);
}

/// `-p` is silent of what is no file, and `-P` looks past it.
#[test]
fn type_finds_files_functions_and_builtins() {
    as_bash("type_finds_files_functions_and_builtins", &[
        (r##"cd @; mkdir b; printf "#!/bin/sh\n" > b/tool; chmod +x b/tool; PATH=@/b:/bin; type -p tool; type -P tool; type tool"##, 0, "@/b/tool\n@/b/tool\ntool is @/b/tool\n"),
        ("f() { :; }; type -p f; echo $?; type -P f; echo $?; type -p cd; echo $?; type -t f cd if nosuch; echo $?; cd() { :; }; type -ft cd; type cd | head -n 1; type -x cd 2> /dev/null; echo $?", 0, "0\n1\n0\nfunction\nbuiltin\nkeyword\n1\nbuiltin\ncd is a function\n2\n"),
        (r##"cd @; mkdir b; printf "#!/bin/sh\n" > b/tool; chmod +x b/tool; f=$(PATH=@/b type -P tool); echo "$f"; f=$(PATH=@/b type -P cat || true); echo "[$f]""##, 0, "@/b/tool\n[]\n"),
        ("f() { echo hi; }; type f; declare -f f; declare -F f; declare -F nosuch; echo $?; declare -F", 0, "f is a function\nf () \n{ \n    echo hi\n}\nf () \n{ \n    echo hi\n}\nf\n1\ndeclare -f f\n"),
    ]);
}

#[test]
fn a_function_is_told_as_commands_that_define_it_again() {
    as_bash("a_function_is_told_as_commands_that_define_it_again", &[
        (r#"f() {
  local x="$1"  # said
  case $x in a|b) cat <<END; echo "$((x ? 1 : 2))" ;; *) for i in 1 2; do [[ $i == 1 ]] || echo "$i" >&2; done 2>&1 ;; esac
$x and
END
}
text=$(declare -f f); unset -f f; eval "$text"; f a; f c"#, 0, "a and\n2\n2\n"),
    ]);
}

/// With `nullglob` a pattern that matches nothing goes, and `[` is a command.
#[test]
fn a_lone_bracket_is_no_pattern() {
    as_bash("a_lone_bracket_is_no_pattern", &[
        (r#"shopt -s nullglob; [ -z "" ] && echo z; echo [ [a [b] a] x* "[b]" \[b]; shopt -u nullglob; echo [b] x*"#, 0, "z\n[ [a a] [b] [b]\n[b] x*\n"),
        // Nor is a word with one that nothing closes, whether a file has that name or not
        (r#"cd @; shopt -s nullglob; echo a[b; : > 'a[b'; echo a[b a[*; [ 1 = 1 ] && echo y; { time -p true; } 2>&1 | cut -d ' ' -f 1"#, 0, "a[b\na[b a[b\ny\nreal\nuser\nsys\n"),
    ]);
}

#[test]
fn a_condition_goes_over_several_lines() {
    as_bash("a_condition_goes_over_several_lines", &[
        (r#"a=1; b=
[[ $a == 1 \
  && -z "$b" ]] && echo one
[[ "$a" \
  != x ]] 2> /dev/null || echo two"#, 0, "one\n"),
        ("[[ ! -o noglob ]] && echo off; set -f; [[ -o noglob && ! -o nosuch ]] && echo on", 0, "off\non\n"),
        (r"[[
 1 == 1 &&
 2 == 2
]] && echo lines", 0, "lines\n"),
    ]);
}

/// `;&` runs the next arm, `;;&` tests the next ones.
#[test]
fn case_runs_on_after_its_arm() {
    as_bash("case_runs_on_after_its_arm", &[
        ("for x in a b c; do case $x in a) echo 1;& b) echo 2;; [ac]) echo 3;;& c) echo 4;; *) echo 5;; esac; done", 0, "1\n2\n2\n3\n4\n"),
    ]);
}

#[test]
fn a_function_defined_in_another() {
    as_bash("a_function_defined_in_another", &[
        (r#"f() { local -r h=$1; function g() { if (( $1 <= 0 )); then echo $(($1 + h)); else echo "$1"; fi; }; g -1; }; f 3; g 7"#, 0, "2\n7\n"),
    ]);
}

/// `unset -n` takes the reference alone, and one to itself is refused.
#[test]
fn a_reference_is_the_variable_it_names() {
    as_bash("a_reference_is_the_variable_it_names", &[
        (r#"f() { local -n r=$1; r=5; r+=6; echo "${#r} ${!r}"; }; f x; echo $x"#, 0, "2 x\n56\n"),
        (r#"f() { local -n r=$1; r+=(c "d e"); r[0]=z; echo "${#r[@]} ${!r[@]} ${r[*]}"; unset "r[1]"; }; a=(a b); f a; declare -p a"#, 0, "4 0 1 2 3 z b c d e\ndeclare -a a=([0]=\"z\" [2]=\"c\" [3]=\"d e\")\n"),
        (r#"f() { local -n r=$1; r[k]=v; for k in "${!r[@]}"; do echo "$k ${r[$k]}"; done; }; declare -A m; f m; echo "${m[k]}""#, 0, "k v\nv\n"),
        (r#"declare -n r=x; x=1; (( r += 2 )); echo $x; unset -n r; echo "$x ${r-none}"; declare -n r=x; unset r; echo "${x-gone}""#, 0, "3\n3 none\ngone\n"),
        ("for n in a b; do declare -n r=$n; r=of-$n; done; echo $a $b; declare -n s=s 2> /dev/null; echo $?; declare -n t=2x 2> /dev/null; echo $?", 0, "of-a of-b\n1\n1\n"),
        (r#"out() { local -n o=$2; o=$(($1 * 2)); }; mid() { local o2; out 4 o2; echo $o2; }; mid; echo "${o2-local}""#, 0, "8\nlocal\n"),
    ]);
}

#[test]
fn an_integer_variable_is_calculated() {
    as_bash("an_integer_variable_is_calculated", &[
        (r#"declare -i n=0; n+=1; n+=1; echo $n; n=3*4; echo $n; f() { local -i k; k=n+1; echo $k; }; f; k=n+1; echo "$k""#, 0, "2\n12\n13\nn+1\n"),
        (r#"declare -ia a=(1+1 2); a[1]+=5; echo "${a[*]}"; declare -i n; n=5+ 2> /dev/null; echo "never""#, 1, "2 7\n"),
    ]);
}

#[test]
fn declare_p_says_how_a_variable_is_declared() {
    as_bash("declare_p_says_how_a_variable_is_declared", &[
        (r#"a="x \$y\"z"; b=(1 "2 3"); declare -A c=([k]=v); declare -ir d=4; export e=5; f() { local g=6 h; declare -p g h; }; declare -p a b c d e; f; declare -n i=a; declare -p i"#, 0, "declare -- a=\"x \\$y\\\"z\"\ndeclare -a b=([0]=\"1\" [1]=\"2 3\")\ndeclare -A c=([k]=\"v\" )\ndeclare -ir d=\"4\"\ndeclare -x e=\"5\"\ndeclare -- g=\"6\"\ndeclare -- h\ndeclare -n i=\"a\"\n"),
        (r#"t=$(declare -p nosuch 2> /dev/null); echo "$? [$t]"; x=$'a\nb'; declare -p x; declare -a none; declare -p none | cut -c1-15; [[ -v none ]] || echo unset"#, 0, "1 []\ndeclare -- x=$'a\\nb'\ndeclare -a none\nunset\n"),
    ]);
}

#[test]
fn local_dash_brings_the_options_back() {
    as_bash("local_dash_brings_the_options_back", &[
        ("cd @; touch q; f() { local -; set -f; set +e; echo *; }; set -e; f; echo *; case $- in *e*) echo again;; esac", 0, "*\nq\nagain\n"),
    ]);
}

/// One of the script itself stays.
#[test]
fn a_local_may_hide_a_read_only_one_of_its_caller() {
    as_bash("a_local_may_hide_a_read_only_one_of_its_caller", &[
        (r#"r() { local -r x=$1; [ "$x" = 0 ] || r $((x - 1)); echo $x; }; r 2; x=free; echo $x"#, 0, "0\n1\n2\nfree\n"),
        (r#"readonly x=1; f() { local x=2; echo "$? $x"; }; f 2> /dev/null; echo "${x}""#, 0, "1 1\n1\n"),
    ]);
}

#[test]
fn indirect_expansion_reaches_arrays() {
    as_bash("indirect_expansion_reaches_arrays", &[
        (r#"a=(x "y z"); s="a[@]"; for i in "${!s}"; do echo "<$i>"; done; s="a[1]"; echo "${!s}"; s="a[2 - 1]"; echo "${!s}"; s="no[@]"; for i in one ${!s+"${!s}"}; do echo "$i"; done; s="no[*]"; echo "[${!s-}]""#, 0, "<x>\n<y z>\ny z\ny z\none\n[]\n"),
    ]);
}

#[test]
fn funcname_and_bash_source_say_where_a_command_is() {
    as_bash("funcname_and_bash_source_say_where_a_command_is", &[
        (r#"cd @; echo "g() { echo \"\${FUNCNAME[*]} \${BASH_SOURCE[0]##*/}\"; }; echo \"\${BASH_SOURCE##*/}\"" > lib.sh; . ./lib.sh; f() { g; }; f; echo "[${FUNCNAME[0]-none}]"; [[ ${BASH_VERSINFO[0]} -ge 5 && -n $BASH_VERSION ]] && echo bash"#, 0, "lib.sh\ng f lib.sh\n[none]\nbash\n"),
    ]);
}

/// A name without a slash is looked for on PATH.
#[test]
fn return_ends_only_the_file_that_is_sourced() {
    as_bash("return_ends_only_the_file_that_is_sourced", &[
        (r#"cd @; mkdir p; printf "echo in \$1\nreturn 3\necho never\n" > p/lib; PATH=@/p:$PATH; f() { source lib a; echo "then $?"; }; f; . lib b; echo "after $?"; . ./nosuch 2> /dev/null; echo $?"#, 0, "in a\nthen 3\nin b\nafter 3\n1\n"),
    ]);
}

/// A number that is not open is an error.
#[test]
fn exec_opens_a_file_at_a_free_descriptor() {
    as_bash("exec_opens_a_file_at_a_free_descriptor", &[
        (r#"cd @; printf "ab\ncd\n" > in; exec {fd}< in; read -r -n 1 -u "$fd" x; read -r -u $fd y; echo "$x $y $((fd >= 10))"; read -r z <&"$fd"; echo $z; exec {fd}<&-; read -r -u "$fd" x 2> /dev/null; echo $?"#, 0, "a b 1\ncd\n1\n"),
        (r#"cd @; exec {log}> out; echo one >&"$log"; { echo two; echo three; } >&"$log"; exec {log}>&-; cat out; echo four >&"$log"; echo $?; n=2; echo err >&"$n""#, 0, "one\ntwo\nthree\n1\n"),
    ]);
}

#[test]
fn read_takes_so_many_characters() {
    as_bash("read_takes_so_many_characters", &[
        (r#"cd @; printf '\177ELF\2\1' > e; LANG=C read -r -n 4 m < e; echo $?; [ "$m" = $'\177ELF' ] && echo elf; read -n 5 x <<< abc; echo "$? $x"; read -n 2 x <<< abc; echo "$? $x"; read -n no x 2> /dev/null <<< a; echo $?"#, 0, "0\nelf\n0 abc\n0 ab\n1\n"),
    ]);
}

#[test]
fn mapfile_reads_up_to_a_delimiter() {
    as_bash("mapfile_reads_up_to_a_delimiter", &[
        (r#"mapfile -d '' -t m < <(printf 'a b\0c\0'); echo "${#m[@]} ${m[1]}"; readarray -td: n <<< 'x:y'; echo "${n[1]}"; mapfile -q x 2> /dev/null; echo $?"#, 0, "2 c\ny\n\n2\n"),
    ]);
}

#[test]
fn quoting_and_anchors_in_expansions() {
    as_bash("quoting_and_anchors_in_expansions", &[
        (r#"x="it's"; echo "${x@Q}"; y=(a 'b c'); echo "${y[@]@Q}"; z=$'a\tb'; echo "${z@Q}"; echo "[${none@Q}]"; echo "${y[@]/#/-}" "${y[@]/%/.}""#, 0, "'it'\\''s'\n'a' 'b c'\n$'a\\tb'\n[]\n-a -b c a. b c.\n"),
    ]);
}

#[test]
fn times_and_builtin() {
    as_bash("times_and_builtin", &[
        (r#"times | sed "s/[0-9]/N/g" | wc -l; echo() { printf "own\n"; }; echo x; builtin echo x; builtin nosuch 2> /dev/null; printf "%s\n" $?"#, 0, "2\nown\nx\n1\n"),
    ]);
}

/// No command gets it.
#[test]
fn ifs_is_set_and_can_be_put_back() {
    as_bash("ifs_is_set_and_can_be_put_back", &[
        ("old=$IFS; IFS=:; x=a:b; echo $x; IFS=$old; for i in $(echo c d); do echo $i; done; env | grep -c ^IFS; export IFS; env | grep -c ^IFS", 0, "a b\nc\nd\n0\n1\n"),
    ]);
}

#[test]
fn cd_goes_back() {
    as_bash("cd_goes_back", &[
        (r#"cd @; mkdir a; cd -- a; echo "${PWD##*/}"; cd -; cd - > /dev/null; echo "${PWD##*/}"; cd ./nosuch 2> /dev/null; echo "$? ${PWD##*/}""#, 0, "a\n@\na\n1 a\n"),
    ]);
}

#[test]
fn files_keep_the_times_they_are_given() {
    as_bash("files_keep_the_times_they_are_given", &[
        (r#"cd @; touch -d @1000 a; touch -r a b; cp -p a c; mkdir d; cp -r --preserve=timestamps --reflink=auto -- a d; cp a e; stat -c %Y a b c d/a; [ e -nt a ] && echo new; touch a; [ a -nt b ] && echo touched; touch -d "2001-02-03 04:05:06.5 +0100" a; stat -c %Y a; TZ=UTC stat --printf "%y|\n" a; touch -d nonsense a 2> /dev/null; echo $?; stat -c %Y a; touch -c no; ls no 2> /dev/null; echo $?"#, 0, "1000\n1000\n1000\n1000\nnew\ntouched\n981169506\n2001-02-03 03:05:06.500000000 +0000|\n1\n981169506\n2\n"),
    ]);
}

/// A link may lead nowhere; one that is there is replaced only with -f.
#[test]
fn links_are_links() {
    as_bash("links_are_links", &[
        (r#"cd @; mkdir -p o/lib o/bin; echo x > o/lib/f; ln -s lib o/lib64; ls o/lib64; readlink o/lib64; ln -s "$PWD/o/lib/f" o/bin/f; ln -snrf "$PWD/o/lib/f" o/bin/f; readlink o/bin/f; cat o/bin/f; ln -s nowhere o/none; [ -L o/none ] && [ ! -e o/none ] && echo dangling; ln -s x o/none 2> /dev/null; echo $?; ln -sfn bin o/lib64; readlink o/lib64; ls -l o/lib64 | sed "s/.* o/o/""#, 0, "f\nlib\n../lib/f\nx\ndangling\n1\nbin\no/lib64 -> bin\n"),
        (r#"cd @; echo x > f; ln -s f l; cp l c; cp -d l d; [ -L c ] || echo file; readlink d; mkdir s; ln -s ../f s/l; cp -r s t; readlink t/l; cp -rL s u; [ -L u/l ] || echo followed; rm l; cat f; mv d m; readlink m; [ "$(readlink -f t/l)" = "$(realpath f)" ] && echo same; readlink f; echo $?; stat -c %F m f"#, 0, "file\nf\n../f\nfollowed\nx\nf\nsame\n1\nsymbolic link\nregular file\n"),
    ]);
}

/// A letter `-printf` does not have is refused before anything runs.
#[test]
fn find_prints_and_tests_as_asked() {
    as_bash("find_prints_and_tests_as_asked", &[
        (r#"cd @; mkdir -p t/s; printf abc > t/s/a.gz; touch t/b.1 t/c.1.gz; touch -d @5 t/b.1; chmod 755 t/b.1; ln -s b.1 t/l; find t -type f -printf '%f %h %P %s %d\n' | sort; find t -name b.1 -printf '%T@ %y %m %%\0' | tr '\0' '\n'; find t -type l -printf '%p -> %l\n'"#, 0, "a.gz t/s s/a.gz 3 2\nb.1 t b.1 0 1\nc.1.gz t c.1.gz 0 1\n5.0000000000 f 755 %\nt/l -> b.1\n"),
        (r#"cd @; mkdir t; touch t/a.1 t/b.1.gz t/c.xz; find t -type f ! -regex '.*\.\(gz\|xz\)$'; find t -regextype posix-extended -regex '.*(gz|xz)' | sort; find t -regex 'a.1'; chmod 640 t/a.1; chmod 700 t/c.xz; find t -type f -perm 640; find t -type f -perm -0100; find t -type f -perm /040 | sort | head -n 1; [ "$(find t -type f -printf '%D-%i\n' | sort -u | wc -l)" = 3 ] && echo apart; find t -printf '%Z' > /dev/null 2>&1 || true; find t -perm nonsense 2> /dev/null; echo $?"#, 0, "t/a.1\nt/b.1.gz\nt/c.xz\nt/a.1\nt/c.xz\nt/a.1\napart\n1\n"),
    ]);
}

#[test]
fn tools_that_end_lines_with_nothing() {
    as_bash("tools_that_end_lines_with_nothing", &[
        (r#"printf '3,a b\0001,c\0002,d,e\0' | sort -t, -k1,1 -z | cut -d, -f2- -z | tr '\0' '\n'; printf 'a\0b\0c' | tail -n1 --zero-terminated; echo; printf 'a\0b\0c' | head -z -n 2 | tr '\0' '\n'; printf abc | head -c -1; echo"#, 0, "c\nd,e\na b\nc\na\nb\nab\n"),
    ]);
}

#[test]
fn rmdir_and_mktemp_as_the_hooks_call_them() {
    as_bash("rmdir_and_mktemp_as_the_hooks_call_them", &[
        (r#"cd @; mkdir -p a/b/c d; touch a/f d/f; rmdir -p --ignore-fail-on-non-empty a/b/c; echo "$? $(ls a)"; rmdir d 2> /dev/null; echo $?; rmdir --ignore-fail-on-non-empty nosuch 2> /dev/null; echo $?; export TMPDIR=@/d; f=$(mktemp -t x.XXXXXXXX); f=${f#@/d/}; echo ${#f}; f=$(mktemp --tmpdir=@/a y.XXXXXX); f=${f#@/a/}; echo ${#f}; mktemp x.XX 2> /dev/null; echo $?"#, 0, "0 f\n1\n1\n10\n8\n1\n"),
    ]);
}

/// What is no file is refused, and a link at the place is replaced.
#[test]
fn install_copies_with_a_mode() {
    as_bash("install_copies_with_a_mode", &[
        ("cd @; echo a > a; echo b > b; chmod 600 a; install -Dm644 a x/y/c; install a b x; install -d -m 700 d/e; install -D -t n/m a; install -m u=rw,go=r -v b x/z; stat -c '%a %n' x/y/c x/a x/b d/e n/m/a x/z; ln -s ../a x/l; install b x/l; cat a x/l; [ -L x/l ] || echo file; install d x 2> /dev/null; echo $?; install a nosuch/b 2> /dev/null; echo $?; install -m 9 a c 2> /dev/null; echo $?; install a b nosuch 2> /dev/null; echo $?; install a a 2> /dev/null; echo $?", 0, "'b' -> 'x/z'\n644 x/y/c\n755 x/a\n755 x/b\n700 d/e\n755 n/m/a\n644 x/z\na\nb\nfile\n1\n1\n1\n1\n1\n"),
        ("cd @; echo a > a; touch -d @1000 a; install -p a b; install a c; stat -c %Y b; [ c -nt b ] && echo now; touch -d @5 c; install -C a c; stat -c %Y c; install -Z a d 2> /dev/null || true; install -c a e/ 2> /dev/null; echo $?", 0, "1000\nnow\n5\n1\n"),
    ]);
}

#[test]
fn small_commands_that_builds_call() {
    as_bash("small_commands_that_builds_call", &[
        ("cd @; ln -s f l; echo abc > f; unlink l; ls; unlink nosuch 2> /dev/null; echo $?; unlink f f 2> /dev/null; echo $?; truncate -s 2 f; cat f; echo; truncate -s +3 f; wc -c < f; truncate -s 1K g; truncate -r g f; wc -c < f; truncate -c -s 1 no; ls; truncate -s x f 2> /dev/null; echo $?; truncate f 2> /dev/null; echo $?", 0, "f\n1\n1\nab\n5\n1024\nf\ng\n1\n1\n"),
        (r#"printf 'a\tb\n\tc\td\n' | expand; printf 'a\tb\n\tc\td\n' | expand -t 4 | expand -i; printf 'one two three\nfour\n' | fold -w 6; printf 'one two three\nfour' | fold -s -w 8; echo; echo x | fold -w 0 2> /dev/null; echo $?; echo 'a+b' | egrep 'a\+b|c'; echo 'a.b' | fgrep -c .b; for h in 224 384 512; do printf abc | sha${h}sum; done; echo x | sha512sum | cut -c1-9; sync; echo $?"#, 0, "a       b\n        c       d\na   b\n    c   d\none tw\no thre\ne\nfour\none two \nthree\nfour\n1\na+b\n1\n23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7  -\ncb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7  -\nddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f  -\n45843648e\n0\n"),
    ]);
}

#[test]
fn patch_names_the_files_it_changes() {
    as_bash("patch_names_the_files_it_changes", &[
        (r#"cd @; printf 'one\ntwo\n' > f; printf -- '--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n one\n-two\n+zwei\n' > p; patch -p1 --dry-run < p; cat f; patch -p1 < p; cat f; patch -p1 -R -i p"#, 0, "checking file f\none\ntwo\npatching file f\none\nzwei\npatching file f\n"),
    ]);
}

#[test]
fn tar_gives_files_their_times() {
    as_bash("tar_gives_files_their_times", &[
        ("cd @; mkdir t; touch -d @1000 t/f; printf 'x' > new; tar cf a.tar t; rm -r t; tar xf - --mode=+w --warning=no-timestamp < a.tar; ls t; tar xf a.tar --nonsense 2> /dev/null; [ $? != 0 ] && echo refused", 0, "f\nrefused\n"),
    ]);
}

#[test]
fn redirections_apply_in_the_order_they_are_written() {
    as_bash("redirections_apply_in_the_order_they_are_written", &[
        (r#"cd @; f() { echo out; echo err >&2; }; x=$(f 2>&1 >/dev/null); echo "[$x]"; f >a 2>&1; cat a; f 2>&1 >b | sed "s/^/pipe:/"; cat b; { f 3>&1 1>&2 2>&3 3>&-; } 2>/dev/null; f 2>/dev/null >&2; f &>c; cat c"#, 0, "[err]\nout\nerr\npipe:err\nout\nerr\nout\nerr\n"),
        ("cd @; echo b > f; ls > l; cat l; sort f > f; wc -c < f; echo x >| f; cat f; echo so > /dev/stdout; echo se 2>/dev/null > /dev/stderr; { echo file; } > f 3>&1 >&3; wc -c < f", 0, "f\nl\n0\nx\nso\n5\n"),
    ]);
}

/// In a list, a condition and a function as well.
#[test]
fn exec_keeps_where_the_shell_reads_and_writes() {
    as_bash("exec_keeps_where_the_shell_reads_and_writes", &[
        ("cd @; exec 6>&1; exec >log; echo in log; echo out >&6; exec 1>&6 6>&-; echo back; cat log", 0, "out\nback\nin log\n"),
        (r#"cd @; if (exec 3>&0) 2>/dev/null; then echo open; else exec 0</dev/null; fi; test -n "" || exec 7<&0 </dev/null; exec 6>&1; true && exec 6>/dev/null; echo hidden >&6; exec 5>>config.log; echo line >&5; { echo both; echo more >&2; } >&5 2>&1; (echo sub >&5); cat config.log; read x || echo empty"#, 0, "open\nline\nboth\nmore\nsub\nempty\n"),
        ("cd @; f() { exec 4>h; }; f; echo x >&4; cat h; if true; then exec 2>e; fi; echo said >&2; cat e; exec 3>&1; for i in 1 2; do [ $i = 2 ] || exec >l; echo $i; done; echo end; cat l >&3; (exec >m; echo m); echo z; exec >&3; cat l; ls", 0, "x\nsaid\n1\n2\nend\n1\n2\nend\nz\ne\nh\nl\nm\n"),
        ("cd @; exec 3>&1 2>/nosuch/f; echo $?; exec 3>&9; echo $?; echo on", 0, "1\n1\non\n"),
    ]);
}

#[test]
fn what_goes_to_a_copied_descriptor_keeps_its_place() {
    as_bash("what_goes_to_a_copied_descriptor_keeps_its_place", &[
        (r#"{ echo a; { echo b >&6; } >/dev/null; echo c; } 6>&1; exec 5>&1; { echo 1; echo 2 >&5; echo 3; } | cat >/dev/null; x=$(echo sub; echo top >&5); echo "$x"; bash -c "echo child >&5" >/dev/null; echo last"#, 0, "a\nb\nc\n2\ntop\nsub\nchild\nlast\n"),
        ("cd @; exec 5>f; { echo a; { echo b >&5; } >g; echo c; } >&5; echo d >&5; cat f; { echo e; rm f; echo gone; } >&5; ls", 0, "a\nb\nc\nd\ng\n"),
    ]);
}

#[test]
fn copies_of_the_input_share_its_place() {
    as_bash("copies_of_the_input_share_its_place", &[
        (r#"cd @; printf '1\n2\n3\n4\n' > n; { read a; read -u 3 b; read c; echo $a$b$c; } < n 3<&0; exec 3<&0 <n; read a; read b; exec <&3; echo $a$b; read c || echo end; exec <n; while read l; do echo l$l; [ $l != 2 ] || break; done; { read a; } 4<n <&4; read b; echo $a$b; cat"#, 0, "123\n12\nend\nl1\nl2\n13\n4\n"),
    ]);
}

#[test]
fn a_descriptor_that_is_not_open_is_refused() {
    as_bash("a_descriptor_that_is_not_open_is_refused", &[
        ("cd @; echo x >&9; echo $?; cat <&9; echo $?; echo kept > in; exec 3<in; echo no >&3; echo $?; echo x 2>/nosuch/f; echo $?; echo x > d/f; echo $?; cat in; read x <&3; echo $x", 0, "1\n1\n1\n1\n1\nkept\nkept\n"),
    ]);
}

#[test]
fn ls_i_tells_files_apart_and_l_follows_links() {
    as_bash("ls_i_tells_files_apart_and_l_follows_links", &[
        (r#"cd @; mkdir d; echo x > d/f; ln -s d l; n() { ls -di$2 "$1" | cut -d " " -f 1; }; [ "$(n .)" = "$(n "$PWD")" ] && echo same; [ "$(n d)" != "$(n .)" ] && echo other; [ "$(n l)" != "$(n d)" ] && echo link; [ "$(n l L)" = "$(n d)" ] && echo followed; ls -dF l d; ls -lL | cut -c 1; ls -i d | sed "s/[0-9][0-9]*/N/""#, 0, "same\nother\nlink\nfollowed\nd/\nl@\nt\nd\nd\nN f\n"),
    ]);
}

/// What GNU's `ls` answers. `-s` counts what a file holds, in KiB: a drive has no blocks.
#[test]
fn ls_joins_quotes_and_sizes_names() {
    as_bash("ls_joins_quotes_and_sizes_names", &[
        (r##"cd @; mkdir w d; for i in $(seq 100 130); do : > w/name$i; done; : > 'd/a b'; : > 'd/q"\'; mkdir d/s; ln -s 'a b' d/z
ls -m w; ls -mF d; ls -Q d; ls -lQ d | sed 1d | cut -d '"' -f 2-; ls -Qm d; ls -m /nothere 2>/dev/null || echo $?; ls -go d | sed 1d | cut -c 1; ls -g d | sed 1d | awk '{print NF}'; ls -o d | sed 1d | awk '{print NF}'; mkdir e; ls -m e | wc -c"##, 0, "name100, name101, name102, name103, name104, name105, name106, name107, name108,\nname109, name110, name111, name112, name113, name114, name115, name116, name117,\nname118, name119, name120, name121, name122, name123, name124, name125, name126,\nname127, name128, name129, name130\na b, q\"\\, s/, z@\n\"a b\"\n\"q\\\"\\\\\"\n\"s\"\n\"z\"\na b\"\nq\\\"\\\\\"\ns\"\nz\" -> \"a b\"\n\"a b\", \"q\\\"\\\\\", \"s\", \"z\"\n2\n-\n-\nd\nl\n9\n8\n8\n11\n9\n8\n8\n11\n0\n"),
        ("cd @; seq 3000 > big; echo x > small; ls -s; ls -ms small big; ls --size -k small", 0, "total 15\n14 big\n 1 small\n14 big, 1 small\n1 small\n"),
    ]);
}

/// A pattern of `case` has one of its own.
#[test]
fn parentheses_end_after_case_comments_and_documents() {
    as_bash("parentheses_end_after_case_comments_and_documents", &[
        (r#"x=$(case b in a) echo 1;; b|c) echo 2;; esac); echo "$x"; (for v in a b; do case $v in #(
 a) echo first ;; #(
 *) echo "$(case $v in (b) echo "in )";; esac)" ;;
esac; done); f() (case $1 in x) (echo sub);; *) echo other;; esac); f x; f y; y=`case a in a) echo q;; esac`; echo $y"#, 0, "2\nfirst\nin )\nsub\nother\nq\n"),
        (r#"x=$(cat <<E
a ) lone ' quote
E
cat <<-'F'
	tabs )
	F
echo end); echo "$x""#, 0, "a ) lone ' quote\ntabs )\nend\n"),
        (r#"(echo a # it's )
 echo in; if :; then case x in x) echo esac;; esac; fi; echo case in) | tr a-z A-Z
echo $((1<<2)) $(( (3+1) * 2 )) $(echo $((2))) $(echo a; (echo b)); a=(1 "$(case 1 in 1) echo z;; esac)" 3); echo "${#a[@]} ${a[1]}""#, 0, "A\nIN\nESAC\nCASE IN\n4 8 2 a b\n3 z\n"),
    ]);
}

/// What it can not write is refused.
#[test]
fn tar_writes_ustar_and_follows_links() {
    as_bash("tar_writes_ustar_and_follows_links", &[
        ("cd @; mkdir t; echo x > t/f; ln -s t/f l; tar --version > v; echo $?; tar --format=ustar -chf - t l > a.tar; rm -r t l; tar xf a.tar; cat t/f l; [ -L l ] || echo file; dd if=a.tar bs=1 skip=257 count=8 2> /dev/null | od -An -c; tar --format=nosuch -cf b.tar t 2> /dev/null; [ $? = 0 ] || echo refused; ls t", 0, "0\nx\nx\nfile\n   u   s   t   a   r  \\0   0   0\nrefused\nf\n"),
    ]);
}

/// A pattern repeated before there is one, and a file name left out, are refused.
#[test]
fn sed_reads_and_writes_files_and_repeats_a_pattern() {
    as_bash("sed_reads_and_writes_files_and_repeats_a_pattern", &[
        (r"cd @; printf 'in
file
' > f; printf open > o; printf '1
2
3
' | sed -e '/2/r f' -e 's/3/three/'; printf '1
2
' | sed '1r o'; printf '1
2' | sed '2r o'; echo .; printf '1
2' | sed 'r nothere'; echo .; echo x | sed -n 'r f'; printf 'a
b
' | sed -e '1{r f' -e 'N' -e '}'", 0, "1\n2\nin\nfile\nthree\n1\nopen2\n1\n2\nopen.\n1\n2\n.\nin\nfile\nin\nfile\na\nb\n"),
        (r"cd @; printf '1
2
3
' | sed -n -e '/[13]/w odd' -e '2w /dev/stdout' -e '/9/w none'; cat odd; wc -c < none", 0, "2\n1\n3\n0\n"),
        (r#"printf 'VPATH = $(srcdir)
ab ab
' | sed '/^V/{h
s///
s/^/:/
x
s/\(=[ ]*\).*/\1/
G
s/\n//
}
/a\(b\)/s//<\1>/g'; printf 'aXbX
' | sed 's/X/1/;s//2/'"#, 0, "VPATH = :PATH = $(srcdir)\n<b> <b>\na1b2\n"),
        ("echo a | sed 's//b/' 2> /dev/null; echo $?; echo a | sed r 2> /dev/null; echo $?; echo a | sed 'w' 2> /dev/null; echo $?", 0, "1\n1\n1\n"),
    ]);
}

/// One that is not there, or fails, is said.
#[test]
fn tar_starts_the_program_an_archive_needs() {
    as_bash("tar_starts_the_program_an_archive_needs", &[
        (r"cd @; mkdir bin t; printf '#!/bin/sh
case $1 in -d) exec tail -c +5;; esac; printf LZIP; exec cat
' > bin/lzip; chmod +x bin/lzip; PATH=$PWD/bin:$PATH; echo x > t/f; tar --lzip -cf a.tar.lz t; head -c 4 a.tar.lz; echo; rm -r t; tar xf a.tar.lz; cat t/f; rm -r t; tar --lzip -xf a.tar.lz; cat t/f; echo 'exit 3' > bin/lzip; tar xf a.tar.lz 2> /dev/null; [ $? = 0 ] || echo failed; rm bin/lzip; tar tf a.tar.lz 2> /dev/null; [ $? = 0 ] || echo missing", 0, "LZIP\nx\nx\nfailed\nmissing\n"),
    ]);
}

#[test]
fn a_command_started_by_another_reads_on() {
    as_bash("a_command_started_by_another_reads_on", &[
        (r"printf 'a
bcd
efg
h
' | { read x; timeout 5 cat; }; printf 'a
bcd
efg
' | { read x; nice cat; }; printf 'a
bcd
efg
' | { read x; env cat; }; cd @; printf 'a
bcd
efg
' | { read x; flock l cat; }", 0, "bcd\nefg\nh\nbcd\nefg\nbcd\nefg\nbcd\nefg\n"),
    ]);
}

// What scripts written for bash use, as bash 5 answers it.

/// `shopt -s extglob`; `[[` has them without it.
#[test]
fn lists_of_patterns() {
    as_bash("lists_of_patterns", &[
        (r##"[[ foo.c == *.@(c|h) ]] && echo yes; [[ foo.o == *.@(c|h) ]] || echo no; [[ "" == ?(a) && aab == +(a|b) && abd != +(a|b) ]] && echo all"##, 0, "yes\nno\nall\n"),
        (r##"shopt -s extglob
x=lib.tar.gz; echo ${x%%.@(tar|zip)*} ${x%.@(gz|xz)} ${x/@(tar|zip)/T}; y="  two  "; echo "[${y##+([[:space:]])}]"; z=aXbXX; echo ${z//+(X)/-}"##, 0, "lib lib.tar lib.T.gz\n[two  ]\na-b-\n"),
        (r##"shopt -s extglob
cd @; touch a.c b.o c.h d; echo !(*.o); echo *.@(c|h); echo @(a|zz).c "@(a).c"; echo *(zz)d"##, 0, "a.c c.h d\na.c c.h\na.c @(a).c\nd\n"),
        (r##"shopt -s extglob
for w in abc bc b dc; do case $w in ?(a)bc) echo $w first;; !(b|dc)) echo $w second;; @(b|dc) ) echo $w third;; esac; done"##, 0, "abc first\nbc first\nb third\ndc third\n"),
        (r##"shopt -s extglob
case x in !(a)) echo not a;; esac
case x in
!(x)) echo wrong;;
!(a|b)) echo right;;
esac"##, 0, "not a\nright\n"),
        (r##"[[ a.b == a@(.|,)b ]] && echo one; x="@(a|b)"; [[ a == $x ]] && echo two; [[ a == "$x" ]] || echo three; [[ ! (a == b) ]] && echo four"##, 0, "one\ntwo\nthree\nfour\n"),
        (r##"shopt -s nocaseglob; cd @; touch A.C b.c; echo *.c | tr A-Z a-z"##, 0, "a.c b.c\n"),
    ]);
}

/// `$LINENO`, `caller` and `BASH_LINENO` count as the script is written.
#[test]
fn lines_are_known() {
    as_bash("lines_are_known", &[
        (r##"echo $LINENO

echo $LINENO; x="a
b"; echo $LINENO
cat <<E > /dev/null
1
2
E
echo $LINENO"##, 0, "1\n3\n4\n9\n"),
        (r##"f() {
  echo $LINENO
  g
}
g() { echo "$LINENO ${BASH_LINENO[0]} ${BASH_LINENO[1]}"; }

f
if true; then
  echo $LINENO
fi
(
  echo $LINENO
)"##, 0, "2\n5 3 7\n9\n12\n"),
        (r##"cd @; printf 'echo $LINENO\nf() {\n  caller 0\n  caller 1\n}\ng() { f; }\ng\n' > s; echo; bash s"##, 0, "\n1\n6 g s\n7 main s\n"),
    ]);
}

/// `trap ... ERR` runs for what `set -e` would end at.
#[test]
fn a_failed_command_runs_its_trap() {
    as_bash("a_failed_command_runs_its_trap", &[
        (r##"trap 'echo "failed $? at $LINENO"' ERR
false
false || true
if false; then :; fi
! true
(exit 3)
{ false; }
true | false
echo end"##, 0, "failed 1 at 2\nfailed 3 at 6\nfailed 1 at 7\nfailed 1 at 8\nend\n"),
        (r##"trap 'echo err' ERR; f() { false; echo in; }; f; g() { return 2; }; g; trap - ERR; false; echo $?"##, 0, "in\nerr\n1\n"),
        (r##"set -E; trap 'echo err' ERR; f() { false; echo in; }; f; (false); echo $-  | grep -c E"##, 0, "err\nin\nerr\nerr\n1\n"),
        (r##"set -e; trap 'echo err' ERR; trap 'echo exit' EXIT; false; echo never"##, 1, "err\nexit\n"),
        (r##"trap 'echo err' ERR; trap -p ERR; exit 4"##, 4, "trap -- 'echo err' ERR\n"),
        (r##"trap 'echo bye' EXIT; trap 'echo t' TERM INT; trap -p TERM; trap -p EXIT SIGINT; trap -p HUP; echo $?"##, 0, "trap -- 'echo t' SIGTERM\ntrap -- 'echo bye' EXIT\ntrap -- 'echo t' SIGINT\n0\nbye\n"),
    ]);
}

#[test]
fn numbers_from_the_shell() {
    as_bash("numbers_from_the_shell", &[
        (r##"RANDOM=42; a="$RANDOM $RANDOM"; RANDOM=42; b="$RANDOM $RANDOM"; [ "$a" = "$b" ] && echo "$a"; r=$((RANDOM % 5)); [ $r -ge 0 ] && [ $r -lt 5 ] && echo in; for i in 1 2 3 4 5 6; do echo $RANDOM; done | sort -u | wc -l"##, 0, "17772 26794\nin\n6\n"),
        (r##"SECONDS=100; echo $SECONDS; echo $((SECONDS + 1)); [ "$EPOCHSECONDS" -gt 1700000000 ] && echo now; set -u; echo "${LINENO:+set}""##, 0, "100\n101\nnow\nset\n"),
    ]);
}

/// A pipeline, a group, or `! ...`; `-p` in seconds alone.
#[test]
fn time_says_how_long() {
    as_bash("time_says_how_long", &[
        (r##"{ time echo hi; } 2> /dev/null; { time { sleep 1; false; }; } 2>&1 | sed "s/0[0-9][0-9]s/00s/"; time -p true 2> /dev/null; echo $?; { time ! true; } 2> /dev/null; echo $?; { time -p sleep 1 | cat; } 2>&1 | grep real | cut -c1-7"##, 0, "hi\n\nreal\t0m1.00s\nuser\t0m0.00s\nsys\t0m0.00s\n0\n1\nreal 1.\n"),
        (r##"SECONDS=0; sleep 1 | sleep 3; (sleep 1); x=$(sleep 1); sh -c 'sleep 1'; echo $SECONDS"##, 0, "6\n"),
    ]);
}

/// `|&`
#[test]
fn both_outputs_go_through_the_pipe() {
    as_bash("both_outputs_go_through_the_pipe", &[
        (r##"{ echo out; echo err >&2; } |& sed "s/^/> /"; ls /nothere |& grep -c nothere; f() { echo e >&2; }; f |&
cat"##, 0, "> out\n> err\n1\ne\n"),
    ]);
}

/// `<> file`
#[test]
fn a_descriptor_reads_and_writes() {
    as_bash("a_descriptor_reads_and_writes", &[
        (r##"cd @; printf 'one
two
' > f; exec 3<> f; read x <&3; echo $x; echo TWO >&3; exec 3>&-; cat f; echo new 1<> f; cat f; exec 4<> made; echo a >&4; exec 4>&-; cat made; cat <> f | head -1"##, 0, "one\none\nTWO\nnew\nTWO\na\nnew\n"),
        (r##"ls /nothere 2>&-; { echo a >&2; echo b; } 2>&-; cat <&-; type cat > /dev/null 2>&- && echo has; exec 5>&-; { echo gone; } >&-; echo end"##, 0, "b\nhas\nend\n"),
    ]);
}

/// `>(...)`: the command runs after the one that writes to it.
#[test]
fn output_substitution() {
    as_bash("output_substitution", &[
        (r##"cd @; echo hi | tee >(tr a-z A-Z > up) > /dev/null; sleep 0.1; cat up; echo x > >(cat > b); sleep 0.1; cat b; cat < <(echo in) > >(sed s/in/out/); sleep 0.1"##, 0, "HI\nx\nout\n"),
        (r##"cd @; bash -c 'exec > >(sed "s/^/| /" > log); echo one; echo two'; sleep 0.2; cat log; exec 3< <(printf "a\nb\n"); read -u 3 x; read -u 3 y; echo $x$y"##, 0, "| one\n| two\nab\n"),
    ]);
}

/// `select`
#[test]
fn a_menu_reads_its_answer() {
    as_bash("a_menu_reads_its_answer", &[
        (r##"printf '2

9
x
1
' | { select w in 'a b' c; do echo "[$w] $REPLY"; [ $REPLY = 1 ] && break; done; echo $?; } 2> /dev/null; select w in a; do :; done < /dev/null 2> /dev/null; echo $?; PS3='? '; { select w in a b; do break; done <<< 1; } 2>&1; echo $w"##, 0, "[c] 2\n[] 9\n[] x\n[a b] 1\n0\n\n1\n1) a\n2) b\n? a\n"),
    ]);
}

#[test]
fn aliases_expand_when_asked() {
    as_bash("aliases_expand_when_asked", &[
        (r##"shopt -s expand_aliases
alias say='echo said' ls='ls -a' again=say
say it; again it; cd @; ls | head -1; \say 2> /dev/null || echo quoted
unalias say
say 2> /dev/null || echo gone"##, 0, "said it\nsaid it\n.\nquoted\ngone\n"),
    ]);
}

#[test]
fn names_and_signals_are_asked_for() {
    as_bash("names_and_signals_are_asked_for", &[
        (r##"x=; a=([2]=x); [ -v x ] && echo x; [ -v y ] || echo no y; test ! -v y && echo not; [ -v 'a[2]' -a -n 1 ] && echo a; y=-v; [ "$y" = -v ] && echo text"##, 0, "x\nno y\nnot\na\ntext\n"),
        (r##"kill -l 9 TERM 143; kill -l nosuch 2> /dev/null; echo $?"##, 0, "KILL\n15\nTERM\n1\n"),
        (r##"cd @; touch a.x b.x; compgen -G '*.x'; compgen -G '*.y'; echo $?; f1() { :; }; f2() { :; }; compgen -A function f; compgen -W 'one two three' t; abcq=1; compgen -v abcq"##, 0, "a.x\nb.x\n1\nf1\nf2\ntwo\nthree\nabcq\n"),
        (r##"printf '%(%Y-%m-%d)T|%5s|\n' 86400 a; printf -v d '%(%Y)T' 0; echo $d; [ $(printf '%(%s)T' -1) -gt 1700000000 ] && echo now"##, 0, "1970-01-02|    a|\n1970\nnow\n"),
        (r##"declare -A m; m[b c]=2; m[x=y]=3; m[b c]+=4; echo "${m[b c]} ${m[x=y]}""##, 0, "24 3\n"),
    ]);
}

/// `export -f`
#[test]
fn a_function_is_given_to_another_bash() {
    as_bash("a_function_is_given_to_another_bash", &[
        (r##"f() { echo "f $1"; }; g() { :; }; export -f f; bash -c 'f 1; g 2> /dev/null || echo no g'; echo a b | xargs -n 1 bash -c 'f $0'; export -nf f; bash -c 'f 2> /dev/null || echo gone'; export -f nothere 2> /dev/null; echo $?"##, 0, "f 1\nno g\nf a\nf b\ngone\n1\n"),
    ]);
}

/// `source /dev/stdin`
#[test]
fn commands_come_from_the_input() {
    as_bash("commands_come_from_the_input", &[
        (r##"source /dev/stdin <<< 'x=5; f() { echo f; }'; echo $x; f; echo 'echo $1' | . /dev/stdin arg"##, 0, "5\nf\narg\n"),
    ]);
}

// What build scripts ask of the tools, as GNU's answer it.

#[test]
fn the_text_tools_take_their_other_options() {
    as_bash("the_text_tools_take_their_other_options", &[
        (r##"printf 'a\t\n\n\n\001b\303\251\177\n' | cat -A; printf 'a\n\n\nb' | cat -bs; echo; printf 'a\n' | cat -E; printf '\ta\n' | cat -nT; printf 'a\n' | cat --show-all"##, 0, "a^I$\n$\n$\n^AbM-CM-)^?$\n     1\ta\n\n     2\tb\na$\n     1\t^Ia\na$\n"),
        (r##"printf 'Feb 2\nfoo\nJan 1\ndec\n' | sort -M; printf '1e3\n20\n-1\nx\n' | sort -g; printf 'a-c\nab\na d\n' | sort -d; printf '2 Mar\n1 Mar\n3 Jan\n' | sort -k2,2M -k1,1n"##, 0, "foo\nJan 1\nFeb 2\ndec\nx\n-1\n20\n1e3\na d\nab\na-c\n3 Jan\n1 Mar\n2 Mar\n"),
        (r##"printf '1 a\n2 a\n3 b\n' | uniq -f1; printf 'xa\nya\nyb\n' | uniq -s1 -c; printf 'aab\naac\n' | uniq -w2; printf 'a\na\nb\nc\nc\n' | uniq -D; printf 'a\0a\0b\0' | uniq -z | tr '\0' ,; printf 'A\na\nb\n' | uniq --all-repeated -i"##, 0, "1 a\n3 b\n      2 xa\n      1 yb\naab\na\na\nc\nc\na,b,A\na\n"),
        (r##"echo aXbé | tr abX é_-; echo aXb | tr abX é_-; echo aXbé | tr -d Xé; echo aXb | tr -d X; echo aXbé | tr -c 'ab\n' .; echo aXb | tr -c 'ab\n' .; echo aXb | tr a-z A-Z"##, 0, "é-_é\né-_\nab\nab\na.b.\na.b\nAXB\n"),
        (r##"echo aXbXc | tr -t Xbc -_; printf 'abc\nde\n' | wc -L; printf 'a\n\nb\n' | nl -w3 -s:; printf 'a\nb\n' | nl -v5 -i5 -nrz; printf 'a\n\n' | nl -ba -nln -w2 -s'|'; printf 'a\nb' | tac; echo; seq -f 'n%03g' 2; seq --format=%.2f 1 .5 2"##, 0, "a-_-c\n3\n  1:a\n    \n  2:b\n000005\ta\n000010\tb\n1 |a\n2 |\nba\n\nn001\nn002\n1.00\n1.50\n2.00\n"),
        (r##"printf 'a\nb\n' | sed '1i\  two'; printf 'a\n' | sed '1a\   x'; printf '#n\n1p\n' > @/n; printf 'a\nb\n' | sed -f @/n; printf 'a\nb\n' | sed --expression=1d; printf 'a\nb\n' | sed --file=@/n"##, 0, "  two\na\nb\na\n   x\na\nb\na\n"),
        (r##"cd @; printf '\0bin\nx\n' > b; grep bin b 2> /dev/null; echo $?; grep -c bin b; grep -I bin b; echo $?; grep -a bin b | wc -c; grep -l bin b; printf 'a\0b\n' | grep b 2> /dev/null | wc -c"##, 0, "0\n1\n1\n5\nb\n0\n"),
        (r##"cd @; echo a > f; sha224sum --tag f | tee s; sha224sum -c s; md5sum -z f | tr '\0' '\n'; echo b > f; sha224sum -c s 2> /dev/null; echo $?; echo aBc | dd conv=ucase 2> /dev/null; echo aBc | dd conv=lcase status=none"##, 0, "SHA224 (f) = 7c297c1793fdad2ac52a68bdd6b8fde3eb59b99c3f8c44710fde5fd7\nf: OK\n60b725f10c9c85c70d97880dfe8191b3  f\nf: FAILED\n1\nABC\nabc\n"),
    ]);
}

#[test]
fn dates_are_shown_and_read_as_date_does() {
    as_bash("dates_are_shown_and_read_as_date_does", &[
        (r##"date -u -d @0 '+%c|%x|%X|%r|%e|%k|%l|%-d|%_H|%3N|%P|%^a|%^B|%U|%W|%V|%G|%g|%C|%q|%5Y|%010s|%h|%_5d|%-j|%Ey|%Od|%#p|%:z|%Q|%'"##, 0, "Thu Jan  1 00:00:00 1970|01/01/70|00:00:00|12:00:00 AM| 1| 0|12|1| 0|000|am|THU|JANUARY|00|00|01|1970|70|19|1|01970|0000000000|Jan|    1|1|70|01|am|+00:00|%Q|%\n"),
        (r##"for d in 2019-12-30 2020-12-31 2021-01-03 2024-12-29 2016-01-01; do date -u -d $d '+%F %V %G %U %W %u %w %j'; done"##, 0, "2019-12-30 01 2020 52 52 1 1 364\n2020-12-31 53 2020 52 52 4 4 366\n2021-01-03 53 2020 01 00 7 0 003\n2024-12-29 52 2024 52 52 7 0 364\n2016-01-01 53 2015 00 00 5 5 001\n"),
        (r##"date -u -d '2024-02-28 +2 days' +%F; date -u -d '1 Jan 2020 1 month ago' +%F; date -u -d '2024-01-31 12:00:01 UTC + 1 month' '+%F %T'; date -u -d 'Thu, 1 Feb 2024 10:00:00 +0200' +%s; date -u -d '2024-01-01 -1 week' +%F; date -u -d 'nonsense' 2> /dev/null; echo $?; date -u -d '2024-02-30' 2> /dev/null; echo $?; [ $(date -d '1 hour ago' +%s) -lt $(date +%s) ] && echo earlier"##, 0, "2024-03-01\n2019-12-01\n2024-03-02 12:00:01\n1706774400\n2023-12-25\n1\n1\nearlier\n"),
        (r##"cd @; export TZ=UTC; touch -t 202101020304.05 f; date -r f '+%F %T'; touch -t 9901010000 f; date -r f +%Y; touch -d '2020-01-01 +1 day' f; date -r f +%F; touch -t 2021 f 2> /dev/null; echo $?"##, 0, "2021-01-02 03:04:05\n1999\n2020-01-02\n1\n"),
    ]);
}

#[test]
fn expr_and_the_file_tools_take_the_rest() {
    as_bash("expr_and_the_file_tools_take_the_rest", &[
        (r##"expr index hello l; expr '' \| b; expr 0 \| 0; expr a \& 0; expr a \& b; expr \( 1 + 2 \) \* 3 = 9; expr 2 + 3 \* 4; expr match abc 'a\(.\)'; expr substr hello 2 3; expr 10 \< 9; expr a \< b; expr 1 + a 2> /dev/null; echo $?; expr 1 / 0 2> /dev/null; echo $?; expr 1 2 2> /dev/null; echo $?; expr abc : 'x'; echo $?; expr -- 5 - 7; expr length ab + 1"##, 0, "3\nb\n0\n0\na\n1\n14\nb\nell\n0\n1\n2\n2\n2\n0\n1\n-2\n3\n"),
        (r##"cd @; mkdir -p p/q t; echo 1 > p/q/f; cp --parents p/q/f t; find t | sort; echo old > a; echo new > b; touch -d @100 a; touch -d @200 b; cp -u a b; cat b; cp -u b a; cat a; cp --update a c; cat c"##, 0, "t\nt/p\nt/p/q\nt/p/q/f\nnew\nnew\nnew\n"),
        (r##"cd @; mkdir -p x/y z; touch x/f; realpath --relative-to=z x/f; realpath --relative-to=x x/y x; realpath --relative-base=x x/y z | sed 's,.*/,,'; [ -O x/f ] && echo mine; [ -G none ] || echo none"##, 0, "../x/f\ny\n.\ny\nz\nmine\nnone\n"),
        (r##"cd @; a=$(mktemp a.XXXX.c); case $a in a.????.c) echo $a | wc -c;; esac; b=$(mktemp -p . XXXXXX); case $b in ./??????) echo here;; esac; mktemp --suffix=.txt x.XXX | sed 's/\....\./.N./'; mktemp -d -p . --suffix .d | sed 's,.*\.,.,'; mktemp x.XX 2> /dev/null; echo $?; stat -c '%h %f %F' x.*.txt | sed 's/ 81../ 81NN/'"##, 0, "9\nhere\nx.N.txt\n.d\n1\n1 81NN regular empty file\n"),
    ]);
}

#[test]
fn awk_reads_its_files_as_argv_says() {
    as_bash("awk_reads_its_files_as_argv_says", &[
        (r##"cd @; echo 1 > f; echo 2 > g; awk '{print x, $1, FILENAME}' x=1 f x=2 g; awk 'BEGIN{print ARGC, ARGV[1], ARGV[2]}' nothere y=1; awk 'BEGIN{ARGV[1]=""} {print FILENAME}' f g; awk 'BEGIN{ARGV[ARGC++]="g"} {s+=$1} END{print s, NR}' f; echo in | awk '{print v, $0}' v=3; awk '{print} END{print v}' f v=9; awk 1 nothere f 2> /dev/null; echo $?"##, 0, "1 1 f\n2 2 g\n3 nothere y=1\ng\n3 2\n3 in\n1\n9\n1\n2\n"),
    ]);
}

#[test]
fn tar_leaves_out_renames_and_appends() {
    as_bash("tar_leaves_out_renames_and_appends", &[
        (r##"cd @; mkdir -p t/d/o t/n; echo a > t/a; echo b > t/d/b; echo o > t/d/x.o; echo s > t/n/s; tar -cf a.tar --exclude='*.o' --exclude=n --exclude t/d/o t; tar -tf a.tar | sort; tar -cf b.tar --exclude=./d -C t .; tar -tf b.tar | sed 's,^\./,,' | grep . | sort; printf 'd\n*.o\n' > ex; tar -cf - -X ex t | tar -t | sort; mkdir u; tar --extract --file=a.tar --directory=u --exclude=b; find u | sort"##, 0, "t/\nt/a\nt/d/\nt/d/b\na\nn/\nn/s\nt/\nt/a\nt/n/\nt/n/s\nu\nu/t\nu/t/a\nu/t/d\n"),
        (r##"cd @; mkdir t; echo a > t/a; ln -s a t/l; tar -cf a.tar --transform 's,^t,pkg-1.0,' t; tar -tf a.tar | sort; tar -tvf a.tar | grep -o 'l -> .*'; mkdir o; tar -xf a.tar -C o --transform='s/pkg-\([0-9.]*\)/v\1/' --xform 's,/a$,/A,'; find o | sort; printf 't/a\n' > names; tar -cf n.tar -T names; tar -tf n.tar; printf 't/a\0t\0' | tar -c --no-recursion --null -T - | tar -t; tar -rf n.tar t/l; tar --list -f n.tar; tar rf new.tar t/a; tar tf new.tar"##, 0, "pkg-1.0/\npkg-1.0/a\npkg-1.0/l\nl -> a\no\no/v1.0\no/v1.0/A\no/v1.0/l\nt/a\nt/a\nt/\nt/a\nt/l\nt/a\n"),
        (r##"cd @; export TZ=UTC; echo abc > f; chmod 640 f; mkdir d; chmod 755 d; tar --sort=name --mtime='2020-01-02 03:04' --owner=0 --group=0 --numeric-owner -cf a.tar f d; tar -tvf a.tar; rm f; tar -xpf a.tar; date -r f '+%F %T'; touch -d @5 f; echo keep > f; tar -xf a.tar --skip-old-files; cat f; tar -xmf a.tar; [ $(date -r f +%Y) -gt 2020 ] && echo now; tar -caf a.tgz f; gzip -dc a.tgz | tar -t; tar -tf nothere 2> /dev/null; echo $?; tar -czf c.tgz f; tar -rzf c.tgz f 2> /dev/null; echo $?"##, 0, "-rw-r----- 0/0               4 2020-01-02 03:04 f\ndrwxr-xr-x 0/0               0 2020-01-02 03:04 d/\n2020-01-02 03:04:00\nkeep\nnow\nf\n2\n2\n"),
    ]);
}

#[test]
fn a_configure_script_learns_the_system_from_its_site_file() {
    // As configure itself reads it
    let site = r#"f=/etc/config.site; test -f $f && test -r $f && sed 's/^/| /' $f | tail -n 1; build_alias=; . $f; echo $build_alias; build_alias=mine; . $f; echo $build_alias; cat < $f | wc -l; test -f /etc/other.site || echo none"#;
    let (status, out, err) = run_both(site, "");
    assert_eq!((status, out.as_str(), err.as_str()), (0, "| test -n \"$build_alias\" || build_alias=wasm32-unknown-wasi\nwasm32-unknown-wasi\nmine\n2\nnone\n", ""));
}

#[test]
fn tr_repeats_a_character_as_often_as_the_other_set_wants() {
    let out = |script: &str| run(script, "", 0);
    assert_eq!(out("echo abcde | tr abcde 'x[-*]y'; echo abcde | tr abcde '[-*2]z'"), "x---y\n--zzz\n");
    // As the configure of a package reads its name: what is not a letter becomes a dash
    assert_eq!(out("printf 'a1 b.c' | tr -c '[:alpha:]' '[-*]'"), "a--b-c");
    assert_eq!(out("echo ab | tr '[x*]' ab; echo $?"), "1\n");
}

#[test]
fn dev_fd_tracks_consumption_and_rejects_write_only_descriptors() {
    // Both operand orders with buffered stdin consume stdin once, not twice.
    assert_eq!(run("cat - /dev/fd/0", "payload", 0), "payload");
    assert_eq!(run("cat /dev/fd/0 -", "payload", 0), "payload");
    assert_eq!(run("cat - /proc/self/fd/0", "payload", 0), "payload");

    // Partial read via `head -n 1 /dev/fd/4` preserves unread lines for `read -u 4`.
    let dir = std::env::temp_dir().join(format!("chronolog-shell-devfd-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let d = dir.to_string_lossy().into_owned();
    assert_eq!(
        run(&format!("cd '{d}'; printf 'first\\nsecond\\nthird\\n' > f; exec 4<f; head -n 1 /dev/fd/4; read -u 4 line; echo \"next:$line\"; cat /dev/fd/4"), "", 0),
        "first\nnext:second\nthird\n"
    );
    // Same partial read through /dev/fd/0 preserves unread lines for `read`.
    assert_eq!(
        run("head -n 1 /dev/fd/0; read line; echo \"next:$line\"", "one\ntwo\n", 0),
        "one\nnext:two\n"
    );

    // Write-only descriptor must error rather than return EOF/success.
    let (status, out, err) = run_both(&format!("cd '{d}'; printf 'kept\\n' > w; exec 4>>w; cat /dev/fd/4"), "");
    assert_ne!(status, 0, "cat on write-only /dev/fd/4 must fail");
    assert_eq!(out, "");
    assert!(err.contains("/dev/fd/4"), "expected error mentioning /dev/fd/4, got: {err:?}");

    // Closed descriptor must error too, and source on write-only descriptor must fail.
    let (status, out, err) = run_both("cat /dev/fd/9", "");
    assert_ne!(status, 0);
    assert_eq!(out, "");
    assert!(err.contains("/dev/fd/9"));

    let (status, out, err) = run_both(&format!("cd '{d}'; printf 'x=ok\\n' > s; exec 4<s; source /dev/fd/4; echo $x"), "");
    assert_eq!((status, out.as_str(), err.as_str()), (0, "ok\n", ""));

    let (status, _, err) = run_both(&format!("cd '{d}'; exec 4>>w; source /dev/fd/4"), "");
    assert_ne!(status, 0);
    assert!(err.contains("Bad file descriptor"));

    let _ = std::fs::remove_dir_all(&dir);
}
