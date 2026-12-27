// SPDX-License-Identifier: MIT
// The commands of scripts/provable-commands.ts.
/** What the others find on the drive. */
export const SETUP: readonly string[] = [
  `mkdir -p /mnt/w/src /mnt/w/data && cd /mnt/w && printf 'name,qty\\nbolt,4\\nnut,9\\nscrew,1\\n' > data/stock.csv && seq 1 3000 > data/seq.txt && printf 'alpha\\nbeta\\ngamma\\nbeta\\n' > data/words.txt && printf '# Title\\n\\nSome *text*.\\n' > README.md && printf '{"items":[{"name":"a","n":2},{"name":"b","n":5}]}' > data/items.json`,
  `cd /mnt/w && printf '#include <stdio.h>\\nint main(void){puts("Hello from C");return 0;}\\n' > src/hello.c && printf 'all: hello\\nhello: src/hello.c\\n\\tcc -O2 src/hello.c -o hello\\n' > Makefile && printf 'def f(n):\\n    return n*n\\nprint(sum(f(i) for i in range(100)))\\n' > src/a.py && printf 'const fs=require("fs");console.log(fs.readFileSync("data/words.txt","utf8").split("\\\\n").length)\\n' > src/a.js`,
  `cd /mnt/w && head -c 40000 /dev/zero | tr '\\0' 'x' > data/big.txt && seq 1 20000 > data/long.txt`,
  `mkdir -p /mnt/repo && cd /mnt/repo && git init -q . && git config user.email a@b.c && git config user.name A && echo one > a.txt && git add a.txt && git commit -qm first`,
  `cd /mnt/w && sqlite3 data/t.db "CREATE TABLE task(id INTEGER PRIMARY KEY, title TEXT); INSERT INTO task(title) VALUES ('a'),('b');"`,
]
/** What people and the OS's own tests, examples and starter packages run, by kind. */
export const COMMANDS: Readonly<Record<string, readonly string[]>> = {
  shell: [
    'echo hello', 'echo root > /mnt/late', 'cat /mnt/w/README.md', 'ls', 'ls -la /mnt/w', 'ls /', 'pwd; whoami; id', 'echo $((3*7)) $HOME $USER',
    'cd /mnt/w && cat data/words.txt | sort | uniq -c | sort -rn', 'seq 1 3000 | wc -l', 'cat /mnt/w/data/seq.txt', 'cat /mnt/w/data/long.txt',
    'cd /mnt/w && for f in data/*; do wc -c "$f"; done', 'cd /mnt/w && while read l; do echo "[$l]"; done < data/words.txt',
    'cat <(echo first) <(echo second)', 'x=$(cat /mnt/w/data/words.txt); echo ${#x}', 'false || echo status=$?', '(sleep 0.1; echo a) & wait; echo b',
    'set -euo pipefail; trap "echo done" EXIT; true', 'date; date +%s', 'env | sort', 'printf "%s\\n" a b c | xargs -n1 echo got', 'which sh cat git', 'type cat; command -v ls',
    'nosuchcommand; echo $?', 'test -f /mnt/w/README.md && echo yes', 'echo a > /tmp/x; cat /tmp/x', 'mkfifo /tmp/p; echo hi > /tmp/p & cat /tmp/p', 'f() { echo "in $1"; }; f one', 'exec 3>/mnt/w/fd3; echo x >&3; cat /mnt/w/fd3',
    'cat /proc/self/status | head -3', 'cat /proc/cpuinfo | head -2', 'ls /dev', 'ls /proc | head', 'df -h', 'ps', 'uname -a', 'nproc', 'sudo whoami', 'timeout 5 echo ok', 'head -c 100000 /dev/urandom | sha256sum', 'cat /etc/passwd', 'ls /pkg | head', 'ls /usr/bin | wc -l',
  ],
  files: [
    'cp /mnt/w/README.md /mnt/w/R2.md', 'mv /mnt/w/R2.md /mnt/w/R3.md', 'rm /mnt/w/R3.md', 'mkdir -p /mnt/w/a/b/c && touch /mnt/w/a/b/c/f', 'touch /mnt/w/t1', 'touch -d 2020-01-02 /mnt/w/t2', 'chmod 755 /mnt/w/t1', 'ln -s README.md /mnt/w/link && readlink /mnt/w/link', 'cp -r /mnt/w/src /mnt/w/src2', 'cp -a /mnt/w/src /mnt/w/src3', 'mv /mnt/w/src2 /mnt/w/src4', 'rm -rf /mnt/w/src4', 'find /mnt/w -name "*.c"', 'find /mnt/w -type f | xargs wc -l', 'du -sh /mnt/w', 'stat /mnt/w/README.md', 'cp /mnt/w/data/long.txt /mnt/w/data/long2.txt', 'cp /mnt/w/data/big.txt /mnt/w/data/big2.txt', 'for i in $(seq 1 100); do echo $i > /mnt/w/many_$i; done', 'dd if=/dev/zero of=/mnt/w/zeros bs=1024 count=2048', 'truncate -s 3000000 /mnt/w/sparse', 'printf "\\001\\377\\000" > /mnt/w/bin', 'cat /mnt/w/bin', 'install -m 600 /mnt/w/README.md /mnt/w/inst', 'tree /mnt/w',
  ],
  text: [
    'grep -n beta /mnt/w/data/words.txt', 'grep -r "main" /mnt/w', 'rg main /mnt/w', "sed 's/beta/BETA/' /mnt/w/data/words.txt", "sed -i 's/beta/BETA/' /mnt/w/data/words.txt", "awk -F, 'NR>1{s+=$2} END{print s}' /mnt/w/data/stock.csv", "jq '.items | map(.n) | add' /mnt/w/data/items.json", 'cut -d, -f1 /mnt/w/data/stock.csv | tail -n +2', 'diff /mnt/w/README.md /mnt/w/Makefile', "tr a-z A-Z < /mnt/w/data/words.txt | tee /mnt/w/upper.txt", 'head -5 /mnt/w/data/seq.txt; tail -5 /mnt/w/data/seq.txt', 'sort -n /mnt/w/data/long.txt | tail -1', 'paste /mnt/w/data/words.txt /mnt/w/data/words.txt', "printf '# Hello *nix*\\n' | cmark", 'sha256sum /mnt/w/data/*', 'base64 /mnt/w/README.md', 'xxd /mnt/w/README.md | head -3', "printf 'a\\nb\\n' | tac", 'fmt /mnt/w/README.md', 'bc <<< "2^64"', 'cd /mnt/w && patch --version | head -1', "yq '.a' <<< 'a: 1'",
  ],
  archive: [
    'cd /mnt/w && tar cf /mnt/w/src.tar src', 'cd /mnt/w && tar czf /mnt/w/src.tgz src data', 'cd /mnt/w && tar tzf src.tgz', 'mkdir -p /mnt/w/x && cd /mnt/w/x && tar xzf ../src.tgz', 'gzip -k /mnt/w/data/long.txt', 'zcat /mnt/w/data/long.txt.gz | wc -l', 'xz -k /mnt/w/data/seq.txt', 'zstd -q /mnt/w/data/words.txt', 'cd /mnt/w && zip -q s.zip README.md && unzip -l s.zip', 'bzip2 -k /mnt/w/README.md',
  ],
  git: [
    'cd /mnt/repo && git status', 'cd /mnt/repo && git log --oneline', 'cd /mnt/repo && echo two >> a.txt && git diff', 'cd /mnt/repo && git commit -qam second', 'cd /mnt/repo && git checkout -q -b feature && echo f > f.txt && git add . && git commit -qm feature', 'cd /mnt/repo && git branch -a', 'cd /mnt/repo && git show HEAD --stat', 'cd /mnt/repo && git checkout -q master 2>/dev/null || git checkout -q main', 'cd /mnt/repo && git merge -q feature', 'cd /mnt/repo && git log --graph --all --oneline', 'cd /mnt/repo && git gc -q', 'cd /mnt && git clone -q repo repo2', 'cd /mnt/repo && git stash list', 'cd /mnt/repo && git blame a.txt',
  ],
  python: [
    "python3 -c 'print(1+1)'", 'cd /mnt/w && python3 src/a.py', "python3 -c 'import json,sys; print(json.dumps({\"a\":[1,2.5]}))'", "python3 -c 'import os; print(os.listdir(\"/mnt/w\"))'", "python3 -c 'open(\"/mnt/w/py.txt\",\"w\").write(\"x\"*100)'", "python3 -c 'import sqlite3; c=sqlite3.connect(\"/mnt/w/data/t.db\"); print(c.execute(\"select * from task\").fetchall())'", "python3 -c 'import subprocess; print(subprocess.run([\"echo\",\"hi\"],capture_output=True).stdout)'", "python3 -c 'import csv; print(list(csv.reader(open(\"/mnt/w/data/stock.csv\"))))'", "python3 -c 'import random; random.seed(1); print(random.random())'", "python3 -c 'import datetime; print(datetime.date(2026,1,1))'", 'cd /mnt/w && python3 -m py_compile src/a.py', "python3 -c 'import numpy as np; print(np.arange(6).reshape(2,3).sum())'", "python3 -c 'import threading; t=threading.Thread(target=lambda:print(1)); t.start(); t.join()'", 'pip list', 'python3 --version', "python3 -m json.tool /mnt/w/data/items.json", 'cd /mnt/w && python3 -m unittest discover 2>&1 | tail -3',
  ],
  node: [
    "node -e 'console.log(1+1)'", 'cd /mnt/w && node src/a.js', "node -e 'require(\"fs\").writeFileSync(\"/mnt/w/n.txt\",\"x\")'", "node -e 'setTimeout(()=>console.log(1),10)'", 'node --version', 'npm --version', 'cd /mnt/w && npm init -y', "js -e 'console.log(JSON.stringify({a:1}))'", "js -e 'const r=JSON.parse(chronolog.sql(\"SELECT 1\"));console.log(r)'", "node -p 'require(\"crypto\").createHash(\"sha256\").update(\"a\").digest(\"hex\")'", "node -p 'require(\"child_process\").execSync(\"echo hi\").toString()'", 'echo "let n:number=1" > /mnt/w/a.ts && biome format --write /mnt/w/a.ts',
  ],
  data: [
    'sqlite3 /mnt/w/data/t.db "SELECT count(*) FROM task"', `sqlite3 /mnt/w/data/t.db "INSERT INTO task(title) VALUES ('c')"`, 'sqlite3 -json /mnt/w/data/t.db "SELECT * FROM task"', 'sqlite3 :memory: "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<1000) SELECT sum(x) FROM c"', `sqlite3 /mnt/w/data/t.db "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<2000) INSERT INTO task(title) SELECT 'row '||x FROM c"`, 'cd /mnt/w && sqlite3 -csv -header data/t.db ".import data/stock.csv stock" "SELECT * FROM stock"', 'duckdb -c "select 1"', 'chronolog sql "CREATE TABLE IF NOT EXISTS kv(k TEXT, v INT)"', `chronolog sql "INSERT INTO kv VALUES ('a',1)"`, 'chronolog sql "SELECT * FROM kv"',
  ],
  build: [
    'cd /mnt/w && cc -O2 src/hello.c -o hello', 'cd /mnt/w && ./hello', 'cd /mnt/w && make', 'cd /mnt/w && cc -c src/hello.c -o hello.o && ar rcs libh.a hello.o', 'cd /mnt/w && make -n', 'cd /mnt/w && clang --version | head -1', "cd /mnt/w && printf '(module (func (export \"_start\")))' > m.wat && wat2wasm m.wat -o m.wasm", 'cd /mnt/w && ninja --version', 'cmake --version | head -1', 'cd /mnt/w && lua -e "print(1)"', 'perl -e "print 1+1"', 'ruby -e "puts 1"', "cd /mnt/w && printf 'fn main(){println!(\"hi\");}' > r.rs && rustc r.rs -o r && ./r",
  ],
  os: [
    'chronolog env --json', 'chronolog pkg list --json', 'pkg search dos', 'pkg add ripgrep', 'pkg list', 'ls /src', 'ls /db', 'cat /db/main.sqlite | head -c 16', 'cat /sys/log 2>&1 | head', 'ls /www', 'ls /src/os', 'chronolog query os/dev null', 'chronolog --help', 'man ls | head -3', 'nix eval --expr "1 + 2"', 'nix --version', 'curl -s https://example.com', 'chronolog fetch https://example.com', 'zk --help', 'help',
  ],
}
