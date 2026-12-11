//! Differential test of the AArch64 core against QEMU, instruction by instruction.
//!
//! Input: directories (one per test program) holding `prog` (static EL0 ELF linked at RAM_BASE),
//! `prog.log` (`qemu-aarch64 -one-insn-per-tb -d cpu,fpu,nochain`: full register file before every
//! instruction), `prog.out` (the program's stdout: its data region, written just before exit) and
//! optionally `prog.dis` (objdump -d, for readable reports). Driven by `scripts/arm64-difftest.mjs`.
//!
//! The core runs the same ELF at EL0 (MMU off), seeded with QEMU's initial registers. After every
//! instruction the full architectural state (X0-X30, SP, PC, NZCV, FPCR, FPSR, Q0-Q31) is compared
//! with QEMU's next record; on divergence it is reported and the core is re-synced to QEMU's state,
//! so one run surfaces every distinct bug. Linux `write`/`exit` syscalls are emulated at `svc #0`.

use chronolog_riscv_core::arm64::Arm64Machine;
use chronolog_riscv_core::memory::RAM_BASE;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Default)]
struct State {
    pc: u64,
    x: [u64; 31],
    sp: u64,
    nzcv: u32,
    fpcr: u32,
    fpsr: u32,
    q: [u128; 32],
}

fn hex(s: &str) -> u64 {
    u64::from_str_radix(s, 16).unwrap_or_else(|_| panic!("bad hex {s:?}"))
}

/// Parse a `-d cpu,fpu` log into one `State` per executed instruction.
fn parse_log(text: &str) -> Vec<State> {
    let mut out: Vec<State> = Vec::new();
    for tok in text.split_whitespace() {
        let Some((k, v)) = tok.split_once('=') else { continue };
        match k {
            "PC" => out.push(State { pc: hex(v), ..Default::default() }),
            "SP" => out.last_mut().unwrap().sp = hex(v),
            "PSTATE" => out.last_mut().unwrap().nzcv = (hex(v) as u32) & 0xf000_0000,
            "FPCR" => out.last_mut().unwrap().fpcr = hex(v) as u32,
            "FPSR" => out.last_mut().unwrap().fpsr = hex(v) as u32,
            _ if k.len() == 3 && (k.starts_with('X') || k.starts_with('Q')) => {
                let Ok(i) = k[1..].parse::<usize>() else { continue };
                let s = out.last_mut().unwrap();
                if k.starts_with('X') {
                    s.x[i] = hex(v);
                } else {
                    let (hi, lo) = v.split_once(':').expect("Qnn=hi:lo");
                    s.q[i] = ((hex(hi) as u128) << 64) | hex(lo) as u128;
                }
            }
            _ => {}
        }
    }
    out
}

fn capture(m: &Arm64Machine) -> State {
    let mut x = [0u64; 31];
    x.copy_from_slice(&m.x[..31]);
    State { pc: m.pc, x, sp: m.x[31], nzcv: m.nzcv & 0xf000_0000, fpcr: m.fpcr, fpsr: m.fpsr, q: m.v }
}

fn apply(m: &mut Arm64Machine, s: &State) {
    m.x[..31].copy_from_slice(&s.x);
    m.x[31] = s.sp;
    m.sp_el0 = s.sp;
    m.pc = s.pc;
    m.nzcv = s.nzcv;
    m.fpcr = s.fpcr;
    m.fpsr = s.fpsr;
    m.v = s.q;
}

fn diff(ours: &State, want: &State) -> Vec<String> {
    let mut d = Vec::new();
    if ours.pc != want.pc {
        d.push(format!("PC {:#x} want {:#x}", ours.pc, want.pc));
    }
    for i in 0..31 {
        if ours.x[i] != want.x[i] {
            d.push(format!("X{i} {:#018x} want {:#018x}", ours.x[i], want.x[i]));
        }
    }
    if ours.sp != want.sp {
        d.push(format!("SP {:#x} want {:#x}", ours.sp, want.sp));
    }
    if ours.nzcv != want.nzcv {
        d.push(format!("NZCV {:04b} want {:04b}", ours.nzcv >> 28, want.nzcv >> 28));
    }
    if ours.fpcr != want.fpcr {
        d.push(format!("FPCR {:#x} want {:#x}", ours.fpcr, want.fpcr));
    }
    if ours.fpsr != want.fpsr {
        d.push(format!("FPSR {:#x} want {:#x}", ours.fpsr, want.fpsr));
    }
    for i in 0..32 {
        if ours.q[i] != want.q[i] {
            d.push(format!("Q{i} {:032x} want {:032x}", ours.q[i], want.q[i]));
        }
    }
    d
}

fn load_elf(m: &mut Arm64Machine, elf: &[u8]) -> Vec<(u64, u64)> {
    assert!(elf.len() > 64 && &elf[..4] == b"\x7fELF" && elf[4] == 2, "not an ELF64");
    let u16_at = |o: usize| u16::from_le_bytes(elf[o..o + 2].try_into().unwrap()) as usize;
    let u64_at = |o: usize| u64::from_le_bytes(elf[o..o + 8].try_into().unwrap());
    let (phoff, phentsize, phnum) = (u64_at(0x20) as usize, u16_at(0x36), u16_at(0x38));
    let mut segs = Vec::new();
    for i in 0..phnum {
        let ph = phoff + i * phentsize;
        if u32::from_le_bytes(elf[ph..ph + 4].try_into().unwrap()) != 1 {
            continue; // PT_LOAD only
        }
        let (off, vaddr, filesz, memsz) = (u64_at(ph + 8) as usize, u64_at(ph + 16), u64_at(ph + 32) as usize, u64_at(ph + 40));
        // The text segment also maps the ELF headers below `.text`: load only what lies in RAM.
        let skip = RAM_BASE.saturating_sub(vaddr).min(filesz as u64) as usize;
        m.load_bytes(vaddr + skip as u64, &elf[off + skip..off + filesz]).expect("segment outside guest RAM");
        segs.push((vaddr, memsz));
    }
    segs
}

/// `pc -> "insn text"` from `objdump -d` output.
fn parse_dis(text: &str) -> BTreeMap<u64, String> {
    let mut map = BTreeMap::new();
    for line in text.lines() {
        let Some((addr, rest)) = line.trim_start().split_once(":\t") else { continue };
        let Ok(a) = u64::from_str_radix(addr, 16) else { continue };
        // `objdump -d --no-show-raw-insn`: "addr:\tmnemonic\toperands"
        map.insert(a, rest.split("//").next().unwrap_or("").trim().replace('\t', " "));
    }
    map
}

struct Divergence {
    prog: String,
    pc: u64,
    word: u32,
    text: String,
    details: Vec<String>,
}

fn read_word(m: &mut Arm64Machine, pc: u64) -> u32 {
    m.mem.read_u32(pc).unwrap_or(0)
}

/// Identity-map guest RAM with one 1 GiB EL0 read/write/execute block (4 KiB granule, 48-bit VA)
/// and enable the MMU, so loads/stores take the TLB + host-pointer fast paths.
fn enable_identity_mmu(m: &mut Arm64Machine) {
    let l0 = RAM_BASE + (31 << 20);
    let l1 = l0 + 0x1000;
    m.load_bytes(l0, &(l1 | 3).to_le_bytes()).unwrap();
    let block = RAM_BASE | (1 << 10) | (1 << 6) | 1; // AF, AP=01 (EL0+EL1 RW), block, AttrIndx 0
    m.load_bytes(l1 + 8 * (RAM_BASE >> 30), &block.to_le_bytes()).unwrap();
    m.ttbr0 = l0;
    m.tcr = 16 | (1 << 23); // T0SZ=16, EPD1
    m.mair = 0xff;
    m.sctlr |= 1; // M
    m.flush_tlb();
}

fn run_one(dir: &Path, data_base: u64, mmu: bool, divs: &mut Vec<Divergence>) -> (usize, Option<String>) {
    let name = format!("{}{}", dir.file_name().unwrap().to_string_lossy(), if mmu { "+mmu" } else { "" });
    let elf = fs::read(dir.join("prog")).expect("prog");
    let log = parse_log(&fs::read_to_string(dir.join("prog.log")).expect("prog.log"));
    let qemu_out = fs::read(dir.join("prog.out")).expect("prog.out");
    assert_eq!(qemu_out.len(), 4096, "{name}: missing or truncated data region");
    let dis = fs::read_to_string(dir.join("prog.dis")).map(|t| parse_dis(&t)).unwrap_or_default();
    assert!(!log.is_empty(), "{name}: empty qemu log");

    let mut m = Arm64Machine::new(32 << 20, [0; 16], 1);
    load_elf(&mut m, &elf);
    m.el = 0;
    m.cpacr = 3 << 20; // FPEN: no FP/SIMD traps at EL0
    m.vbar = 0x8f00_0000; // a recognisable vector base: an exception sends PC here
    if mmu {
        enable_identity_mmu(&mut m);
    }
    apply(&mut m, &log[0]);

    let mut executed = 0usize;
    let mut mem_note = None;
    let mut compared_data = false;
    let mut i = 0usize;
    while i + 1 < log.len() {
        let pc = m.pc;
        let word = read_word(&mut m, pc);
        if word == 0xd400_0001 {
            // svc #0: Linux write(1, buf, len) / exit
            match m.x[8] {
                64 => {
                    let (buf, len) = (m.x[1], m.x[2] as usize);
                    assert_eq!((buf, len), (data_base, qemu_out.len()), "{name}: unexpected write range");
                    let mut ours = vec![0u8; len];
                    m.mem.read_bytes(buf, &mut ours).expect("read output data");
                    compared_data = true;
                    if ours != qemu_out {
                        let bad: Vec<String> = (0..len.min(qemu_out.len()))
                            .step_by(8)
                            .filter(|&o| ours[o..(o + 8).min(len)] != qemu_out[o..(o + 8).min(len)])
                            .take(8)
                            .map(|o| format!("+{o:#x}"))
                            .collect();
                        mem_note = Some(format!("data region differs at {}", bad.join(" ")));
                    }
                    m.x[0] = len as u64;
                    m.pc = pc + 4;
                }
                _ => break,
            }
        } else {
            m.step(1);
            executed += 1;
        }
        i += 1;
        let ours = capture(&m);
        let d = diff(&ours, &log[i]);
        if !d.is_empty() {
            let mut details = d;
            if m.pc & !0xfff == 0x8f00_0000 {
                details.insert(0, format!("core took exception ESR={:#x} (EC={:#x})", m.esr, m.esr >> 26));
            }
            divs.push(Divergence { prog: name.clone(), pc, word, text: dis.get(&pc).cloned().unwrap_or_default(), details });
            apply(&mut m, &log[i]);
        }
    }
    assert!(executed > 0 && compared_data, "{name}: incomplete QEMU trace");
    let final_pc = m.pc;
    assert_eq!((read_word(&mut m, final_pc), m.x[8]), (0xd400_0001, 93), "{name}: expected exit syscall");
    (executed, mem_note)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut data_base = RAM_BASE + 0x10_0000;
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut verbose = false;
    let mut modes = vec![false, true];
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--data-base" => data_base = hex(it.next().expect("--data-base <hex>").trim_start_matches("0x")),
            "-v" | "--verbose" => verbose = true,
            "--mmu" => {
                modes = match it.next().map(String::as_str) {
                    Some("on") => vec![true],
                    Some("off") => vec![false],
                    _ => vec![false, true],
                }
            }
            p => {
                let p = PathBuf::from(p);
                if p.join("prog").exists() {
                    dirs.push(p);
                } else {
                    let mut sub: Vec<PathBuf> = fs::read_dir(&p).expect("dir").filter_map(|e| e.ok().map(|e| e.path())).filter(|d| d.join("prog").exists()).collect();
                    sub.sort();
                    dirs.extend(sub);
                }
            }
        }
    }
    assert!(!dirs.is_empty(), "usage: arm64-difftest [-v] [--data-base HEX] <case-dir | dir-of-cases>...");

    let mut divs = Vec::new();
    let mut total = 0usize;
    let mut mem_bad = 0usize;
    for d in &dirs {
        for &mmu in &modes {
            let (n, mem) = run_one(d, data_base, mmu, &mut divs);
            total += n;
            if let Some(note) = mem {
                mem_bad += 1;
                println!("MEM  {}{}: {note}", d.file_name().unwrap().to_string_lossy(), if mmu { "+mmu" } else { "" });
            }
        }
    }

    // Group by mnemonic (+ arrangement/width) so each distinct bug is reported once with a count.
    let mut groups: BTreeMap<String, Vec<&Divergence>> = BTreeMap::new();
    for d in &divs {
        let mut toks = d.text.split(|c: char| c == ' ' || c == ',').filter(|t| !t.is_empty());
        let mn = toks.next().unwrap_or("?").to_string();
        let shape = d.text.split_whitespace().nth(1).map(|op| {
            if let Some(dot) = op.find('.') { op[dot..].trim_end_matches(',').to_string() } else { op.chars().next().map(|c| format!(" {c}")).unwrap_or_default() }
        }).unwrap_or_default();
        groups.entry(format!("{mn}{shape}")).or_default().push(d);
    }
    for (k, v) in &groups {
        let d = v[0];
        println!("DIV  {k:<18} x{:<5} e.g. {}@{:#x} {:08x} `{}`", v.len(), d.prog, d.pc, d.word, d.text);
        let shown = if verbose { d.details.len() } else { d.details.len().min(4) };
        for line in &d.details[..shown] {
            println!("       {line}");
        }
    }
    println!(
        "arm64-difftest: {} programs x {} MMU modes, {total} instructions, {} divergent instructions in {} groups, {mem_bad} memory mismatches",
        dirs.len(),
        modes.len(),
        divs.len(),
        groups.len()
    );
    if !divs.is_empty() || mem_bad > 0 {
        std::process::exit(1);
    }
}
