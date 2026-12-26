// SPDX-License-Identifier: MIT
// Rust inside the Chronolog OS sandbox (`rustc` + `cargo` via `rustc.wasm` and `/pkg/cc`).
// Compiles single-file Rust programs and multi-file Cargo packages to deterministic WebAssembly
// executables inside `wasi-proc-v3`, runs them directly and via `cargo run` / `cargo test`, and
// checks error diagnostics on rejected source and failing tests.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.mjs'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.mjs'
import { quickSettlement } from './helpers.mjs'

assert.ok(
  existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-os-image.mjs before running rust-sandbox tests',
)

let image, sharedContent
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas)).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
}, { timeout: 300_000 })

async function openOs(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(), content: [sharedContent] })
  const identity = createLogIdentity()
  const genesis = await createLog(host, {
    finality: quickSettlement(host),
    creator: identity,
    creatorAccountId: 'rust-dev',
    domains: [{ domain: 'os', isDefaultDomain: true, topics: ['vfs', 'os/dev'] }],
  })
  const app = await LogApplicationSession.open({
    genesis, identity, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: false },
  })
  t.after(() => app.close())
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({
    domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports, config: { takesFrom: COMMAND_SENDERS },
  })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', image })
  const sh = async (cmd, { files = {} } = {}) => {
    const put = Object.entries(files).map(([path, text]) =>
      `mkdir -p "$(dirname '${path}')" && printf '%s' '${Buffer.from(text).toString('base64')}' | base64 -d > '${path}'`,
    )
    const run = await runOnOs(app, { name: 'dev', cmd: [...put, cmd].join(' && ') })
    assert.ok(run.result, run.code)
    return run.result
  }
  return { app, sh }
}

const HELLO_RS = `
use std::collections::HashMap;

trait Describe {
    fn describe(&self) -> String;
}

struct Point {
    x: i64,
    y: i64,
}

impl Point {
    fn new(x: i64, y: i64) -> Self {
        Point { x, y }
    }
    fn norm2(&self) -> i64 {
        self.x * self.x + self.y * self.y
    }
}

impl Describe for Point {
    fn describe(&self) -> String {
        format!("({}, {})", self.x, self.y)
    }
}

enum Action {
    Add(i64),
    Scale(i64),
}

fn apply(v: i64, a: Action) -> i64 {
    match a {
        Action::Add(k) => v + k,
        Action::Scale(k) => v * k,
    }
}

fn identity<T>(x: T) -> T {
    x
}

fn checked_div(a: i64, b: i64) -> Result<i64, String> {
    if b == 0 {
        Err(String::from("div0"))
    } else {
        Ok(a / b)
    }
}

fn compute() -> Result<i64, String> {
    let q = checked_div(84, 2)?;
    Ok(q)
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let p = Point::new(3, 4);
    let even_sq: i64 = (1..=6).filter(|x| x % 2 == 0).map(|x| x * x).sum();
    let mut scores: HashMap<String, i64> = HashMap::new();
    scores.insert(String::from("rust"), identity(42));
    std::fs::write("/mnt/rust_out.txt", format!("pt={}", p.describe())).unwrap();
    let saved = std::fs::read_to_string("/mnt/rust_out.txt").unwrap();
    let val = apply(apply(5, Action::Add(2)), Action::Scale(3));
    println!(
        "args={} norm2={} saved={} even_sq={} map={} val={} div={}",
        args.len(),
        p.norm2(),
        saved,
        even_sq,
        scores.get("rust").unwrap(),
        val,
        compute().unwrap()
    );
}
`

test('rustc compiles Rust 2021 to deterministic Wasm inside Chronolog OS and runs it', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  const ver = await sh('rustc --version && cargo --version')
  assert.equal(ver.exitCode, 0, ver.stderr)
  assert.match(ver.stdout, /rustc 1\.85\.0-chronolog/u)
  assert.match(ver.stdout, /cargo 1\.85\.0-chronolog/u)

  const build1 = await sh('cd /mnt && rustc -O hello.rs -o hello && sha256sum hello && ./hello alpha beta', {
    files: { '/mnt/hello.rs': HELLO_RS },
  })
  assert.equal(build1.exitCode, 0, build1.stderr)
  const [hashLine, outLine] = build1.stdout.trim().split('\n')
  const sha1 = hashLine.split(/\s+/u)[0]
  assert.match(sha1, /^[0-9a-f]{64}$/u)
  assert.equal(outLine, 'args=3 norm2=25 saved=pt=(3, 4) even_sq=56 map=42 val=21 div=42')

  // Reproducible build: compiling the same source from another directory yields identical Wasm bytes.
  const build2 = await sh('mkdir -p /mnt/other && cp /mnt/hello.rs /mnt/other/ && cd /mnt/other && rustc -O hello.rs -o hello && sha256sum hello')
  assert.equal(build2.exitCode, 0, build2.stderr)
  assert.equal(build2.stdout.trim().split(/\s+/u)[0], sha1)

  // Nearest rejected path: syntax error exits non-zero with file:line:col diagnostic.
  const bad = await sh('cd /mnt && rustc broken.rs -o broken', {
    files: { '/mnt/broken.rs': 'fn main() {\n  let x = ;\n}\n' },
  })
  assert.notEqual(bad.exitCode, 0, 'broken Rust source must fail compilation')
  assert.match(bad.stderr, /broken\.rs:\d+:\d+: error:/u)
})

test('cargo new, check, build --release, run, and multi-file cargo test work inside Chronolog OS', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  const scaffold = await sh('cd /mnt && cargo new demo && cd /mnt/demo && cargo check && cargo build --release && cargo run')
  assert.equal(scaffold.exitCode, 0, scaffold.stderr)
  assert.match(scaffold.stdout, /Hello, world!/u)

  // Multi-file package (src/lib.rs + mod util + src/main.rs) with #[test] and #[should_panic].
  const pkg = await sh('cd /mnt/demo && cargo run && cargo test', {
    files: {
      '/mnt/demo/src/util.rs': 'pub fn triple(n: i64) -> i64 { n * 3 }\n',
      '/mnt/demo/src/lib.rs': `
mod util;

pub fn score(n: i64) -> i64 {
    util::triple(n) + 1
}

#[test]
fn test_score() {
    assert_eq!(score(4), 13);
}

#[test]
#[should_panic]
fn test_panics() {
    panic!("expected boom");
}
`,
      '/mnt/demo/src/main.rs': `
fn main() {
    println!("lib_score={}", score(10));
}
`,
    },
  })
  assert.equal(pkg.exitCode, 0, pkg.stderr)
  assert.match(pkg.stdout, /lib_score=31/u)
  assert.match(pkg.stdout, /test demo::test_score \.\.\. ok/u)
  assert.match(pkg.stdout, /test demo::test_panics \.\.\. ok/u)
  assert.match(pkg.stdout, /test result: ok\. 2 passed; 0 failed/u)

  // Nearest rejected path: a failing unit test exits 101 and reports FAILED.
  const failTest = await sh('cd /mnt/demo && cargo test', {
    files: {
      '/mnt/demo/src/lib.rs': `
pub fn score(n: i64) -> i64 { n }

#[test]
fn test_bad() {
    assert_eq!(2 + 2, 5);
}
`,
    },
  })
  assert.equal(failTest.exitCode, 101, 'failing cargo test must exit 101')
  assert.match(failTest.stdout, /test demo::test_bad \.\.\. FAILED/u)
  assert.match(failTest.stdout, /test result: FAILED\. 0 passed; 1 failed/u)
})

test('rustc & cargo support macro_rules!, borrow checking, async/await, dyn Trait, derives, build.rs, features, and workspaces inside Chronolog OS', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  // 1. macro_rules!, async/await + join! + block_on, &dyn Trait + Box<dyn Trait>, #[derive(Debug, Copy, PartialEq, Default)]
  const advancedRs = `
macro_rules! sum_all {
    ($($x:expr),* $(,)?) => {{
        let mut _s: i64 = 0;
        $( _s += $x; )*
        _s
    }};
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Vec2 { x: i64, y: i64 }

trait Area { fn area(&self) -> i64; }
struct Sq { s: i64 }
struct Box2 { w: i64, h: i64 }
impl Area for Sq { fn area(&self) -> i64 { self.s * self.s } }
impl Area for Box2 { fn area(&self) -> i64 { self.w * self.h } }

fn total_area(a: &dyn Area, b: Box<dyn Area>) -> i64 { a.area() + b.area() }

async fn double_async(x: i64) -> i64 { x * 2 }
async fn run_async(n: i64) -> i64 {
    let a = double_async(n).await;
    let (u, v) = join!(double_async(3), async { a + 1 });
    u + v
}

fn main() {
    let v0 = Vec2::default();
    let v1 = Vec2 { x: 2, y: 5 };
    let v2 = v1;
    assert_eq!(v1, v2);
    assert_ne!(v0, v1);
    let sq = Sq { s: 4 };
    let bx: Box<dyn Area> = Box::new(Box2 { w: 3, h: 7 });
    println!("mac={} dyn={} async={} dbg={}", sum_all!(2, 4, 6), total_area(&sq, bx), block_on(run_async(10)), v1);
}
`
  const adv = await sh('cd /mnt && rustc -O adv.rs -o adv && ./adv', { files: { '/mnt/adv.rs': advancedRs } })
  assert.equal(adv.exitCode, 0, adv.stderr)
  assert.equal(adv.stdout.trim(), 'mac=12 dyn=37 async=27 dbg=Vec2 { x: 2, y: 5 }')

  // 2. Borrow checker rejections inside Chronolog OS: E0382 (use-after-move) and E0502 (conflicting borrows)
  const movedErr = await sh('cd /mnt && rustc moved.rs -o moved', {
    files: { '/mnt/moved.rs': 'fn drop_s(s: String) -> usize { s.len() }\nfn main() { let s = String::from("hi"); let _ = drop_s(s); println!("{}", s); }\n' },
  })
  assert.notEqual(movedErr.exitCode, 0)
  assert.match(movedErr.stderr, /E0382/u)

  const aliasErr = await sh('cd /mnt && rustc alias.rs -o alias', {
    files: { '/mnt/alias.rs': 'fn main() { let mut x = 1; let r = &x; let m = &mut x; println!("{} {}", *r, *m); }\n' },
  })
  assert.notEqual(aliasErr.exitCode, 0)
  assert.match(aliasErr.stderr, /E0502/u)

  // 3. Cargo workspace + build.rs (cargo:rustc-cfg) + [features] + registry cache + Cargo.lock
  const ws = await sh('cd /mnt/ws && cargo test --features bonus && cd /mnt/ws/app && cargo run --features bonus && cat /mnt/ws/app/Cargo.lock', {
    files: {
      '/mnt/ws/Cargo.toml': '[workspace]\nmembers = ["app"]\n',
      '/mnt/.cargo/registry/src/tinymath-0.1.0/src/lib.rs': 'pub fn cube(n: i64) -> i64 { n * n * n }\n',
      '/mnt/ws/app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n\n[features]\ndefault = []\nbonus = []\n\n[dependencies]\ntinymath = "0.1.0"\n',
      '/mnt/ws/app/build.rs': 'fn main() { println!("cargo:rustc-cfg=from_build_rs"); }\n',
      '/mnt/ws/app/src/main.rs': `
#[cfg(from_build_rs)]
fn build_flag() -> i64 { 100 }

#[cfg(feature = "bonus")]
fn bonus_val() -> i64 { 7 }

#[test]
fn test_ws_combo() {
    assert_eq!(tinymath::cube(3) + build_flag() + bonus_val(), 134);
}

fn main() {
    println!("ws={}", tinymath::cube(3) + build_flag() + bonus_val());
}
`,
    },
  })
  assert.equal(ws.exitCode, 0, ws.stderr)
  assert.match(ws.stdout, /test test_ws_combo \.\.\. ok/u)
  assert.match(ws.stdout, /ws=134/u)
  assert.match(ws.stdout, /name = "tinymath"/u)
})
