//! Practical Multiplayer Data & CSV Explorer (`chronolog-view/v1` over `present_frame`).
//!
//! Demonstrates how Wasm apps can drive rich, native, accessible HTML dashboards (KPI metrics,
//! SVG bar charts, interactive forms, and sortable tables) without painting raw Canvas pixels,
//! while remaining 100% deterministic, multiplayer, and O(1) CoW forkable!

use std::fmt::Write as _;
use std::fs;

#[link(wasm_import_module = "chronolog_proc")]
extern "C" {
    fn await_input(timeout_ms: i32) -> i32;
    fn poll_event(out_ptr: *mut u8, out_cap: u32) -> i32;
    fn present_frame(ptr: *const u8, len: u32) -> i32;
}

#[derive(Clone)]
struct Row {
    region: String,
    product: String,
    revenue: i64,
    units: i64,
}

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

fn extract_i64(json: &str, key: &str) -> Option<i64> {
    if let Some(s) = extract_str(json, key) {
        if let Ok(n) = s.trim().parse::<i64>() {
            return Some(n);
        }
    }
    let rest = find_json_field(json, key)?;
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '-')
        .unwrap_or(rest.len());
    rest[..end].parse::<i64>().ok()
}

fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle.as_bytes();
    if nb.is_empty() {
        return true;
    }
    if nb.len() > hb.len() {
        return false;
    }
    hb.windows(nb.len()).any(|w| w.eq_ignore_ascii_case(nb))
}

fn default_rows() -> Vec<Row> {
    vec![
        Row { region: "NA".into(), product: "Wasm Edge".into(), revenue: 4200, units: 35 },
        Row { region: "EU".into(), product: "Wasm Edge".into(), revenue: 3600, units: 30 },
        Row { region: "APAC".into(), product: "Sync Log".into(), revenue: 5100, units: 51 },
        Row { region: "NA".into(), product: "Sync Log".into(), revenue: 2900, units: 29 },
        Row { region: "EU".into(), product: "CAS Vault".into(), revenue: 4700, units: 19 },
        Row { region: "APAC".into(), product: "CAS Vault".into(), revenue: 3100, units: 14 },
    ]
}

fn parse_csv(text: &str) -> Vec<Row> {
    let mut rows = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cols: Vec<&str> = trimmed.split(',').map(|s| s.trim()).collect();
        if cols.len() < 4 {
            continue;
        }
        if idx == 0 && cols[2].parse::<i64>().is_err() {
            continue;
        }
        let revenue = cols[2].parse::<i64>().unwrap_or(0);
        let units = cols[3].parse::<i64>().unwrap_or(0);
        rows.push(Row {
            region: cols[0].to_string(),
            product: cols[1].to_string(),
            revenue,
            units,
        });
    }
    rows
}

fn push_xml_escaped(out: &mut String, s: &str) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c if (c as u32) < 0x20 => {}
            c => out.push(c),
        }
    }
}

fn build_bar_svg_into(svg: &mut String, filtered: &[&Row]) {
    let mut buckets: Vec<(&str, i64)> = Vec::new();
    for r in filtered {
        if let Some((_, sum)) = buckets.iter_mut().find(|(k, _)| *k == r.region.as_str()) {
            *sum += r.revenue;
        } else {
            buckets.push((r.region.as_str(), r.revenue));
        }
    }
    buckets.sort_by(|a, b| a.0.cmp(b.0));
    let max_val = buckets.iter().map(|(_, v)| *v).max().unwrap_or(1).max(1);
    let width = 520;
    let height = 136;
    svg.clear();
    let _ = write!(
        svg,
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 {width} {height}' width='{width}' height='{height}'><rect width='100%' height='100%' fill='#070a10'/>"
    );
    let colors = ["#f59e0b", "#22d3ee", "#34d399", "#a78bfa", "#fb7185"];
    let count = buckets.len().max(1);
    let slot = (width - 40) / count;
    let bar_w = (slot * 2 / 3).clamp(24, 90);
    for (i, (label, val)) in buckets.iter().enumerate() {
        let bar_h = ((*val as f64 / max_val as f64) * 84.0).round() as i32;
        let x = 20 + (i * slot) as i32 + ((slot as i32 - bar_w as i32) / 2);
        let y = 104 - bar_h;
        let color = colors[i % colors.len()];
        let cx = x + (bar_w as i32) / 2;
        let _ = write!(
            svg,
            "<rect x='{x}' y='{y}' width='{bar_w}' height='{bar_h}' rx='4' fill='{color}'/><text x='{cx}' y='{}' fill='#e2e8f0' font-size='11' font-family='monospace' text-anchor='middle'>${val}</text><text x='{cx}' y='124' fill='#94a3b8' font-size='11' font-family='monospace' text-anchor='middle'>",
            (y - 5).max(12)
        );
        push_xml_escaped(svg, label);
        svg.push_str("</text>");
    }
    svg.push_str("</svg>");
}

fn emit_view(view: &mut String, svg: &mut String, rows: &[Row], filter_region: &str, filter_query: &str, step: u32, note: &str) {
    let filtered: Vec<&Row> = rows
        .iter()
        .filter(|r| {
            let reg_ok = filter_region.is_empty() || filter_region == "ALL" || r.region.eq_ignore_ascii_case(filter_region);
            let q_ok = filter_query.is_empty()
                || contains_ignore_ascii_case(&r.product, filter_query)
                || contains_ignore_ascii_case(&r.region, filter_query);
            reg_ok && q_ok
        })
        .collect();

    let total_rev: i64 = filtered.iter().map(|r| r.revenue).sum();
    let total_units: i64 = filtered.iter().map(|r| r.units).sum();
    let avg_rev = if filtered.is_empty() { 0 } else { total_rev / (filtered.len() as i64) };
    build_bar_svg_into(svg, &filtered);

    view.clear();
    let _ = write!(
        view,
        concat!(
            "{{\"format\":\"chronolog-view/v1\",\"step\":{step},\"count\":{count},\"root\":{{",
            "\"type\":\"stack\",\"children\":[",
              "{{\"type\":\"row\",\"children\":[",
                "{{\"type\":\"heading\",\"level\":3,\"text\":\"Data Explorer (Wasm chronolog-view/v1)\"}},",
                "{{\"type\":\"badge\",\"tone\":\"info\",\"text\":\"step {step}\"}},",
                "{{\"type\":\"badge\",\"tone\":\"ok\",\"text\":\""
        ),
        step = step,
        count = filtered.len(),
    );
    push_json_escaped(view, note);
    let _ = write!(
        view,
        concat!(
                "\"}}",
              "]}},",
              "{{\"type\":\"metrics\",\"items\":[",
                "{{\"label\":\"Total Revenue\",\"value\":\"${total_rev}\"}},",
                "{{\"label\":\"Total Units\",\"value\":\"{total_units}\"}},",
                "{{\"label\":\"Avg / Row\",\"value\":\"${avg_rev}\"}},",
                "{{\"label\":\"Rows\",\"value\":\"{count}/{total_rows}\"}}",
              "]}},",
              "{{\"type\":\"card\",\"title\":\"Revenue by Region (Wasm SVG)\",\"children\":[",
                "{{\"type\":\"svg\",\"svg\":\""
        ),
        total_rev = total_rev,
        total_units = total_units,
        avg_rev = avg_rev,
        count = filtered.len(),
        total_rows = rows.len(),
    );
    push_json_escaped(view, svg);
    view.push_str(concat!(
                "\"}",
              "]},",
              "{\"type\":\"row\",\"children\":[",
                "{\"type\":\"button\",\"label\":\"All Regions\",\"action\":\"filter\",\"payload\":{\"region\":\"ALL\",\"query\":\"\"}},",
                "{\"type\":\"button\",\"label\":\"NA\",\"action\":\"filter\",\"payload\":{\"region\":\"NA\"}},",
                "{\"type\":\"button\",\"label\":\"EU\",\"action\":\"filter\",\"payload\":{\"region\":\"EU\"}},",
                "{\"type\":\"button\",\"label\":\"APAC\",\"action\":\"filter\",\"payload\":{\"region\":\"APAC\"}},",
                "{\"type\":\"button\",\"label\":\"Load /mnt/shared/sales.csv\",\"action\":\"load_csv\",\"payload\":{\"path\":\"/mnt/shared/sales.csv\"}},",
                "{\"type\":\"button\",\"label\":\"Export CSV\",\"action\":\"export_csv\",\"payload\":{\"path\":\"/mnt/shared/sales-export.csv\"}},",
                "{\"type\":\"button\",\"label\":\"Reset\",\"action\":\"reset\"}",
              "]},",
              "{\"type\":\"form\",\"action\":\"filter\",\"submitLabel\":\"Search\",\"fields\":[",
                "{\"name\":\"query\",\"label\":\"Search\",\"placeholder\":\"Filter product or region…\",\"value\":\""
    ));
    push_json_escaped(view, filter_query);
    view.push_str(concat!(
                "\"}",
              "]},",
              "{\"type\":\"card\",\"title\":\"Add Row (Shared or Forked What-If)\",\"children\":[",
                "{\"type\":\"form\",\"action\":\"add_row\",\"submitLabel\":\"Add Row\",\"fields\":[",
                  "{\"name\":\"region\",\"label\":\"Region\",\"kind\":\"select\",\"value\":\"NA\",\"options\":[\"NA\",\"EU\",\"APAC\"]},",
                  "{\"name\":\"product\",\"label\":\"Product\",\"placeholder\":\"Edge Pro\",\"value\":\"Edge Pro\"},",
                  "{\"name\":\"revenue\",\"label\":\"Revenue\",\"kind\":\"number\",\"value\":\"2500\"},",
                  "{\"name\":\"units\",\"label\":\"Units\",\"kind\":\"number\",\"value\":\"20\"}",
                "]}",
              "]},",
              "{\"type\":\"table\",\"columns\":[\"Region\",\"Product\",\"Revenue\",\"Units\"],\"rows\":["
    ));
    for (i, r) in filtered.iter().enumerate() {
        if i > 0 {
            view.push(',');
        }
        view.push_str("[\"");
        push_json_escaped(view, &r.region);
        view.push_str("\",\"");
        push_json_escaped(view, &r.product);
        let _ = write!(view, "\",{},{}]", r.revenue, r.units);
    }
    view.push_str("]}]}}");

    unsafe {
        present_frame(view.as_ptr(), view.len() as u32);
    }
}

fn main() {
    let mut rows = match fs::read_to_string("/mnt/shared/sales.csv") {
        Ok(csv) => {
            let parsed = parse_csv(&csv);
            if parsed.is_empty() { default_rows() } else { parsed }
        }
        Err(_) => default_rows(),
    };
    let mut filter_region = String::from("ALL");
    let mut filter_query = String::new();
    let mut step: u32 = 0;
    let mut note = String::from("ready");
    let mut view_buf = String::with_capacity(4096);
    let mut svg_buf = String::with_capacity(1024);

    emit_view(&mut view_buf, &mut svg_buf, &rows, &filter_region, &filter_query, step, &note);

    let mut buf = [0u8; 8192];
    loop {
        unsafe {
            await_input(0);
        }
        let mut updated = false;
        loop {
            let n = unsafe { poll_event(buf.as_mut_ptr(), buf.len() as u32) };
            if n <= 0 {
                break;
            }
            let take = (n as usize).min(buf.len());
            let Ok(outer) = std::str::from_utf8(&buf[..take]) else { continue };
            if outer.contains("\"SIGTERM\"") || outer.contains("\"SIGKILL\"") {
                return;
            }
            let msg_owned = extract_str(outer, "data");
            let msg = msg_owned.as_deref().unwrap_or(outer);
            let action = extract_str(msg, "action")
                .or_else(|| extract_str(msg, "type"))
                .unwrap_or_default();

            match action.as_str() {
                "filter" => {
                    if let Some(r) = extract_str(msg, "region") {
                        filter_region = r;
                    }
                    if let Some(q) = extract_str(msg, "query") {
                        filter_query = q;
                    }
                    step += 1;
                    note = if filter_query.is_empty() {
                        format!("filter:{filter_region}")
                    } else {
                        format!("filter:{filter_region} q:{filter_query}")
                    };
                    updated = true;
                }
                "add_row" => {
                    let region = extract_str(msg, "region").unwrap_or_else(|| "NA".into());
                    let product = extract_str(msg, "product").unwrap_or_else(|| "New Item".into());
                    let revenue = extract_i64(msg, "revenue").unwrap_or(1000);
                    let units = extract_i64(msg, "units").unwrap_or(10);
                    rows.push(Row { region, product, revenue, units });
                    step += 1;
                    note = format!("+1 row ({} total)", rows.len());
                    updated = true;
                }
                "load_csv" => {
                    let path = extract_str(msg, "path").unwrap_or_else(|| "/mnt/shared/sales.csv".into());
                    match fs::read_to_string(&path) {
                        Ok(csv) => {
                            let parsed = parse_csv(&csv);
                            if !parsed.is_empty() {
                                rows = parsed;
                                step += 1;
                                note = format!("loaded {} rows", rows.len());
                            } else {
                                note = String::from("csv empty");
                            }
                        }
                        Err(_) => {
                            note = format!("not found: {path}");
                        }
                    }
                    updated = true;
                }
                "export_csv" => {
                    let path = extract_str(msg, "path").unwrap_or_else(|| "/mnt/shared/sales-export.csv".into());
                    let mut csv = String::with_capacity(32 + rows.len() * 32);
                    csv.push_str("region,product,revenue,units\n");
                    for r in &rows {
                        let _ = writeln!(csv, "{},{},{},{}", r.region, r.product, r.revenue, r.units);
                    }
                    match fs::write(&path, &csv) {
                        Ok(()) => {
                            step += 1;
                            note = format!("exported {} rows -> {path}", rows.len());
                        }
                        Err(_) => {
                            note = format!("export failed: {path}");
                        }
                    }
                    updated = true;
                }
                "reset" => {
                    rows = default_rows();
                    filter_region = String::from("ALL");
                    filter_query.clear();
                    step += 1;
                    note = String::from("reset");
                    updated = true;
                }
                _ => {}
            }
        }
        if updated {
            emit_view(&mut view_buf, &mut svg_buf, &rows, &filter_region, &filter_query, step, &note);
        }
    }
}
