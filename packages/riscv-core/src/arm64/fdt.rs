//! Deterministic DTB for the `chronolog-arm64-virt` machine (Linux arm64 6.6 compatible).

use super::gic::{GICC_BASE, GICD_BASE};
use crate::devices::{TEST_FINISHER_BASE, UART_BASE};
use crate::fdt::FdtBuilder;
use crate::memory::RAM_BASE;

pub struct Arm64FdtConfig<'a> {
    pub ram_size: u64,
    pub bootargs: &'a str,
    pub initrd_range: Option<(u64, u64)>,
}

const GIC_PHANDLE: u32 = 1;
const GIC_SPI: u32 = 0;
const GIC_PPI: u32 = 1;
const IRQ_TYPE_LEVEL_HIGH: u32 = 4;
const IRQ_TYPE_EDGE_RISING: u32 = 1;

pub fn build_arm64_dtb(cfg: &Arm64FdtConfig<'_>) -> Vec<u8> {
    let mut b = FdtBuilder::new();
    b.begin_node("");
    b.prop_u32("#address-cells", 2);
    b.prop_u32("#size-cells", 2);
    b.prop_str("compatible", "linux,dummy-virt");
    b.prop_str("model", "chronolog-arm64-virt");
    b.prop_u32("interrupt-parent", GIC_PHANDLE);

    b.begin_node("chosen");
    b.prop_str("bootargs", cfg.bootargs);
    b.prop_str("stdout-path", &format!("/serial@{UART_BASE:x}"));
    if let Some((start, end)) = cfg.initrd_range {
        b.prop_u64("linux,initrd-start", start);
        b.prop_u64("linux,initrd-end", end);
    }
    b.end_node();

    b.begin_node(&format!("memory@{RAM_BASE:x}"));
    b.prop_str("device_type", "memory");
    b.prop_reg64(RAM_BASE, cfg.ram_size);
    b.end_node();

    b.begin_node("psci");
    b.prop_strlist("compatible", &["arm,psci-1.0", "arm,psci-0.2"]);
    b.prop_str("method", "hvc");
    b.end_node();

    b.begin_node("cpus");
    b.prop_u32("#address-cells", 1);
    b.prop_u32("#size-cells", 0);
    b.begin_node("cpu@0");
    b.prop_str("device_type", "cpu");
    b.prop_str("compatible", "arm,armv8");
    b.prop_u32("reg", 0);
    b.prop_str("enable-method", "psci");
    b.end_node();
    b.end_node();

    b.begin_node(&format!("intc@{GICD_BASE:x}"));
    b.prop_u32("phandle", GIC_PHANDLE);
    b.prop_strlist("compatible", &["arm,cortex-a15-gic"]);
    b.prop_u32("#interrupt-cells", 3);
    b.prop_u32("#address-cells", 0);
    b.prop_empty("interrupt-controller");
    let mut reg = Vec::new();
    for v in [GICD_BASE, 0x1_0000, GICC_BASE, 0x1_0000] {
        reg.extend_from_slice(&v.to_be_bytes());
    }
    b.prop_bytes("reg", &reg);
    b.end_node();

    b.begin_node("timer");
    b.prop_str("compatible", "arm,armv8-timer");
    // secure phys (29), non-secure phys (30), virt (27), hyp (26) as PPI numbers (INTID - 16)
    b.prop_u32_array(
        "interrupts",
        &[
            GIC_PPI, 13, 0x104, GIC_PPI, 14, 0x104, GIC_PPI, 11, 0x104, GIC_PPI, 10, 0x104,
        ],
    );
    b.prop_empty("always-on");
    b.end_node();

    b.begin_node(&format!("serial@{UART_BASE:x}"));
    b.prop_str("compatible", "ns16550a");
    b.prop_reg64(UART_BASE, 0x100);
    b.prop_u32("clock-frequency", 3_686_400);
    b.prop_u32_array("interrupts", &[GIC_SPI, crate::devices::IRQ_UART, IRQ_TYPE_LEVEL_HIGH]);
    b.end_node();

    // SiFive-compatible test finisher: bare-metal programs (the ARM64 unit tests) exit through it;
    // Linux powers off via PSCI
    b.begin_node(&format!("test@{TEST_FINISHER_BASE:x}"));
    b.prop_strlist("compatible", &["chronolog,test-finisher"]);
    b.prop_reg64(TEST_FINISHER_BASE, 0x1000);
    b.end_node();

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
        b.prop_u32_array("interrupts", &[GIC_SPI, irq, IRQ_TYPE_EDGE_RISING]);
        b.prop_empty("dma-coherent");
        b.end_node();
    }

    b.end_node();
    b.finish()
}
