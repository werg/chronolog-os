//! Multiplayer Canvas2D Display-List Wasm App for `chronolog/proc-tree` (`wasi-proc-v3` + Asyncify).
//!
//! Maintains a deterministic vector scene in Wasm linear memory, receives coalesced semantic
//! drawing operations via `chronolog_proc::poll_event` (`line`, `circle`, `rect`, `text`, `undo`,
//! `clear`), emits crisp retina Canvas2D display lists via `chronolog_proc::present_frame`, and
//! suspends at 0 CPU cost on `await_input(0)` — enabling true multiplayer shared canvases and
//! O(1) CoW forked canvas windows!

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

fn extract_points(json: &str) -> Vec<(i32, i32)> {
    let Some(pos) = json.find("\"points\":") else { return Vec::new() };
    let rest = &json[pos + 9..];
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

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
    out
}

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

fn sanitize_color(raw: Option<String>, fallback: &str) -> String {
    match raw {
        Some(c) if c.len() <= 24 && c.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'#' || b == b'-') => c,
        _ => fallback.to_string(),
    }
}

fn emit_scene(shapes: &[Shape], step: u32, last_author: &str) {
    let mut out = String::with_capacity(512 + shapes.len() * 96);
    out.push_str("{\"format\":\"chronolog-canvas/v1\",\"width\":640,\"height\":360,\"bg\":\"#0d1017\",\"step\":");
    out.push_str(&step.to_string());
    out.push_str(",\"count\":");
    out.push_str(&shapes.len().to_string());
    out.push_str(",\"ops\":[{\"op\":\"grid\",\"step\":24,\"color\":\"rgba(255,255,255,0.05)\"}");

    for shape in shapes {
        out.push(',');
        match shape {
            Shape::Line { x1, y1, x2, y2, color, width } => {
                out.push_str(&format!(
                    "{{\"op\":\"line\",\"x1\":{x1},\"y1\":{y1},\"x2\":{x2},\"y2\":{y2},\"color\":\"{}\",\"width\":{width}}}",
                    json_escape(color)
                ));
            }
            Shape::Polyline { points, color, width } => {
                out.push_str("{\"op\":\"polyline\",\"points\":[");
                for (i, (px, py)) in points.iter().enumerate() {
                    if i > 0 { out.push(','); }
                    out.push_str(&format!("[{px},{py}]"));
                }
                out.push_str(&format!("],\"color\":\"{}\",\"width\":{width}}}", json_escape(color)));
            }
            Shape::Circle { x, y, r, color, label } => {
                out.push_str(&format!(
                    "{{\"op\":\"circle\",\"x\":{x},\"y\":{y},\"r\":{r},\"color\":\"{}\",\"fill\":\"{}\",\"label\":\"{}\"}}",
                    json_escape(color),
                    json_escape(color),
                    json_escape(label)
                ));
            }
            Shape::Rect { x, y, w, h, color } => {
                out.push_str(&format!(
                    "{{\"op\":\"rect\",\"x\":{x},\"y\":{y},\"w\":{w},\"h\":{h},\"color\":\"{}\",\"fill\":\"{}\"}}",
                    json_escape(color),
                    json_escape(color)
                ));
            }
            Shape::Text { x, y, text, color } => {
                out.push_str(&format!(
                    "{{\"op\":\"text\",\"x\":{x},\"y\":{y},\"text\":\"{}\",\"color\":\"{}\"}}",
                    json_escape(text),
                    json_escape(color)
                ));
            }
        }
    }

    let hud = if last_author.is_empty() {
        format!("canvas-paint · {} shapes · step {}", shapes.len(), step)
    } else {
        format!("canvas-paint · {} shapes · step {} · last: {}", shapes.len(), step, last_author)
    };
    out.push_str(&format!(
        ",{{\"op\":\"text\",\"x\":12,\"y\":22,\"text\":\"{}\",\"color\":\"#94a3b8\"}}]}}",
        json_escape(&hud)
    ));

    let bytes = out.as_bytes();
    unsafe {
        let _ = present_frame(bytes.as_ptr(), bytes.len() as u32);
    }
}

fn main() {
    let mut shapes: Vec<Shape> = Vec::new();
    let mut step: u32 = 0;
    let mut last_author = String::new();
    let mut ev_buf = [0u8; 4096];

    // Present initial canvas immediately on spawn
    emit_scene(&shapes, step, &last_author);

    loop {
        while unsafe { await_input(0) } == 0 {}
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
            if let Some(a) = extract_str(outer, "author") {
                last_author = a.chars().take(16).collect();
            }
            // Outer event from chronolog_proc.poll_event is {"kind":"message","data":"{...}","author":...}
            let payload = extract_str(outer, "data").unwrap_or_else(|| outer.to_string());
            let kind = extract_str(&payload, "type").unwrap_or_default();
            match kind.as_str() {
                "line" => {
                    let x1 = extract_i32(&payload, "x1").unwrap_or(0).clamp(0, 640);
                    let y1 = extract_i32(&payload, "y1").unwrap_or(0).clamp(0, 360);
                    let x2 = extract_i32(&payload, "x2").unwrap_or(x1).clamp(0, 640);
                    let y2 = extract_i32(&payload, "y2").unwrap_or(y1).clamp(0, 360);
                    let width = extract_i32(&payload, "width").unwrap_or(3).clamp(1, 24);
                    let color = sanitize_color(extract_str(&payload, "color"), "#f59e0b");
                    if shapes.len() >= 256 {
                        shapes.remove(0);
                    }
                    shapes.push(Shape::Line { x1, y1, x2, y2, color, width });
                    step += 1;
                }
                "polyline" => {
                    let points = extract_points(&payload);
                    if points.len() >= 2 {
                        let width = extract_i32(&payload, "width").unwrap_or(3).clamp(1, 24);
                        let color = sanitize_color(extract_str(&payload, "color"), "#f59e0b");
                        if shapes.len() >= 256 {
                            shapes.remove(0);
                        }
                        shapes.push(Shape::Polyline { points, color, width });
                        step += 1;
                    }
                }
                "circle" => {
                    let x = extract_i32(&payload, "x").unwrap_or(320).clamp(0, 640);
                    let y = extract_i32(&payload, "y").unwrap_or(180).clamp(0, 360);
                    let r = extract_i32(&payload, "r").unwrap_or(16).clamp(2, 120);
                    let color = sanitize_color(extract_str(&payload, "color"), "#34d399");
                    let label = extract_str(&payload, "label").unwrap_or_default().chars().take(24).collect();
                    if shapes.len() >= 256 {
                        shapes.remove(0);
                    }
                    shapes.push(Shape::Circle { x, y, r, color, label });
                    step += 1;
                }
                "rect" => {
                    let x = extract_i32(&payload, "x").unwrap_or(40).clamp(0, 640);
                    let y = extract_i32(&payload, "y").unwrap_or(40).clamp(0, 360);
                    let w = extract_i32(&payload, "w").unwrap_or(64).clamp(4, 640);
                    let h = extract_i32(&payload, "h").unwrap_or(40).clamp(4, 360);
                    let color = sanitize_color(extract_str(&payload, "color"), "#38bdf8");
                    if shapes.len() >= 256 {
                        shapes.remove(0);
                    }
                    shapes.push(Shape::Rect { x, y, w, h, color });
                    step += 1;
                }
                "text" => {
                    let x = extract_i32(&payload, "x").unwrap_or(24).clamp(0, 640);
                    let y = extract_i32(&payload, "y").unwrap_or(64).clamp(0, 360);
                    let text: String = extract_str(&payload, "text").unwrap_or_default().chars().take(80).collect();
                    let color = sanitize_color(extract_str(&payload, "color"), "#f8fafc");
                    if shapes.len() >= 256 {
                        shapes.remove(0);
                    }
                    shapes.push(Shape::Text { x, y, text, color });
                    step += 1;
                }
                "undo" => {
                    shapes.pop();
                    step += 1;
                }
                "clear" => {
                    shapes.clear();
                    step += 1;
                }
                _ => {}
            }
            emit_scene(&shapes, step, &last_author);
        }
    }
}
