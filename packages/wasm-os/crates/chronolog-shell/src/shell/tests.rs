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
        "CHRONOLOG_ACCOUNTS".into(),
        r#"[{"user":"alice","uid":1001},{"user":"bob","uid":1002}]"#.into(),
    );
    env.insert(
        "CHRONOLOG_PACKAGES".into(),
        r#"{"jq":"cas:sha256-0000000000000000000000000000000000000000000000000000000000000000"}"#.into(),
    );
    let mut sh = Shell::new("/tmp".into(), env, vec!["one".into(), "two".into()]);
    let (mut out, mut err) = (vec![], vec![]);
    let status = sh.run_script(
        "id -un; which jq echo; shift; echo $1; cat /etc/passwd | grep bob; cat /proc/self/uid",
        b"",
        &mut out,
        &mut err,
    );
    assert_eq!(status, 0, "{}", String::from_utf8_lossy(&err));
    assert_eq!(
        String::from_utf8(out).unwrap(),
        "alice\n/pkg/jq\nbuiltin:echo\ntwo\nbob:x:1002:1000:bob:/mnt/home/bob:/bin/sh\n1001\n"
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
