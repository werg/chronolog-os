//! Multiplayer Deterministic Conway's Game of Life (`chronolog-canvas/v1` over `present_frame`).
//!
//! Click cells to toggle, stamp Glider/Pulsar patterns, advance generations deterministically
//! across every peer, and O(1) CoW fork the universe at any generation!

use std::fmt::Write as _;

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn await_input(timeout_ms: i32) -> i32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
    fn present_frame(ptr: *const u8, len: u32) -> i32;
}

const COLS: usize = 32;
const ROWS: usize = 18;
const CELL: usize = 20; // 640 x 360

fn find_json_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let jb = json.as_bytes();
    let kb = key.as_bytes();
    let need = kb.len() + 3;
    if jb.len() < need {
        return None;
    }
    let mut i = 0usize;
    while i + need <= jb.len() {
        if jb[i] == b'"' && jb[i + 1 + kb.len()] == b'"' && jb[i + 2 + kb.len()] == b':' && &jb[i + 1..i + 1 + kb.len()] == kb {
            return Some(json[i + need..].trim_start());
        }
        i += 1;
    }
    None
}

fn extract_str(json: &str, key: &str) -> Option<String> {
    let rest = find_json_field(json, key)?;
    let s = rest.strip_prefix('"')?;
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            return Some(s[..i].to_owned());
        }
        if bytes[i] == b'\\' {
            break;
        }
        i += 1;
    }
    let mut out = String::with_capacity(i + 16);
    out.push_str(&s[..i]);
    let mut chars = s[i..].chars();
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
    let rest = find_json_field(json, key)?;
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '-')
        .unwrap_or(rest.len());
    rest[..end].parse::<i32>().ok()
}

fn step_life_into(grid: &[bool; COLS * ROWS], next: &mut [bool; COLS * ROWS]) {
    for y in 0..ROWS {
        let up = if y == 0 { ROWS - 1 } else { y - 1 } * COLS;
        let mid = y * COLS;
        let down = if y + 1 == ROWS { 0 } else { y + 1 } * COLS;
        for x in 0..COLS {
            let left = if x == 0 { COLS - 1 } else { x - 1 };
            let right = if x + 1 == COLS { 0 } else { x + 1 };
            let n = (grid[up + left] as u8)
                + (grid[up + x] as u8)
                + (grid[up + right] as u8)
                + (grid[mid + left] as u8)
                + (grid[mid + right] as u8)
                + (grid[down + left] as u8)
                + (grid[down + x] as u8)
                + (grid[down + right] as u8);
            let alive = grid[mid + x];
            next[mid + x] = n == 3 || (alive && n == 2);
        }
    }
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

fn emit_scene(out: &mut String, grid: &[bool; COLS * ROWS], gen: u32) {
    let alive_count = grid.iter().filter(|&&c| c).count();
    out.clear();
    let _ = write!(
        out,
        "{{\"format\":\"chronolog-canvas/v1\",\"width\":640,\"height\":360,\"bg\":\"#070a10\",\"step\":{gen},\"count\":{alive_count},\"ops\":["
    );
    let mut first = true;
    let s = CELL - 4;
    for y in 0..ROWS {
        let row_base = y * COLS;
        let py = y * CELL + 2;
        for x in 0..COLS {
            if !grid[row_base + x] {
                continue;
            }
            if !first {
                out.push(',');
            }
            first = false;
            let px = x * CELL + 2;
            let _ = write!(
                out,
                "{{\"op\":\"rect\",\"x\":{px},\"y\":{py},\"w\":{s},\"h\":{s},\"fill\":\"#22d3ee\",\"stroke\":\"#0e7490\",\"width\":1}}"
            );
        }
    }
    if !first {
        out.push(',');
    }
    let _ = write!(
        out,
        "{{\"op\":\"text\",\"x\":12,\"y\":22,\"text\":\"Game of Life · gen {gen} · {alive_count} alive\",\"color\":\"#94a3b8\",\"size\":13}}]}}"
    );
    unsafe {
        present_frame(out.as_ptr(), out.len() as u32);
    }
}

fn main() {
    let mut grid = [false; COLS * ROWS];
    let mut scratch = [false; COLS * ROWS];
    stamp_glider(&mut grid, 4, 3);
    stamp_glider(&mut grid, 16, 6);
    let mut gen: u32 = 0;
    let mut frame_buf = String::with_capacity(8192);
    emit_scene(&mut frame_buf, &grid, gen);

    let mut buf = [0u8; 4096];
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
            let Ok(outer) = std::str::from_utf8(&buf[..take]) else { continue };
            if outer.contains("\"SIGTERM\"") || outer.contains("\"SIGKILL\"") {
                return;
            }
            let msg_owned = extract_str(outer, "data");
            let msg = msg_owned.as_deref().unwrap_or(outer);
            let kind = extract_str(msg, "type")
                .or_else(|| extract_str(msg, "action"))
                .unwrap_or_default();
            match kind.as_str() {
                "toggle" | "circle" | "line" => {
                    let x = extract_i32(msg, "x").or_else(|| extract_i32(msg, "x1")).unwrap_or(0);
                    let y = extract_i32(msg, "y").or_else(|| extract_i32(msg, "y1")).unwrap_or(0);
                    let cx = ((x.max(0) as usize) / CELL).min(COLS - 1);
                    let cy = ((y.max(0) as usize) / CELL).min(ROWS - 1);
                    grid[cy * COLS + cx] = !grid[cy * COLS + cx];
                    updated = true;
                }
                "step" => {
                    step_life_into(&grid, &mut scratch);
                    std::mem::swap(&mut grid, &mut scratch);
                    gen += 1;
                    updated = true;
                }
                "step10" => {
                    for _ in 0..10 {
                        step_life_into(&grid, &mut scratch);
                        std::mem::swap(&mut grid, &mut scratch);
                        gen += 1;
                    }
                    updated = true;
                }
                "play" => {
                    playing = true;
                    step_life_into(&grid, &mut scratch);
                    std::mem::swap(&mut grid, &mut scratch);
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
            step_life_into(&grid, &mut scratch);
            std::mem::swap(&mut grid, &mut scratch);
            gen += 1;
            updated = true;
        }
        if updated {
            emit_scene(&mut frame_buf, &grid, gen);
        }
    }
}
