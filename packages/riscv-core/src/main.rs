//! Canonical `wasi-proc-v1` + `chronolog_pages` binary entrypoint AND persistent `--daemon` pipe-Jet.
//!
//! 1. Single-shot canonical WASI protocol (stdin -> stdout, strictly deterministic):
//!    - Input header (61 bytes):
//!      [0]: profile_flags (low 7 bits: 1=rv64gc-lp64d, 2=rv32ima-soft; bit 7 (0x80): attach chronolog_pages slot 0)
//!      [1..9]: max_cycles (u64 LE)
//!      [9..17]: ram_size (u64 LE)
//!      [17..33]: vmgenid (16 bytes)
//!      [33..41]: rng_seed (u64 LE)
//!      [41..49]: advance_mtime (u64 LE, 0 = no advance)
//!      [49..53]: snap_len (u32 LE; 0 = cold boot from program bytes)
//!      [53..57]: prog_len (u32 LE)
//!      [57..61]: uart_in_len (u32 LE)
//!      followed by: snap_bytes, prog_bytes (loaded at RAM_BASE), uart_in_bytes
//!    - Output (binary framing on stdout):
//!      [0]: stop_tag (0=Cycles, 1=WfiWait, 2=Virtio9p, 3=Halted, 4=FatalTrap)
//!      [1..9]: arg0 (exit_code / wake_at_mtime / req_addr / cause)
//!      [9..17]: arg1 (has_wake / req_len / tval)
//!      [17..25]: mcycle (u64 LE)
//!      [25..33]: mtime (u64 LE)
//!      [33..41]: ram_digest (u64 LE)
//!      [41..45]: uart_out_len (u32 LE)
//!      [45..49]: snap_out_len (u32 LE)
//!      followed by: uart_out_bytes, snap_out_bytes
//!      (when bit 7 of profile_flags was set on wasm32, followed by 64-byte ASCII hex `ramRoot`!)
//!
//! 2. Persistent `--daemon` pipe-Jet mode (native host acceleration, zero per-step process spawn):
//!    Reads length-prefixed frames `[u32 LE len][cmd_byte][payload]`, writes `[u32 LE len][resp]`:
//!    - cmd 1 (INIT/RESET): [profile:u8][ram_size:u64][vmgenid:16][rng_seed:u64][snap_len:u32][snap_bytes]
//!    - cmd 2 (LOAD_MEM):   [addr:u64][data...]
//!    - cmd 3 (STEP):       [max_cycles:u64][advance_mtime:u64][uart_in_len:u32][uart_in_bytes]
//!                          -> returns standard 49-byte header + uart_out + snap_out + dirty_page_count + (page_idx:u32 + 65536 bytes)*
//!    - cmd 4 (READ_MEM):   [addr:u64][len:u32] -> returns raw bytes
//!    - cmd 5 (COMPLETE_9P):[resp_bytes...] -> completes pending 9P request

use std::io::{self, Read, Write};
use chronolog_riscv_core::{
    restore_device_snapshot, serialize_device_snapshot, GuestProfile, RiscvMachine, StopReason,
    PAGE_SIZE, RAM_BASE,
};

fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(b[off..off + 4].try_into().unwrap())
}

fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(b[off..off + 8].try_into().unwrap())
}

fn encode_step_result(machine: &mut RiscvMachine, stop: StopReason, include_dirty_pages: bool) -> Vec<u8> {
    let (tag, arg0, arg1): (u8, u64, u64) = match stop {
        StopReason::CycleBudgetExhausted => (0, 0, 0),
        StopReason::WfiWait { wake_at_mtime } => (1, wake_at_mtime.unwrap_or(0), if wake_at_mtime.is_some() { 1 } else { 0 }),
        StopReason::Virtio9pRequest { req_addr, req_len, .. } => (2, req_addr, req_len as u64),
        StopReason::VirtioMmio9p { req_len } => (5, req_len as u64, 0),
        StopReason::VirtioMmioVsock { pending_tx } => (6, pending_tx as u64, 0),
        StopReason::Halted { exit_code } => (3, exit_code as i64 as u64, 0),
        StopReason::FatalTrap { cause, tval, .. } => (4, cause, tval),
    };
    let uart_out = machine.drain_uart_output();
    let snap_out = serialize_device_snapshot(machine);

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

    if include_dirty_pages {
        let dirty = machine.mem.dirty_page_indices();
        out.extend_from_slice(&(dirty.len() as u32).to_le_bytes());
        for p_idx in dirty {
            out.extend_from_slice(&p_idx.to_le_bytes());
            if let Some(page) = machine.mem.page(p_idx) {
                out.extend_from_slice(page);
            } else {
                out.extend_from_slice(&[0u8; PAGE_SIZE]);
            }
        }
        machine.mem.clear_dirty();
    }
    out
}

fn run_daemon() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut machine: Option<RiscvMachine> = None;

    loop {
        let mut len_buf = [0u8; 4];
        if reader.read_exact(&mut len_buf).is_err() {
            break; // EOF -> clean exit
        }
        let frame_len = u32::from_le_bytes(len_buf) as usize;
        let mut frame = vec![0u8; frame_len];
        if reader.read_exact(&mut frame).is_err() {
            break;
        }
        if frame.is_empty() {
            continue;
        }
        let cmd = frame[0];
        let payload = &frame[1..];
        let resp: Vec<u8> = match cmd {
            // INIT / RESET
            1 => {
                let profile = if payload[0] == 2 { GuestProfile::Rv32imaSoft } else { GuestProfile::Rv64gcLp64d };
                let ram_size = read_u64(payload, 1);
                let mut vmgenid = [0u8; 16];
                vmgenid.copy_from_slice(&payload[9..25]);
                let rng_seed = read_u64(payload, 25);
                let snap_len = read_u32(payload, 33) as usize;
                let m = if snap_len > 0 {
                    restore_device_snapshot(&payload[37..37 + snap_len]).expect("daemon restore failed")
                } else {
                    RiscvMachine::new(profile, ram_size, vmgenid, rng_seed)
                };
                machine = Some(m);
                vec![0u8] // OK
            }
            // LOAD_MEM
            2 => {
                let addr = read_u64(payload, 0);
                let m = machine.as_mut().expect("daemon not initialized");
                m.mem.load_bytes(addr, &payload[8..]).expect("daemon load_bytes failed");
                vec![0u8]
            }
            // STEP (with optional dirty-page export flag)
            3 => {
                let max_cycles = read_u64(payload, 0);
                let advance_mtime = read_u64(payload, 8);
                let flags = payload[16];
                let uart_len = read_u32(payload, 17) as usize;
                let uart_in = &payload[21..21 + uart_len];
                let m = machine.as_mut().expect("daemon not initialized");
                if advance_mtime > 0 {
                    m.advance_mtime_to(advance_mtime);
                }
                if !uart_in.is_empty() {
                    m.push_uart_input(uart_in);
                }
                let stop = m.step(max_cycles);
                encode_step_result(m, stop, (flags & 1) != 0)
            }
            // READ_MEM
            4 => {
                let addr = read_u64(payload, 0);
                let len = read_u32(payload, 8) as usize;
                let m = machine.as_mut().expect("daemon not initialized");
                let mut buf = vec![0u8; len];
                m.mem.read_bytes(addr, &mut buf).expect("daemon read_bytes failed");
                buf
            }
            // COMPLETE_9P (legacy mailbox or standard VirtIO-MMIO v2)
            5 => {
                let m = machine.as_mut().expect("daemon not initialized");
                if m.virtio_mmio_9p.inflight.is_some() {
                    m.complete_virtio_mmio_9p(payload).expect("daemon complete_mmio_9p failed");
                } else {
                    m.complete_virtio_9p(payload).expect("daemon complete_9p failed");
                }
                vec![0u8]
            }
            // READ_MMIO_9P_REQ -> returns in-flight 9P2000.L request bytes
            6 => {
                let m = machine.as_ref().expect("daemon not initialized");
                m.virtio_mmio_9p
                    .inflight
                    .as_ref()
                    .map_or_else(Vec::new, |r| r.request_bytes.clone())
            }
            // BOOT_LINUX: [fw_len:u32][img_len:u32][initrd_len:u32][bootargs_len:u32][fw][img][initrd][bootargs]
            7 => {
                let fw_len = read_u32(payload, 0) as usize;
                let img_len = read_u32(payload, 4) as usize;
                let initrd_len = read_u32(payload, 8) as usize;
                let args_len = read_u32(payload, 12) as usize;
                let mut p = 16;
                let fw = &payload[p..p + fw_len]; p += fw_len;
                let img = &payload[p..p + img_len]; p += img_len;
                let initrd = &payload[p..p + initrd_len]; p += initrd_len;
                let bootargs = std::str::from_utf8(&payload[p..p + args_len]).unwrap_or("console=ttyS0 earlycon=sbi rdinit=/init");
                let m = machine.as_mut().expect("daemon not initialized");
                let kernel_addr = RAM_BASE + 0x0020_0000; // OpenSBI fw_jump standard payload address (0x8020_0000)
                let initrd_addr = RAM_BASE + 0x0300_0000; // 48 MiB offset (well above OpenSBI's 0x8220_0000 FDT target!)
                let dtb_addr = RAM_BASE + m.mem.ram_size - 0x0020_0000; // 2 MiB below top of RAM (never overlaps initrd!)
                m.mem.load_bytes(RAM_BASE, fw).expect("load fw_jump failed");
                m.mem.load_bytes(kernel_addr, img).expect("load kernel Image failed");
                let initrd_range = if !initrd.is_empty() {
                    m.mem.load_bytes(initrd_addr, initrd).expect("load initrd failed");
                    Some((initrd_addr, initrd_addr + initrd.len() as u64))
                } else {
                    None
                };
                let dtb = chronolog_riscv_core::build_linux_dtb(&chronolog_riscv_core::FdtConfig {
                    ram_size: m.mem.ram_size,
                    bootargs,
                    initrd_range,
                });
                m.mem.load_bytes(dtb_addr, &dtb).expect("load dtb failed");
                m.pc = RAM_BASE;
                m.x[10] = 0;        // a0 = hartid 0
                m.x[11] = dtb_addr; // a1 = DTB physical address
                vec![0u8]
            }
            // READ_GPU_SCANOUT -> [width:u32][height:u32][frame_seq:u64][bgra_pixels...]
            8 => {
                let m = machine.as_ref().expect("daemon not initialized");
                let mut out = Vec::with_capacity(16 + m.virtio_mmio_gpu.framebuffer.len());
                out.extend_from_slice(&m.virtio_mmio_gpu.width.to_le_bytes());
                out.extend_from_slice(&m.virtio_mmio_gpu.height.to_le_bytes());
                out.extend_from_slice(&m.virtio_mmio_gpu.frame_seq.to_le_bytes());
                out.extend_from_slice(&m.virtio_mmio_gpu.framebuffer);
                out
            }
            // CONSOLE_WRITE: [bytes...]
            9 => {
                let m = machine.as_mut().expect("daemon not initialized");
                m.push_console_input(payload);
                vec![0u8]
            }
            // CONSOLE_RESIZE: [cols:u16][rows:u16]
            10 => {
                let m = machine.as_mut().expect("daemon not initialized");
                if payload.len() >= 4 {
                    let cols = u16::from_le_bytes([payload[0], payload[1]]);
                    let rows = u16::from_le_bytes([payload[2], payload[3]]);
                    m.resize_console(cols, rows);
                }
                vec![0u8]
            }
            // CONSOLE_DRAIN -> [bytes...]
            11 => {
                let m = machine.as_mut().expect("daemon not initialized");
                m.drain_console_output()
            }
            // VSOCK_PUSH_RX: [raw_virtio_vsock_pkt...]
            12 => {
                let m = machine.as_mut().expect("daemon not initialized");
                m.push_vsock_rx(payload.to_vec());
                vec![0u8]
            }
            // VSOCK_DRAIN_TX -> [count:u32]([len:u32][pkt...])*
            13 => {
                let m = machine.as_mut().expect("daemon not initialized");
                let pkts = m.drain_vsock_tx();
                let mut out = Vec::new();
                out.extend_from_slice(&(pkts.len() as u32).to_le_bytes());
                for pkt in pkts {
                    out.extend_from_slice(&(pkt.len() as u32).to_le_bytes());
                    out.extend_from_slice(&pkt);
                }
                out
            }
            // ACTIVATE_FORK: [vmgenid:16][rng_seed:u64]
            14 => {
                let m = machine.as_mut().expect("daemon not initialized");
                if payload.len() >= 24 {
                    let mut vmgenid = [0u8; 16];
                    vmgenid.copy_from_slice(&payload[0..16]);
                    let rng_seed = read_u64(payload, 16);
                    m.activate_fork(vmgenid, rng_seed);
                }
                vec![0u8]
            }
            _ => vec![0xffu8],
        };
        let out_len = (resp.len() as u32).to_le_bytes();
        writer.write_all(&out_len).expect("daemon write len failed");
        writer.write_all(&resp).expect("daemon write resp failed");
        writer.flush().expect("daemon flush failed");
    }
}

fn main() {
    if std::env::args().any(|a| a == "--daemon") {
        run_daemon();
        return;
    }

    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input).expect("stdin read failed");
    if input.len() < 61 {
        std::process::exit(2);
    }
    let profile_flags = input[0];
    let use_pages = (profile_flags & 0x80) != 0;
    let profile = match profile_flags & 0x7f {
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
    if use_pages {
        machine.mem.attach_chronolog_pages(0).expect("chronolog_pages attach failed");
    }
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
    let mut out = encode_step_result(&mut machine, stop, false);
    if use_pages {
        if let Some(root_hex) = machine.mem.commit_chronolog_pages().expect("chronolog_pages commit failed") {
            out.extend_from_slice(&root_hex);
        }
    }

    io::stdout().write_all(&out).expect("stdout write failed");
}
