//! Canonical `wasi-proc-v1` + `chronolog_pages` binary entrypoint AND persistent `--daemon` pipe-Jet.
//!
//! 1. Single-shot canonical WASI protocol (stdin -> stdout, strictly deterministic):
//!    - Input header (61 bytes):
//!      [0]: profile_flags (low 5 bits: 1=rv64gc-lp64d, 2=rv32ima-soft, 3=aarch64; bit 7 (0x80): attach chronolog_pages slot 0;
//!           bit 6 (0x40): `program` is a BOOT_LINUX bundle, see daemon cmd 7;
//!           bit 5 (0x20): detached, no host bridge: 9P requests get `Rlerror(ENOSYS)` and vsock TX is
//!           dropped inside the step, so a peer with no VFS (a browser) still runs to its cycle budget)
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
//!    - cmd 7 (BOOT_LINUX): [fw_len][img_len][initrd_len][args_len][fw][img][initrd][args]
//!                          (RISC-V: OpenSBI fw_jump + Image; AArch64: fw_len = 0, arm64 `Image`)
//!    - cmd 15 (MARK_CLEAN): clear dirty-page tracking (RAM == host's committed ramRoot)
//!
//! 3. Headless `--boot` CLI (DX / benchmarking, native only):
//!    `chronolog-riscv-wasi --boot --arch arm64|riscv64 --kernel Image [--initrd cpio] [--fw fw_jump.bin]
//!       [--append "console=ttyS0 ..."] [--ram-mib 256] [--max-insns N] [--until MARKER] [--input "cmd\n"]`
//!    Streams the UART to stdout, answers 9P with `Rlerror(ENOSYS)`, and prints MIPS stats to stderr.

use std::io::{self, Read, Write};
use chronolog_riscv_core::machine::AnyMachine;
use chronolog_riscv_core::{StopReason, PAGE_SIZE, RAM_BASE};

fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes(b[off..off + 4].try_into().unwrap())
}

fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes(b[off..off + 8].try_into().unwrap())
}

fn encode_step_result(
    machine: &mut AnyMachine,
    stop: StopReason,
    include_dirty_pages: bool,
    fast_step: bool,
) -> Vec<u8> {
    let (tag, arg0, arg1): (u8, u64, u64) = match stop {
        StopReason::CycleBudgetExhausted => (0, 0, 0),
        StopReason::WfiWait { wake_at_mtime } => (1, wake_at_mtime.unwrap_or(0), if wake_at_mtime.is_some() { 1 } else { 0 }),
        StopReason::Virtio9pRequest { req_addr, req_len, .. } => (2, req_addr, req_len as u64),
        StopReason::VirtioMmio9p { req_len } => (5, req_len as u64, 0),
        StopReason::VirtioMmioVsock { pending_tx } => (6, pending_tx as u64, 0),
        StopReason::Halted { exit_code } => (3, exit_code as i64 as u64, 0),
        StopReason::FatalTrap { cause, tval, .. } => (4, cause, tval),
        StopReason::PageMissing { page } => (7, page as u64, 0),
    };
    let uart_out = machine.drain_uart_output();
    let skip_snap = fast_step && !include_dirty_pages;
    let snap_out = if skip_snap { Vec::new() } else { machine.serialize() };
    let ram_digest = if skip_snap { 0u64 } else { machine.mem_mut().ram_digest() };

    let mut out = Vec::with_capacity(49 + uart_out.len() + snap_out.len());
    out.push(tag);
    out.extend_from_slice(&arg0.to_le_bytes());
    out.extend_from_slice(&arg1.to_le_bytes());
    out.extend_from_slice(&machine.cycles().to_le_bytes());
    out.extend_from_slice(&machine.mtime().to_le_bytes());
    out.extend_from_slice(&ram_digest.to_le_bytes());
    out.extend_from_slice(&(uart_out.len() as u32).to_le_bytes());
    out.extend_from_slice(&(snap_out.len() as u32).to_le_bytes());
    out.extend_from_slice(&uart_out);
    out.extend_from_slice(&snap_out);

    if include_dirty_pages {
        let dirty = machine.mem().dirty_page_indices();
        out.extend_from_slice(&(dirty.len() as u32).to_le_bytes());
        for p_idx in dirty {
            out.extend_from_slice(&p_idx.to_le_bytes());
            if let Some(page) = machine.mem().page(p_idx) {
                out.extend_from_slice(page);
            } else {
                out.extend_from_slice(&[0u8; PAGE_SIZE]);
            }
        }
        machine.mem_mut().clear_dirty();
    }
    out
}

fn run_daemon() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();
    let mut machine: Option<AnyMachine> = None;
    let trace = std::env::var("CHRONOLOG_ARM64_TRACE").is_ok();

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
                let profile = payload[0];
                let ram_size = read_u64(payload, 1);
                let mut vmgenid = [0u8; 16];
                vmgenid.copy_from_slice(&payload[9..25]);
                let rng_seed = read_u64(payload, 25);
                let snap_len = read_u32(payload, 33) as usize;
                let mut m = if snap_len > 0 {
                    AnyMachine::restore(&payload[37..37 + snap_len]).expect("daemon restore failed")
                } else {
                    AnyMachine::new(profile, ram_size, vmgenid, rng_seed)
                };
                m.set_trace(trace);
                machine = Some(m);
                vec![0u8] // OK
            }
            // LOAD_MEM
            2 => {
                let addr = read_u64(payload, 0);
                let m = machine.as_mut().expect("daemon not initialized");
                m.mem_mut().load_bytes(addr, &payload[8..]).expect("daemon load_bytes failed");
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
                encode_step_result(m, stop, (flags & 1) != 0, (flags & 2) != 0)
            }
            // READ_MEM
            4 => {
                let addr = read_u64(payload, 0);
                let len = read_u32(payload, 8) as usize;
                let m = machine.as_mut().expect("daemon not initialized");
                let mut buf = vec![0u8; len];
                m.mem_mut().read_bytes(addr, &mut buf).expect("daemon read_bytes failed");
                buf
            }
            // COMPLETE_9P (legacy mailbox or standard VirtIO-MMIO v2)
            5 => {
                let m = machine.as_mut().expect("daemon not initialized");
                m.complete_9p(payload).expect("daemon complete_9p failed");
                vec![0u8]
            }
            // READ_MMIO_9P_REQ -> returns in-flight 9P2000.L request bytes
            6 => {
                let m = machine.as_ref().expect("daemon not initialized");
                m.virtio_mmio_9p()
                    .inflight
                    .as_ref()
                    .map_or_else(Vec::new, |r| r.request_bytes.clone())
            }
            // BOOT_LINUX: [fw_len:u32][img_len:u32][initrd_len:u32][bootargs_len:u32][fw][img][initrd][bootargs]
            7 => {
                let m = machine.as_mut().expect("daemon not initialized");
                boot_bundle(m, payload).expect("daemon boot_linux failed");
                vec![0u8]
            }
            // READ_GPU_SCANOUT -> [width:u32][height:u32][frame_seq:u64][bgra_pixels...]
            8 => {
                let m = machine.as_ref().expect("daemon not initialized");
                let g = m.gpu();
                let mut out = Vec::with_capacity(16 + g.framebuffer.len());
                out.extend_from_slice(&g.width.to_le_bytes());
                out.extend_from_slice(&g.height.to_le_bytes());
                out.extend_from_slice(&g.frame_seq.to_le_bytes());
                out.extend_from_slice(&g.framebuffer);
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
            // MARK_CLEAN: RAM now equals the host's committed `ramRoot` (e.g. right after a CAS restore),
            // so the next dirty-page export is O(pages touched since), not O(all restored RAM).
            15 => {
                machine.as_mut().expect("daemon not initialized").mem_mut().clear_dirty();
                vec![0u8]
            }
            // LOAD_GOLDEN_FILE: [flags:u8][path_utf8...] -> [0u8][bridge_json...] or [1u8][err...]
            // Loads CGOLD01 directly from disk in Rust (zero 131 MiB Node stdin pipe copy!).
            #[cfg(not(target_arch = "wasm32"))] // host-file golden cache: native daemon only (keeps canonical WASM imports pure)
            16 => {
                let clear_dirty = payload.first().copied().unwrap_or(0) & 1 != 0;
                let path = std::str::from_utf8(payload.get(1..).unwrap_or(&[])).unwrap_or("");
                let res: Result<Vec<u8>, String> = (|| {
                    let file = std::fs::File::open(path).map_err(|e| format!("OPEN:{e}"))?;
                    let mut br = std::io::BufReader::with_capacity(1024 * 1024, file);
                    let mut hdr = [0u8; 12];
                    br.read_exact(&mut hdr).map_err(|e| format!("HDR:{e}"))?;
                    if &hdr[..8] != b"CGOLD01\0" {
                        return Err("BAD_MAGIC".to_string());
                    }
                    let snap_len = u32::from_le_bytes(hdr[8..12].try_into().unwrap()) as usize;
                    let mut snap_bytes = vec![0u8; snap_len];
                    br.read_exact(&mut snap_bytes).map_err(|e| format!("SNAP:{e}"))?;
                    let mut blen_buf = [0u8; 4];
                    br.read_exact(&mut blen_buf).map_err(|e| format!("BLEN:{e}"))?;
                    let bridge_len = u32::from_le_bytes(blen_buf) as usize;
                    let mut bridge_json = vec![0u8; bridge_len];
                    br.read_exact(&mut bridge_json).map_err(|e| format!("BRIDGE:{e}"))?;
                    let mut rc_buf = [0u8; 4];
                    br.read_exact(&mut rc_buf).map_err(|e| format!("RCNT:{e}"))?;
                    let run_count = u32::from_le_bytes(rc_buf);

                    let mut m = AnyMachine::restore(&snap_bytes).map_err(|e| format!("RESTORE:{e}"))?;
                    m.set_trace(trace);
                    let mut page_buf = [0u8; PAGE_SIZE];
                    for _ in 0..run_count {
                        let mut rh = [0u8; 8];
                        br.read_exact(&mut rh).map_err(|e| format!("RHDR:{e}"))?;
                        let start_page = u32::from_le_bytes(rh[0..4].try_into().unwrap());
                        let page_count = u32::from_le_bytes(rh[4..8].try_into().unwrap());
                        for k in 0..page_count {
                            br.read_exact(&mut page_buf).map_err(|e| format!("PAGE:{e}"))?;
                            m.mem_mut().set_page(start_page + k, &page_buf);
                        }
                    }
                    if clear_dirty {
                        m.mem_mut().clear_dirty();
                    }
                    machine = Some(m);
                    let mut out = Vec::with_capacity(1 + bridge_json.len());
                    out.push(0u8);
                    out.extend_from_slice(&bridge_json);
                    Ok(out)
                })();
                match res {
                    Ok(ok) => ok,
                    Err(e) => {
                        let mut out = Vec::with_capacity(1 + e.len());
                        out.push(1u8);
                        out.extend_from_slice(e.as_bytes());
                        out
                    }
                }
            }
            // SAVE_GOLDEN_FILE: [bridge_len:u32][bridge_json][path_utf8...] -> [0u8][page_count:u32] or [1u8][err...]
            #[cfg(not(target_arch = "wasm32"))] // host-file golden cache: native daemon only (keeps canonical WASM imports pure)
            17 => {
                let res: Result<Vec<u8>, String> = (|| {
                    if payload.len() < 4 {
                        return Err("BAD_PAYLOAD".to_string());
                    }
                    let bridge_len = read_u32(payload, 0) as usize;
                    let bridge_json = payload.get(4..4 + bridge_len).ok_or("BAD_BRIDGE")?;
                    let path = std::str::from_utf8(payload.get(4 + bridge_len..).unwrap_or(&[]))
                        .map_err(|_| "BAD_PATH")?;
                    if let Some(parent) = std::path::Path::new(path).parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    let m = machine.as_ref().ok_or("NO_MACHINE")?;
                    let snap_bytes = m.serialize();
                    let pages = m.mem().non_zero_page_indices();
                    // Coalesce contiguous pages into <=64-page runs
                    let mut runs: Vec<(u32, u32)> = Vec::new();
                    let mut i = 0usize;
                    while i < pages.len() {
                        let start = pages[i];
                        let mut count = 1u32;
                        while i + (count as usize) < pages.len()
                            && count < 64
                            && pages[i + (count as usize)] == start + count
                        {
                            count += 1;
                        }
                        runs.push((start, count));
                        i += count as usize;
                    }
                    let tmp_path = format!("{path}.tmp.{}", std::process::id());
                    let file = std::fs::File::create(&tmp_path).map_err(|e| format!("CREATE:{e}"))?;
                    let mut bw = std::io::BufWriter::with_capacity(1024 * 1024, file);
                    bw.write_all(b"CGOLD01\0").map_err(|e| format!("W:{e}"))?;
                    bw.write_all(&(snap_bytes.len() as u32).to_le_bytes()).map_err(|e| format!("W:{e}"))?;
                    bw.write_all(&snap_bytes).map_err(|e| format!("W:{e}"))?;
                    bw.write_all(&(bridge_json.len() as u32).to_le_bytes()).map_err(|e| format!("W:{e}"))?;
                    bw.write_all(bridge_json).map_err(|e| format!("W:{e}"))?;
                    bw.write_all(&(runs.len() as u32).to_le_bytes()).map_err(|e| format!("W:{e}"))?;
                    for &(start, count) in &runs {
                        bw.write_all(&start.to_le_bytes()).map_err(|e| format!("W:{e}"))?;
                        bw.write_all(&count.to_le_bytes()).map_err(|e| format!("W:{e}"))?;
                        for k in 0..count {
                            let p = m.mem().page(start + k).ok_or("MISSING_PAGE")?;
                            bw.write_all(p).map_err(|e| format!("W:{e}"))?;
                        }
                    }
                    bw.flush().map_err(|e| format!("FLUSH:{e}"))?;
                    drop(bw);
                    std::fs::rename(&tmp_path, path).map_err(|e| format!("RENAME:{e}"))?;
                    let mut out = Vec::with_capacity(5);
                    out.push(0u8);
                    out.extend_from_slice(&(pages.len() as u32).to_le_bytes());
                    Ok(out)
                })();
                match res {
                    Ok(ok) => ok,
                    Err(e) => {
                        let mut out = Vec::with_capacity(1 + e.len());
                        out.push(1u8);
                        out.extend_from_slice(e.as_bytes());
                        out
                    }
                }
            }
            // RESTORE_DEVICE_KEEP_RAM: [snap_bytes...] -> restores CPU/device snapshot onto existing PagedMemory (O(1) swap!)
            18 => {
                let mut restored = AnyMachine::restore(payload).expect("daemon restore_keep_ram failed");
                restored.set_trace(trace);
                if let Some(existing) = machine.as_mut() {
                    std::mem::swap(existing.mem_mut(), restored.mem_mut());
                }
                machine = Some(restored);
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
    #[cfg(not(target_arch = "wasm32"))]
    if std::env::args().any(|a| a == "--boot") {
        run_boot_cli();
        return;
    }

    let mut input = Vec::new();
    io::stdin().read_to_end(&mut input).expect("stdin read failed");
    if input.len() < 61 {
        std::process::exit(2);
    }
    let profile_flags = input[0];
    let use_pages = (profile_flags & 0x80) != 0;
    let detached = (profile_flags & 0x20) != 0;
    let profile = profile_flags & 0x1f;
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
        AnyMachine::restore(snap_bytes).expect("snapshot restore failed")
    } else {
        AnyMachine::new(profile, ram_size, vmgenid, rng_seed)
    };
    if use_pages {
        machine.mem_mut().attach_chronolog_pages(0).expect("chronolog_pages attach failed");
    }
    if prog_len > 0 && (profile_flags & 0x40) != 0 {
        // Program is a BOOT_LINUX bundle (same layout as daemon cmd 7): canonical WASM can boot Linux too.
        boot_bundle(&mut machine, prog_bytes).expect("boot bundle failed");
    } else if prog_len > 0 {
        machine.mem_mut().load_bytes(RAM_BASE, prog_bytes).expect("program load failed");
    }
    if advance_mtime > 0 {
        machine.advance_mtime_to(advance_mtime);
    }
    if !uart_in.is_empty() {
        machine.push_uart_input(uart_in);
    }

    let start = machine.cycles();
    let mut stop = machine.step(max_cycles);
    if detached {
        loop {
            match stop {
                StopReason::VirtioMmio9p { .. } => {
                    let req = machine.virtio_mmio_9p().inflight.as_ref().map(|r| r.request_bytes.clone()).unwrap_or_default();
                    let _ = machine.complete_9p(&rlerror_for(&req));
                }
                StopReason::VirtioMmioVsock { .. } => {
                    let _ = machine.drain_vsock_tx();
                }
                _ => break,
            }
            let used = machine.cycles() - start;
            if used >= max_cycles {
                stop = StopReason::CycleBudgetExhausted;
                break;
            }
            stop = machine.step(max_cycles - used);
        }
    }
    let mut out = encode_step_result(&mut machine, stop, false, false);
    if use_pages {
        if let Some(root_hex) = machine.mem_mut().commit_chronolog_pages().expect("chronolog_pages commit failed") {
            out.extend_from_slice(&root_hex);
        }
    }

    io::stdout().write_all(&out).expect("stdout write failed");
}

/// `[fw_len][img_len][initrd_len][args_len][fw][img][initrd][args]` -> `AnyMachine::boot_linux`.
fn boot_bundle(m: &mut AnyMachine, payload: &[u8]) -> Result<(), &'static str> {
    if payload.len() < 16 {
        return Err("short boot bundle");
    }
    let lens = [0, 4, 8, 12].map(|o| read_u32(payload, o) as usize);
    let mut parts = [&payload[..0]; 4];
    let mut p = 16;
    for (i, &l) in lens.iter().enumerate() {
        parts[i] = payload.get(p..p + l).ok_or("truncated boot bundle")?;
        p += l;
    }
    let bootargs = std::str::from_utf8(parts[3]).map_err(|_| "bootargs not utf-8")?;
    m.boot_linux(parts[0], parts[1], parts[2], bootargs)
}

/// Minimal 9P2000.L `Rlerror(ENOSYS)` reply for the request tag (headless boot has no VFS bridge).
fn rlerror_for(req: &[u8]) -> Vec<u8> {
    let tag = if req.len() >= 7 { [req[5], req[6]] } else { [0xff, 0xff] };
    let mut out = Vec::with_capacity(11);
    out.extend_from_slice(&11u32.to_le_bytes());
    out.push(7); // Rlerror
    out.extend_from_slice(&tag);
    out.extend_from_slice(&38u32.to_le_bytes()); // ENOSYS
    out
}

#[cfg(not(target_arch = "wasm32"))]
fn run_boot_cli() {
    use std::time::Instant;
    let args: Vec<String> = std::env::args().collect();
    let get = |k: &str| -> Option<String> { args.iter().position(|a| a == k).and_then(|i| args.get(i + 1).cloned()) };
    let arch = get("--arch").unwrap_or_else(|| "arm64".into());
    let profile = match arch.as_str() {
        "arm64" | "aarch64" => chronolog_riscv_core::machine::PROFILE_AARCH64,
        "rv32" | "rv32ima" => chronolog_riscv_core::machine::PROFILE_RV32IMA,
        _ => chronolog_riscv_core::machine::PROFILE_RV64GC,
    };
    let read = |p: Option<String>| -> Vec<u8> { p.map(|p| std::fs::read(&p).unwrap_or_else(|e| panic!("read {p}: {e}"))).unwrap_or_default() };
    let kernel = read(get("--kernel"));
    let initrd = read(get("--initrd"));
    let fw = read(get("--fw"));
    let default_args = if profile == chronolog_riscv_core::machine::PROFILE_AARCH64 {
        "console=ttyS0 earlycon=uart8250,mmio,0x10000000 rdinit=/init swiotlb=noforce"
    } else {
        "console=ttyS0 earlycon=sbi rdinit=/init"
    };
    let append = get("--append").unwrap_or_else(|| default_args.into());
    let ram_mib: u64 = get("--ram-mib").and_then(|v| v.parse().ok()).unwrap_or(256);
    let max_insns: u64 = get("--max-insns").and_then(|v| v.parse().ok()).unwrap_or(20_000_000_000);
    let until = get("--until");
    let exit_on = get("--exit-on");
    let mut input = get("--input").map(|s| s.replace("\\n", "\n").into_bytes()).unwrap_or_default();
    let quiet = args.iter().any(|a| a == "--quiet");
    let mut m = AnyMachine::new(profile, ram_mib << 20, [0; 16], 1);
    m.set_trace(std::env::var("CHRONOLOG_ARM64_TRACE").is_ok());
    m.boot_linux(&fw, &kernel, &initrd, &append).expect("boot_linux failed");
    let t0 = Instant::now();
    let mut seen = Vec::<u8>::new();
    let mut stdout = io::stdout();
    let mut ninep = 0u64;
    let mut wfis = 0u64;
    let mut idle_skipped = 0u64;
    let mut marker_hit_at: Option<f64> = None;
    loop {
        let stop = m.step(5_000_000);
        let out = m.drain_uart_output();
        let con = m.drain_console_output();
        if !quiet {
            let _ = stdout.write_all(&out);
            let _ = stdout.write_all(&con);
            let _ = stdout.flush();
        }
        seen.extend_from_slice(&out);
        seen.extend_from_slice(&con);
        if let Some(ref mk) = until {
            if marker_hit_at.is_none() && seen.windows(mk.len()).any(|w| w == mk.as_bytes()) {
                marker_hit_at = Some(t0.elapsed().as_secs_f64());
                if input.is_empty() {
                    break;
                }
                let inp = std::mem::take(&mut input);
                m.push_uart_input(&inp);
                seen.clear();
            }
        }
        if let (Some(ref mk), Some(_)) = (&exit_on, marker_hit_at) {
            // Marker must be a whole output line (so the tty echo of `echo MARKER` does not count).
            let mk = mk.trim_end();
            let n = mk.len();
            let is_eol = |b: u8| b == b'\r' || b == b'\n';
            if seen.windows(n + 2).any(|w| is_eol(w[0]) && &w[1..=n] == mk.as_bytes() && is_eol(w[n + 1])) {
                eprintln!("[boot] exit marker seen at {:.3}s", t0.elapsed().as_secs_f64());
                            break;
            }
        }
        if seen.len() > 1 << 20 {
            seen.drain(..seen.len() - 4096);
        }
        match stop {
            StopReason::Halted { exit_code } => {
                eprintln!("[boot] halted exit_code={exit_code}");
                break;
            }
            StopReason::FatalTrap { cause, tval, pc } => {
                eprintln!("[boot] fatal trap cause={cause:#x} tval={tval:#x} pc={pc:#x}");
                break;
            }
            StopReason::VirtioMmio9p { .. } => {
                let req = m.virtio_mmio_9p().inflight.as_ref().map(|r| r.request_bytes.clone()).unwrap_or_default();
                let _ = m.complete_9p(&rlerror_for(&req));
                ninep += 1;
            }
            StopReason::VirtioMmioVsock { .. } => {
                let _ = m.drain_vsock_tx();
            }
            StopReason::WfiWait { wake_at_mtime } => {
                wfis += 1;
                let now = m.mtime();
                let target = wake_at_mtime.filter(|&w| w > now).unwrap_or(now + 50_000);
                idle_skipped += target - now;
                m.advance_mtime_to(target);
            }
            _ => {}
        }
        if m.cycles() >= max_insns {
            eprintln!("[boot] instruction budget exhausted");
            break;
        }
    }
    let secs = t0.elapsed().as_secs_f64();
    let insns = m.cycles();
    eprintln!(
        "[boot] arch={arch} insns={insns} wall={secs:.3}s mips={:.1} 9p_replies={ninep} wfi_parks={wfis} idle_ticks_skipped={idle_skipped}{}",
        insns as f64 / secs / 1e6,
        marker_hit_at.map(|t| format!(" marker_at={t:.3}s")).unwrap_or_default()
    );
}
