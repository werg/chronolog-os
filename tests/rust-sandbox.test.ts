// SPDX-License-Identifier: MIT
// Real Rust 1.90.0 inside the Chronolog OS sandbox (`rustc` + `cargo` backed by `/pkg/mrustc`
// with precompiled Rust 1.90.0 `libcore`/`liballoc`/`libstd`/`libtest`/`libpanic_unwind` sysroot
// and `/pkg/cc`).
// Exercises real Rust std (`BTreeMap`, `HashMap`, `HashSet`, `VecDeque`, `BufReader`, `PathBuf`,
// `Display`, `Drop`, `Rc`, `RefCell`, `Ordering`), generics, associated types, traits, `dyn Trait`,
// closures, `macro_rules!`, `async fn`/`.await` state machines, real `crates.io` crates compiled
// from source via `cargo`, `cargo test` (passing, `#[should_panic]`, and failing exit 101),
// borrow-check & type-error rejection, and bit-for-bit deterministic Wasm builds.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { present } from './present.ts'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { LogApplicationSession, LogService, createLog, createLogIdentity } from '@chronolog/peer-session'
import { contentInStore } from '@chronolog/peer-session/log-service'
import { ContentAddressedStore, MemoryBytesStore, seedStandardModules } from '@chronolog/peer-session/kernel'
import { createOs, osImageRoot, PREINSTALLED_DIR, runOnOs } from '../packages/wasm-os/src/os.ts'
import { COMMAND_SENDERS } from '../packages/wasm-os/src/jobs.ts'
import { readTar } from '../scripts/tar.ts'
import { quickSettlement } from './helpers.ts'

assert.ok(
  existsSync(join(PREINSTALLED_DIR, 'clang.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'clang', 'bin', 'llvm.wasm')),
  'the image has no Clang: run scripts/fetch-os-image.ts before running rust-sandbox tests',
)
assert.ok(
  existsSync(join(PREINSTALLED_DIR, 'rust.json')) && existsSync(join(PREINSTALLED_DIR, 'artifacts', 'rust', 'bin', 'mrustc.wasm')),
  'the image has no Rust 1.90.0 toolchain: run scripts/build-rust-image.ts before running rust-sandbox tests',
)

let image: string, sharedContent: ReturnType<typeof contentInStore>, sharedOs: { app: LogApplicationSession, sh: (cmd: string, options?: { files?: Record<string, string | Uint8Array> }) => Promise<import('../packages/wasm-os/src/shapes.ts').RunResult> }
test.before(async () => {
  const store = new MemoryBytesStore()
  const cas = new ContentAddressedStore({ store })
  image = (await osImageRoot(cas, { imageCache: false })).ref
  const held = await cas.reachable([image.slice('cas:sha256-'.length)])
  sharedContent = contentInStore({ store, whole: async hashes => hashes.map(hash => held.has(hash)) })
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
  await app.sync()
  const imports = await seedStandardModules(app.cas)
  assert.ok((await app.session.bindTopic({
    domain: 'os', topic: 'vfs', module: present(imports['chronolog/vfs']), imports, config: { takesFrom: COMMAND_SENDERS },
  })).ok)
  await app.sync()
  await createOs(app, { name: 'dev', image })
  const sh = async (cmd: string, { files = {} as Record<string, string | Uint8Array> } = {}) => {
    const put = Object.entries(files).map(([path, text]) =>
      `mkdir -p "$(dirname '${path}')" && printf '%s' '${Buffer.from(text).toString('base64')}' | base64 -d > '${path}'`,
    )
    const run = await runOnOs(app, { name: 'dev', cmd: [...put, cmd].join(' && ') })
    assert.ok(run.result, run.code)
    return run.result
  }
  sharedOs = { app, sh }
}, { timeout: 300_000 })

test.after(async () => {
  if (sharedOs?.app) await sharedOs.app.close()
})

async function openOs(_t: test.TestContext) {
  return sharedOs
}

/** A crate as crates.io serves it (tests/fixtures/<name>-<version>.crate), checked against the checksum our own Cargo.lock has for it. */
function cratesIoCrate(name: string, version: string) {
  const id = `${name}-${version}`
  const archive = readFileSync(join(import.meta.dirname, 'fixtures', `${id}.crate`))
  const lock = readFileSync(join(import.meta.dirname, '../packages/wasm-os/Cargo.lock'), 'utf8')
  const entry = lock.split('[[package]]').find(text => text.includes(`name = "${name}"\nversion = "${version}"\n`))
  assert.equal(createHash('sha256').update(archive).digest('hex'), entry?.match(/checksum = "([0-9a-f]{64})"/u)?.[1], `${id}: not the crate Cargo.lock names`)
  const files: Record<string, Uint8Array> = {}
  for (const { path, type, data } of readTar(gunzipSync(archive), 'CRATE')) {
    if (type === 'file' && (path === `${id}/Cargo.toml` || path.startsWith(`${id}/src/`))) files[`/mnt/.cargo/registry/src/${path}`] = data
  }
  return files
}

const REAL_STD_RS = `
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::rc::Rc;

trait Compute {
    type Output: fmt::Display;
    fn compute(&self) -> Self::Output;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Point {
    x: i64,
    y: i64,
}

impl Point {
    fn new(x: i64, y: i64) -> Self {
        Self { x, y }
    }
    fn norm2(&self) -> i64 {
        self.x * self.x + self.y * self.y
    }
}

impl fmt::Display for Point {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "({}, {})", self.x, self.y)
    }
}

impl Compute for Point {
    type Output = i64;
    fn compute(&self) -> i64 {
        self.norm2()
    }
}

struct DropGuard {
    log: Rc<RefCell<Vec<&'static str>>>,
    label: &'static str,
}

impl Drop for DropGuard {
    fn drop(&mut self) {
        self.log.borrow_mut().push(self.label);
    }
}

fn describe_impl(c: &impl Compute) -> String {
    format!("{}", c.compute())
}

fn checked_div(a: i64, b: i64) -> Result<i64, String> {
    if b == 0 { Err(String::from("div0")) } else { Ok(a / b) }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();

    // RAII Drop order with Rc<RefCell<Vec<...>>>
    let drop_log = Rc::new(RefCell::new(Vec::new()));
    {
        let _g1 = DropGuard { log: Rc::clone(&drop_log), label: "outer" };
        let _g2 = DropGuard { log: Rc::clone(&drop_log), label: "inner" };
    }

    // Real std::collections: BTreeMap, HashMap, HashSet, VecDeque
    let mut btree = BTreeMap::new();
    btree.insert("c", 3);
    btree.insert("a", 1);
    btree.insert("b", 2);
    let btree_keys: String = btree.keys().copied().collect::<Vec<_>>().join("");

    let mut scores = HashMap::new();
    scores.insert(String::from("rust"), 190i64);

    let set: HashSet<i64> = [3, 1, 2, 1, 3].into_iter().collect();
    let mut dq = VecDeque::from([10, 20, 30]);
    let dq_front = dq.pop_front().unwrap();
    dq.push_back(40);

    // PathBuf + File + Write + BufReader::lines
    let mut path = PathBuf::from("/mnt");
    path.push("rust_std_io.txt");
    {
        let mut f = File::create(&path).unwrap();
        writeln!(f, "line1={}", Point::new(3, 4)).unwrap();
        writeln!(f, "line2={}", checked_div(84, 2).unwrap()).unwrap();
    }
    let lines: Vec<String> = BufReader::new(File::open(&path).unwrap())
        .lines()
        .map(|l| l.unwrap())
        .collect();
    let _ = fs::remove_file(&path);

    // Closures with captures + Ordering
    let factor = 3i64;
    let mut nums = vec![5, 1, 4, 2];
    nums.sort_by(|a, b| b.cmp(a));
    let ord = nums[0].cmp(&nums[3]);
    let scaled: i64 = (1..=4).filter(|x| x % 2 == 0).map(|x| x * factor).sum();

    let p = Point::new(3, 4);
    println!(
        "args={} drops={} btree={} hmap={} set={} dq={}+{} io={} impl={} ord={} scaled={}",
        args.len(),
        drop_log.borrow().join(","),
        btree_keys,
        scores["rust"],
        set.len(),
        dq_front,
        dq.back().unwrap(),
        lines.join("|"),
        describe_impl(&p),
        ord == Ordering::Greater,
        scaled,
    );
}
`

test('rustc 1.90.0 compiles real Rust std to deterministic Wasm inside Chronolog OS and runs it', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  const ver = await sh('rustc --version && cargo --version && ls /pkg/mrustc/lib/libstd.rlib.hir')
  assert.equal(ver.exitCode, 0, ver.stderr)
  assert.match(ver.stdout, /rustc 1\.90\.0/u)
  assert.match(ver.stdout, /cargo 1\.90\.0/u)

  const build1 = await sh('cd /mnt && rustc -O real_std.rs -o real_std && sha256sum real_std && ./real_std alpha beta', {
    files: { '/mnt/real_std.rs': REAL_STD_RS },
  })
  assert.equal(build1.exitCode, 0, build1.stderr)
  const [hashLine, outLine] = build1.stdout.trim().split('\n')
  const sha1 = present(present(hashLine).split(/\s+/u)[0])
  assert.match(sha1, /^[0-9a-f]{64}$/u)
  assert.equal(
    outLine,
    'args=3 drops=inner,outer btree=abc hmap=190 set=3 dq=10+40 io=line1=(3, 4)|line2=42 impl=25 ord=true scaled=18',
  )

  // Reproducible build: compiling the same source from another directory yields identical Wasm bytes.
  const build2 = await sh('mkdir -p /mnt/other && cp /mnt/real_std.rs /mnt/other/ && cd /mnt/other && rustc -O real_std.rs -o real_std && sha256sum real_std')
  assert.equal(build2.exitCode, 0, build2.stderr)
  assert.equal(build2.stdout.trim().split(/\s+/u)[0], sha1)

  // Nearest rejected paths: syntax error and type error exit non-zero with diagnostics.
  const badSyntax = await sh('cd /mnt && rustc broken.rs -o broken', {
    files: { '/mnt/broken.rs': 'fn main() {\n  let x = ;\n}\n' },
  })
  assert.notEqual(badSyntax.exitCode, 0, 'broken Rust syntax must fail compilation')
  assert.match(badSyntax.stderr, /broken\.rs.*error/u)

  const badType = await sh('cd /mnt && rustc badtype.rs -o badtype', {
    files: { '/mnt/badtype.rs': 'fn main() {\n  let x: i32 = "not an int";\n  println!("{}", x);\n}\n' },
  })
  assert.notEqual(badType.exitCode, 0, 'type mismatch must fail compilation')
  assert.match(badType.stderr, /error/iu)
})

test('what a Rust constant evaluates to does not depend on the machine that runs the compiler', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  // C++ leaves open which NaN arithmetic gives and what a float out of range converts to; Rust does not
  // leave the second open, and a NaN the program states keeps its bits.
  const consts = `
use std::mem::transmute;
const fn zero() -> f64 { 0.0 }
const NAN64: u64 = unsafe { transmute(zero() / zero()) };
const NAN32: u32 = unsafe { transmute(0.0f32 / 0.0f32) };
const WIDENED: u64 = unsafe { transmute((0.0f32 / 0.0f32) as f64) };
const STATED: u64 = unsafe { transmute(transmute::<u64, f64>(0xfff8_0000_0000_0001)) };
const BIG: u8 = 300.0f32 as u8;
const BELOW: u32 = -1.0f64 as u32;
const NOT_A_NUMBER: i32 = (zero() / zero()) as i32;
const LOW: i8 = -1000.0f64 as i8;
const HUGE: u64 = 1.0e30f64 as u64;
fn main() {
    println!("{:x} {:x} {:x} {:x} {} {} {} {} {}", NAN64, NAN32, WIDENED, STATED, BIG, BELOW, NOT_A_NUMBER, LOW, HUGE);
}
`
  const run = await sh('cd /mnt && rustc -O consts.rs -o consts && ./consts', { files: { '/mnt/consts.rs': consts } })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.equal(run.stdout.trim(), '7ff8000000000000 7fc00000 7ff8000000000000 fff8000000000001 255 0 0 -128 18446744073709551615')
})

test('float arithmetic gives what Rust says, in constants and while the program runs', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  // `v` hides a value from the optimiser, so that the generated code computes it
  const floats = `
use std::hint::black_box as v;
const REM: (f64, f64, f32) = (5.5 % 2.0, -7.5 % 2.0, 5.5f32 % -2.0);
const MAX: (f64, f64) = (1.0f64.max(f64::NAN), f64::NAN.min(1.0));
const BOX: u8 = v(7);
// Each step is rounded to f32, also where the compiler does the sum
const STEP: (f32, f64) = (16777216.0f32 + 1.0 - 16777216.0, 0.1f32 as f64);
fn main() {
    println!("{:?} {:?} {:?} {}", REM, MAX, STEP, BOX);
    let big = 16777216.0f32;
    println!("{} {} {}", big + 1.0 - big, 7.5f32 % 2.0, v(big) + 1.0 - v(big));
    println!("{} {} {} {}", v(5.5f64) % v(2.0), v(-7.5f64) % v(2.0), v(5.5f32) % v(-2.0), v(1.0e300f64) % v(7.0));
    println!("{} {} {} {}", v(1.0f64).max(v(f64::NAN)), v(f64::NAN).max(v(1.0)), v(1.0f32).min(v(f32::NAN)), v(2.0f32).min(v(3.0)));
    println!("{} {} {} {} {}", v(2.5f64).round_ties_even(), v(3.5f64).round_ties_even(), v(-0.5f32).round_ties_even(), v(2.5f64).round(), v(-2.5f32).round());
    println!("{} {} {} {} {}", v(300.0f32) as u8, v(-1.0f64) as u32, v(f64::NAN) as i32, v(-1000.0f64) as i8, v(1.0e30f64) as u64);
    println!("{} {} {} {}", v(1.0e30f64) as i64, v(-1.0e30f32) as i32, v(70000.0f32) as i16, v(3.99f64) as usize);
    println!("{} {} {}", v(-1.5f64) as i128, v(1.0e30f64) as u128, v(-1.0f32) as u128);
}
`
  const run = await sh('cd /mnt && rustc -O floats.rs -o floats && ./floats', { files: { '/mnt/floats.rs': floats } })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.deepEqual(run.stdout.trim().split('\n'), [
    '(1.5, -1.5, 1.5) (1.0, 1.0) (0.0, 0.10000000149011612) 7',
    '0 1.5 0',
    '1.5 -1.5 1.5 1',
    '1 1 1 2',
    '2 4 -0 3 -3',
    '255 0 0 -128 18446744073709551615',
    '9223372036854775807 -2147483648 32767 3',
    '-1 1000000000000000019884624838656 0',
  ])
})

test('f16 computes as in Rust: rounded once, to the nearest, a tie to the even one', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)
  const half = `
#![feature(f16)]
use std::hint::black_box as v;
const TENTH: u16 = 0.1f16.to_bits();
const TINY: u16 = 6.0e-8f16.to_bits();
const OVER: u16 = 65520.0f16.to_bits();
const LAST: u16 = 65519.0f16.to_bits();
const SUM: u16 = (0.1f16 + 0.2f16).to_bits() + (1f16 - 1.0).to_bits();
const WIDE: f64 = 0.1f16 as f64;
fn main() {
    println!("{:x} {:x} {:x} {:x} {:x} {}", TENTH, TINY, OVER, LAST, SUM, WIDE);
    let (a, b) = (v(0.1f16), v(0.2f16));
    println!("{:x} {:x} {:x} {:x} {:x}", (a + b).to_bits(), (a - b).to_bits(), (a * b).to_bits(), (a / b).to_bits(), (v(5.5f16) % v(-2.0f16)).to_bits());
    println!("{} {} {} {}", a < b, a == a, v(f16::NAN) == v(f16::NAN), v(f16::NAN) != a);
    println!("{:x} {:x} {:x} {:x}", (-a).to_bits(), v(2049i32) as f16 as u32, v(1.0e6f64) as f16 as i32, v(f16::MAX) as f32 as u32);
    println!("{} {} {}", v(300.0f16) as u8, v(-1.0f16) as u32, v(f16::NAN) as i64);
    println!("{:x} {:x}", v(2.0f16).sqrt().to_bits(), v(1.0f16).max(v(f16::NAN)).to_bits());
}
`
  const run = await sh('cd /mnt && rustc -O half.rs -o half && ./half', { files: { '/mnt/half.rs': half } })
  assert.equal(run.exitCode, 0, run.stderr)
  assert.deepEqual(run.stdout.trim().split('\n'), [
    '2e66 1 7c00 7bff 34cc 0.0999755859375',
    '34cc ae66 251e 3800 3e00',
    'true true false true',
    'ae66 800 7fffffff ffe0',
    '255 0 0',
    '3da8 3c00',
  ])
})

test('rustc 1.90.0 supports macro_rules!, dyn Trait, async fn/.await state machines, and borrow-check rejection', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  const advancedRs = `
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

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
struct Rect { w: i64, h: i64 }
impl Area for Sq { fn area(&self) -> i64 { self.s * self.s } }
impl Area for Rect { fn area(&self) -> i64 { self.w * self.h } }

fn total_area(a: &dyn Area, b: Box<dyn Area>) -> i64 { a.area() + b.area() }

// Real Rust async fn / .await state machine polled with a std::task::Waker
fn block_on<F: Future>(fut: F) -> F::Output {
    fn noop(_: *const ()) {}
    fn clone(p: *const ()) -> RawWaker { RawWaker::new(p, &VTABLE) }
    static VTABLE: RawWakerVTable = RawWakerVTable::new(clone, noop, noop, noop);
    let waker = unsafe { Waker::from_raw(RawWaker::new(std::ptr::null(), &VTABLE)) };
    let mut cx = Context::from_waker(&waker);
    let mut fut = Box::pin(fut);
    loop {
        match fut.as_mut().poll(&mut cx) {
            Poll::Ready(v) => return v,
            Poll::Pending => {}
        }
    }
}

async fn double_async(x: i64) -> i64 { x * 2 }
async fn add_one_async(x: i64) -> i64 { x + 1 }
async fn run_async(n: i64) -> i64 {
    let a = double_async(n).await;
    let b = double_async(3).await;
    let c = add_one_async(a).await;
    b + c
}

fn main() {
    let v0 = Vec2::default();
    let v1 = Vec2 { x: 2, y: 5 };
    let v2 = v1;
    assert_eq!(v1, v2);
    assert_ne!(v0, v1);
    let sq = Sq { s: 4 };
    let bx: Box<dyn Area> = Box::new(Rect { w: 3, h: 7 });
    println!(
        "mac={} dyn={} async={} dbg={:?}",
        sum_all!(2, 4, 6),
        total_area(&sq, bx),
        block_on(run_async(10)),
        v1,
    );
}
`
  const adv = await sh('cd /mnt && rustc -O adv.rs -o adv && ./adv', { files: { '/mnt/adv.rs': advancedRs } })
  assert.equal(adv.exitCode, 0, adv.stderr)
  assert.equal(adv.stdout.trim(), 'mac=12 dyn=37 async=27 dbg=Vec2 { x: 2, y: 5 }')

  // Borrow checker rejections inside Chronolog OS: E0382 (use-after-move), E0502 (conflicting borrows),
  // E0506 (assign while borrowed under NLL), E0515 (dangling ref to local), plus NLL positive case!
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

  const assignBorrowedErr = await sh('cd /mnt && rustc assign_borrowed.rs -o assign_borrowed', {
    files: { '/mnt/assign_borrowed.rs': 'fn main() { let mut x = 1; let r = &x; x = 2; println!("{}", *r); }\n' },
  })
  assert.notEqual(assignBorrowedErr.exitCode, 0)
  assert.match(assignBorrowedErr.stderr, /E0506/u)

  const danglingErr = await sh('cd /mnt && rustc dangling.rs -o dangling', {
    files: { '/mnt/dangling.rs': 'fn bad<\'a>() -> &\'a i32 { let x = 1; &x }\nfn main() { let _ = bad(); }\n' },
  })
  assert.notEqual(danglingErr.exitCode, 0)
  assert.match(danglingErr.stderr, /E0515/u)

  // NLL positive case: borrow ends right after its last use, so subsequent mutation succeeds!
  const nllOk = await sh('cd /mnt && rustc nll_ok.rs -o nll_ok && ./nll_ok', {
    files: { '/mnt/nll_ok.rs': 'fn main() { let mut x = 1; let r = &x; let v = *r; x = 41 + v; println!("nll={}", x); }\n' },
  })
  assert.equal(nllOk.exitCode, 0, nllOk.stderr)
  assert.equal(nllOk.stdout.trim(), 'nll=42')
})

test('cargo compiles and executes real [lib] proc-macro = true crates (#[derive] and function-like macros)', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  const pm = await sh('cd /mnt/pm_demo/app && cargo run && cargo test', {
    files: {
      '/mnt/pm_demo/my_macros/Cargo.toml': `[package]
name = "my_macros"
version = "0.1.0"
edition = "2021"

[lib]
proc-macro = true
`,
      '/mnt/pm_demo/my_macros/src/lib.rs': `extern crate proc_macro;
use proc_macro::{TokenStream, TokenTree};
use std::str::FromStr;

#[proc_macro_derive(Greet)]
pub fn derive_greet(input: TokenStream) -> TokenStream {
    let mut iter = input.into_iter();
    let mut name = String::new();
    while let Some(tt) = iter.next() {
        if let TokenTree::Ident(id) = tt {
            if id.to_string() == "struct" {
                if let Some(TokenTree::Ident(n)) = iter.next() {
                    name = n.to_string();
                    break;
                }
            }
        }
    }
    let code = format!(
        "impl {name} {{ pub fn greet(&self) -> &'static str {{ \\"hello from {name}\\" }} }}"
    );
    TokenStream::from_str(&code).unwrap()
}

#[proc_macro]
pub fn make_const(input: TokenStream) -> TokenStream {
    let mut parts = Vec::new();
    for tt in input {
        match tt {
            TokenTree::Punct(_) => {}
            other => parts.push(other.to_string()),
        }
    }
    let code = format!("const {}: i64 = {};", parts[0], parts[1]);
    TokenStream::from_str(&code).unwrap()
}
`,
      '/mnt/pm_demo/app/Cargo.toml': `[package]
name = "pm_app"
version = "0.1.0"
edition = "2021"

[dependencies]
my_macros = { path = "../my_macros" }
`,
      '/mnt/pm_demo/app/src/main.rs': `use my_macros::{Greet, make_const};

make_const!(ANSWER, 42);

#[derive(Greet)]
struct Chronolog;

#[test]
fn test_proc_macros() {
    let c = Chronolog;
    assert_eq!(c.greet(), "hello from Chronolog");
    assert_eq!(ANSWER, 42);
}

fn main() {
    let c = Chronolog;
    println!("greet={} answer={}", c.greet(), ANSWER);
}
`,
    },
  })
  assert.equal(pm.exitCode, 0, pm.stderr)
  assert.match(pm.stdout, /greet=hello from Chronolog answer=42/u)
  assert.match(pm.stdout, /test (?:::)?test_proc_macros \.\.\. ok/u)
})

test('cargo builds real crates.io crates from source, runs real libtest cargo test (pass, should_panic, fail 101), build.rs, features, and workspaces', { timeout: 600_000 }, async t => {
  const { sh } = await openOs(t)

  // 1. cargo new, check, build --release, run
  const scaffold = await sh('cd /mnt && cargo new demo && cd /mnt/demo && cargo check && cargo build --release && cargo run')
  assert.equal(scaffold.exitCode, 0, scaffold.stderr)
  assert.match(scaffold.stdout, /Hello, world!/u)

  // 2. Multi-file package (src/lib.rs + mod util + src/main.rs) with real libtest #[test] and #[should_panic]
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
#[should_panic(expected = "expected boom")]
fn test_panics() {
    panic!("expected boom");
}
`,
      '/mnt/demo/src/main.rs': `
fn main() {
    println!("lib_score={}", demo::score(10));
}
`,
    },
  })
  assert.equal(pkg.exitCode, 0, pkg.stderr)
  assert.match(pkg.stdout, /lib_score=31/u)
  assert.match(pkg.stdout, /test (?:::)?test_score \.\.\. ok/u)
  assert.match(pkg.stdout, /test (?:::)?test_panics(?: - should panic)? \.\.\. ok/u)
  assert.match(pkg.stdout, /test result: ok\. 2 passed; 0 failed/u)

  // 3. Nearest rejected path: a failing unit test exits 101 and reports FAILED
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
  assert.equal(failTest.exitCode, 101, `failing cargo test must exit 101, got ${failTest.exitCode}; stdout=${failTest.stdout} stderr=${failTest.stderr}`)
  assert.match(failTest.stdout, /test (?:::)?test_bad \.\.\. FAILED/u)
  assert.match(failTest.stdout, /test result: FAILED\. 0 passed; 1 failed/u)

  // 4. Real crates.io crate (`itoa` — verbatim crates.io source with #[no_std], unsafe, u128, MaybeUninit)
  //    + workspace + build.rs (cargo:rustc-cfg) + [features] + Cargo.lock!
  const itoa = cratesIoCrate('itoa', '1.0.19')
  const ws = await sh('cd /mnt/ws && cargo test --features bonus && cd /mnt/ws/app && cargo run --features bonus && cat /mnt/ws/app/Cargo.lock', {
    files: {
      ...itoa,
      '/mnt/ws/Cargo.toml': '[workspace]\nmembers = ["app"]\n',
      '/mnt/ws/app/Cargo.toml': `[package]\nname = "app"\nversion = "0.1.0"\nedition = "2021"\n\n[features]\ndefault = []\nbonus = []\n\n[dependencies]\nitoa = "^1.0"\n`,
      '/mnt/ws/app/build.rs': 'fn main() { println!("cargo:rustc-cfg=from_build_rs"); }\n',
      '/mnt/ws/app/src/main.rs': `
#[cfg(from_build_rs)]
fn build_flag() -> i64 { 100 }

#[cfg(feature = "bonus")]
fn bonus_val() -> i64 { 7 }

fn format_total() -> String {
    let mut buf = itoa::Buffer::new();
    let total: u128 = (build_flag() + bonus_val()) as u128 * 1_000_000_000_000u128 + 42u128;
    buf.format(total).to_string()
}

#[test]
fn test_itoa_and_ws() {
    assert_eq!(format_total(), "107000000000042");
}

fn main() {
    println!("itoa={}", format_total());
}
`,
    },
  })
  assert.equal(ws.exitCode, 0, ws.stderr)
  assert.match(ws.stdout, /test (?:::)?test_itoa_and_ws \.\.\. ok/u)
  assert.match(ws.stdout, /itoa=107000000000042/u)
  assert.match(ws.stdout, /name = "itoa"/u)
})
