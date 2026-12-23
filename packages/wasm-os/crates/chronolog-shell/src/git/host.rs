//! SHA-1 and the content store. On WASI the OS provides both. A native build has neither, so the
//! shell's own tests (and a native binary compared with real Git) compute SHA-1 here and keep
//! every object in the repository's `.git/cas` cache.

#[cfg(target_os = "wasi")]
pub use chronolog_proc_sdk::{cas_read, cas_write, sha1_hex};

#[cfg(not(target_os = "wasi"))]
pub fn sha1_hex(data: &[u8]) -> String {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&(data.len() as u64 * 8).to_be_bytes());
    for block in msg.chunks(64) {
        let mut w = [0u32; 80];
        for (i, word) in block.chunks(4).enumerate() { w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]); }
        for i in 16..80 { w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1); }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A82_7999),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*word);
            (e, d, c, b, a) = (d, c, b.rotate_left(30), a, t);
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) { *x = x.wrapping_add(y); }
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

#[cfg(not(target_os = "wasi"))]
pub fn cas_read(hash: &str) -> Result<Vec<u8>, String> {
    Err(format!("no content store for {hash}"))
}

#[cfg(not(target_os = "wasi"))]
pub fn cas_write(bytes: &[u8], _links: &[String]) -> Result<String, String> {
    Ok(format!("{}{}", sha1_hex(bytes), "0".repeat(24)))
}
