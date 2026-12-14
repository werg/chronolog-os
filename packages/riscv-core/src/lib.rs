pub mod arm64;
pub mod bb_cache;
pub mod cpu;
#[cfg(all(feature = "jit", not(target_arch = "wasm32")))]
pub mod jit;
#[cfg(any(test, all(feature = "jit", not(target_arch = "wasm32"))))]
mod jit_chain;
pub mod devices;
pub mod fdt;
pub mod fp;
pub mod machine;
pub mod memory;
pub mod snapshot;
pub mod virtio;

pub use cpu::{GuestProfile, PrivMode, RiscvMachine, StopReason};
pub use fdt::{build_linux_dtb, FdtConfig};
pub use memory::{PagedMemory, PAGE_SIZE, RAM_BASE};
pub use snapshot::{restore_device_snapshot, serialize_device_snapshot};
pub use arm64::{snapshot::{restore_arm64_snapshot, serialize_arm64_snapshot}, Arm64Machine};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::devices::{CLINT_BASE, TEST_FINISHER_BASE, UART_BASE, VMGENID_BASE};

    /// Helper: assemble a tiny RV64/RV32 program writing `"OK\n"` to NS16550A UART and halting via SiFive test finisher.
    fn write_u32_program(m: &mut RiscvMachine, words: &[u32]) {
        let mut bytes = Vec::with_capacity(words.len() * 4);
        for &w in words {
            bytes.extend_from_slice(&w.to_le_bytes());
        }
        m.mem.load_bytes(RAM_BASE, &bytes).unwrap();
    }

    #[test]
    fn rv64gc_and_rv32ima_uart_and_halt_determinism() {
        // lui  x1, 0x10000        (UART_BASE = 0x1000_0000)
        // addi x2, x0, 'O' (79)
        // sb   x2, 0(x1)
        // addi x2, x0, 'K' (75)
        // sb   x2, 0(x1)
        // lui  x3, 0x00100        (TEST_FINISHER_BASE = 0x0010_0000)
        // lui  x4, 0x00005        (0x5000)
        // addi x4, x4, 0x555      (0x5555 = FINISHER_PASS)
        // sw   x4, 0(x3)
        let prog = [
            0x1000_00b7u32, // lui x1, 0x10000
            0x04f0_0113u32, // addi x2, x0, 'O'
            0x0020_8023u32, // sb x2, 0(x1)
            0x04b0_0113u32, // addi x2, x0, 'K'
            0x0020_8023u32, // sb x2, 0(x1)
            0x0010_01b7u32, // lui x3, 0x100
            0x0000_5237u32, // lui x4, 5
            0x5552_0213u32, // addi x4, x4, 0x555
            0x0041_a023u32, // sw x4, 0(x3)
        ];

        for profile in [GuestProfile::Rv64gcLp64d, GuestProfile::Rv32imaSoft] {
            let mut m = RiscvMachine::new(profile, 4 * 1024 * 1024, [1; 16], 42);
            write_u32_program(&mut m, &prog);
            assert_eq!(m.step(1000), StopReason::Halted { exit_code: 0 });
            assert_eq!(m.drain_uart_output(), b"OK");
        }
    }

    #[test]
    fn wfi_timer_wakeup_and_snapshot_restore_are_bit_identical() {
        // Program:
        // 0x00: auipc x5, 0
        // 0x04: addi  x5, x5, 0x30       (trap handler at RAM_BASE + 0x30)
        // 0x08: csrrw x0, mtvec, x5
        // 0x0c: lui   x6, 0x02004        (CLINT_BASE + 0x4000 = mtimecmp)
        // 0x10: addi  x7, x0, 500        (wake at mtime = 500)
        // 0x14: sd    x7, 0(x6)
        // 0x18: addi  x7, x0, 0x80       (MIE.MTIE = bit 7)
        // 0x1c: csrrs x0, mie, x7
        // 0x20: addi  x7, x0, 0x08       (MSTATUS.MIE = bit 3)
        // 0x24: csrrs x0, mstatus, x7
        // 0x28: wfi                      (parks VM -> StopReason::WfiWait { wake_at_mtime: Some(500) })
        // 0x2c: j 0x28                   (loop if woken early)
        // Trap handler at +0x30:
        // 0x30: addi x10, x0, 0          (exit code 0)
        // 0x34: lui  x1, 0x10000         (UART)
        // 0x38: addi x2, x0, 'T'
        // 0x3c: sb   x2, 0(x1)
        // 0x40: lui  x3, 0x00100         (TEST_FINISHER)
        // 0x44: lui  x4, 5
        // 0x48: addi x4, x4, 0x555
        // 0x4c: sw   x4, 0(x3)
        let prog = [
            0x0000_0297u32, // auipc x5, 0
            0x0302_8293u32, // addi x5, x5, 0x30
            0x3052_9073u32, // csrrw x0, mtvec, x5
            0x0200_4337u32, // lui x6, 0x02004
            0x1f40_0393u32, // addi x7, x0, 500
            0x0073_3023u32, // sd x7, 0(x6)
            0x0800_0393u32, // addi x7, x0, 0x80
            0x3043_a073u32, // csrrs x0, mie, x7
            0x0080_0393u32, // addi x7, x0, 0x08
            0x3003_a073u32, // csrrs x0, mstatus, x7
            0x1050_0073u32, // wfi
            0xffdf_f06fu32, // jal x0, -4
            // +0x30 trap handler:
            0x0000_0513u32, // addi x10, x0, 0
            0x1000_00b7u32, // lui x1, 0x10000
            0x0540_0113u32, // addi x2, x0, 'T'
            0x0020_8023u32, // sb x2, 0(x1)
            0x0010_01b7u32, // lui x3, 0x00100
            0x0000_5237u32, // lui x4, 5
            0x5552_0213u32, // addi x4, x4, 0x555
            0x0041_a023u32, // sw x4, 0(x3)
        ];

        let mut m = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 4 * 1024 * 1024, [7; 16], 99);
        write_u32_program(&mut m, &prog);

        // Step until WFI parks the VM
        assert_eq!(m.step(100), StopReason::WfiWait { wake_at_mtime: Some(500) });

        // Snapshot device state + dirty RAM pages and restore into a brand new runner!
        let snap = serialize_device_snapshot(&m);
        let mut restored = restore_device_snapshot(&snap).unwrap();
        for p in m.mem.dirty_page_indices() {
            restored.mem.set_page(p, m.mem.page(p).unwrap());
        }

        // Advance logical mtime to 500 -> CLINT timer interrupt fires -> trap handler emits 'T' and halts!
        restored.advance_mtime_to(500);
        assert_eq!(restored.step(100), StopReason::Halted { exit_code: 0 });
        assert_eq!(restored.drain_uart_output(), b"T");
        assert_eq!(restored.mcause, (1u64 << 63) | 7); // Machine Timer Interrupt!
        let _ = (CLINT_BASE, TEST_FINISHER_BASE, UART_BASE, VMGENID_BASE);
    }

    #[test]
    fn retired_9p_mailbox_is_unmapped_and_its_snapshot_format_refused() {
        // 0x00: auipc x5, 0
        // 0x04: addi  x5, x5, 0x18     (trap handler at RAM_BASE + 0x18)
        // 0x08: csrrw x0, mtvec, x5
        // 0x0c: lui   x1, 0x10005      (the old mailbox at 0x1000_5000)
        // 0x10: addi  x2, x0, 1
        // 0x14: sd    x2, 0x30(x1)     (its doorbell)
        // 0x18: j .                    (trap handler)
        let prog = [0x0000_0297u32, 0x0182_8293, 0x3052_9073, 0x1000_50b7, 0x0010_0113, 0x0220_b823, 0x0000_006f];
        let mut m = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 4 * 1024 * 1024, [3; 16], 5);
        write_u32_program(&mut m, &prog);
        assert_eq!(m.step(100), StopReason::CycleBudgetExhausted);
        assert_eq!((m.mcause, m.mtval, m.mepc), (7, 0x1000_5030, RAM_BASE + 0x14)); // store access fault

        let snap = serialize_device_snapshot(&m);
        assert_eq!(&snap[..8], b"CRVSNP06");
        let mut old = snap.clone();
        old[..8].copy_from_slice(b"CRVSNP05");
        assert!(restore_device_snapshot(&old).is_err());
        let restored = restore_device_snapshot(&snap).unwrap();
        assert_eq!((restored.mcause, restored.mtval, restored.pc), (m.mcause, m.mtval, m.pc));
    }

    #[test]
    fn fork_activation_rotates_vmgenid_and_rng_divergently() {
        let m_base = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 2 * 1024 * 1024, [0; 16], 1);
        let snap = serialize_device_snapshot(&m_base);

        let mut fork_a = restore_device_snapshot(&snap).unwrap();
        let mut fork_b = restore_device_snapshot(&snap).unwrap();
        fork_a.activate_fork([0xaa; 16], 1111);
        fork_b.activate_fork([0xbb; 16], 2222);

        assert_ne!(fork_a.vmgenid.vmgenid, fork_b.vmgenid.vmgenid);
        assert_ne!(fork_a.vmgenid.next_u64(), fork_b.vmgenid.next_u64());
        assert_eq!(fork_a.vmgenid.fork_generation, 1);
        assert!((fork_a.plic.pending & (1 << 12)) != 0); // IRQ_VMGENID raised!
    }

    #[test]
    fn rv64_two_page_straddling_loop_and_chaining_match_interpreter() {
        // Place a hot loop straddling a 4 KiB page boundary (0x8000_0ff8 .. 0x8000_100c)
        // that runs enough iterations (>2048) to compile a 2-page superblock and chain!
        let base_off = 0xff8u64;
        let prog: &[u32] = &[
            // 0x8000_0ff8: addi x5, x5, 1
            0x0012_8293,
            // 0x8000_0ffc: add x6, x6, x5
            0x0053_0333,
            // --- crosses 4 KiB page boundary at 0x8000_1000 ---
            // 0x8000_1000: addi x7, x7, -1
            0xfff3_8393,
            // 0x8000_1004: bne x7, x0, -12 (back to 0x8000_0ff8)
            0xfe03_9ae3,
            // 0x8000_1008: halt via test finisher (0x100000 = 0x5555)
            0x0010_01b7, // lui x3, 0x00100
            0x0000_5237, // lui x4, 5
            0x5552_0213, // addi x4, x4, 0x555
            0x0041_a023, // sw x4, 0(x3)
        ];

        let mut m_jit = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 4 * 1024 * 1024, [1; 16], 42);
        let mut m_ref = RiscvMachine::new(GuestProfile::Rv64gcLp64d, 4 * 1024 * 1024, [1; 16], 42);
        for m in [&mut m_jit, &mut m_ref] {
            for (i, &w) in prog.iter().enumerate() {
                m.mem.write_u32(RAM_BASE + base_off + (i as u64) * 4, w).unwrap();
            }
            m.pc = RAM_BASE + base_off;
            m.x[5] = 0;
            m.x[6] = 0;
            m.x[7] = 5000;
        }
        // Step reference one cycle at a time (never enters BB/JIT fast path!) vs JIT full step
        let stop_jit = m_jit.step(50_000);
        let mut stop_ref = StopReason::CycleBudgetExhausted;
        for _ in 0..50_000 {
            stop_ref = m_ref.step(1);
            if stop_ref != StopReason::CycleBudgetExhausted {
                break;
            }
        }
        assert_eq!(stop_jit, StopReason::Halted { exit_code: 0 });
        assert_eq!(stop_ref, stop_jit);
        assert_eq!(m_jit.x[5], 5000);
        assert_eq!(m_jit.x[6], 5000 * 5001 / 2);
        assert_eq!(m_jit.x, m_ref.x);
        assert_eq!(m_jit.pc, m_ref.pc);
        assert_eq!(m_jit.mcycle, m_ref.mcycle);
        assert_eq!(m_jit.minstret, m_ref.minstret);
    }
}
