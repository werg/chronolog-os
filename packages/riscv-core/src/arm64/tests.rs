//! Bare-metal AArch64 unit programs (assembled with `aarch64-linux-gnu-as -march=armv8.1-a+crc`,
//! sources inlined as comments) exercising UART, test finisher, integer/LSE, FP/AdvSIMD, the
//! GICv2 + generic timer WFI wake path, and bit-exact snapshot round-trips.

use super::snapshot::{restore_arm64_snapshot, serialize_arm64_snapshot};
use super::Arm64Machine;
use crate::cpu::StopReason;
use crate::memory::RAM_BASE;

fn machine(words: &[u32]) -> Arm64Machine {
    let mut m = Arm64Machine::new(16 << 20, [7; 16], 42);
    let bytes: Vec<u8> = words.iter().flat_map(|w| w.to_le_bytes()).collect();
    m.load_bytes(RAM_BASE, &bytes).unwrap();
    m.pc = RAM_BASE;
    m
}

/// Run to halt, servicing WFI by jumping time forward to the next timer deadline.
fn run(m: &mut Arm64Machine, budget: u64) -> i32 {
    while m.instret < budget {
        match m.step(budget - m.instret) {
            StopReason::Halted { exit_code } => return exit_code,
            StopReason::WfiWait { wake_at_mtime } => {
                let now = m.mtime();
                m.advance_mtime_to(wake_at_mtime.filter(|&w| w > now).unwrap_or(now + 1000));
            }
            StopReason::FatalTrap { cause, tval, pc } => panic!("fatal trap {cause:#x} {tval:#x} @ {pc:#x}"),
            _ => {}
        }
    }
    panic!("budget exhausted at pc={:#x}", m.pc);
}

// movz x1,#0x1000,lsl#16; mov w2,'H'; strb w2,[x1]; mov w2,'i'; strb w2,[x1];
// movz x3,#0x10,lsl#16; mov w4,#0x5555; str w4,[x3]; b .
const UART: &[u32] = &[0xd2a20001, 0x52800902, 0x39000022, 0x52800d22, 0x39000022, 0xd2a00203, 0x528aaaa4, 0xb9000064, 0x14000000];

// sum 1..=100 (=5050) via subs/b.ne; str; ldadd #7 (LSE); exit((5050 + 7) via finisher 0x3333)
const SUM: &[u32] = &[
    0xd2800000, 0xd2800c81, 0x8b010000, 0xf1000421, 0x54ffffc1, 0xd2b00005, 0x914004a5, 0xf90000a0, 0xd28000e6,
    0xf82600a7, 0xf94000a8, 0xcb070108, 0x8b080000, 0xd370bc00, 0xd2866669, 0xaa090000, 0xd2a00203, 0xb9000060,
    0x14000000,
];

// CPACR.FPEN=3; fmov/fadd/fmul/fsqrt/fmadd/fcvtzs -> 10; movi/add/addv .4s -> 24; exit(34)
const FP: &[u32] = &[
    0xd2a00600, 0xd5181040, 0xd5033fdf, 0x1e6f1000, 0x1e602801, 0x1e610821, 0x1e61c022, 0x1e6c1003, 0x1f430444,
    0x9e780080, 0x4f000465, 0x4ea584a5, 0x4eb1b8a6, 0x1e2600c1, 0x8b010000, 0xd370bc00, 0xd2866669, 0xaa090000,
    0xd2a00203, 0xb9000060, 0x14000000,
];

// GICD/GICC enable + vtimer PPI 27; CNTV_TVAL=5000, CTL=1; wfi (DAIF masked: wake only);
// exit((elapsed >= 5000) + CNTV_CTL (ENABLE|ISTATUS = 5)) = 6
const TIMER: &[u32] = &[
    0xd2a10001, 0x52800022, 0xb9000022, 0x52a10002, 0xb9010022, 0xd2a10021, 0x52801fe2, 0xb9000422, 0x52800022,
    0xb9000022, 0xd53be04a, 0xd2827102, 0xd51be302, 0xd2800022, 0xd51be322, 0xd503207f, 0xd53be04b, 0xcb0a0160,
    0xd282710c, 0xeb0c001f, 0x9a9f37e0, 0xd53be32d, 0x8b0d0000, 0xd370bc00, 0xd2866669, 0xaa090000, 0xd2a00203,
    0xb9000060, 0x14000000,
];

#[test]
fn uart_and_finisher() {
    let mut m = machine(UART);
    assert_eq!(run(&mut m, 1000), 0);
    assert_eq!(m.drain_uart_output(), b"Hi");
}

#[test]
fn integer_loop_and_lse() {
    let mut m = machine(SUM);
    assert_eq!(run(&mut m, 10_000), 5057);
}

#[test]
fn fp_and_simd() {
    let mut m = machine(FP);
    assert_eq!(run(&mut m, 1000), 34);
}

#[test]
fn timer_wfi_wakeup() {
    let mut m = machine(TIMER);
    assert_eq!(run(&mut m, 100_000), 6);
}

#[test]
fn snapshot_roundtrip_is_bit_exact() {
    for prog in [SUM, FP, TIMER] {
        let mut a = machine(prog);
        // Run partway, snapshot CPU+devices, rebuild RAM page-by-page into a fresh machine.
        let _ = a.step(37);
        let snap = serialize_arm64_snapshot(&a);
        let mut b = restore_arm64_snapshot(&snap).unwrap();
        assert_eq!(serialize_arm64_snapshot(&b), snap, "restore must re-serialize identically");
        for idx in a.mem.dirty_page_indices() {
            if let Some(p) = a.mem.page(idx) {
                b.set_page(idx, p.try_into().unwrap());
            }
        }
        let (ea, eb) = (run(&mut a, 100_000), run(&mut b, 100_000));
        assert_eq!(ea, eb);
        assert_eq!(a.instret, b.instret);
        assert_eq!(serialize_arm64_snapshot(&a), serialize_arm64_snapshot(&b));
        assert_eq!(a.mem.ram_digest(), b.mem.ram_digest());
    }
}

// Interpreter throughput micro-benchmarks (MMU off): `cargo test --release arm64::tests::bench -- --ignored --nocapture`
// ALU: 10M x {add, eor-shifted, and-bitmask, orr, sub, lsr, madd, csel, add, subs, b.ne}
const BENCH_ALU: &[u32] = &[
    0xd2a01300, 0xd2800021, 0xd2800062, 0x8b020023, 0xca010c64, 0x92009c85, 0xaa0200a6, 0xcb0100c7, 0xd345fce8,
    0x9b020509, 0x9a83112a, 0x8b0a0021, 0xf1000400, 0x54fffec1, 0xd2a00203, 0x528aaaa4, 0xb9000064, 0x14000000,
];
// MEM: 10M x {ldr, add, str, ldp, add, stp, ldrb, add, strb, subs, b.ne}
const BENCH_MEM: &[u32] = &[
    0xd2a01300, 0xd2b00201, 0xd28000e2, 0xf9400423, 0x8b020063, 0xf9000423, 0xa9411424, 0x8b050084, 0xa9011025,
    0x39400c26, 0x110004c6, 0x39000c26, 0xf1000400, 0x54fffec1, 0xd2a00203, 0x528aaaa4, 0xb9000064, 0x14000000,
];
// FP: 10M x {fmadd, fmul, fadd, fdiv, fsqrt, fmla.2d, subs, b.ne} (exact soft-float paths)
const BENCH_FP: &[u32] = &[
    0xd2a01300, 0x1e6e1000, 0x1e6f1001, 0x1e6c1002, 0x1f410802, 0x1e610843, 0x1e602864, 0x1e611885, 0x1e61c0a6,
    0x4e66cca7, 0xf1000400, 0x54ffff21, 0xd2a00203, 0x528aaaa4, 0xb9000064, 0x14000000,
];

#[test]
#[ignore]
fn bench_interpreter() {
    let only = std::env::var("BENCH").unwrap_or_default();
    for (name, prog) in [("alu", BENCH_ALU), ("mem", BENCH_MEM), ("fp", BENCH_FP)] {
        if !only.is_empty() && only != name {
            continue;
        }
        let mut m = machine(prog);
        m.cpacr = 3 << 20; // FPEN: no FP/SIMD trap
        let t = std::time::Instant::now();
        assert_eq!(run(&mut m, 200_000_000), 0);
        let s = t.elapsed().as_secs_f64();
        eprintln!("bench {name}: {} insns in {s:.3}s = {:.1} MIPS", m.instret, m.instret as f64 / s / 1e6);
    }
}

#[test]
fn jit_and_interpreter_parity() {
    // Runs a 2000-iteration ALU+MEM loop (exceeds JIT back-edge threshold of 512) and compares
    // bit-exact architectural state and ram_digest across stepped vs single-budget execution
    // (under `--features jit`, the single-budget run compiles and executes via Cranelift JIT
    // while stepping in small chunks exercises the interpreter path).
    // 2000 iterations of BENCH_ALU body + BENCH_MEM body (replace initial x0 count with 2000 = 0x7d0)
    let mut alu_2k = BENCH_ALU.to_vec();
    alu_2k[0] = 0xd280fa00; // movz x0, #2000
    let mut mem_2k = BENCH_MEM.to_vec();
    mem_2k[0] = 0xd280fa00; // movz x0, #2000
    for prog in [&alu_2k[..], &mem_2k[..]] {
        let mut a = machine(prog);
        let mut b = machine(prog);
        assert_eq!(run(&mut a, 100_000), 0);
        // Step `b` in 7-insn slices so it never triggers the 512-back-edge JIT compilation
        let mut exit_b = None;
        while b.instret < 100_000 {
            match b.step(7) {
                StopReason::Halted { exit_code } => {
                    exit_b = Some(exit_code);
                    break;
                }
                StopReason::CycleBudgetExhausted => {}
                other => panic!("unexpected stop: {other:?}"),
            }
        }
        assert_eq!(exit_b, Some(0));
        assert_eq!(a.instret, b.instret);
        assert_eq!(a.cnt, b.cnt);
        assert_eq!(a.x, b.x);
        assert_eq!(a.nzcv, b.nzcv);
        assert_eq!(serialize_arm64_snapshot(&a), serialize_arm64_snapshot(&b));
        assert_eq!(a.mem.ram_digest(), b.mem.ram_digest());
    }
}
