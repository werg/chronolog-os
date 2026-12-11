//! Multiplayer Canvas2D Display-List Wasm App for `chronolog/proc-tree` (`wasi-proc-v3` + Asyncify).
//!
//! Maintains a deterministic vector scene in Wasm linear memory, receives coalesced semantic
//! drawing operations via `chronolog_proc::poll_event` (`line`, `circle`, `rect`, `text`, `undo`,
//! `clear`), emits crisp retina Canvas2D display lists via `chronolog_proc::present_frame`, and
//! suspends at 0 CPU cost on `await_input(0)` — enabling true multiplayer shared canvases and
//! O(1) CoW forked canvas windows!

use std::collections::VecDeque;
use std::fmt::Write as _;

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn await_input(timeout_ms: i32) -> i32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
    fn present_frame(ptr: *const u8, len: u32) -> i32;
}

enum Shape {
    Line { x1: i32, y1: i32, x2: i32, y2: i32, color: String, width: i32 },
    Polyline { points: Vec<(i32, i32)>, color: String, width: i32 },
    Circle { x: i32, y: i32, r: i32, color: String, label: String },
    Rect { x: i32, y: i32, w: i32, h: i32, color: String },
    Text { x: i32, y: i32, text: String, color: String },
}

fn find_json_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let jb = json.as_bytes();
    let kb = key.as_bytes();
    let need = kb.len() + 3; // "key":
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

fn extract_points(json: &str) -> Vec<(i32, i32)> {
    let Some(rest) = find_json_field(json, "points") else { return Vec::new() };
    let Some(open) = rest.find('[') else { return Vec::new() };
    let mut pts = Vec::new();
    let bytes = rest[open + 1..].as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && pts.len() < 48 {
        if bytes[i] == b']' {
            break;
        }
        if bytes[i] == b'[' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end] != b']' {
                end += 1;
            }
            if let Ok(pair) = std::str::from_utf8(&bytes[start..end]) {
                let mut nums = pair.split(',').filter_map(|s| s.trim().parse::<i32>().ok());
                if let (Some(x), Some(y)) = (nums.next(), nums.next()) {
                    pts.push((x.clamp(0, 640), y.clamp(0, 360)));
                }
            }
            i = (end + 1).min(bytes.len());
        } else {
            i += 1;
        }
    }
    pts
}

fn push_json_escaped(out: &mut String, s: &str) {
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'"' || b == b'\\' || b < 0x20 {
            if i > start {
                out.push_str(&s[start..i]);
            }
            match b {
                b'"' => out.push_str("\\\""),
                b'\\' => out.push_str("\\\\"),
                b'\n' => out.push_str("\\n"),
                b'\r' => out.push_str("\\r"),
                b'\t' => out.push_str("\\t"),
                _ => {}
            }
            start = i + 1;
        }
    }
    if start < bytes.len() {
        out.push_str(&s[start..]);
    }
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

fn sanitize_color(raw: Option<String>, fallback: &str) -> String {
    match raw {
        Some(c) if c.len() <= 24 && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'#' || b == b'-') => c,
        _ => fallback.to_string(),
    }
}

fn emit_scene(out: &mut String, shapes: &VecDeque<Shape>, step: u32, last_author: &str) {
    out.clear();
    let _ = write!(
        out,
        "{{\"format\":\"chronolog-canvas/v1\",\"width\":640,\"height\":360,\"bg\":\"#0d1017\",\"step\":{step},\"count\":{},\"ops\":[{{\"op\":\"grid\",\"step\":24,\"color\":\"rgba(255,255,255,0.05)\"}}",
        shapes.len()
    );

    for shape in shapes {
        out.push(',');
        match shape {
            Shape::Line { x1, y1, x2, y2, color, width } => {
                let _ = write!(out, "{{\"op\":\"line\",\"x1\":{x1},\"y1\":{y1},\"x2\":{x2},\"y2\":{y2},\"color\":\"");
                push_json_escaped(out, color);
                let _ = write!(out, "\",\"width\":{width}}}");
            }
            Shape::Polyline { points, color, width } => {
                out.push_str("{\"op\":\"polyline\",\"points\":[");
                for (i, (px, py)) in points.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    let _ = write!(out, "[{px},{py}]");
                }
                out.push_str("],\"color\":\"");
                push_json_escaped(out, color);
                let _ = write!(out, "\",\"width\":{width}}}");
            }
            Shape::Circle { x, y, r, color, label } => {
                let _ = write!(out, "{{\"op\":\"circle\",\"x\":{x},\"y\":{y},\"r\":{r},\"color\":\"");
                push_json_escaped(out, color);
                out.push_str("\",\"fill\":\"");
                push_json_escaped(out, color);
                out.push_str("\",\"label\":\"");
                push_json_escaped(out, label);
                out.push_str("\"}");
            }
            Shape::Rect { x, y, w, h, color } => {
                let _ = write!(out, "{{\"op\":\"rect\",\"x\":{x},\"y\":{y},\"w\":{w},\"h\":{h},\"color\":\"");
                push_json_escaped(out, color);
                out.push_str("\",\"fill\":\"");
                push_json_escaped(out, color);
                out.push_str("\"}");
            }
            Shape::Text { x, y, text, color } => {
                let _ = write!(out, "{{\"op\":\"text\",\"x\":{x},\"y\":{y},\"text\":\"");
                push_json_escaped(out, text);
                out.push_str("\",\"color\":\"");
                push_json_escaped(out, color);
                out.push_str("\"}");
            }
        }
    }

    let _ = write!(out, ",{{\"op\":\"text\",\"x\":12,\"y\":22,\"text\":\"canvas-paint · {} shapes · step {step}", shapes.len());
    if !last_author.is_empty() {
        out.push_str(" · last: ");
        push_json_escaped(out, last_author);
    }
    out.push_str("\",\"color\":\"#94a3b8\"}]}");

    let bytes = out.as_bytes();
    unsafe {
        let _ = present_frame(bytes.as_ptr(), bytes.len() as u32);
    }
}

fn push_shape(shapes: &mut VecDeque<Shape>, shape: Shape) {
    if shapes.len() >= 256 {
        shapes.pop_front();
    }
    shapes.push_back(shape);
}

fn main() {
    let mut shapes: VecDeque<Shape> = VecDeque::with_capacity(64);
    let mut step: u32 = 0;
    let mut last_author = String::new();
    let mut ev_buf = [0u8; 4096];
    let mut frame_buf = String::with_capacity(2048);

    // Present initial canvas immediately on spawn
    emit_scene(&mut frame_buf, &shapes, step, &last_author);

    loop {
        while unsafe { await_input(0) } == 0 {}
        let mut saw_event = false;
        loop {
            let n = unsafe { poll_event(ev_buf.as_mut_ptr(), ev_buf.len() as u32) };
            if n <= 0 {
                break;
            }
            let take = (n as usize).min(ev_buf.len());
            let Ok(outer) = std::str::from_utf8(&ev_buf[..take]) else { continue };
            if outer.contains("\"SIGTERM\"") || outer.contains("\"SIGKILL\"") {
                return;
            }
            saw_event = true;
            if let Some(a) = extract_str(outer, "author") {
                last_author = a.chars().take(16).collect();
            }
            // Outer event from chronolog_proc.poll_event is {"kind":"message","data":"{...}","author":...}
            let payload_owned = extract_str(outer, "data");
            let payload = payload_owned.as_deref().unwrap_or(outer);
            let kind = extract_str(payload, "type").unwrap_or_default();
            match kind.as_str() {
                "line" => {
                    let x1 = extract_i32(payload, "x1").unwrap_or(0).clamp(0, 640);
                    let y1 = extract_i32(payload, "y1").unwrap_or(0).clamp(0, 360);
                    let x2 = extract_i32(payload, "x2").unwrap_or(x1).clamp(0, 640);
                    let y2 = extract_i32(payload, "y2").unwrap_or(y1).clamp(0, 360);
                    let width = extract_i32(payload, "width").unwrap_or(3).clamp(1, 24);
                    let color = sanitize_color(extract_str(payload, "color"), "#f59e0b");
                    push_shape(&mut shapes, Shape::Line { x1, y1, x2, y2, color, width });
                    step += 1;
                }
                "polyline" => {
                    let points = extract_points(payload);
                    if points.len() >= 2 {
                        let width = extract_i32(payload, "width").unwrap_or(3).clamp(1, 24);
                        let color = sanitize_color(extract_str(payload, "color"), "#f59e0b");
                        push_shape(&mut shapes, Shape::Polyline { points, color, width });
                        step += 1;
                    }
                }
                "circle" => {
                    let x = extract_i32(payload, "x").unwrap_or(320).clamp(0, 640);
                    let y = extract_i32(payload, "y").unwrap_or(180).clamp(0, 360);
                    let r = extract_i32(payload, "r").unwrap_or(16).clamp(2, 120);
                    let color = sanitize_color(extract_str(payload, "color"), "#34d399");
                    let label = extract_str(payload, "label").unwrap_or_default().chars().take(24).collect();
                    push_shape(&mut shapes, Shape::Circle { x, y, r, color, label });
                    step += 1;
                }
                "rect" => {
                    let x = extract_i32(payload, "x").unwrap_or(40).clamp(0, 640);
                    let y = extract_i32(payload, "y").unwrap_or(40).clamp(0, 360);
                    let w = extract_i32(payload, "w").unwrap_or(64).clamp(4, 640);
                    let h = extract_i32(payload, "h").unwrap_or(40).clamp(4, 360);
                    let color = sanitize_color(extract_str(payload, "color"), "#38bdf8");
                    push_shape(&mut shapes, Shape::Rect { x, y, w, h, color });
                    step += 1;
                }
                "text" => {
                    let x = extract_i32(payload, "x").unwrap_or(24).clamp(0, 640);
                    let y = extract_i32(payload, "y").unwrap_or(64).clamp(0, 360);
                    let text: String = extract_str(payload, "text").unwrap_or_default().chars().take(80).collect();
                    let color = sanitize_color(extract_str(payload, "color"), "#f8fafc");
                    push_shape(&mut shapes, Shape::Text { x, y, text, color });
                    step += 1;
                }
                "undo" => {
                    shapes.pop_back();
                    step += 1;
                }
                "clear" => {
                    shapes.clear();
                    step += 1;
                }
                _ => {}
            }
        }
        if saw_event {
            emit_scene(&mut frame_buf, &shapes, step, &last_author);
        }
    }
}
