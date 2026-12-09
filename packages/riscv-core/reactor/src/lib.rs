//! The canonical machine for `riscv-linux-v1`: the RISC-V core as a WebAssembly reactor.
//!
//! A host instantiates this module once per command and steps it synchronously; it is the same core
//! the native jet runs, with RAM in `chronolog_pages` slot 0 (64 KiB Merkle pages over the host's
//! content store, faulted in as the guest touches them). The module has no WASI, clock or RNG: its
//! only imports are `chronolog_pages`. Everything it does is a function of the calls it receives.
//!
//! ABI: inputs are written into memory the host gets from `cm_alloc`; variable-length outputs are
//! left in one output buffer (`cm_out_ptr`, length returned by the call that filled it).
//!
//!   cm_init(snap_ptr, snap_len, profile, ram_size) -> 0 | <0   restore a device snapshot (or a fresh
//!                                                              machine when snap_len = 0), RAM from slot 0
//!   cm_boot(bundle_ptr, bundle_len) -> 0 | <0                  boot Linux (`[fw][img][initrd][args]` bundle)
//!   cm_step(max_cycles, advance_mtime) -> stop tag             0 cycles, 1 wfi, 3 halted, 4 fatal,
//!                                                              5 9p request, 6 vsock tx pending
//!   cm_stop_arg0 / cm_stop_arg1 / cm_cycles / cm_mtime -> u64
//!   cm_9p_request() -> len                                     the in-flight 9P request
//!   cm_9p_complete(ptr, len) -> 0 | <0
//!   cm_vsock_push(ptr, len)                                    one packet to the guest
//!   cm_vsock_drain() -> len                                    `[u32 len][packet]*` from the guest
//!   cm_uart_drain() / cm_console_drain() -> len
//!   cm_console_push(ptr, len)
//!   cm_snapshot() -> len                                       the device snapshot (RAM excluded)
//!   cm_commit() -> len                                         flush dirty pages; 64-byte root hex

use chronolog_riscv_core::machine::AnyMachine;
use chronolog_riscv_core::StopReason;

struct Reactor {
    machine: Option<AnyMachine>,
    out: Vec<u8>,
    arg0: u64,
    arg1: u64,
}

static mut REACTOR: Reactor = Reactor { machine: None, out: Vec::new(), arg0: 0, arg1: 0 };

#[allow(static_mut_refs)]
fn r() -> &'static mut Reactor {
    // single-threaded wasm: the host calls one export at a time
    unsafe { &mut REACTOR }
}

fn m() -> &'static mut AnyMachine {
    r().machine.as_mut().expect("cm_init first")
}

unsafe fn input<'a>(ptr: *const u8, len: u32) -> &'a [u8] {
    if len == 0 { &[] } else { std::slice::from_raw_parts(ptr, len as usize) }
}

fn put_out(bytes: Vec<u8>) -> u32 {
    let len = bytes.len() as u32;
    r().out = bytes;
    len
}

#[no_mangle]
pub extern "C" fn cm_alloc(len: u32) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len as usize);
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn cm_free(ptr: *mut u8, len: u32) {
    drop(Vec::from_raw_parts(ptr, 0, len as usize));
}

#[no_mangle]
pub extern "C" fn cm_out_ptr() -> *const u8 {
    r().out.as_ptr()
}

#[no_mangle]
pub unsafe extern "C" fn cm_init(snap_ptr: *const u8, snap_len: u32, profile: u32, ram_size: u64) -> i32 {
    let snap = input(snap_ptr, snap_len);
    let mut machine = if snap.is_empty() {
        AnyMachine::new(profile as u8, ram_size, [0; 16], 1)
    } else {
        match AnyMachine::restore(snap) {
            Ok(m) => m,
            Err(_) => return -1,
        }
    };
    if machine.mem_mut().attach_chronolog_pages(0).is_err() {
        return -2;
    }
    r().machine = Some(machine);
    0
}

#[no_mangle]
pub unsafe extern "C" fn cm_boot(ptr: *const u8, len: u32) -> i32 {
    let b = input(ptr, len);
    if b.len() < 16 {
        return -1;
    }
    let rd = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap()) as usize;
    let lens = [rd(0), rd(4), rd(8), rd(12)];
    let mut parts: [&[u8]; 4] = [&[]; 4];
    let mut p = 16;
    for i in 0..4 {
        match b.get(p..p + lens[i]) {
            Some(s) => parts[i] = s,
            None => return -2,
        }
        p += lens[i];
    }
    let Ok(args) = std::str::from_utf8(parts[3]) else { return -3 };
    match m().boot_linux(parts[0], parts[1], parts[2], args) {
        Ok(()) => 0,
        Err(_) => -4,
    }
}

#[no_mangle]
pub extern "C" fn cm_step(max_cycles: u64, advance_mtime: u64) -> u32 {
    let mach = m();
    if advance_mtime > 0 {
        mach.advance_mtime_to(advance_mtime);
    }
    let (tag, a0, a1) = match mach.step(max_cycles) {
        StopReason::CycleBudgetExhausted => (0, 0, 0),
        StopReason::WfiWait { wake_at_mtime } => (1, wake_at_mtime.unwrap_or(0), wake_at_mtime.is_some() as u64),
        StopReason::Virtio9pRequest { req_addr, req_len, .. } => (2, req_addr, req_len as u64),
        StopReason::Halted { exit_code } => (3, exit_code as i64 as u64, 0),
        StopReason::FatalTrap { cause, tval, .. } => (4, cause, tval),
        StopReason::VirtioMmio9p { req_len } => (5, req_len as u64, 0),
        StopReason::VirtioMmioVsock { pending_tx } => (6, pending_tx as u64, 0),
    };
    r().arg0 = a0;
    r().arg1 = a1;
    tag
}

#[no_mangle]
pub extern "C" fn cm_stop_arg0() -> u64 { r().arg0 }
#[no_mangle]
pub extern "C" fn cm_stop_arg1() -> u64 { r().arg1 }
#[no_mangle]
pub extern "C" fn cm_cycles() -> u64 { m().cycles() }
#[no_mangle]
pub extern "C" fn cm_mtime() -> u64 { m().mtime() }

#[no_mangle]
pub extern "C" fn cm_9p_request() -> u32 {
    let req = m().virtio_mmio_9p().inflight.as_ref().map(|x| x.request_bytes.clone()).unwrap_or_default();
    put_out(req)
}

#[no_mangle]
pub unsafe extern "C" fn cm_9p_complete(ptr: *const u8, len: u32) -> i32 {
    match m().complete_9p(input(ptr, len)) {
        Ok(()) => 0,
        Err(()) => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn cm_vsock_push(ptr: *const u8, len: u32) {
    m().push_vsock_rx(input(ptr, len).to_vec());
}

#[no_mangle]
pub extern "C" fn cm_vsock_drain() -> u32 {
    let mut out = Vec::new();
    for p in m().drain_vsock_tx() {
        out.extend_from_slice(&(p.len() as u32).to_le_bytes());
        out.extend_from_slice(&p);
    }
    put_out(out)
}

#[no_mangle]
pub extern "C" fn cm_uart_drain() -> u32 {
    let o = m().drain_uart_output();
    put_out(o)
}

#[no_mangle]
pub extern "C" fn cm_console_drain() -> u32 {
    let o = m().drain_console_output();
    put_out(o)
}

#[no_mangle]
pub unsafe extern "C" fn cm_console_push(ptr: *const u8, len: u32) {
    m().push_console_input(input(ptr, len));
}

#[no_mangle]
pub extern "C" fn cm_snapshot() -> u32 {
    let s = m().serialize();
    put_out(s)
}

#[no_mangle]
pub extern "C" fn cm_commit() -> u32 {
    match m().mem_mut().commit_chronolog_pages() {
        Ok(Some(root)) => put_out(root.to_vec()),
        _ => put_out(Vec::new()),
    }
}
