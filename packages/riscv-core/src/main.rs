//! Canonical `wasi-proc-v1` + `chronolog_pages` binary entrypoint for `chronolog-riscv-core`.
//!
//! Protocol (stdin -> stdout, strictly deterministic):
//! - Input (binary framing on stdin):
//!   [0]: profile (1 = rv64gc-lp64d, 2 = rv32ima-soft)
//!   [1..9]: max_cycles (u64 LE)
//!   [9..17]: ram_size (u64 LE)
//!   [17..33]: vmgenid (16 bytes)
//!   [33..41]: rng_seed (u64 LE)
//!   [41..49]: advance_mtime (u64 LE, 0 = no advance)
//!   [49..53]: snap_len (u32 LE; 0 = cold boot from program bytes)
//!   [53..57]: prog_len (u32 LE)
//!   [57..61]: uart_in_len (u32 LE)
//!   followed by: snap_bytes, prog_bytes (loaded at RAM_BASE), uart_in_bytes
//! - Output (binary framing on stdout):
//!   [0]: stop_tag (0=Cycles, 1=WfiWait, 2=Virtio9p, 3=Halted, 4=FatalTrap)
//!   [1..9]: arg0 (exit_code / wake_at_mtime / req_addr / cause)
//!   [9..17]: arg1 (has_wake / req_len / tval)
//!   [17..25]: mcycle (u64 LE)
//!   [25..33]: mtime (u64 LE)
//!   [33..41]: ram_digest (u64 LE)
//!   [41..45]: uart_out_len (u32 LE)
//!   [45..49]: snap_out_len (u32 LE)
//!   followed by: uart_out_bytes, snap_out_bytes

use std::io::{self, Read, Write};
use chronolog_riscv_core::{
    restore_device_snapshot, serialize_device_snapshot, GuestProfile, RiscvMachine, StopReason,
    RAM_BASE,
};

fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(b[off..off + 4].try_into().unwrap())
}

fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(b[off..off + 8].try_into().unwrap())
}

fn main() {
    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input).expect("stdin read failed");
    if input.len() < 61 {
        std::process::exit(2);
    }
    let profile = match input[0] {
        2 => GuestProfile::Rv32imaSoft,
        _ => GuestProfile::Rv64gcLp64d,
    };
    let max_cycles = read_u64(&input, 1);
    let ram_size = read_u64(&input, 9);
    let mut vmgenid = [0u8; 16];
    vmgenid.copy_from_slice(&input[17..33]);
    let rng_seed = read_u64(&input, 33);
    let advance_mtime = read_u64(&input, 41);
    let snap_len = read_u32(&input, 49) as usize;
    let prog_len = read_u32(&input, 53) as usize;
    let uart_in_len = read_u32(&input, 57) as usize;

    let mut pos = 61;
    let snap_bytes = &input[pos..pos + snap_len];
    pos += snap_len;
    let prog_bytes = &input[pos..pos + prog_len];
    pos += prog_len;
    let uart_in = &input[pos..pos + uart_in_len];

    let mut machine = if snap_len > 0 {
        restore_device_snapshot(snap_bytes).expect("snapshot restore failed")
    } else {
        RiscvMachine::new(profile, ram_size, vmgenid, rng_seed)
    };
    if prog_len > 0 {
        machine.mem.load_bytes(RAM_BASE, prog_bytes).expect("program load failed");
    }
    if advance_mtime > 0 {
        machine.advance_mtime_to(advance_mtime);
    }
    if !uart_in.is_empty() {
        machine.push_uart_input(uart_in);
    }

    let stop = machine.step(max_cycles);
    let (tag, arg0, arg1): (u8, u64, u64) = match stop {
        StopReason::CycleBudgetExhausted => (0, 0, 0),
        StopReason::WfiWait { wake_at_mtime } => (1, wake_at_mtime.unwrap_or(0), if wake_at_mtime.is_some() { 1 } else { 0 }),
        StopReason::Virtio9pRequest { req_addr, req_len, .. } => (2, req_addr, req_len as u64),
        StopReason::Halted { exit_code } => (3, exit_code as i64 as u64, 0),
        StopReason::FatalTrap { cause, tval, .. } => (4, cause, tval),
    };
    let uart_out = machine.drain_uart_output();
    let snap_out = serialize_device_snapshot(&machine);

    let mut out = Vec::with_capacity(49 + uart_out.len() + snap_out.len());
    out.push(tag);
    out.extend_from_slice(&arg0.to_le_bytes());
    out.extend_from_slice(&arg1.to_le_bytes());
    out.extend_from_slice(&machine.mcycle.to_le_bytes());
    out.extend_from_slice(&machine.clint.mtime.to_le_bytes());
    out.extend_from_slice(&machine.mem.ram_digest().to_le_bytes());
    out.extend_from_slice(&(uart_out.len() as u32).to_le_bytes());
    out.extend_from_slice(&(snap_out.len() as u32).to_le_bytes());
    out.extend_from_slice(&uart_out);
    out.extend_from_slice(&snap_out);

    io::stdout().write_all(&out).expect("stdout write failed");
}
