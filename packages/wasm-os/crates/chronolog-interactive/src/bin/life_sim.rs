//! Multiplayer Deterministic Conway's Game of Life (`chronolog-canvas/v1` over `present_frame`).
//!
//! Click cells to toggle, stamp Glider/Pulsar patterns, advance generations deterministically
//! across every peer, and O(1) CoW fork the universe at any generation!

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn await_input(timeout_ms: i32) -> i32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
    fn present_frame(ptr: *const u8, len: u32) -> i32;
}

const COLS: usize = 32;
const ROWS: usize = 18;
const CELL: usize = 20; // 640 x 360

fn extract_str(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    if !rest.starts_with('"') {
        return None;
    }
    let mut out = String::new();
    let mut chars = rest[1..].chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(esc) = chars.next() {
                match esc {
                    '"' => out.push('"'),
                    '\\' => out.push('\\'),
                    'n' => out.push('\n'),
                    'r' => out.push('\r'),
                    't' => out.push('\t'),
                    other => out.push(other),
                }
            }
        } else if c == '"' {
            return Some(out);
        } else {
            out.push(c);
        }
    }
    None
}

fn extract_i32(json: &str, key: &str) -> Option<i32> {
    let needle = format!("\"{key}\":");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '-')
        .unwrap_or(rest.len());
    rest[..end].parse::<i32>().ok()
}

fn step_life(grid: &[bool; COLS * ROWS]) -> [bool; COLS * ROWS] {
    let mut next = [false; COLS * ROWS];
    for y in 0..ROWS {
        for x in 0..COLS {
            let mut n = 0u8;
            for dy in [ROWS - 1, 0, 1] {
                for dx in [COLS - 1, 0, 1] {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let nx = (x + dx) % COLS;
                    let ny = (y + dy) % ROWS;
                    if grid[ny * COLS + nx] {
                        n += 1;
                    }
                }
            }
            let alive = grid[y * COLS + x];
            next[y * COLS + x] = matches!((alive, n), (true, 2 | 3) | (false, 3));
        }
    }
    next
}

fn stamp_glider(grid: &mut [bool; COLS * ROWS], ox: usize, oy: usize) {
    for (dx, dy) in [(1, 0), (2, 1), (0, 2), (1, 2), (2, 2)] {
        grid[((oy + dy) % ROWS) * COLS + ((ox + dx) % COLS)] = true;
    }
}

fn emit_scene(grid: &[bool; COLS * ROWS], gen: u32) {
    let alive_count = grid.iter().filter(|&&c| c).count();
    let mut out = String::with_capacity(512 + alive_count * 64);
    out.push_str("{\"format\":\"chronolog-canvas/v1\",\"width\":640,\"height\":360,\"bg\":\"#070a10\",\"step\":");
    out.push_str(&gen.to_string());
    out.push_str(",\"count\":");
    out.push_str(&alive_count.to_string());
    out.push_str(",\"ops\":[");
    let mut first = true;
    for y in 0..ROWS {
        for x in 0..COLS {
            if !grid[y * COLS + x] {
                continue;
            }
            if !first {
                out.push(',');
            }
            first = false;
            let px = x * CELL + 2;
            let py = y * CELL + 2;
            let s = CELL - 4;
            out.push_str(&format!(
                "{{\"op\":\"rect\",\"x\":{px},\"y\":{py},\"w\":{s},\"h\":{s},\"fill\":\"#22d3ee\",\"stroke\":\"#0e7490\",\"width\":1}}"
            ));
        }
    }
    if !first {
        out.push(',');
    }
    out.push_str(&format!(
        "{{\"op\":\"text\",\"x\":12,\"y\":22,\"text\":\"Game of Life · gen {gen} · {alive_count} alive\",\"color\":\"#94a3b8\",\"size\":13}}"
    ));
    out.push_str("]}");
    unsafe {
        present_frame(out.as_ptr(), out.len() as u32);
    }
}

fn main() {
    let mut grid = [false; COLS * ROWS];
    stamp_glider(&mut grid, 4, 3);
    stamp_glider(&mut grid, 16, 6);
    let mut gen: u32 = 0;
    emit_scene(&grid, gen);

    let mut buf = vec![0u8; 4096];
    loop {
        unsafe {
            await_input(0);
        }
        let n = unsafe { poll_event(buf.as_mut_ptr(), buf.len() as u32) };
        if n <= 0 {
            continue;
        }
        let outer = String::from_utf8_lossy(&buf[..n as usize]).to_string();
        if outer.contains("\"SIGTERM\"") || outer.contains("\"SIGKILL\"") {
            return;
        }
        let msg = extract_str(&outer, "data").unwrap_or(outer);
        let kind = extract_str(&msg, "type")
            .or_else(|| extract_str(&msg, "action"))
            .unwrap_or_default();
        match kind.as_str() {
            "toggle" | "circle" | "line" => {
                let x = extract_i32(&msg, "x").or_else(|| extract_i32(&msg, "x1")).unwrap_or(0);
                let y = extract_i32(&msg, "y").or_else(|| extract_i32(&msg, "y1")).unwrap_or(0);
                let cx = ((x.max(0) as usize) / CELL).min(COLS - 1);
                let cy = ((y.max(0) as usize) / CELL).min(ROWS - 1);
                grid[cy * COLS + cx] = !grid[cy * COLS + cx];
            }
            "step" => {
                grid = step_life(&grid);
                gen += 1;
            }
            "step10" => {
                for _ in 0..10 {
                    grid = step_life(&grid);
                    gen += 1;
                }
            }
            "glider" => {
                stamp_glider(&mut grid, (gen as usize * 3 + 5) % (COLS - 4), (gen as usize * 2 + 2) % (ROWS - 4));
            }
            "clear" => {
                grid = [false; COLS * ROWS];
                gen = 0;
            }
            _ => continue,
        }
        emit_scene(&grid, gen);
    }
}
