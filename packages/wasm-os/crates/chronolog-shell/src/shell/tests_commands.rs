//! The ordinary Unix commands. What is expected is what GNU's print, or POSIX says.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Each script in a directory of its own: its status and what it writes.
fn table(cases: &[(&str, i32, &str)]) {
    static MADE: AtomicUsize = AtomicUsize::new(0);
    let mut failed = Vec::new();
    for &(script, status, expected) in cases {
        let dir = std::env::temp_dir().join(format!("chronolog-commands-{}-{}", std::process::id(), MADE.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir(&dir).unwrap();
        let mut sh = Shell::new(dir.to_string_lossy().into_owned(), BTreeMap::new(), vec![]);
        let (mut out, mut err) = (vec![], vec![]);
        let got = sh.run_script(script, &crate::input::Input::none(), &mut out, &mut err);
        std::fs::remove_dir_all(&dir).unwrap();
        let out = String::from_utf8_lossy(&out);
        if got != status || out != expected {
            failed.push(format!("{script}\n  expected {status} {expected:?}\n  got      {got} {out:?}\n  stderr   {}", String::from_utf8_lossy(&err)));
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

#[test]
fn system() {
    table(&[
        ("nproc; nproc --all; getconf _NPROCESSORS_ONLN", 0, "1\n1\n1\n"),
        ("nproc --frob", 1, ""),
        ("getconf PAGESIZE; getconf PATH_MAX /", 0, "65536\n4096\n"),
        ("getconf GNU_LIBC_VERSION", 2, ""),
        ("hostname; uname -n; arch; uname -sm; uname -o", 0, "chronolog-wasm\nchronolog-wasm\nwasm32\nLinux wasm32\nGNU/Linux\n"),
        ("hostname other", 1, ""),
        ("logname; arch -x", 1, "chronolog\n"),
        ("tty; echo $?; tty -s", 1, "not a tty\n1\n"),
        ("stty size", 1, ""),
        ("locale -a; LANG=en_US.UTF-8; export LANG; locale charmap", 0, "C\nC.UTF-8\nPOSIX\nUTF-8\n"),
        ("locale -k LC_TIME", 1, ""),
        ("TERM=xterm-256color; export TERM; tput setaf 1; tput setaf 100; tput sgr0; tput cols", 0, "\x1b[31m\x1b[38;5;100m\x1b(B\x1b[m80\n"),
        ("tput bold", 2, ""),
        ("mkfifo pipe; echo $?; test -e pipe; echo $?; command -v mkfifo", 1, "1\n1\n"),
        ("uptime; free", 1, ""),
    ]);
}

#[test]
fn processes() {
    table(&[
        ("nohup echo a; setsid echo b; nice -n 5 echo c; nice", 0, "a\nb\nc\n0\n"),
        ("nohup --frob true", 125, ""),
        ("flock l echo in; flock -n l sh -c 'echo held'; flock -s l flock -sn l echo both", 0, "in\nheld\nboth\n"),
        ("flock l flock -n l echo no; echo $?; flock l sh -c 'flock -E 7 -w 1 l true'; echo $?; flock l flock l true", 71, "1\n7\n"),
        ("(flock -n 9 || exit 1; echo locked) 9>l; flock 8", 65, "locked\n"),
        ("ulimit; ulimit -n; ulimit -c 0 && ulimit -n 1024 && echo same", 0, "unlimited\n1024\nsame\n"),
        ("ulimit -n 256", 1, ""),
        ("ulimit -s", 2, ""),
        ("yes | head -n 3; yes a b | head -n 1; set -o pipefail; yes | head -n 1", 141, "y\ny\ny\na b\ny\n"),
        ("yes", 1, ""),
        ("yes() { echo mine; }; yes", 0, "mine\n"),
        ("sleep 5 & pgrep -l sle; pkill sleep; echo $?; pgrep sleep", 1, "2 sleep\n0\n"),
        ("sleep 5 & disown; jobs; fg", 1, ""),
    ]);
}

#[test]
fn numbers_and_names() {
    table(&[
        ("factor 1 12 18446744073709551615", 0, "1:\n12: 2 2 3\n18446744073709551615: 3 5 17 257 641 65537 6700417\n"),
        ("factor x", 1, ""),
        ("numfmt --to=iec 1536 999999 -1500; numfmt --to=si 1000; numfmt --to=iec-i --suffix=B 1536; numfmt --from=iec 1.5K", 0, "1.5K\n977K\n-1.5K\n1.0k\n1.5KiB\n1536\n"),
        ("numfmt 1K", 2, ""),
        ("printf '3 5\\n1 2\\n2 3\\n4 2\\n' | tsort", 0, "1\n4\n2\n3\n5\n"),
        ("printf 'a b\\nb c\\nc a\\n' | tsort", 1, "a\nb\nc\n"),
        ("pathchk a/b && pathchk -p abcdefghijklmno", 1, ""),
        ("printf 'hello\\n' | cksum; printf x > f; cksum f", 0, "3015617425 6\n12738659 1 f\n"),
        ("cksum -a sha1 f", 1, ""),
        ("printf 'b\\na\\nc\\n' > s; md5sum s; sha224sum s", 0,
            "c50b8a351c4f73c8f4faac01e26bcbff  s\n9a78ce2a78bf4bef93fbfffa88792874c79cc8195a7ad0ca17fd9125  s\n"),
        ("printf 'b\\na\\nc\\n' > s; sha512sum s | tee sums; sha512sum -c sums", 0,
            "0d7bdb193b2d99c78fca21b9ef2b7f9917b1c55f02d6d02be2bea055b068b5536ec4741577b4f35b6d459a0d803883850c2ad72190fbb74cddc40baa6c4a3e96  s\ns: OK\n"),
        ("export A=1; echo '$A ${A} $B ${B' | envsubst; echo '$A $C' | envsubst '$A'; envsubst -v '$A ${B}'", 0, "1 1  ${B\n1 $C\nA\nB\n"),
        ("envsubst a b", 1, ""),
        ("echo a > f; link f g; cat g; unlink g; test -e g; echo $?; unlink .", 1, "a\n1\n"),
        ("touch f; chown $(id -u):$(id -g) f && chgrp users f && echo own; chown root f", 1, "own\n"),
        ("printf abc > f; truncate -s 5 f; truncate -s -4 f; cat f", 0, "a"),
        ("truncate f", 1, ""),
        ("echo x > f; install -D -m 600 f a/b/g; cat a/b/g; stat -c %a a/b/g", 0, "x\n600\n"),
        ("touch f; install -s f g", 1, ""),
    ]);
}

#[test]
fn cutting_and_joining() {
    table(&[
        ("seq 10 > n; split -n l/3 n; head -c 100 xaa; echo -; cat xac; split -l 4 -d n p; cat p02", 0, "1\n2\n3\n4\n-\n8\n9\n10\n9\n10\n"),
        ("seq 100 | split -l 1 -d; ls x* | sed -n '90,91p'", 0, "x89\nx9000\n"),
        ("seq 30 | split -l 1 -a 1", 1, ""),
        ("printf 'a\\nb\\nsep\\nc\\nsep\\nd\\n' > f; csplit f /sep/ '{*}'; cat xx01", 0, "4\n6\n6\nsep\nc\n"),
        ("printf 'a\\nb\\nsep\\nc\\n' > f; csplit -s f 3 /sep/; cat xx01; cat xx02", 0, "sep\nc\n"),
        ("seq 3 > f; csplit f /nope/; ls xx*", 2, "6\n"),
        ("printf '1 a x\\n2 b y\\n4 d w\\n' > a; printf '1 A\\n3 C\\n4 D\\n' > b; join a b; join -a1 -a2 -e- -o auto a b", 0,
            "1 a x A\n4 d w D\n1 a x A\n2 b y -\n3 - - C\n4 d w D\n"),
        ("printf 'b 1\\na 2\\n' > a; printf '1 x\\n' > b; join a b", 1, ""),
    ]);
}

#[test]
fn layout() {
    let paragraph = "printf 'The quick brown fox jumps over the lazy dog. It barked.  Then\\nthe fox ran away into the deep dark woods, where nobody (not even the hunter) could find it again for many days.\\nAnd that was that!\\n' > p;";
    table(&[
        (&format!("{paragraph} fmt -w 40 p"), 0,
            "The quick brown fox jumps over the\nlazy dog. It barked.  Then the fox\nran away into the deep dark woods,\nwhere nobody (not even the hunter)\ncould find it again for many days.\nAnd that was that!\n"),
        (&format!("{paragraph} fmt -u -w 30 p"), 0,
            "The quick brown fox jumps\nover the lazy dog. It barked.\nThen the fox ran away into\nthe deep dark woods, where\nnobody (not even the hunter)\ncould find it again for many\ndays.  And that was that!\n"),
        ("fmt -t", 1, ""),
        ("printf 'a\\nb\\n' | pr -t -n", 0, "    1\ta\n    2\tb\n"),
        ("printf 'a\\nb\\n' > s; pr -l 14 -h HEAD s | tail -n +4", 0, "\n\na\nb\n\n\n\n\n\n\n\n"),
        ("pr -2", 1, ""),
        ("printf 'aaaa    bbbb  c d        e\\n\\t  x  y\\n' | unexpand -a; printf 'abcdefg h\\n        x\\n' | unexpand -a; printf 'a\\tb\\n' | expand -t 4", 0,
            "aaaa\tbbbb  c d\t e\n\t  x  y\nabcdefg h\n\tx\na   b\n"),
        ("unexpand -t 2,4", 1, ""),
        ("printf 'one two three four five\\n' | fold -w 8 -s", 0, "one two \nthree \nfour \nfive\n"),
        ("fold -w 0", 1, ""),
        ("printf '\\0\\1abc\\0hello world\\0\\tindent\\377xy' > b; strings -t d b; strings -n 3 b", 0, "      6 hello world\n     18 \tindent\nabc\nhello world\n\tindent\n"),
        ("strings -e l", 1, ""),
        ("printf 'ab\\n\\0\\377c' | od -c; printf abcde | od; printf abcde | od -An -td2; printf '%048d' 0 | od -Ax -tx1", 0,
            "0000000   a   b  \\n  \\0 377   c\n0000006\n0000000 061141 062143 000145\n0000005\n  25185  25699    101\n000000 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30\n*\n000030\n"),
        ("od -t f4", 1, ""),
    ]);
    table(&[
        ("cal 2 2024", 0, "    February 2024   \nSu Mo Tu We Th Fr Sa\n             1  2  3\n 4  5  6  7  8  9 10\n11 12 13 14 15 16 17\n18 19 20 21 22 23 24\n25 26 27 28 29      \n                    \n"),
        ("cal 13 2024", 1, ""),
    ]);
}

#[test]
fn shuffled() {
    let source = "printf abcdefghijklmnopqrstuvwxyz0123456789 > r;";
    table(&[
        (&format!("{source} shuf --random-source=r -i 1-10 | tr '\\n' ' '"), 0, "8 2 5 6 1 7 10 3 9 4 "),
        (&format!("{source} shuf --random-source=r -n 3 -e a b c d e; shuf --random-source=r -r -n 6 -i 1-3 | tr '\\n' ' '"), 0, "c\ne\nd\n2 3 2 1 2 3 "),
        ("printf x > r; shuf --random-source=r -i 1-1000", 1, ""),
        ("seq 5 | shuf | sort", 0, "1\n2\n3\n4\n5\n"),
    ]);
}

#[test]
fn local_time() {
    let at = |zone: &str| format!("export TZ='{zone}'; for t in 1711846799 1711846800 1729990799 1729990800; do date -d @$t '+%F %T %Z %z'; done");
    let changes = "2024-03-31 01:59:59 CET +0100\n2024-03-31 03:00:00 CEST +0200\n2024-10-27 02:59:59 CEST +0200\n2024-10-27 02:00:00 CET +0100\n";
    table(&[
        (&at("Europe/Berlin"), 0, changes),
        (&at("CET-1CEST,M3.5.0,M10.5.0/3"), 0, changes),
        // Without its own days a rule changes when the United States do
        (&at(":CET-1CEST"), 0, "2024-03-31 02:59:59 CEST +0200\n2024-03-31 03:00:00 CEST +0200\n2024-10-27 02:59:59 CEST +0200\n2024-10-27 03:00:00 CEST +0200\n"),
        // The southern summer spans the new year; names between `<>`; before the first change
        ("TZ='<+1030>-10:30<+11>-11,M10.1.0,M4.1.0' date -d @1735689600 '+%T %Z %:z'", 0, "11:00:00 +11 +11:00\n"),
        ("TZ=America/New_York date -d @-3000000000 '+%F %T %Z'", 0, "1874-12-07 13:43:58 LMT\n"),
        ("TZ=Europe/Moscow date -d @1300000000 '+%F %T %Z %z'", 0, "2011-03-13 10:06:40 MSK +0300\n"),
        ("TZ=Asia/Kathmandu date -d @0 -Iseconds; TZ=America/New_York date -d @0 -R", 0, "1970-01-01T05:30:00+05:30\nWed, 31 Dec 1969 19:00:00 -0500\n"),
        ("date -d @0 '+%T %Z %z'; TZ=Europe/Berlin date -u -d @0 '+%T %Z %z'; TZ=Nowhere/Town date -d @0 '+%T %Z %z'", 0, "00:00:00 UTC +0000\n00:00:00 UTC +0000\n00:00:00 Nowhere +0000\n"),
        // A variable that is not exported is not the command's
        ("TZ=Europe/Berlin; date -d @0 +%H; TZ=Europe/Berlin date -d @0 +%H", 0, "00\n01\n"),
        ("export TZ=Europe/Berlin; date -d '2024-07-01 12:00' +%s; date -d '2024-10-27 02:30' +%s; date -d '2024-07-01T12:00:00-04:00' -Iseconds", 0,
            "1719828000\n1729992600\n2024-07-01T18:00:00+02:00\n"),
        // Clocks are set forward past this time
        ("TZ=Europe/Berlin date -d '2024-03-31 02:30'", 1, ""),
        ("export TZ=Asia/Kathmandu; touch f; stat -c %y f | grep -c ' +0545$'; date -r f +%z; ls -l f | grep -c chronolog", 0, "1\n+0545\n1\n"),
    ]);
}

#[test]
fn the_last_word_of_the_command_before() {
    table(&[
        // What bash 5.2 prints; nixpkgs' zstd does the last one
        (": a b; echo \"[$_]\"; x=1; echo \"[$_]\"; f() { echo \"in [$_]\"; : z; }; f p q; echo \"[$_]\"", 0, "[b]\n[]\nin [[]]\n[q]\n"),
        (": k; (echo sub; echo \"[$_]\"); echo \"[$_]\"; : m | cat; echo \"[$_]\"", 0, "sub\n[sub]\n[k]\n[[k]]\n"),
        ("mkdir -p a_ && cd $_ && basename \"$PWD\"; : 1 2; if [ -n x ]; then echo \"[$_] ${_:-no}\"; fi", 0, "a_\n[]] ]\n"),
    ]);
}

#[test]
fn a_reader_of_yes() {
    table(&[
        // One that closes: nothing is said, and `yes` ends as by SIGPIPE
        ("{ yes | head -n 3; echo ${PIPESTATUS[0]}; } 2>e; wc -c <e", 0, "y\ny\ny\n141\n0\n"),
        ("{ yes | grep -q y; echo ${PIPESTATUS[0]}; yes | grep -m 1 y; yes | sed 1q; echo ${PIPESTATUS[0]}; } 2>e; wc -c <e", 0, "141\ny\ny\n141\n0\n"),
        ("{ yes | awk '{ print; exit }'; yes | read x; echo ${PIPESTATUS[0]}; yes | tr y n | head -n 2; echo ${PIPESTATUS[0]}; } 2>e; wc -c <e", 0, "y\n141\nn\nn\n141\n0\n"),
        // One that wants more is told, and so is the script
        ("{ yes | wc -l; echo ${PIPESTATUS[0]}; } 2>e; cat e", 0, "524288\n1\nyes: stopped after 1 MiB: its reader may want more, and an endless writer cannot run here\n"),
        ("{ yes | head -n -1 | wc -l; echo ${PIPESTATUS[0]}; yes | tr y n | grep -c n; echo ${PIPESTATUS[0]}; } 2>e; grep -c 'stopped after 1 MiB' e", 0, "524287\n1\n524288\n1\n2\n"),
        ("set -o pipefail; yes | cat | wc -c", 1, "1048576\n"),
    ]);
}

#[test]
fn sizes_tables_and_processes() {
    let tree = "mkdir -p t/sub/deep; printf %1500s x >t/a; printf x >t/sub/deep/c";
    table(&[
        (&format!("{tree}; du -a -b t"), 0, "1500\tt/a\n1\tt/sub/deep/c\n1\tt/sub/deep\n1\tt/sub\n1501\tt\n"),
        (&format!("{tree}; du t; du -sh t; du --max-depth=1 -c t"), 0, "1\tt/sub/deep\n1\tt/sub\n2\tt\n1.5K\tt\n1\tt/sub\n2\tt\n2\ttotal\n"),
        (&format!("{tree}; du -s -a t"), 1, ""),
        ("du nowhere", 1, ""),
        ("printf 'a b  c\\n\\nlonger x\\n  lead y z\\n' | column -t", 0, "a       b  c\nlonger  x  \nlead    y  z\n"),
        ("printf 'a::c\\nbb:d:\\n:e:f\\n' | column -t -s :", 0, "a      c\nbb  d  \n    e  f\n"),
        ("printf 'a,b;c\\n' | column --table -s ',;' -o '|'", 0, "a|b|c\n"),
        ("echo a | column", 1, ""),
        ("sleep 5 & ps -o pid,comm; ps -p 2 -o args=", 0, "    PID COMMAND\n      1 sh\n      2 sleep\n      3 ps\nsleep 5\n"),
        ("ps -p 9 -o pid=; echo $?; ps u", 1, "1\n"),
        ("sleep 5 & ps aux | grep sle | awk '{print $2}'; ps -ef | grep sle | awk '{print $2}'", 0, "2\n2\n"),
        ("ps aux | head -n 1 | tr -s ' '; ps -ef | head -n 1 | tr -s ' '; ps ax | head -n 1 | tr -s ' '; ps -A | head -n 1 | tr -s ' '", 0,
            "USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND\nUID PID PPID C STIME TTY TIME CMD\n PID TTY STAT TIME COMMAND\n PID TTY TIME CMD\n"),
        ("df -h; echo $?; command -v df", 1, "1\n"),
    ]);
}

#[test]
fn awk_and_git_times() {
    table(&[
        (r#"export TZ=Europe/Berlin; awk 'BEGIN { print strftime("%F %T %Z %z", 1720000000); print strftime("%H %Z", 1720000000, 1)
  print mktime("2024 07 01 12 00 00"), mktime("2024 07 01 12 00 00", 1), mktime("2024 13 01 00 00 00")
  print mktime("2024 03 31 02 30 00"), mktime("2024 10 27 02 30 00"), mktime("2024 07 01")
  print mktime("2024 07 01 12 00 00 0"), mktime("2024 01 01 12 00 00 1"), (systime() > 1700000000) }'"#, 0,
            "2024-07-03 11:46:40 CEST +0200\n09 GMT\n1719828000 1719835200 1735686000\n1711848600 1729992600 -1\n1719831600 1704103200 1\n"),
        ("awk 'BEGIN { mktime() }'", 2, ""),
        (r#"export TZ=Asia/Kathmandu; git init -q; echo a >a; git add a; GIT_AUTHOR_DATE='1700000000 -0500' git commit -qm one
for d in local format-local:'%F %T %z %Z' iso-local default; do git log -1 --date="$d" --format=%ad; done; git log -1 --date=local | grep Date"#, 0,
            "Wed Nov 15 03:58:20 2023\n2023-11-15 03:58:20 +0545 +0545\n2023-11-15 03:58:20 +0545\nTue Nov 14 17:13:20 2023 -0500\nDate:   Wed Nov 15 03:58:20 2023\n"),
    ]);
}

/// Whole numbers and separators of one character go a shorter way, with the same results.
#[test]
fn numbers_and_separators_of_awk_and_seq() {
    table(&[
        ("seq -3 2 4; seq 5 -2 0; seq -w 8 11; seq 0.5 1 3; seq 1e3 1001; seq -s, 3; seq 1 0.5 2", 0,
            "-3\n-1\n1\n3\n5\n3\n1\n08\n09\n10\n11\n0.5\n1.5\n2.5\n1000\n1001\n1,2,3\n1.0\n1.5\n2.0\n"),
        ("seq 3 1", 0, ""),
        (r#"printf '007;1e2;12345678901234567890;+5;0x1f; 42 \n' | awk -F';' '{print $1+0, $2+0, ($3 == 12345678901234567890), $4+0, $5+0, $6+0, ($6 == 42), ($1 == 7)}'"#, 0,
            "7 100 1 5 0 42 1 1\n"),
        (r"printf 'aéb|c' | awk -Fé '{print $2}'; printf 'a\\b' | awk -F'\\' '{print $2}'", 0, "b|c\nb\n"),
        (r#"printf '1é2é3' | awk 'BEGIN{RS="é"} {n+=$1} /2/{k++} END{print NR, n, k}'"#, 0, "3 6 1\n"),
    ]);
}

#[test]
fn tar_updates_an_archive() {
    table(&[
        ("mkdir d; echo 1 > d/a; echo 2 > d/b; tar cf t.tar --mtime=2100-01-01 d; echo 3 > d/c; tar uvf t.tar d; tar tf t.tar; tar --update -f t.tar d; tar tf t.tar | wc -l", 0,
            "d/c\nd/\nd/a\nd/b\nd/c\n4\n"),
        ("echo 1 > a; tar cf t.tar --mtime=2000-01-01 a; echo 2 > a; tar uf t.tar a; tar tf t.tar; rm a; tar xf t.tar; cat a", 0, "a\na\n2\n"),
        ("echo 1 > a; tar uf new.tar a; tar tf new.tar; tar uzf new.tgz a 2>&1", 2, "a\ntar: cannot update compressed archives\n"),
    ]);
}

/// Patterns over a whole file, as nixpkgs' `substituteInPlace` has them: work that grows with the text, not with its square.
#[test]
fn patterns_over_long_texts() {
    table(&[
        (r#"t=$(seq 60000); a=${t//$'\n'5/<}; b=${t//[13]?/_}; c=${t%%7*}; d=${t#*59999}; e=${t//nothing*here/x}; f=${t/%6?000/end}; g=${t##*[!0-9]}
echo ${#t} ${#a} ${#b} ${#c} "$d" ${#e} "${f: -9}" $g"#, 0, "348893 337782 290557 12 \n60000 348893 59999\nend 60000\n"),
        (r#"x=aXbXc; echo ${x//X/} ${x/X/-} ${x//[Xb]/.} ${x/#a/_} ${x/%c/_} ${x/#X/_} ${x/%*X?/_} ${x//*/_} ${x%X*} ${x%%X*} ${x#*X} ${x##*X}; shopt -s nocasematch; echo ${x//x/-} ${x//A/-}"#, 0,
            "abc a-bXc a...c _XbXc aXbX_ aXbXc _ _ aXb a bXc c\na-b-c -XbXc\n"),
    ]);
}

/// All who read an input go on where the last one stopped. What bash and the GNU commands print.
#[test]
fn an_input_is_read_to_one_place() {
    let dir = std::env::temp_dir().join(format!("chronolog-shell-place-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let numbers = "printf '1\\n2\\n3\\n4\\n5\\n' > in; ";
    for (script, out) in [
        ("(cat; echo -; cat) < in", "1\n2\n3\n4\n5\n-\n"),
        ("{ head -n 1; echo -; sed 2q; echo -; cat; } < in", "1\n-\n2\n3\n-\n4\n5\n"),
        ("{ read a; (read b; echo \"$b\"); cat; } < in", "2\n3\n4\n5\n"),
        ("while read a; do echo \"[$a]\"; head -n 1; done < in", "[1]\n2\n[3]\n4\n[5]\n"),
        ("exec 3< in; read -u 3 x; read y <&3; echo \"$x $y\"; head -n 1 <&3; cat <&3; echo 6 >> in; cat <&3", "1 2\n3\n4\n5\n6\n"),
        ("exec 4<> in; read -u 4 a; echo X >&4; read -u 4 b; echo \"$a $b\"; cat in", "1 3\n1\nX\n3\n4\n5\n"),
        ("f() { read a; echo \"f $a\"; }; { f; f; sh -c 'read x; echo \"in $x\"'; cat; } < in", "f 1\nf 2\nin 3\n4\n5\n"),
        ("printf 'äöx\\n' | { read -n 2 a; echo \"$a\"; cat; }", "äö\nx\n"),
        ("{ grep -m 1 '[24]'; echo -; cat; } < in", "2\n-\n3\n4\n5\n"),
        ("{ dd bs=1 count=2 2> /dev/null; echo -; env cat; cat; } < in", "1\n-\n2\n3\n4\n5\n"),
        ("{ true; ls > /dev/null; xargs echo; cat; } < in", "1 2 3 4 5\n"),
        ("exec < in; read a; echo \"$a\"; (read b; echo \"$b\"); cat", "1\n2\n3\n4\n5\n"),
    ] {
        let (mut stdout, mut err) = (Vec::new(), Vec::new());
        let mut sh = Shell::new(dir.to_string_lossy().into_owned(), Default::default(), Vec::new());
        sh.run_script(&format!("{numbers}{script}"), &crate::input::Input::none(), &mut stdout, &mut err);
        assert_eq!((String::from_utf8_lossy(&stdout), String::from_utf8_lossy(&err)), (out.into(), "".into()), "{script}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
