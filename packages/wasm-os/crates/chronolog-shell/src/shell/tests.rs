use super::*;

fn run(script: &str, stdin: &str, expected: i32) -> String {
    let mut sh = Shell::new("/".into(), BTreeMap::new(), vec![]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(script, stdin.as_bytes(), &mut out, &mut err);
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
        b"",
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
        b"",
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
        b"",
        &mut out,
        &mut err,
    );
    assert_eq!(code, 0, "stderr: {}", String::from_utf8_lossy(&err));
    assert_eq!(
        String::from_utf8_lossy(&out),
        "anon-cedar-fox\nanon-cedar-fox\nanon-cedar-fox\nanon-cedar-fox\n1002\n"
    );

    let (mut out2, mut err2) = (Vec::new(), Vec::new());
    let bad_rc = sh.eval("chronolog mail read ../escape", b"", &mut out2, &mut err2);
    assert_eq!(bad_rc, 2);
    assert!(String::from_utf8_lossy(&err2).contains("invalid mailbox"));

    let (mut out3, mut err3) = (Vec::new(), Vec::new());
    let rc3 = sh.eval(
        "export CHRONOLOG_PRINCIPAL=owner CHRONOLOG_IDENTITY=member CHRONOLOG_PACKAGES='{\"evil\":\"cas:sha256-0\"}' FOO=bar",
        b"",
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
    let status = sh.run_script(script, b"", &mut out, &mut err);
    (status, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
}

#[test]
fn sudo_quorum_is_a_majority_of_the_people_present() {
    let quorum = |present: Option<&str>| {
        let env = present.map(|n| ("CHRONOLOG_PRESENT".to_string(), n.to_string())).into_iter().collect();
        crate::chronolog_cli::sudo_quorum(&env)
    };
    assert_eq!(quorum(None), (1, 1));
    assert_eq!(quorum(Some("0")), (1, 1));
    assert_eq!(quorum(Some("garbage")), (1, 1));
    assert_eq!(quorum(Some("2")), (2, 2));
    assert_eq!(quorum(Some("3")), (3, 2));
    assert_eq!(quorum(Some("4")), (4, 3));
    assert_eq!(quorum(Some("1000")), (127, 64));
}

#[test]
fn bare_sudo_matches_chronolog_sudo_and_rejects_malformed_use() {
    // The host build has no topic_write import, so a well-formed request reaches the stage step and fails there.
    for script in ["sudo echo hi", "chronolog sudo echo hi"] {
        let (status, out, err) = run_with(&[("CHRONOLOG_PRESENT", "3")], script);
        assert_eq!((status, out.as_str()), (1, ""), "{script}");
        assert_eq!(err, "chronolog sudo: chronolog_proc:topic_write_failed:-1\n", "{script}");
    }
    let (status, _, err) = run_with(&[], "sudo");
    assert_eq!(status, 2);
    assert_eq!(err, "usage: sudo <command...> | sudo --vote <request-id> yes|no\n");
    let (status, _, err) = run_with(&[], "sudo --vote abc maybe");
    assert_eq!(status, 2);
    assert_eq!(err, "usage: sudo --vote <request-id> yes|no\n");
    let (status, out, _) = run_with(&[], "which sudo");
    assert_eq!((status, out.as_str()), (0, "builtin:sudo\n"));
}

#[test]
fn package_changes_need_a_root_run() {
    let (status, _, err) = run_with(&[], "chronolog pkg install rg cas:sha256-00");
    assert_eq!(status, 1);
    assert_eq!(err, "chronolog pkg install: needs root; ask the people present with: sudo chronolog pkg install rg cas:sha256-00\n");
    let (status, _, err) = run_with(&[("CHRONOLOG_OS_TOPIC", "os/dev")], "chronolog pkg remove");
    assert_eq!(status, 2);
    assert!(err.starts_with("usage: chronolog pkg remove"), "{err}");
    let installed = ("CHRONOLOG_PACKAGES", r#"{"rg":"cas:sha256-00"}"#);
    let (status, _, err) = run_with(&[("CHRONOLOG_OS_TOPIC", "os/dev"), installed], "pkg remove rg");
    assert_eq!(status, 1);
    assert_eq!(err, "chronolog pkg: chronolog_proc:topic_write_failed:-1\n");
}

#[test]
fn ll_la_and_help_builtins_work() {
    let dir = std::env::temp_dir().join(format!("chronolog-shell-ll-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(".hidden"), "h\n").unwrap();
    std::fs::write(dir.join("visible.txt"), "hello\n").unwrap();
    let dir_s = dir.to_string_lossy();

    let (status, out, err) = run_with(&[], &format!("ll {dir_s}"));
    assert_eq!((status, err.as_str()), (0, ""));
    assert!(out.contains(".hidden"), "ll should include dotfiles: {out}");
    assert!(out.contains("visible.txt"), "ll should include visible files: {out}");

    let (status, out, err) = run_with(&[], &format!("la {dir_s}"));
    assert_eq!((status, err.as_str()), (0, ""));
    assert!(out.contains(".hidden") && out.contains("visible.txt"), "la output: {out}");

    let (status, out, err) = run_with(&[("CHRONOLOG_PACKAGES", r#"{"python3":"cas:sha256-00"}"#)], "help");
    assert_eq!((status, err.as_str()), (0, ""));
    assert!(out.contains("Chronolog OS shell"), "help header: {out}");
    assert!(out.contains("python3"), "help lists installed packages: {out}");

    for name in ["ll", "la", "help"] {
        let (status, out, _) = run_with(&[], &format!("which {name}"));
        let expected = format!("builtin:{name}\n");
        assert_eq!((status, out.as_str()), (0, expected.as_str()));
    }

    let _ = std::fs::remove_dir_all(&dir);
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
    let status = sh.run_script(script, stdin.as_bytes(), &mut out, &mut err);
    (status, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap())
}

#[test]
fn file_permission_tests_follow_the_mode() {
    let dir = TempDir::new("mode");
    let bits = |path: &str| {
        run(&format!("for o in r w x; do if [ -$o '{path}' ]; then printf $o; else test ! -$o '{path}' && printf .; fi; done"), "", 0)
    };
    assert_eq!(bits(&dir.file("program", "", 0o755)), "rwx");
    assert_eq!(bits(&dir.file("text", "", 0o644)), "rw.");
    assert_eq!(bits(&dir.file("locked", "", 0o500)), "r.x");
    assert_eq!(bits(dir.0.join("missing").to_str().unwrap()), "...");
    std::os::unix::fs::symlink("text", dir.0.join("link")).unwrap();
    assert_eq!(bits(dir.0.join("link").to_str().unwrap()), "rw.", "a link has the mode of its file");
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

#[test]
fn sh_refuses_what_it_cannot_run() {
    let dir = TempDir::new("refused");
    let script = dir.file("s", "echo ran", 0o644);
    for (command, code, says) in [
        ("sh -e /no/such/script", 127, "sh: /no/such/script: No such file or directory\n"),
        (&format!("sh -eZ {script}"), 2, "sh: -Z: invalid option\n"),
        (&format!("sh --frobnicate {script}"), 2, "sh: --frobnicate: invalid option\n"),
        (&format!("sh -o frobnicate {script}"), 2, "sh: -o frobnicate: invalid option name\n"),
        ("sh -e -c", 2, "sh: -c: option requires an argument\n"),
        ("sh /", 126, "sh: /: Is a directory\n"),
    ] {
        assert_eq!(run_both(command, "echo from stdin"), (code, String::new(), says.into()), "{command}");
    }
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
fn a_script_runs_when_it_is_executable() {
    let dir = TempDir::new("scripts");
    let plain = dir.file("plain", "echo \"$0 $#\"; exit 4\n", 0o644);
    let bash = dir.file("bash", "#!/usr/bin/env bash\nfor a; do echo \"<$a>\"; done\n", 0o755);
    let strict = dir.file("strict", "#!/bin/sh -e\nfalse\necho no\n", 0o755);
    let lost = dir.file("lost", "#!/no/such/program\n", 0o755);
    let (code, out, err) = run_both(&format!("{plain} a"), "");
    assert_eq!((code, out.as_str()), (126, ""), "{err}");
    assert!(err.contains("Permission denied"), "{err}");
    assert_eq!(run_both(&format!("chmod +x {plain}; {plain} a 'b c'"), ""), (4, format!("{plain} 2\n"), String::new()));
    assert_eq!(run_both(&format!("{bash} 'a b' c"), "").1, "<a b>\n<c>\n");
    assert_eq!(run_both(&strict, "").0, 1);
    assert_eq!(run_both(&lost, "").0, 127);
    assert_eq!(run_both(&format!("chmod 600 {bash}; {bash}"), "").0, 126);
}

#[test]
fn chmod_takes_numbers_and_letters() {
    let dir = TempDir::new("modes");
    let file = dir.file("f", "x", 0o644);
    for (mode, shown) in [("+x", "755"), ("u=rw,go=", "600"), ("g+w,o+r", "624"), ("a-w", "404"), ("u+X", "404"), ("750", "750"), ("o=g", "755"), ("go-rwx", "700")] {
        assert_eq!(run_both(&format!("chmod {mode} {file}; stat -c %a {file}"), "").1, format!("{shown}\n"), "{mode}");
    }
    for bad in ["zz", "888", "+q", "u"] {
        assert_eq!(run_both(&format!("chmod {bad} {file}"), "").0, 1, "{bad}");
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
        let code = sh.run_script(&format!("cd {} && rg {args}", root.display()), b"", &mut out, &mut err);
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
        let got = sh.run_script(&format!("cd {} && rg {args}", root.display()), &[], &mut out, &mut err);
        assert_eq!((got, String::from_utf8(out).unwrap(), String::from_utf8(err).unwrap()), (status, expected.into(), told.into()), "rg {args}");
    };
    check("-l hit", 0, ".env.example\n.github/ci\nd/in\n", "");
    check("--sortr path -l hit", 0, "d/in\n.github/ci\n.env.example\n", "");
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
        sh.run_script(&format!("cd {} && rg --json {args}", root.display()), &[], &mut out, &mut Vec::new());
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
fn printf_q_quotes_as_bash_does_and_pipestatus_has_each_status() {
    assert_eq!(
        run(r##"printf '%q\n' "it's a b" '' 'a$b' $'x\ny' plain-1 '~x' 'a~' 'a=~' '#c' 'a#' é '{},!' $'\t\001\e'"##, "", 0),
        "it\\'s\\ a\\ b\n''\na\\$b\n$'x\\ny'\nplain-1\n\\~x\na~\na=\\~\n\\#c\na#\né\n\\{\\}\\,\\!\n$'\\t\\001\\E'\n"
    );
    assert_eq!(run("false | true; echo ${PIPESTATUS[@]}; true | false | true; echo ${#PIPESTATUS[@]} ${PIPESTATUS[1]}; false; echo $PIPESTATUS ${PIPESTATUS[5]-none}", "", 0), "1 0\n3 1\n1 none\n");
}
