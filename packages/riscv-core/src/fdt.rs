//! Zero-dependency Flattened Device Tree (FDT / DTB v17) generator for RV64GC Linux 6.6 + OpenSBI.
//!
//! Emits a strictly deterministic DTB describing:
//! - 1 RV64IMAFDC hart with Sv39 MMU (`timebase-frequency = 10MHz`)
//! - Physical RAM at `0x8000_0000`
//! - CLINT (`0x0200_0000`), PLIC (`0x0c00_0000`), NS16550A UART (`0x1000_0000`, IRQ 10)
//! - SiFive Test Finisher / `syscon-poweroff` (`0x0010_0000`)
//! - VirtIO-MMIO v2 slots:
//!   - `0x1000_1000` (IRQ 1): `virtio-9p` (tag `"chronolog"`)
//!   - `0x1000_2000` (IRQ 2): `virtio-rng`
//!   - `0x1000_3000` (IRQ 3): `virtio-gpu` (2D scanout)

use crate::memory::RAM_BASE;

const FDT_MAGIC: u32 = 0xd00d_feed;
const FDT_BEGIN_NODE: u32 = 1;
const FDT_END_NODE: u32 = 2;
const FDT_PROP: u32 = 3;
const FDT_END: u32 = 9;

pub(crate) struct FdtBuilder {
    structs: Vec<u8>,
    strings: Vec<u8>,
}

impl FdtBuilder {
    pub(crate) fn new() -> Self {
        Self {
            structs: Vec::with_capacity(2048),
            strings: Vec::with_capacity(512),
        }
    }

    pub(crate) fn pad4(v: &mut Vec<u8>) {
        while (v.len() & 3) != 0 {
            v.push(0);
        }
    }

    pub(crate) fn push_u32(v: &mut Vec<u8>, val: u32) {
        v.extend_from_slice(&val.to_be_bytes());
    }

    pub(crate) fn intern_string(&mut self, s: &str) -> u32 {
        let needle = [s.as_bytes(), &[0u8]].concat();
        if let Some(pos) = self.strings.windows(needle.len()).position(|w| w == needle.as_slice()) {
            return pos as u32;
        }
        let off = self.strings.len() as u32;
        self.strings.extend_from_slice(&needle);
        off
    }

    pub(crate) fn begin_node(&mut self, name: &str) {
        Self::push_u32(&mut self.structs, FDT_BEGIN_NODE);
        self.structs.extend_from_slice(name.as_bytes());
        self.structs.push(0);
        Self::pad4(&mut self.structs);
    }

    pub(crate) fn end_node(&mut self) {
        Self::push_u32(&mut self.structs, FDT_END_NODE);
    }

    pub(crate) fn prop_bytes(&mut self, name: &str, data: &[u8]) {
        let name_off = self.intern_string(name);
        Self::push_u32(&mut self.structs, FDT_PROP);
        Self::push_u32(&mut self.structs, data.len() as u32);
        Self::push_u32(&mut self.structs, name_off);
        self.structs.extend_from_slice(data);
        Self::pad4(&mut self.structs);
    }

    pub(crate) fn prop_empty(&mut self, name: &str) {
        self.prop_bytes(name, &[]);
    }

    pub(crate) fn prop_str(&mut self, name: &str, val: &str) {
        let mut b = val.as_bytes().to_vec();
        b.push(0);
        self.prop_bytes(name, &b);
    }

    pub(crate) fn prop_strlist(&mut self, name: &str, vals: &[&str]) {
        let mut b = Vec::new();
        for s in vals {
            b.extend_from_slice(s.as_bytes());
            b.push(0);
        }
        self.prop_bytes(name, &b);
    }

    pub(crate) fn prop_u32(&mut self, name: &str, val: u32) {
        self.prop_bytes(name, &val.to_be_bytes());
    }

    pub(crate) fn prop_u64(&mut self, name: &str, val: u64) {
        self.prop_bytes(name, &val.to_be_bytes());
    }

    pub(crate) fn prop_u32_array(&mut self, name: &str, vals: &[u32]) {
        let mut b = Vec::with_capacity(vals.len() * 4);
        for &v in vals {
            b.extend_from_slice(&v.to_be_bytes());
        }
        self.prop_bytes(name, &b);
    }

    pub(crate) fn prop_reg64(&mut self, addr: u64, size: u64) {
        let mut b = Vec::with_capacity(16);
        b.extend_from_slice(&addr.to_be_bytes());
        b.extend_from_slice(&size.to_be_bytes());
        self.prop_bytes("reg", &b);
    }

    pub(crate) fn finish(mut self) -> Vec<u8> {
        Self::push_u32(&mut self.structs, FDT_END);
        // Header (40 bytes) + mem_rsvmap (16 zero bytes) = 56 bytes
        let off_mem_rsvmap = 40u32;
        let off_dt_struct = 56u32;
        let size_dt_struct = self.structs.len() as u32;
        let off_dt_strings = off_dt_struct + size_dt_struct;
        let size_dt_strings = self.strings.len() as u32;
        let totalsize = off_dt_strings + size_dt_strings;

        let mut out = Vec::with_capacity(totalsize as usize);
        Self::push_u32(&mut out, FDT_MAGIC);
        Self::push_u32(&mut out, totalsize);
        Self::push_u32(&mut out, off_dt_struct);
        Self::push_u32(&mut out, off_dt_strings);
        Self::push_u32(&mut out, off_mem_rsvmap);
        Self::push_u32(&mut out, 17); // version
        Self::push_u32(&mut out, 16); // last_comp_version
        Self::push_u32(&mut out, 0);  // boot_cpuid_phys
        Self::push_u32(&mut out, size_dt_strings);
        Self::push_u32(&mut out, size_dt_struct);
        out.extend_from_slice(&[0u8; 16]); // empty mem_rsvmap terminator
        out.extend_from_slice(&self.structs);
        out.extend_from_slice(&self.strings);
        out
    }
}

pub struct FdtConfig<'a> {
    pub ram_size: u64,
    pub bootargs: &'a str,
    pub initrd_range: Option<(u64, u64)>,
}

/// Generate a complete, Linux-6.6 & OpenSBI-compatible binary DTB.
pub fn build_linux_dtb(cfg: &FdtConfig<'_>) -> Vec<u8> {
    let mut b = FdtBuilder::new();
    b.begin_node("");
    b.prop_u32("#address-cells", 2);
    b.prop_u32("#size-cells", 2);
    b.prop_str("compatible", "riscv-virtio");
    b.prop_str("model", "chronolog-riscv-virt");

    // /chosen
    b.begin_node("chosen");
    b.prop_str("bootargs", cfg.bootargs);
    b.prop_str("stdout-path", "/soc/serial@10000000");
    if let Some((start, end)) = cfg.initrd_range {
        b.prop_u64("linux,initrd-start", start);
        b.prop_u64("linux,initrd-end", end);
    }
    b.end_node();

    // /memory@80000000
    b.begin_node("memory@80000000");
    b.prop_str("device_type", "memory");
    b.prop_reg64(RAM_BASE, cfg.ram_size);
    b.end_node();

    // /cpus
    b.begin_node("cpus");
    b.prop_u32("#address-cells", 1);
    b.prop_u32("#size-cells", 0);
    b.prop_u32("timebase-frequency", 10_000_000);

    b.begin_node("cpu@0");
    b.prop_u32("phandle", 10);
    b.prop_str("device_type", "cpu");
    b.prop_u32("reg", 0);
    b.prop_str("status", "okay");
    b.prop_str("compatible", "riscv");
    b.prop_str("riscv,isa", "rv64imafdc_zicsr_zifencei");
    b.prop_str("mmu-type", "riscv,sv39");

    b.begin_node("interrupt-controller");
    b.prop_u32("#interrupt-cells", 1);
    b.prop_empty("interrupt-controller");
    b.prop_str("compatible", "riscv,cpu-intc");
    b.prop_u32("phandle", 1);
    b.end_node(); // interrupt-controller

    b.end_node(); // cpu@0

    b.begin_node("cpu-map");
    b.begin_node("cluster0");
    b.begin_node("core0");
    b.prop_u32("cpu", 10);
    b.end_node();
    b.end_node();
    b.end_node();

    b.end_node(); // cpus

    // /soc
    b.begin_node("soc");
    b.prop_u32("#address-cells", 2);
    b.prop_u32("#size-cells", 2);
    b.prop_str("compatible", "simple-bus");
    b.prop_empty("ranges");

    // CLINT
    b.begin_node("clint@2000000");
    b.prop_strlist("compatible", &["sifive,clint0", "riscv,clint0"]);
    b.prop_reg64(0x0200_0000, 0x0001_0000);
    b.prop_u32_array("interrupts-extended", &[1, 3, 1, 7]);
    b.end_node();

    // PLIC
    b.begin_node("plic@c000000");
    b.prop_u32("phandle", 2);
    b.prop_u32("riscv,ndev", 31);
    b.prop_reg64(0x0c00_0000, 0x0040_0000);
    b.prop_u32_array("interrupts-extended", &[1, 11, 1, 9]);
    b.prop_empty("interrupt-controller");
    b.prop_strlist("compatible", &["sifive,plic-1.0.0", "riscv,plic0"]);
    b.prop_u32("#interrupt-cells", 1);
    b.prop_u32("#address-cells", 0);
    b.end_node();

    // NS16550A UART
    b.begin_node("serial@10000000");
    b.prop_str("compatible", "ns16550a");
    b.prop_reg64(0x1000_0000, 0x100);
    b.prop_u32("clock-frequency", 3_686_400);
    b.prop_u32("interrupt-parent", 2);
    b.prop_u32("interrupts", 10);
    b.end_node();

    // SiFive Test Finisher / syscon poweroff
    b.begin_node("test@100000");
    b.prop_u32("phandle", 3);
    b.prop_strlist("compatible", &["sifive,test1", "sifive,test0", "syscon"]);
    b.prop_reg64(0x0010_0000, 0x1000);
    b.end_node();

    b.begin_node("poweroff");
    b.prop_str("compatible", "syscon-poweroff");
    b.prop_u32("regmap", 3);
    b.prop_u32("offset", 0);
    b.prop_u32("value", 0x5555);
    b.end_node();

    // VirtIO-MMIO v2 devices (9p, rng, gpu, console, vsock)
    for (addr, irq) in [
        (0x1000_1000u64, 1u32),
        (0x1000_2000u64, 2u32),
        (0x1000_3000u64, 3u32),
        (0x1000_6000u64, 4u32),
        (0x1000_7000u64, 5u32),
    ] {
        b.begin_node(&format!("virtio_mmio@{addr:x}"));
        b.prop_str("compatible", "virtio,mmio");
        b.prop_reg64(addr, 0x1000);
        b.prop_u32("interrupt-parent", 2);
        b.prop_u32("interrupts", irq);
        b.end_node();
    }

    b.end_node(); // soc
    b.end_node(); // /
    b.finish()
}
