//! The ordinary Unix commands. What is expected is what GNU's print, or POSIX says.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Each script in a directory of its own: its status and what it writes.
fn table(cases: &[(&str, i32, &str)]) {
    static MADE: AtomicUsize = AtomicUsize::new(0);
    // The OS's own, whatever the machine has that runs this
    unsafe { libc::umask(0o022) };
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
        ("uptime; free", 1, ""),
    ]);
}

#[test]
fn diff() {
    table(&[
        ("mkdir -p a/s b/s; printf '1\n2\n3\n' > a/f; printf '1\nx\n3\n' > b/f; echo z > a/g; echo q > a/s/h; echo r > b/s/h; diff -r a b; diff -rq a b; diff a b", 1,
            "diff -r a/f b/f\n2c2\n< 2\n---\n> x\nOnly in a: g\ndiff -r a/s/h b/s/h\n1c1\n< q\n---\n> r\nFiles a/f and b/f differ\nOnly in a: g\nFiles a/s/h and b/s/h differ\ndiff a/f b/f\n2c2\n< 2\n---\n> x\nOnly in a: g\nCommon subdirectories: a/s and b/s\n"),
        ("mkdir -p a/s b; echo q > a/s/h; diff -ruN a b | cut -f1; diff -rN -x h a b; echo $?; diff -r a nope; echo $?", 0,
            "diff -ruN a/s/h b/s/h\n--- a/s/h\n+++ b/s/h\n@@ -1 +0,0 @@\n-q\n0\n2\n"),
        ("mkdir 'a b' c; echo 1 > 'a b/f'; echo 2 > c/f; mkfifo c/p; mkdir c/d; echo > 'a b/d'; diff -r 'a b' c", 1,
            "File a b/d is a regular file while file c/d is a directory\ndiff -r \"a b/f\" c/f\n1c1\n< 1\n---\n> 2\nOnly in c: p\n"),
        ("printf 'A  b\n\nc\nd\n' > x; printf 'a b\nc \nD\n' > y; diff -iwB x y; echo $?; diff -b x y; diff -y x y", 2, "0\n1,2c1\n< A  b\n< \n---\n> a b\n4c3\n< d\n---\n> D\n"),
        ("printf 'int f(void)\n{\n  a;\n  b;\n  c;\n  d;\n}\n' > x; sed 's/d;/D;/' x > y; diff -U1 -p --label a --label b x y", 1,
            "--- a\n+++ b\n@@ -5,3 +5,3 @@ int f(void)\n   c;\n-  d;\n+  D;\n }\n"),
        ("printf a > x; printf 'a\n' > y; diff x y; diff -w x y; echo $?; echo 1 > z; mkdir d; echo 2 > d/z; diff z d", 1,
            "1c1\n< a\n\\ No newline at end of file\n---\n> a\n0\n1c1\n< 1\n---\n> 2\n"),
    ]);
}

#[test]
fn traps() {
    table(&[
        ("trap 'echo \"e: $BASH_COMMAND\"' ERR; false; true && ls nope 2> /dev/null; echo end", 0, "e: false\ne: ls nope 2> /dev/null\nend\n"),
        ("trap '' TERM; kill $$; trap 'exit 3' TERM; trap 'echo bye' EXIT; kill $$; echo no", 3, "bye\n"),
        ("trap 'echo c' CHLD WINCH; trap -p WINCH; kill -URG $$; trap x NOSUCH", 2, "trap -- 'echo c' SIGWINCH\n"),
        ("set -C; echo a > f; echo b > f; echo $?; echo c >> f; echo d >| g; echo e > /dev/null; cat f; (echo $$ > lock) 2> /dev/null && echo mine; (echo $$ > lock) 2> /dev/null || echo taken; set +C; echo z > f; cat f", 0,
            "1\na\nc\nmine\ntaken\nz\n"),
        ("y=Hello; echo ${y~} ${y~~} ${y^^[a-l]} ${y,,} ${y^^}; date -ud @0 +%F; date -u --date '1 Jan 2020' +%F", 0, "hello hELLO HELLo hello HELLO\n1970-01-01\n2020-01-01\n"),
        ("fg; echo $?; set -m; fg %3; echo $?; case $- in *m*) echo m;; esac", 0, "1\n1\nm\n"),
    ]);
}

#[test]
fn hex() {
    table(&[
        ("printf 'hello world, this\\n\\000\\377' > f; xxd f; xxd -p f; xxd -i f; xxd -s 3 -l 5 -c 4 -g 1 f; xxd -b -l 2 f; xxd f | xxd -r | cmp - f; xxd -p f | xxd -r -p | cmp - f; echo $?", 0,
            "00000000: 6865 6c6c 6f20 776f 726c 642c 2074 6869  hello world, thi\n00000010: 730a 00ff                                s...\n68656c6c6f20776f726c642c20746869730a00ff\nunsigned char f[] = {\n  0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x77, 0x6f, 0x72, 0x6c, 0x64, 0x2c,\n  0x20, 0x74, 0x68, 0x69, 0x73, 0x0a, 0x00, 0xff\n};\nunsigned int f_len = 20;\n00000003: 6c 6f 20 77  lo w\n00000007: 6f           o\n00000000: 01101000 01100101                                      he\n0\n"),
        ("printf 'ab%.0s' $(seq 25) | hexdump -C; echo abc | hexdump; echo abc | hexdump -x; echo abc | hd -n 2; hexdump nope", 1,
            "00000000  61 62 61 62 61 62 61 62  61 62 61 62 61 62 61 62  |abababababababab|\n*\n00000030  61 62                                             |ab|\n00000032\n0000000 6261 0a63                              \n0000004\n0000000    6261    0a63                                                \n0000004\n00000000  61 62                                             |ab|\n00000002\n"),
    ]);
}

/// What scripts that build and install things begin with
#[test]
fn idioms_of_scripts() {
    table(&[
        (r#"arr=(3 1 2); IFS=$'\n' sorted=($(sort <<< "${arr[*]}")); unset IFS; echo "${sorted[@]}" ${#sorted[@]}; i=1 sorted[i]=x j=2; echo ${sorted[*]} $j"#, 0, "1 2 3 3\n1 x 3 2\n"),
        ("exec 200> lock; flock -n 200 && echo got >&200; exec 200>&-; cat lock; echo a 300> f; ls f; echo b 12>&1 >&12; cat f; { echo e >&2; } 2>&10 10>&1", 1, "got\nf\nb\na 300\n"),
        ("[[ $OSTYPE == linux-gnu* ]] && [ $EUID -ge 0 ] && [ $SHLVL -ge 1 ] && [ $HOSTNAME = $(hostname) ] && echo $OPTIND; HOSTNAME=x; echo $HOSTNAME; env | grep -c OSTYPE", 1, "1\nx\n0\n"),
        ("set -x; echo a; b=1; { set +x; } 2> /dev/null", 0, "a\n"),
        ("{ set -x; echo a; b=1; [ $b = 2 ] || echo c; } 2>&1", 0, "+ echo a\na\n+ b=1\n+ '[' 1 = 2 ']'\n+ echo c\nc\n"),
        ("hash ls cat; echo $?; hash -r; hash nosuch ls 2>&1", 1, "0\nsh: hash: nosuch: not found\n"),
        ("echo in | { read -t 2 x; echo $? $x; read -t 0.5 y; echo $?; }; read -t x y 2> /dev/null; echo $?; read -t 0 <<< a; echo $?; mkfifo p; exec 5<> p; read -t 0.05 -u 5 z; echo $?; echo late >&5; read -t 5 -u 5 z; echo $? $z", 0, "0 in\n1\n1\n0\n142\n0 late\n"),
    ]);
}

/// `cd` and `pwd` with links, `-P`, `-L` and `CDPATH`
#[test]
fn directories_through_links() {
    table(&[
        ("t=$(pwd); mkdir -p r/s; ln -s r/s l; cd -P l; echo ${PWD#$t}; cd - > /dev/null; cd -L -- l; echo ${PWD#$t}; p=$(pwd -P); echo ${p#$t}; cd ..; [ \"$PWD\" = \"$t\" ] && echo back", 0, "/r/s\n/l\n/r/s\nback\n"),
        ("mkdir -p a/b; touch f; (cd a b) 2> /dev/null || echo many; cd f 2>&1; cd none 2>&1; cd -x 2> /dev/null; echo $?; unset OLDPWD; cd - 2>&1; t=$(pwd); x=$(CDPATH=$t/a; cd b); echo ${x#$t}; CDPATH=$t/a; cd ./b 2> /dev/null", 1,
            "many\nsh: cd: f: Not a directory\nsh: cd: none: No such file or directory\n2\nsh: cd: OLDPWD not set\n/a/b\n"),
    ]);
}

/// Names are shown after the directory they were asked for in
#[test]
fn names_under_the_directory_asked_for() {
    table(&[
        ("mkdir a; echo x > a/f; grep -r x; grep -r x .; grep -rl x ./a a/; cd a; grep -rc x ..", 0, "a/f:x\n./a/f:x\n./a/f\na/f\n../a/f:1\n"),
        ("mkdir a; echo x > a/f; rg x < /dev/null; rg x . < /dev/null; rg --files; rg --files .; rg --files a", 0, "a/f:x\n./a/f:x\na/f\n./a/f\na/f\n"),
        ("printf 'a\\nc\\nb\\nb\\n' > s; sort -c s 2>&1; printf 'a\\na\\n' | sort -cu 2>&1; printf 'a\\na\\n' | sort -c; echo $?; sort -C s", 1, "sort: s:3: disorder: b\nsort: -:2: disorder: a\n0\n"),
        ("touch f; ln -s f l; ln -s none d; mkdir e; ln -s e m; find . -xtype l; find . -xtype f | sort; find . -xtype d | sort; find . -type l | wc -l", 0, "./d\n./f\n./l\n.\n./e\n./m\n3\n"),
    ]);
}

/// A link's size is the length of what it says. The OS's `lstat` gives links none, as Linux's
/// gives none to those of `/proc`, which stand in for them here.
#[test]
#[cfg(target_os = "linux")]
fn links_have_the_size_of_what_they_say() {
    table(&[
        ("mkdir d; ln -s d/target l; stat -c '%s %F' l; ls -l l | awk '{print $5}'; find l -printf '%s\\n'; du -b l; find l -empty", 0,
            "8 symbolic link\n8\n8\n8\tl\n"),
        ("l=/proc/self/root; stat -c '%s %F' $l; stat --printf '%s\\n' $l; ls -l $l | awk '{print $5}'; find $l -maxdepth 0 -printf '%s\\n'; find $l -maxdepth 0 -size 1c; du -b $l; find $l -maxdepth 0 -empty", 0,
            "1 symbolic link\n1\n1\n1\n/proc/self/root\n1\t/proc/self/root\n"),
    ]);
}

#[test]
fn tar_names() {
    table(&[
        ("mkdir -p p/src/.git; echo x > p/src/a; echo h > p/src/.git/HEAD; cd p; tar czf ../t.tgz .; cd ..; tar tzf t.tgz; mkdir q; tar xvzf t.tgz -C q --strip-components=1; find q | sort", 0,
            "./\n./src/\n./src/.git/\n./src/.git/HEAD\n./src/a\n./src/\n./src/.git/\n./src/.git/HEAD\n./src/a\nq\nq/src\nq/src/.git\nq/src/.git/HEAD\nq/src/a\n"),
        ("mkdir -p a/b c; echo 1 > a/b/f; cd c; tar cf t ../a/b; tar cf u \"$(cd ../a && pwd)/b/f\"; tar tf t; tar tf u | grep -c '^/'; tar xf t; cat a/b/f; tar xf t ./a/b/f; echo $?", 0, "a/b/\na/b/f\n0\n1\n0\n"),
        ("d=$(printf 'd%.0s' $(seq 90)); mkdir -p $d/$d; echo long > $d/$d/f; ln -s $d/$d/f l; tar cf t ./$d l; rm -r $d l; tar xf t; cat l; tar tf t | tail -n 2 | cut -c1-4", 0, "long\n./dd\nl\n"),
        ("mkdir a; echo 1 > a/f; touch -d '2020-01-02 03:04:05 UTC' a/f; tar cf t a; rm a/f; tar xf t; TZ=UTC date -r a/f '+%F %T'; tar cf t --mtime=@5 a; tar xf t; date -r a/f +%s; tar xf t ./nope", 2, "2020-01-02 03:04:05\n5\n"),
        ("tar cf t -T /dev/null; echo $?; tar tf t; tar cf t 2> /dev/null", 2, "0\n"),
        ("mkdir -p p/node_modules p/s; touch p/node_modules/x p/s/y; cd p; tar cf ../t --exclude=./node_modules .; tar tf ../t; mkdir -m 700 d; tar cf t d; rm -r d; tar xf t; stat -c %a d", 0, "./\n./s/\n./s/y\n755\n"),
    ]);
}

#[test]
fn fifos() {
    table(&[
        ("mkfifo p; mkfifo -m 600 q; mknod r p; test -p p && test -p q && [ -p r ] && [ ! -f p ]; echo $?; stat -c '%F %A' p q r", 0, "0\nfifo prw-r--r--\nfifo prw-------\nfifo prw-r--r--\n"),
        ("mkfifo p; touch f; mkdir d; ls -F; ls -l p | cut -c1-10; find . -type p; find . -type f; test -p f; echo $?", 0, "d/\nf\np|\nprw-r--r--\n./p\n./f\n1\n"),
        ("mkdir a; mkfifo -m 640 a/p; cp -r a b; stat -c '%A' b/p; mv b/p q; test -p q; echo $?; rm q; ls", 0, "prw-r-----\n0\na\nb\n"),
        ("umask 027; mkfifo p; stat -c %a p; mkfifo p; echo $?; mkfifo none/p", 1, "640\n1\n"),
        ("mkfifo; mkfifo -m 9 p; mknod d c 1 3; mknod p; ls", 0, ""),
        // What walks a directory does not wait at one
        ("mkdir d; mkfifo d/p; echo hi > d/f; grep -r hi d; rg hi d; rg --files d", 0, "d/f:hi\nd/f:hi\nd/f\n"),
        ("mkfifo -m 640 p; echo hi > f; chmod 644 f; tar cf t p f; tar tvf t | cut -c1-10; mkdir o; tar xf t -C o; stat -c '%F %A' o/p; cat o/f; tar tf t p", 0, "prw-r-----\n-rw-r--r--\nfifo prw-r-----\nhi\np\n"),
    ]);
}

#[test]
fn processes() {
    table(&[
        ("rg --version; sed --version; bash --version | cut -d' ' -f4; echo --version; grep --version x", 2, "ripgrep 14.1.1 (chronolog-shell)\nsed (chronolog-shell)\n5.3.0(1)-release\n--version\n"),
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

#[test]
fn awk_and_other_commands() {
    table(&[
        (r##"printf 'b\na\n' | awk '{print | "sort"} END {close("sort"); print "done"}'"##, 0, "a\nb\ndone\n"),
        (r##"awk 'BEGIN { while (("printf \"a b\\nc\\n\"" | getline l) > 0) print "got " l; "echo q w" | getline; print NF, $2 }'"##, 0, "got a b\ngot c\n2 w\n"),
        (r##"awk 'BEGIN { print close("no"); print "x" | "cat; exit 3"; print close("cat; exit 3"); print system("exit 4") }'"##, 0, "-1\nx\n3\n4\n"),
        (r##"awk 'BEGIN { print "n" > "o"; system("cat o"); close("o"); while ((getline l < "o") > 0) print "r " l; print "first"; system("echo second"); print "third" }'"##, 0, "n\nr n\nfirst\nsecond\nthird\n"),
        (r##"printf '1 x\n2 y\n' | awk '{ cmd = "echo " $2 $2; cmd | getline r; close(cmd); print $1, r } END { print "to err" | "cat 1>&2"; exit 7 }'"##, 7, "1 xx\n2 yy\n"),
        (r##"printf 'x\ny\n' > l; awk '{ system("cat; echo f " $1) }' l < l"##, 0, "x\ny\nf x\nf y\n"),
        (r##"awk 'BEGIN { print substr ("hello", 2, 3), length ("abc"); print "a" "b" | "cat" }'"##, 0, "ell 3\nab\n"),
        (r##"awk 'BEGIN { print "a" > "/no/such/dir/f"; print "not here" }'"##, 2, ""),
    ]);
}

#[test]
fn zero_ended_lines_and_chance() {
    table(&[
        (r##"printf 'a\nb\0c d\0' | grep -z 'a.b' | tr '\0' '@'; printf 'a\nb\0b\0' | grep -zc '^b$'; printf 'x one\0y two\0' | grep -zo '[a-z]*$' | tr '\0' '@'"##, 0, "a\nb@1\none@two@"),
        (r##"mkdir d; echo hit > 'd/a b'; echo no > d/c; echo hit > d/e; grep -rlZ hit d | sort -z | xargs -0 -n1 echo; grep -cZ hit d/c d/e | tr '\0' '@'"##, 0, "d/a b\nd/e\nd/c@0\nd/e@1\n"),
        (r##"printf 'foo\r\nbar\r\n' | grep foo; printf 'foo\r\n' | grep -c 'foo$'"##, 1, "foo\r\n0\n"),
        (r##"seq 50 > a; sort -R a > b; cmp -s a b; echo $?; sort -n b | cmp a; printf 'b\na\nb\na\nb\n' | sort -R | uniq | wc -l"##, 0, "1\n2\n"),
    ]);
}

/// Whatever command makes a file or a directory, `umask` says its mode; a copy has no more than what it was made from.
#[test]
fn modes_of_what_commands_make() {
    table(&[
        (r##"umask 077; echo a > a; cp a b; mkdir -p d/e; cp -r d f; tee t < a > /dev/null; sort -o s a; tar cf x.tar a d; stat -c '%a %n' a b d d/e f f/e t s x.tar"##, 0, "600 a\n600 b\n700 d\n700 d/e\n700 f\n700 f/e\n600 t\n600 s\n600 x.tar\n"),
        (r##"umask 022; mkdir w; touch w/f; chmod 664 w/f; echo '#!/bin/sh' > w/g; chmod 775 w/g; tar cf x.tar w; mkdir o; (umask 077; tar xf x.tar -C o); stat -c '%a %n' o/w o/w/f o/w/g"##, 0, "700 o/w\n600 o/w/f\n700 o/w/g\n"),
        (r##"umask 022; mkdir w; touch w/f; chmod 664 w/f; tar cf x.tar w; mkdir o p; tar xf x.tar -C o; tar xpf x.tar -C p; stat -c '%a %n' o/w/f p/w/f"##, 0, "644 o/w/f\n664 p/w/f\n"),
        (r##"umask 022; echo secret > k; chmod 600 k; cp k l; mkdir pr; chmod 700 pr; cp k pr; cp -r pr qr; echo > old; cp k old; stat -c '%a %n' l pr/k qr qr/k old"##, 0, "600 l\n600 pr/k\n700 qr\n600 qr/k\n644 old\n"),
        (r##"umask 022; echo x > r; chmod 444 r; cp r s; stat -c '%a' s; echo '#!/bin/sh' > e; chmod 777 e; cp e g; stat -c '%a' g; cp -p e h; stat -c '%a' h"##, 0, "444\n755\n777\n"),
        (r##"umask 077; echo a | awk '{ print > "w" }'; seq 9 | split -l 3 - p; dd if=w of=z 2>/dev/null; truncate -s 3 tr; sed -n 'w sw' w; install -m 644 w ins; mkfifo ff; stat -c '%a %n' w paa z tr sw ins ff"##, 0, "600 w\n600 paa\n600 z\n600 tr\n600 sw\n644 ins\n600 ff\n"),
        (r##"umask 077; touch a; umask 022; echo more >> a; stat -c %a a"##, 0, "600\n"),
        (r##"umask 027; touch f; chmod +w f; chmod +x f; stat -c %a f"##, 0, "750\n"),
        (r##"umask 077; x=$(echo hi > sub; echo ok); echo $x; { echo g; } > grp; exec 5> five; stat -c '%a %n' sub grp five"##, 0, "ok\n600 sub\n600 grp\n600 five\n"),
        (r##"umask 022; (umask 077; touch in); touch out; f() { umask 027; }; f; touch after; stat -c '%a %n' in out after"##, 0, "600 in\n644 out\n640 after\n"),
    ]);
}

/// Git makes the files of a commit anew: `umask` says their mode, and one is executable only if the commit says so.
#[test]
fn modes_of_what_git_makes() {
    table(&[
        (r##"export GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@b GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@b; umask 022; git init -q -b main r; cd r; printf '#!/bin/sh\necho x\n' > s; chmod 755 s; mkdir d; echo 1 > d/f; git add .; git commit -qm one; git checkout -qb two; chmod 644 s; git add s; git commit -qm two; git checkout -q main; stat -c '%a' s; git checkout -q two; stat -c '%a' s; git status --short; cd ..; (umask 077; git clone -q r c); stat -c '%a %n' c c/d c/d/f c/s; cd c; umask 077; git checkout -q main; stat -c '%a %n' s"##, 0, "755\n644\n700 c\n700 c/d\n600 c/d/f\n600 c/s\n700 s\n"),
    ]);
}
