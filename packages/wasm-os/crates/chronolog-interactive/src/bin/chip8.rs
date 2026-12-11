use chronolog_interactive::{mounted_path, next_event, present, wait, write_quoted, Event};
use std::fmt::Write as _;
use std::fs;

const START: usize = 0x200;
const FONT: [u8; 80] = [
    0xf0, 0x90, 0x90, 0x90, 0xf0, 0x20, 0x60, 0x20, 0x20, 0x70, 0xf0, 0x10, 0xf0, 0x80, 0xf0, 0xf0,
    0x10, 0xf0, 0x10, 0xf0, 0x90, 0x90, 0xf0, 0x10, 0x10, 0xf0, 0x80, 0xf0, 0x10, 0xf0, 0xf0, 0x80,
    0xf0, 0x90, 0xf0, 0xf0, 0x10, 0x20, 0x40, 0x40, 0xf0, 0x90, 0xf0, 0x90, 0xf0, 0xf0, 0x90, 0xf0,
    0x10, 0xf0, 0xf0, 0x90, 0xf0, 0x90, 0x90, 0xe0, 0x90, 0xe0, 0x90, 0xe0, 0xf0, 0x80, 0x80, 0x80,
    0xf0, 0xe0, 0x90, 0x90, 0x90, 0xe0, 0xf0, 0x80, 0xf0, 0x80, 0xf0, 0xf0, 0x80, 0xf0, 0x80, 0x80,
];

// Bouncer: 2/8 steer vertically, 4/6 change horizontal direction.
// Maze: 2/4/6/8 move the cursor, 5 resets the course.
// Pong: 2/8 steer the left paddle, the right paddle follows the ball.
const BOUNCER: &[u16] = &[
    0x6004, 0x6110, 0x6201, 0x6302, 0x6408, 0x6504, 0x6606, 0xa234, 0x00e0, 0xd012, 0xe3a1, 0x71ff,
    0xe4a1, 0x7101, 0xe5a1, 0x62ff, 0xe6a1, 0x6201, 0x3000, 0x122a, 0x6201, 0x303e, 0x1230, 0x62ff,
    0x8024, 0x1210, 0xc0c0,
];

const MAZE: &[u16] = &[
    0x6002, 0x6102, 0x6202, 0x6308, 0x6404, 0x6506, 0x6605, 0x6a12, 0x6b00, 0x6c26, 0x6e3a, 0x00e0,
    0xa250, 0xdabf, 0x6d10, 0xdcdf, 0x6d1a, 0xded5, 0xa260, 0xd011, 0xe6a1, 0x1200, 0x8700, 0x8810,
    0xe2a1, 0x71ff, 0xe3a1, 0x7101, 0xe4a1, 0x70ff, 0xe5a1, 0x7001, 0xd011, 0x3f01, 0x1216, 0x8070,
    0x8180, 0x1216, 0x0000, 0x0000, 0x8080, 0x8080, 0x8080, 0x8080, 0x8080, 0x8080, 0x8080, 0x8000,
    0x8000,
];

const PONG: &[u16] = &[
    0x6000, 0x6110, 0x623f, 0x6320, 0x6410, 0x6501, 0x6601, 0x6702, 0x6808, 0x00e0, 0xa25a, 0xd016,
    0xd246, 0xa260, 0xd341, 0xe7a1, 0x71ff, 0xe8a1, 0x7101, 0x3400, 0x122c, 0x6601, 0x341e, 0x1232,
    0x66ff, 0x8464, 0x3300, 0x124a, 0x8940, 0x8915, 0x6a06, 0x89a5, 0x3f00, 0x1248, 0x6501, 0x124a,
    0x0000, 0x6320, 0x333e, 0x1250, 0x65ff, 0x8354, 0x1212, 0x0000, 0x0000, 0x8080, 0x8080, 0x8080,
    0x8000,
];

fn demo(name: &str) -> Option<Vec<u8>> {
    let words = match name {
        "bouncer" => BOUNCER,
        "maze" => MAZE,
        "pong" => PONG,
        _ => return None,
    };
    Some(words.iter().flat_map(|word| word.to_be_bytes()).collect())
}

struct Cpu {
    ram: [u8; 4096],
    v: [u8; 16],
    i: usize,
    pc: usize,
    stack: [usize; 16],
    sp: usize,
    delay: u8,
    sound: u8,
    keys: [bool; 16],
    pixels: [u8; 2048],
    rng: u32,
    cycles: u64,
}

impl Cpu {
    fn new(rom: &[u8]) -> Self {
        let mut ram = [0; 4096];
        ram[..FONT.len()].copy_from_slice(&FONT);
        ram[START..START + rom.len()].copy_from_slice(rom);
        Self {
            ram,
            v: [0; 16],
            i: 0,
            pc: START,
            stack: [0; 16],
            sp: 0,
            delay: 0,
            sound: 0,
            keys: [false; 16],
            pixels: [0; 2048],
            rng: 0xC8A4_3501,
            cycles: 0,
        }
    }

    fn tick(&mut self) -> Result<bool, &'static str> {
        let bytes = self
            .ram
            .get(self.pc..self.pc + 2)
            .ok_or("PC out of bounds")?;
        let op = u16::from_be_bytes([bytes[0], bytes[1]]);
        let x = usize::from((op >> 8) & 15);
        let y = usize::from((op >> 4) & 15);
        let n = usize::from(op & 15);
        let nn = op as u8;
        let addr = usize::from(op & 0x0fff);
        let (vx, vy) = (self.v[x], self.v[y]);
        let mut next = self.pc + 2;
        match (op >> 12, nn, n) {
            (0, _, _) if op == 0x00e0 => self.pixels.fill(0),
            (0, _, _) if op == 0x00ee => {
                self.sp = self.sp.checked_sub(1).ok_or("Stack underflow")?;
                next = self.stack[self.sp];
            }
            (1, _, _) => next = addr,
            (2, _, _) => {
                *self.stack.get_mut(self.sp).ok_or("Stack overflow")? = next;
                self.sp += 1;
                next = addr;
            }
            (3, _, _) if vx == nn => next += 2,
            (4, _, _) if vx != nn => next += 2,
            (5, _, 0) if vx == vy => next += 2,
            (9, _, 0) if vx != vy => next += 2,
            (3 | 4, _, _) | (5 | 9, _, 0) => {}
            (6, _, _) => self.v[x] = nn,
            (7, _, _) => self.v[x] = vx.wrapping_add(nn),
            (8, _, _) => {
                // Use the common CHIP-48 shift convention, with Vx as the source.
                let (value, flag) = match n {
                    0 => (vy, None),
                    1 => (vx | vy, None),
                    2 => (vx & vy, None),
                    3 => (vx ^ vy, None),
                    4 => (vx.wrapping_add(vy), Some(vx.overflowing_add(vy).1)),
                    5 => (vx.wrapping_sub(vy), Some(vx >= vy)),
                    6 => (vx >> 1, Some(vx & 1 != 0)),
                    7 => (vy.wrapping_sub(vx), Some(vy >= vx)),
                    14 => (vx << 1, Some(vx & 128 != 0)),
                    _ => return Err("Unsupported arithmetic opcode"),
                };
                self.v[x] = value;
                if let Some(flag) = flag {
                    self.v[15] = u8::from(flag);
                }
            }
            (10, _, _) => self.i = addr,
            (11, _, _) => next = addr + usize::from(self.v[0]),
            (12, _, _) => {
                self.rng ^= self.rng << 13;
                self.rng ^= self.rng >> 17;
                self.rng ^= self.rng << 5;
                self.v[x] = self.rng as u8 & nn;
            }
            (13, _, _) => {
                let sprite = self
                    .ram
                    .get(self.i..self.i + n)
                    .ok_or("Sprite out of bounds")?;
                let mut collision = 0;
                for (row, byte) in sprite.iter().enumerate() {
                    for col in 0..8 {
                        if byte & (0x80 >> col) != 0 {
                            let index =
                                ((usize::from(vy) + row) % 32) * 64 + (usize::from(vx) + col) % 64;
                            collision |= self.pixels[index];
                            self.pixels[index] ^= 1;
                        }
                    }
                }
                self.v[15] = collision;
            }
            (14, 0x9e | 0xa1, _) => {
                let pressed = self.keys.get(usize::from(vx)).copied().unwrap_or(false);
                if pressed == (nn == 0x9e) {
                    next += 2;
                }
            }
            (15, 0x07, _) => self.v[x] = self.delay,
            (15, 0x0a, _) => {
                let Some(key) = self.keys.iter().position(|&pressed| pressed) else {
                    return Ok(false);
                };
                self.v[x] = key as u8;
            }
            (15, 0x15, _) => self.delay = vx,
            (15, 0x18, _) => self.sound = vx,
            (15, 0x1e, _) => self.i = (self.i + usize::from(vx)) & 0xfff,
            (15, 0x29, _) => self.i = usize::from(vx & 15) * 5,
            (15, 0x33, _) => {
                let out = self
                    .ram
                    .get_mut(self.i..self.i + 3)
                    .ok_or("BCD out of bounds")?;
                out.copy_from_slice(&[vx / 100, vx / 10 % 10, vx % 10]);
            }
            (15, 0x55 | 0x65, _) => {
                let slice = self
                    .ram
                    .get_mut(self.i..self.i + x + 1)
                    .ok_or("Registers out of bounds")?;
                if nn == 0x55 {
                    slice.copy_from_slice(&self.v[..=x]);
                } else {
                    self.v[..=x].copy_from_slice(slice);
                }
            }
            _ => return Err("Unsupported opcode"),
        }
        self.pc = next;
        self.cycles += 1;
        if self.cycles % 10 == 0 {
            self.delay = self.delay.saturating_sub(1);
            self.sound = self.sound.saturating_sub(1);
        }
        Ok(true)
    }
}

fn push_base64(out: &mut String, bytes: &[u8]) {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    out.reserve(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        out.push(ALPHABET[(a >> 2) as usize] as char);
        out.push(ALPHABET[((a & 3) << 4 | b >> 4) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((b & 15) << 2 | c >> 6) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(c & 63) as usize] as char
        } else {
            '='
        });
    }
}

fn push_bitmap(out: &mut String, pixels: &[u8; 2048], runs: &mut Vec<u8>) {
    runs.clear();
    let mut index = 0;
    while index < pixels.len() {
        let color = pixels[index];
        let max_end = (index + 255).min(pixels.len());
        let mut end = index + 1;
        while end < max_end && pixels[end] == color {
            end += 1;
        }
        runs.push((end - index) as u8);
        runs.push(color);
        index = end;
    }
    push_base64(out, runs);
}

struct Emulator {
    cpu: Cpu,
    rom: Vec<u8>,
    name: String,
    step: u64,
}

impl Emulator {
    fn apply(&mut self, event: &Event) -> Result<(), String> {
        match event.action() {
            "load_rom" => {
                let name = event.get("name");
                let (label, rom) = if !name.is_empty() {
                    (name.to_owned(), demo(name).ok_or("Unknown built-in ROM")?)
                } else {
                    let path = mounted_path(event.get("path"))
                        .filter(|p| p.extension().is_some_and(|ext| ext == "ch8"))
                        .ok_or("Expected a .ch8 path under /mnt")?;
                    let rom = fs::read(&path).map_err(|err| err.to_string())?;
                    (
                        path.file_name().unwrap().to_string_lossy().into_owned(),
                        rom,
                    )
                };
                if rom.is_empty() || rom.len() > 4096 - START {
                    return Err("Invalid ROM length".into());
                }
                self.cpu = Cpu::new(&rom);
                self.rom = rom;
                self.name = label;
            }
            "step" => {
                let cycles = if event.get("cycles").is_empty() {
                    20
                } else {
                    event
                        .get("cycles")
                        .parse::<usize>()
                        .ok()
                        .filter(|n| (1..=1000).contains(n))
                        .ok_or("Expected 1–1000 cycles")?
                };
                for _ in 0..cycles {
                    if !self.cpu.tick()? {
                        break;
                    }
                }
            }
            "key_down" | "key_up" => {
                let key = event
                    .get("key")
                    .parse::<usize>()
                    .ok()
                    .filter(|&key| key < 16)
                    .ok_or("Invalid CHIP-8 key")?;
                self.cpu.keys[key] = event.action() == "key_down";
            }
            "reset" => self.cpu = Cpu::new(&self.rom),
            _ => return Err("Unknown emulator operation".into()),
        }
        self.step += 1;
        Ok(())
    }

    fn draw(&self, frame: &mut String, runs: &mut Vec<u8>, status: &str) {
        frame.clear();
        frame.push_str(r#"{"format":"chronolog-canvas/v2","app":"chip8","width":640,"height":320,"rom":"#);
        write_quoted(frame, &self.name);
        let _ = write!(
            frame,
            r#","pc":{},"cycles":{},"step":{},"keys":["#,
            self.cpu.pc, self.cpu.cycles, self.step
        );
        let mut first = true;
        for (key, &down) in self.cpu.keys.iter().enumerate() {
            if down {
                if !first {
                    frame.push(',');
                }
                first = false;
                let _ = write!(frame, "{key}");
            }
        }
        frame.push_str(r#"],"status":"#);
        write_quoted(frame, status);
        frame.push_str(r##","ops":[{"op":"bitmap","x":0,"y":0,"w":64,"h":32,"scale":10,"palette":["#0b1020","#34d399"],"encoding":"rle1","data":""##);
        push_bitmap(frame, &self.cpu.pixels, runs);
        frame.push_str(r#""}]}"#);
        present(frame);
    }
}

fn main() {
    let rom = demo("bouncer").unwrap();
    let mut emulator = Emulator {
        cpu: Cpu::new(&rom),
        rom,
        name: "bouncer".into(),
        step: 0,
    };
    let mut frame_buf = String::with_capacity(2048);
    let mut runs_buf = Vec::with_capacity(512);
    emulator.draw(&mut frame_buf, &mut runs_buf, "");
    loop {
        wait();
        let mut saw_event = false;
        let mut last_status = String::new();
        while let Some(event) = next_event() {
            if matches!(event.signal(), "SIGTERM" | "SIGINT" | "SIGKILL") {
                return;
            }
            last_status = emulator.apply(&event).err().unwrap_or_default();
            saw_event = true;
        }
        if saw_event {
            emulator.draw(&mut frame_buf, &mut runs_buf, &last_status);
        }
    }
}
