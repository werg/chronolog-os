// SPDX-License-Identifier: MIT
// What a developer or a coding agent types at a shell, as short sessions: every step is one command line, run in the
// same folder as the step before it, the way an agent's tool calls arrive. No step prints a path outside its folder,
// a time, a process id or a tool's version, so a Linux machine and Chronolog OS must answer the same, byte for byte.

/**
 * @typedef {object} BatteryCase
 * @property {string} name
 * @property {string[]} needs  the commands a Linux machine needs to run the case
 * @property {string[]} steps  command lines, each run on its own
 */

/** Git answers the same commit ids everywhere when the author, the times and the configuration are given. */
const GIT = 'export GIT_AUTHOR_NAME=Ada GIT_AUTHOR_EMAIL=ada@example.test GIT_COMMITTER_NAME=Ada GIT_COMMITTER_EMAIL=ada@example.test GIT_AUTHOR_DATE="2026-01-02T03:04:05Z" GIT_COMMITTER_DATE="2026-01-02T03:04:05Z" GIT_CONFIG_NOSYSTEM=1 GIT_PAGER=cat; '

/** @type {BatteryCase[]} */
export const CASES = [
  { name: 'shell-language', needs: ['bash'], steps: [
    `set -euo pipefail; name='a b  c'; printf '[%s]' "$name" $name; echo; echo "\${name%% *}|\${name##* }|\${name/b/X}|\${#name}|\${name^^}|\${name:2:3}"; unset maybe; echo "\${maybe:-dflt} \${maybe+set}end"`,
    `a=(one 'two words' three); a+=(four); echo "\${#a[@]}"; for x in "\${a[@]}"; do printf '<%s>' "$x"; done; echo; echo "\${a[@]:1:2}"; unset 'a[1]'; echo "\${!a[@]}"`,
    `declare -A m=([x]=1 [y]=2); m[z]=3; for k in $(printf '%s\\n' "\${!m[@]}" | sort); do echo "$k=\${m[$k]}"; done; [[ -v m[x] ]] && echo has-x`,
    `i=0; while (( i < 5 )); do (( i++ )) || true; [ $i -eq 3 ] && continue; printf '%d ' "$i"; done; echo; echo $(( 7/2 )) $(( 7%3 )) $(( 2**10 )) $(( 0x1f )) $(( 1<<4 | 1 ))`,
    `f() { local v=in; echo "$v:$1:$#"; return 3; }; v=out; f a 'b c' || echo "rc=$? v=$v"; case foo.tar.gz in *.zip) echo zip;; *.tar.*) echo tar;; esac`,
    `cat <<EOF | sed 's/^/> /'\nhome is $((1+1))\n\\$literal \`echo sub\`\nEOF\ncat <<'EOF'\n$raw \`x\`\nEOF\ncat <<-EOF\n\ttabbed\n\tEOF\ntr a-z A-Z <<< 'here string'`,
    `s='key: value, n=42'; if [[ $s =~ ^([a-z]+):\\ ([a-z]+),\\ n=([0-9]+)$ ]]; then echo "\${BASH_REMATCH[1]}-\${BASH_REMATCH[2]}-\${BASH_REMATCH[3]}"; fi; [[ abc == a* && ! abc == b* ]] && echo glob`,
    `echo {1..5} {a..e..2} x{1,2}{a,b} {01..03}; printf '%05.2f|%-6s|%+d|%x|%o\\n' 3.14159 ab 5 255 8; printf '%s\\n' a b c | mapfile -t arr; printf '%q\\n' "it's a b"`,
    `mapfile -t lines < <(printf 'l1\\nl2\\nl3\\n'); echo "\${#lines[@]} \${lines[-1]}"; IFS=, read -r p q r <<< 'x,y,z,w'; echo "$p|$q|$r"; diff <(echo a) <(echo b); echo "diff rc=$?"`,
    `trap 'echo cleanup' EXIT; (exit 4); echo "sub=$?"; false | true; echo "pipe=$?"; set -o pipefail; false | true; echo "pipefail=$?"; ! true; echo "not=$?"`,
    `x=5; eval 'y=$((x*2))'; echo "$y"; ref=x; echo "\${!ref}"; echo one two three | { read -r first rest; echo "$rest/$first"; }; set -- p q r; shift; echo "$1 $# $*"`,
    `echo out; echo err >&2; { echo both; echo both2 >&2; } 2>&1 | sort; echo gone > /dev/null; echo "a\\tb"; echo -e 'a\\tb'; echo -n no-newline; echo`,
    `select_test() { while getopts ':ab:c' o; do case $o in a) echo A;; b) echo "B=$OPTARG";; \\?) echo "bad $OPTARG";; esac; done; shift $((OPTIND-1)); echo "rest=$*"; }; select_test -a -b val -z tail end`,
  ] },
  { name: 'shell-errors', needs: ['bash'], steps: [
    `nosuchcommand_x 2>/dev/null; echo $?`,
    `echo 'echo hi' > plain.sh; chmod 644 plain.sh; ./plain.sh 2>/dev/null; echo $?`,
    `bash -c 'set -u; echo $undefined_name' 2>/dev/null; echo $?`,
    `bash -c 'if then' 2>/dev/null; echo $?`,
    `cat missing.txt 2>/dev/null; echo $?; ls missing 2>/dev/null; echo $?; cd missing 2>/dev/null; echo $?`,
    `mkdir d && mkdir d 2>/dev/null; echo $?; rmdir d; rm nofile 2>/dev/null; echo $?; rm -f nofile; echo $?`,
    `bash -c 'exit 300'; echo $?; bash -c 'kill -TERM $$'; echo $?; (exit 256); echo $?`,
    `bash -euc 'echo before; false; echo after'; echo $?; bash -ec 'false || true; echo reached; x=$(false); echo no'; echo $?`,
    `grep zzz plain.sh; echo $?; grep zzz nofile 2>/dev/null; echo $?; [ 1 -eq x ] 2>/dev/null; echo $?`,
  ] },
  { name: 'text-tools', needs: ['bash', 'awk', 'sed'], steps: [
    `printf 'id,name,dept,pay\\n1,Ann,eng,120\\n2,Bob,ops,80\\n3,Cy,eng,100\\n4,Di,ops,95\\n5,Ed,hr,70\\n' > p.csv; tail -n +2 p.csv | sort -t, -k3,3 -k4,4nr; cut -d, -f2,4 p.csv | head -3`,
    `awk -F, 'NR>1 { s[$3]+=$4; n[$3]++ } END { for (d in s) printf "%s %d %.1f\\n", d, n[d], s[d]/n[d] }' p.csv | sort; awk -F, -v OFS='\\t' 'NR==2,NR==3 { $1=$1; print }' p.csv`,
    `sed -n '2,3p;5q' p.csv; sed -E 's/([A-Z])([a-z]+)/\\2\\1/;1d' p.csv; sed '/ops/d;s/,/;/2' p.csv; sed -i.bak '$a 6,Flo,hr,75' p.csv; wc -l p.csv p.csv.bak`,
    `printf 'b 2\\na 1\\nc 3\\na 1\\n' | tee t.txt | sort | uniq -c | sort -rn | awk '{print $1,$2,$3}'; sort -u t.txt; sort -k2,2n -r t.txt; tac t.txt; nl -ba t.txt; rev t.txt`,
    `printf '1 a\\n2 b\\n3 c\\n' > l; printf '1 x\\n3 z\\n4 w\\n' > r; join l r; join -a1 -e- -o 0,1.2,2.2 l r; comm -12 <(cut -d' ' -f1 l) <(cut -d' ' -f1 r); paste -d: l r; paste -sd+ l`,
    `echo 'The quick  brown fox' | tr -s ' ' '\\n' | tr '[:upper:]' '[:lower:]' | grep -n o; echo abcabc | tr -d b | fold -w 2; printf 'x\\ty\\n' | expand -t 4; seq 1 3 10 | paste -sd' '; seq -w 8 10`,
    `printf 'foo=1\\n#bar=2\\nbaz = 3\\n' > c.ini; grep -v '^#' c.ini | sed -E 's/ *= */=/' ; grep -c = c.ini; grep -oE '[0-9]+' c.ini; grep -A1 foo c.ini; grep -rn --include='*.ini' ba .`,
    `printf 'one\\ntwo\\nthree\\n' > a.txt; printf 'one\\n2\\nthree\\nfour\\n' > b.txt; diff a.txt b.txt; diff -u a.txt b.txt | tail -n +3; diff -u --label a --label b a.txt b.txt > p.diff; patch a.txt < p.diff >/dev/null && cmp a.txt b.txt && echo same; diff -q a.txt c.ini`,
    `printf '%s\\n' 10 9 2 33 | sort | paste -sd,; printf '%s\\n' 10 9 2 33 | sort -n | paste -sd,; printf 'v1.10\\nv1.9\\nv1.2\\n' | sort -V | paste -sd,; printf '2K\\n1M\\n3\\n' | sort -h | paste -sd,; printf 'a\\nB\\nc\\n' | sort -f | paste -sd,`,
    `head -c 5 p.csv; echo; tail -c 6 p.csv; split -l 2 p.csv part_; ls part_*; cat part_* | cmp - p.csv && echo joined; printf 'abc' | od -An -tx1; printf 'abc' | base64; printf 'YWJj' | base64 -d; echo; printf abc | sha256sum; printf abc | md5sum | cut -c1-8; printf abc | cksum`,
  ] },
  { name: 'files-and-find', needs: ['bash', 'find'], steps: [
    `mkdir -p src/{core,ui}/deep tests; touch src/core/{a,b}.ts src/ui/view.tsx src/ui/deep/x.css tests/a.test.ts 'src/with space.ts'; find . -type f | sort; find src -maxdepth 1 | sort`,
    `find . -name '*.ts' -not -path './tests/*' -print0 | sort -z | xargs -0 -n1 basename; find . -type d -empty | sort; find . \\( -name '*.css' -o -name '*.tsx' \\) -type f | sort`,
    `echo 'export const n = 1' > src/core/a.ts; find . -size +0 -type f; find . -name '*.ts' -exec grep -l const {} +; find . -name '*.css' -exec sh -c 'echo "got $1"' _ {} \\;; find . -name b.ts -delete; ls src/core`,
    `cp -r src copy && diff -r src copy && echo identical; mv copy/ui copy/view; ls copy copy/view; rm -r copy; test -e copy || echo removed`,
    `ln -s src/core/a.ts link; readlink link; cat link; test -L link && echo is-link; ln src/core/a.ts hard; echo more >> hard; wc -l < src/core/a.ts; stat -c '%s %F' hard link; rm link; test -f src/core/a.ts && echo target-stays`,
    `chmod 750 hard; stat -c %a hard; chmod u+x,go-rwx src/core/a.ts; stat -c '%a %A' src/core/a.ts; umask 077; touch private; stat -c %a private; [ -x hard ] && echo exec; [ -r hard ] && [ ! -d hard ] && echo file`,
    `printf '#!/bin/sh\\necho "ran $0 with $1"\\n' > tool; chmod +x tool; ./tool x; PATH=$PWD:$PATH; tool y | sed 's/ran .*tool/ran tool/'; command -v ls >/dev/null && echo found; type -t cd ls tool nosuch`,
    `basename /a/b/c.txt .txt; dirname /a/b/c.txt; realpath --relative-to=. src/../tests; cd src && cd .. && basename "$PWD" >/dev/null && echo back; pushd src >/dev/null; ls -d core; popd >/dev/null; ls -d src`,
    `shopt -s globstar nullglob; printf '%s\\n' **/*.ts; echo none*.zz; shopt -u nullglob; echo none*.zz; ls -1 src; ls -a . | head -4; touch -d '2020-01-02 03:04:05 UTC' old; [ old -ot tool ] && echo older; TZ=UTC date -r old +%F_%T`,
    `tar czf s.tgz src && mkdir out && tar xzf s.tgz -C out && diff -r src out/src && echo tar-ok; tar tzf s.tgz | sort | head -3; gzip -k tool && gunzip -c tool.gz | cmp - tool && echo gz-ok; du -a src >/dev/null && echo du`,
  ] },
  { name: 'git-daily', needs: ['git'], steps: [
    `git init -q -b main . && git config user.name Ada && git config user.email ada@example.test && printf 'hello\\n' > README.md && mkdir lib && printf 'export const a = 1;\\n' > lib/a.js && git status --short && git add -A && git status --short`,
    `${GIT}git commit -qm 'first' && git log --format='%h %an %s' && git rev-parse HEAD && git ls-files -s && git cat-file -p HEAD^{tree}`,
    `${GIT}printf 'hello\\nworld\\n' > README.md; git diff; git diff --stat; git commit -qam 'say world'; git show --stat --format=%s HEAD; git log --oneline | wc -l`,
    `${GIT}git switch -qc feature; printf 'export const b = 2;\\n' > lib/b.js; git add lib/b.js; git commit -qm 'add b'; git switch -q main; printf 'root\\n' > root.txt; git add .; git commit -qm 'add root'; git branch; git merge -q --no-edit feature && git log --oneline --graph --format='%h %s'`,
    `${GIT}git switch -qc clash HEAD~1; printf 'hello\\nmoon\\n' > README.md; git commit -qam moon; git switch -q main; printf 'hello\\nsun\\n' > README.md; git commit -qam sun; git merge clash >/dev/null; echo "rc=$?"; git status --short; cat README.md`,
    `${GIT}printf 'hello\\nsun and moon\\n' > README.md; git add README.md; git commit -qm 'merge clash'; git rev-parse HEAD; git log --format='%h %p %s' -3; git diff HEAD~1 --name-status`,
    `${GIT}printf 'wip\\n' >> README.md; git stash -q; git status --short; git stash list; git stash pop -q; git diff --numstat; git checkout -q -- README.md; git status --short; echo clean`,
    `${GIT}git switch -qc topic main~1; printf 'one\\n' > one; git add one; git commit -qm one; printf 'two\\n' > two; git add two; git commit -qm two; git rebase -q main; git log --format='%h %s' -3; git merge-base main topic; git rev-parse main`,
    `${GIT}git switch -q main; git cherry-pick topic~1 >/dev/null; git log --format='%h %s' -1; git tag -a v1 -m 'release one'; git describe; git tag; git revert --no-edit HEAD >/dev/null; git log --format=%s -1; ls`,
    `${GIT}git mv lib/a.js lib/alpha.js; git status --short; git commit -qm rename; git log --follow --format=%s lib/alpha.js; git blame -s lib/alpha.js; git grep -n const; git show HEAD:lib/alpha.js`,
    `${GIT}git reset -q --soft HEAD~1; git status --short; git reset -q --hard; ls lib; printf '*.log\\nbuild/\\n' > .gitignore; touch x.log; mkdir build; touch build/o; git status --short; git check-ignore x.log build/o; git clean -ndx`,
    `${GIT}git format-patch -1 --stdout topic > t.patch; grep -c '^diff' t.patch; git switch -q main; git apply --check t.patch && git apply t.patch && git status --short; git rev-list --count HEAD; git shortlog -sn HEAD; git fsck 2>/dev/null; echo fsck=$?`,
    `${GIT}cd .. && rm -rf cl && git clone -q "$OLDPWD" cl && cd cl && git log --format=%s -1 && git remote && git branch -a | head -3 && printf 'x\\n' > n && git add n && git commit -qm n && git push -q origin HEAD:refs/heads/from-clone; echo $?; cd "$OLDPWD" 2>/dev/null; rm -rf ../cl`,
    `${GIT}git log --format=%s -1 from-clone; git worktree add -q ../wt topic 2>/dev/null; ls ../wt | sort | head -3; git worktree remove ../wt; git reflog | wc -l | awk '{print ($1>10)}'; git bisect start -q HEAD HEAD~3 >/dev/null; echo $?; git bisect reset -q; git diff --cached --quiet; echo $?`,
  ] },
  { name: 'python-project', needs: ['python3'], steps: [
    `mkdir -p shop tests; cat > shop/__init__.py <<'E'\nfrom .cart import Cart, Item\n__all__ = ["Cart", "Item"]\nE\ncat > shop/cart.py <<'E'\nfrom dataclasses import dataclass, field\nfrom decimal import Decimal\n\n@dataclass(frozen=True)\nclass Item:\n    name: str\n    price: Decimal\n    qty: int = 1\n\n@dataclass\nclass Cart:\n    items: list[Item] = field(default_factory=list)\n    def add(self, item: Item) -> "Cart":\n        if item.qty < 1:\n            raise ValueError(f"bad qty: {item.qty}")\n        self.items.append(item)\n        return self\n    @property\n    def total(self) -> Decimal:\n        return sum((i.price * i.qty for i in self.items), Decimal(0))\nE\npython3 -c 'from shop import *; from decimal import Decimal as D; print(Cart().add(Item("a", D("1.10"), 3)).total)'`,
    `cat > tests/test_cart.py <<'E'\nimport unittest\nfrom decimal import Decimal\nfrom shop import Cart, Item\nclass T(unittest.TestCase):\n    def test_total(self): self.assertEqual(Cart().add(Item("a", Decimal("2"), 2)).total, 4)\n    def test_bad(self):\n        with self.assertRaisesRegex(ValueError, "bad qty: 0"): Cart().add(Item("a", Decimal(1), 0))\n    def test_wrong(self): self.assertEqual(1, 2)\nE\npython3 -m unittest -q tests.test_cart 2>&1 | grep -E '^(FAIL|Assert|Ran|FAILED)' | sed 's/ in .*s$//'; echo "\${PIPESTATUS[0]}"`,
    `sed -i '/test_wrong/d' tests/test_cart.py; touch tests/__init__.py; python3 -m unittest discover -s tests -t . 2>&1 | tail -1; cat > cli.py <<'E'\nimport argparse, json, sys\np = argparse.ArgumentParser(prog="cli"); p.add_argument("--n", type=int, default=2); p.add_argument("words", nargs="+")\na = p.parse_args(); json.dump({"n": a.n, "w": sorted(a.words, key=len)}, sys.stdout, indent=1); print()\nsys.exit(a.n)\nE\npython3 cli.py --n 5 ccc a bb; echo "rc=$?"; python3 cli.py --n x y 2>&1 | tail -1`,
    `printf '[3,1,2]' | python3 -c 'import sys,json; print(sorted(json.load(sys.stdin)))'; echo '{"b":1,"a":[1,2]}' | python3 -m json.tool --sort-keys --compact; python3 - <<'E'\nimport re, collections, itertools, textwrap, datetime\nprint(re.sub(r"(\\w+)@(\\w+)", r"\\2 at \\1", "me@home"), collections.Counter("abca").most_common(1))\nprint(list(itertools.pairwise([1,2,3])), datetime.date(2026,1,31) + datetime.timedelta(days=1))\nprint(textwrap.fill("lorem ipsum dolor sit", 12))\nE`,
    `python3 - <<'E'\nimport sqlite3, csv, io, pathlib, tempfile, os\nc = sqlite3.connect("app.db"); c.execute("create table t(id integer primary key, v text)"); c.executemany("insert into t(v) values (?)", [("x",),("y",)]); c.commit()\nprint(c.execute("select group_concat(v,'-') from t").fetchone())\nw = io.StringIO(); csv.writer(w).writerows([["a","b,c"],[1,'q"q']]); print(w.getvalue().replace("\\r",""), end="")\np = pathlib.Path("out/deep"); p.mkdir(parents=True); (p/"f.txt").write_text("é\\n", encoding="utf8"); print([str(x) for x in pathlib.Path("out").rglob("*")], os.path.getsize(p/"f.txt"))\nE\nsqlite3 app.db 'select count(*) from t'`,
    `python3 -c 'raise SystemExit("stop here")' 2>&1; echo $?; python3 -c '1/0' 2>&1 | tail -1; python3 -c 'def f(:' 2>&1 | tail -1; python3 -c 'import nosuch' 2>&1 | tail -1; python3 nofile.py 2>/dev/null; echo $?`,
    `python3 - <<'E'\nimport asyncio, functools, enum, typing, contextlib\nasync def job(n):\n    await asyncio.sleep(0.01 * (3 - n)); return n * n\nasync def main():\n    print(await asyncio.gather(*(job(i) for i in range(3))))\n    try:\n        async with asyncio.timeout(0.02): await asyncio.sleep(5)\n    except TimeoutError: print("timed out")\nasyncio.run(main())\nmatch {"kind": "add", "n": 2}:\n    case {"kind": "add", "n": int(n)}: print("add", n)\nE\npython3 -m compileall -q shop && echo compiled; python3 -m doctest cli.py 2>/dev/null; python3 -m py_compile cli.py && echo ok`,
    `python3 - <<'E'\nimport subprocess, sys, shutil\nr = subprocess.run(["sh", "-c", "echo hi; echo no >&2; exit 3"], capture_output=True, text=True); print(r.returncode, r.stdout.strip(), r.stderr.strip())\nprint(subprocess.check_output([sys.executable, "-c", "print(6*7)"], text=True).strip(), bool(shutil.which("sh")))\np = subprocess.Popen(["sort"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True); print(p.communicate("b\\na\\n")[0].split())\nE`,
  ] },
  { name: 'node-project', needs: ['node'], steps: [
    `cat > package.json <<'E'\n{ "name": "demo", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test", "hello": "echo hello from script" } }\nE\nmkdir src test; cat > src/slug.js <<'E'\nexport const slug = text => text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')\nexport default class Box { #v; constructor(v) { this.#v = v } get value() { return this.#v } static of(v) { return new Box(v) } }\nE\nnode -e 'import("./src/slug.js").then(m => console.log(m.slug("Crème Brûlée & Co!"), m.default.of(3).value))'`,
    `cat > test/slug.test.js <<'E'\nimport test from 'node:test'; import assert from 'node:assert/strict'; import { slug } from '../src/slug.js'\ntest('slug', () => assert.equal(slug('A  B'), 'a-b')); test('deep', () => assert.deepEqual({ a: [1] }, { a: [1] }))\nE\nnode --test >/dev/null 2>&1; echo $?; echo "import test from 'node:test'; test('bad', () => { throw new Error('x') })" > test/bad.test.js; node --test >/dev/null 2>&1; echo $?; rm test/bad.test.js`,
    `cat > app.mjs <<'E'\nimport fs from 'node:fs'; import path from 'node:path'; import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises'\nawait mkdir('data/x', { recursive: true }); await writeFile('data/x/a.json', JSON.stringify({ n: [1, 2] }, null, 2))\nconsole.log(JSON.parse(await readFile('data/x/a.json', 'utf8')), await readdir('data'), path.join('a', '..', 'b.js'), path.extname('x.test.js'), fs.existsSync('nope'))\nconsole.log(process.argv.slice(2), process.env.MODE ?? null); console.error('to stderr'); process.exitCode = 4\nE\nMODE=dev node app.mjs one 'two three' 2>/dev/null; echo $?`,
    `node -p '[..."aab"].reduce((m, c) => (m[c] = (m[c] ?? 0) + 1, m), {})'; node -e 'console.log([3,1,2].toSorted(), Object.groupBy([1,2,3], n => n % 2 ? "odd" : "even"), new Map([["a", 1]]), new Set([1]), null, undefined, "s", ["s"], { f() {}, d: { e: { g: {} } } })'`,
    `node -e 'setTimeout(() => console.log("timer"), 5); Promise.resolve().then(() => console.log("micro")); process.nextTick(() => console.log("tick")); console.log("sync")'; node -e 'throw new TypeError("bad thing")' 2>&1 | grep -c 'TypeError: bad thing'; node -e 'process.exit(9)'; echo $?`,
    `node -e 'const { createHash } = require("crypto"); console.log(createHash("sha256").update("abc").digest("hex").slice(0, 12), Buffer.from("hé").toString("base64"), new URL("/b?x=1", "https://h.test/a").href, structuredClone({ d: 1 }))'; echo '{"a":1}' | node -e 'let s=""; process.stdin.on("data", d => s += d).on("end", () => console.log(JSON.parse(s).a + 1))'`,
    `cat > c.cjs <<'E'\nconst os = require('os'); const { EventEmitter } = require('events'); const util = require('util')\nconst e = new EventEmitter(); e.once('x', v => console.log('got', v)); e.emit('x', 1); console.log(e.emit('x', 2), util.format('%s %d %j', 'a', 1.5, { b: 2 }), typeof os.EOL)\nmodule.exports = { q: 1 }\nE\nnode c.cjs; node -e 'console.log(require("./c.cjs").q)'; node -e 'const {execSync, spawnSync} = require("child_process"); console.log(execSync("echo sub").toString().trim(), spawnSync("sh", ["-c", "exit 5"]).status)'`,
  ] },
  { name: 'c-and-make', needs: ['cc', 'make', 'ar'], steps: [
    `mkdir -p src include; cat > include/vec.h <<'E'\n#ifndef VEC_H\n#define VEC_H\n#include <stddef.h>\ntypedef struct { int *data; size_t len, cap; } vec;\nvoid vec_push(vec *v, int x);\nlong vec_sum(const vec *v);\n#endif\nE\ncat > src/vec.c <<'E'\n#include "vec.h"\n#include <stdlib.h>\nvoid vec_push(vec *v, int x) { if (v->len == v->cap) { v->cap = v->cap ? v->cap * 2 : 4; v->data = realloc(v->data, v->cap * sizeof *v->data); } v->data[v->len++] = x; }\nlong vec_sum(const vec *v) { long s = 0; for (size_t i = 0; i < v->len; i++) s += v->data[i]; return s; }\nE\ncat > src/main.c <<'E'\n#include "vec.h"\n#include <stdio.h>\n#include <string.h>\nint main(int argc, char **argv) { vec v = {0}; for (int i = 1; i <= 100; i++) vec_push(&v, i); printf("%ld %zu %s\\n", vec_sum(&v), v.len, argc > 1 ? argv[1] : "-"); return argc > 1 && !strcmp(argv[1], "fail") ? 3 : 0; }\nE\nls src include`,
    `cc -O2 -Wall -Iinclude -o app src/main.c src/vec.c && ./app hi; ./app fail; echo $?`,
    `printf 'CFLAGS = -O2 -Wall -Iinclude\\nOBJ = $(patsubst src/%%.c,build/%%.o,$(wildcard src/*.c))\\n\\nprog: $(OBJ)\\n\\t$(CC) -o $@ $^\\n\\nbuild/%%.o: src/%%.c include/vec.h | build\\n\\t$(CC) $(CFLAGS) -c -o $@ $<\\n\\nbuild:\\n\\tmkdir -p build\\n\\n.PHONY: clean test\\ntest: prog\\n\\t./prog from-make\\nclean:\\n\\trm -rf build prog\\n' > Makefile; make -s test; make -q prog; echo "up-to-date=$?"`,
    `sleep 1; touch src/vec.c; make -n prog | sed 's/^[a-z]*cc /CC /'; make -s prog && ./prog again; make -s clean; ls`,
    `cc -Iinclude -c src/vec.c -o vec.o && ar rcs libvec.a vec.o && ar t libvec.a && cc -Iinclude src/main.c -L. -lvec -o linked && ./linked lib; printf 'int main(void) { return undefined_thing; }\\n' > bad.c; cc -c bad.c 2>&1 | grep -c "error: "; cc bad.c -o bad 2>/dev/null; echo $((  $? != 0 ))`,
    `printf '#include <stdio.h>\\nint main(void){char l[99];int n=0;while(fgets(l,99,stdin))n++;printf("%%d lines\\\\n",n);FILE*f=fopen("o.txt","w");fprintf(f,"%%.3f\\\\n",2.0/3);fclose(f);return 0;}\\n' > rd.c; cc rd.c -o rd -lm; printf 'a\\nb\\nc\\n' | ./rd; cat o.txt`,
  ] },
  { name: 'data-sql-jq', needs: ['sqlite3', 'jq'], steps: [
    `printf 'id,region,amount\\n1,eu,10.5\\n2,us,20\\n3,eu,4.5\\n4,ap,7\\n' > s.csv; sqlite3 s.db -cmd '.mode csv' '.import s.csv sales'; sqlite3 s.db 'select region, sum(amount) t from sales group by 1 order by t desc'; sqlite3 -header -separator '|' s.db 'select * from sales limit 2'`,
    `sqlite3 s.db <<'E'\ncreate table tags(sale int, tag text); insert into tags values (1,'a'),(1,'b'),(3,'a');\nwith r as (select s.id, count(t.tag) n from sales s left join tags t on t.sale = s.id group by s.id) select * from r;\nselect id, row_number() over (partition by region order by amount) from sales order by id;\nselect json_group_array(json_object('id', id)) from sales where region = 'eu';\nE\nsqlite3 s.db .tables; sqlite3 -json s.db 'select count(*) c from sales'`,
    `sqlite3 s.db 'begin; delete from sales; rollback; select count(*) from sales'; sqlite3 s.db 'select nope' 2>/dev/null; echo $?; sqlite3 s.db "select date('2026-01-31','+1 month'), printf('%05d', 42), typeof(1.0)"; sqlite3 s.db .dump | grep -c INSERT`,
    `echo '{"users":[{"n":"a","age":3,"t":["x","y"]},{"n":"b","age":9,"t":[]}]}' > u.json; jq -r '.users[] | select(.age > 5) | .n' u.json; jq -c '[.users[] | {n, c: (.t | length)}]' u.json; jq '.users | map(.age) | add / length' u.json; jq -r '.users[] | [.n, .age] | @csv' u.json`,
    `jq '.users[0].t += ["z"] | del(.users[1])' u.json > v.json && mv v.json u.json; jq -S -c . u.json; jq -e '.missing' u.json; echo $?; jq -n --argjson n 3 '[range($n)]' -c; jq -r 'to_entries[] | "\\(.key)=\\(.value | type)"' u.json; echo bad | jq . 2>/dev/null || echo refused`,
  ] },
  { name: 'jobs-and-env', needs: ['bash'], steps: [
    `(sleep 0.05; echo slow) > slow.txt & echo fast; wait; cat slow.txt; echo done; sleep 0 & p=$!; wait $p; echo "rc=$?"; { sleep 0.02; exit 7; } & wait $!; echo "rc=$?"`,
    `sleep 30 & p=$!; kill $p; wait $p 2>/dev/null; echo "$?"; jobs | wc -l; timeout 0.1 sleep 5; echo "timeout=$?"`,
    `export A=1; B=2; sh -c 'echo "$A,$B"'; A=5 sh -c 'echo $A'; env -i X=y sh -c 'echo $X'; env | grep -c '^A='; readonly R=1; (R=2) 2>/dev/null; echo "ro=$?"; unset A; echo "\${A-unset}"`,
    `mkdir -p home/bin; printf 'alias ll="ls -1"\\nexport GREET=hi\\ngreet() { echo "$GREET $1"; }\\n' > home/rc; . home/rc; greet you; printf '#!/usr/bin/env bash\\necho "tool:$*"\\n' > home/bin/mytool; chmod +x home/bin/mytool; PATH="$PWD/home/bin:$PATH"; mytool a b; hash -r; printf '%s\\n' "$GREET"`,
    `mkfifo pipe; (echo through > pipe) & cat pipe; rm pipe; exec 3> fd3; echo three >&3; exec 3>&-; cat fd3; exec 4< fd3; read -r l <&4; echo "$l"; { echo o; echo e >&2; } > o.txt 2> e.txt; cat o.txt e.txt`,
    `seq 1 6 | xargs -n2 echo; printf 'a b\\nc\\n' | xargs -I{} echo '[{}]'; seq 3 | xargs -P3 -I{} sh -c 'echo {}' | sort; yes | head -2; printf '%s\\0' x 'y z' | xargs -0 printf '(%s)'; echo; time true 2>/dev/null; echo ok`,
  ] },
  { name: 'scale', needs: ['bash', 'awk', 'git'], steps: [
    `mkdir -p tree; for d in $(seq 1 20); do mkdir -p tree/m$d; for f in $(seq 1 15); do printf 'export const v%d = %d;\\nimport x from "../m%d/f1.js";\\n' $f $((d*f)) $d > tree/m$d/f$f.js; done; done; find tree -type f | wc -l; cat tree/*/*.js | wc -l`,
    `grep -rl 'v7 = ' tree | wc -l; grep -rhoE 'v[0-9]+ = [0-9]+' tree | awk '{ s += $3 } END { print s }'; find tree -name 'f1*.js' | xargs sed -i 's/const/let/'; grep -rl 'let ' tree | wc -l`,
    `seq 1 20000 | awk '{ printf "%s 10.0.%d.%d GET /p/%d %d %d\\n", "2026-01-02", $1%7, $1%11, $1%97, ($1%13 ? 200 : 500), $1*7%1000 }' > access.log; wc -l access.log; awk '$5==500' access.log | wc -l; cut -d' ' -f4 access.log | sort | uniq -c | sort -k1,1nr -k2 | head -3 | awk '{print $1, $2}'`,
    `sort -k6,6n access.log | tail -1; awk '{ c[$2]++; b[$2]+=$6 } END { for (k in c) print k, c[k], b[k] }' access.log | sort | head -3; sed -E 's/ GET / get /' access.log | grep -c ' get '; gzip -c access.log | gunzip | sha256sum`,
    `${GIT}git init -q -b main . && git add tree && git commit -qm tree && git rev-parse HEAD^{tree} && sed -i 's/= 7;/= 8;/' tree/m7/*.js && git diff --stat | tail -1 && git status --short | wc -l`,
  ] },
]
