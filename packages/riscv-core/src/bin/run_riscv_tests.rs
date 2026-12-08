//! Zero-dependency ELF64 loader & official `riscv-tests` compliance runner for `chronolog-riscv-core`.
//!
//! Usage: `run_riscv_tests <elf1> [elf2 ...]`
//! Loads each ELF64 `PT_LOAD` segment into physical RAM, locates the `tohost` symbol,
//! executes until `tohost != 0` (or cycle limit), and reports PASS/FAIL per test.

use std::env;
use std::fs;
use std::process;
use chronolog_riscv_core::{GuestProfile, RiscvMachine, StopReason};

fn u16_le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes(b[off..off + 2].try_into().unwrap())
}
fn u32_le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(b[off..off + 4].try_into().unwrap())
}
fn u64_le(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(b[off..off + 8].try_into().unwrap())
}

fn find_symbol_addr(elf: &[u8], name: &str) -> Option<u64> {
    let shoff = u64_le(elf, 40) as usize;
    let shentsize = u16_le(elf, 58) as usize;
    let shnum = u16_le(elf, 60) as usize;
    if shoff == 0 || shentsize < 64 {
        return None;
    }
    for i in 0..shnum {
        let sh = shoff + i * shentsize;
        if sh + 64 > elf.len() { break; }
        let sh_type = u32_le(elf, sh + 4);
        if sh_type != 2 { continue; } // SHT_SYMTAB
        let sym_off = u64_le(elf, sh + 24) as usize;
        let sym_size = u64_le(elf, sh + 32) as usize;
        let sym_link = u32_le(elf, sh + 40) as usize;
        let sym_entsize = u64_le(elf, sh + 56) as usize;
        if sym_entsize < 24 || sym_link >= shnum { continue; }
        let str_sh = shoff + sym_link * shentsize;
        let str_off = u64_le(elf, str_sh + 24) as usize;
        let str_size = u64_le(elf, str_sh + 32) as usize;
        let strtab = elf.get(str_off..str_off + str_size)?;

        let mut pos = sym_off;
        while pos + 24 <= sym_off + sym_size && pos + 24 <= elf.len() {
            let st_name = u32_le(elf, pos) as usize;
            let st_value = u64_le(elf, pos + 8);
            if st_name < strtab.len() {
                let end = strtab[st_name..].iter().position(|&c| c == 0).unwrap_or(strtab.len() - st_name);
                if let Ok(s) = std::str::from_utf8(&strtab[st_name..st_name + end]) {
                    if s == name {
                        return Some(st_value);
                    }
                }
            }
            pos += sym_entsize;
        }
    }
    None
}

fn run_one(path: &str) -> Result<u64, String> {
    let elf = fs::read(path).map_err(|e| format!("read failed: {e}"))?;
    if elf.len() < 64 || &elf[0..4] != b"\x7fELF" || elf[4] != 2 {
        return Err("not an ELF64 binary".into());
    }
    let e_entry = u64_le(&elf, 24);
    let e_phoff = u64_le(&elf, 32) as usize;
    let e_phentsize = u16_le(&elf, 54) as usize;
    let e_phnum = u16_le(&elf, 56) as usize;

    let mut m = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 64 * 1024 * 1024, [0; 16], 1);
    m.pc = e_entry;

    for i in 0..e_phnum {
        let ph = e_phoff + i * e_phentsize;
        if ph + 56 > elf.len() { break; }
        let p_type = u32_le(&elf, ph);
        if p_type != 1 { continue; } // PT_LOAD
        let p_offset = u64_le(&elf, ph + 8) as usize;
        let p_paddr = u64_le(&elf, ph + 24);
        let p_filesz = u64_le(&elf, ph + 32) as usize;
        let p_memsz = u64_le(&elf, ph + 40) as usize;
        if p_filesz > 0 {
            let slice = elf.get(p_offset..p_offset + p_filesz).ok_or("PT_LOAD truncated")?;
            m.mem.load_bytes(p_paddr, slice).map_err(|_| format!("load_bytes failed at {p_paddr:#x}"))?;
        }
        if p_memsz > p_filesz {
            let zeros = vec![0u8; p_memsz - p_filesz];
            m.mem.load_bytes(p_paddr + p_filesz as u64, &zeros).map_err(|_| "bss zero failed")?;
        }
    }

    let tohost = find_symbol_addr(&elf, "tohost").unwrap_or(0x8000_1000);
    // Clear tohost before execution
    let _ = m.mem.write_u64(tohost, 0);

    let max_chunks = 4000;
    for _ in 0..max_chunks {
        let stop = m.step(512);
        let val = m.mem.read_u64(tohost).unwrap_or(0);
        if val != 0 {
            if val == 1 {
                return Ok(m.mcycle);
            }
            return Err(format!("FAIL tohost={val} (test case #{}) at pc={:#x}", val >> 1, m.pc));
        }
        match stop {
            StopReason::CycleBudgetExhausted => {}
            StopReason::Halted { exit_code: 0 } => return Ok(m.mcycle),
            other => return Err(format!("stopped unexpectedly: {other:?} pc={:#x}", m.pc)),
        }
    }
    Err(format!("TIMEOUT after {} cycles at pc={:#x}", m.mcycle, m.pc))
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage: run_riscv_tests <elf...>");
        process::exit(2);
    }
    let mut passed = 0usize;
    let mut failed = 0usize;
    for path in &args {
        let name = path.rsplit('/').next().unwrap_or(path);
        match run_one(path) {
            Ok(cycles) => {
                passed += 1;
                println!("PASS {name} ({cycles} cycles)");
            }
            Err(err) => {
                failed += 1;
                eprintln!("FAIL {name}: {err}");
            }
        }
    }
    println!("\nSUMMARY: {passed} passed, {failed} failed (total {})", passed + failed);
    if failed > 0 {
        process::exit(1);
    }
}
