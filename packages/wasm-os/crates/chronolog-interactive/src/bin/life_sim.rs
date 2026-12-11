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

fn stamp_pulsar(grid: &mut [bool; COLS * ROWS], ox: usize, oy: usize) {
    // Period-3 pulsar centered around (ox, oy)
    const OFFSETS: &[(usize, usize)] = &[
        (2, 0), (3, 0), (4, 0), (8, 0), (9, 0), (10, 0),
        (0, 2), (5, 2), (7, 2), (12, 2),
        (0, 3), (5, 3), (7, 3), (12, 3),
        (0, 4), (5, 4), (7, 4), (12, 4),
        (2, 5), (3, 5), (4, 5), (8, 5), (9, 5), (10, 5),
        (2, 7), (3, 7), (4, 7), (8, 7), (9, 7), (10, 7),
        (0, 8), (5, 8), (7, 8), (12, 8),
        (0, 9), (5, 9), (7, 9), (12, 9),
        (0, 10), (5, 10), (7, 10), (12, 10),
        (2, 12), (3, 12), (4, 12), (8, 12), (9, 12), (10, 12),
    ];
    for &(dx, dy) in OFFSETS {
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
    let mut playing = false;
    loop {
        let wake = unsafe { await_input(if playing { 800 } else { 0 }) };
        let mut saw_event = false;
        let mut updated = false;
        loop {
            let n = unsafe { poll_event(buf.as_mut_ptr(), buf.len() as u32) };
            if n <= 0 {
                break;
            }
            saw_event = true;
            let take = (n as usize).min(buf.len());
            let outer = String::from_utf8_lossy(&buf[..take]).to_string();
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
                    updated = true;
                }
                "step" => {
                    grid = step_life(&grid);
                    gen += 1;
                    updated = true;
                }
                "step10" => {
                    for _ in 0..10 {
                        grid = step_life(&grid);
                        gen += 1;
                    }
                    updated = true;
                }
                "play" => {
                    playing = true;
                    grid = step_life(&grid);
                    gen += 1;
                    updated = true;
                }
                "pause" => {
                    playing = false;
                    updated = true;
                }
                "glider" => {
                    stamp_glider(&mut grid, (gen as usize * 3 + 5) % (COLS - 4), (gen as usize * 2 + 2) % (ROWS - 4));
                    updated = true;
                }
                "pulsar" => {
                    stamp_pulsar(&mut grid, 9, 2);
                    updated = true;
                }
                "clear" => {
                    grid = [false; COLS * ROWS];
                    gen = 0;
                    playing = false;
                    updated = true;
                }
                _ => {}
            }
        }
        if !saw_event && playing && wake >= 0 {
            grid = step_life(&grid);
            gen += 1;
            updated = true;
        }
        if updated {
            emit_scene(&grid, gen);
        }
    }
}
