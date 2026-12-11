//! Practical Multiplayer Data & CSV Explorer (`chronolog-view/v1` over `present_frame`).
//!
//! Demonstrates how Wasm apps can drive rich, native, accessible HTML dashboards (KPI metrics,
//! SVG bar charts, interactive forms, and sortable tables) without painting raw Canvas pixels,
//! while remaining 100% deterministic, multiplayer, and O(1) CoW forkable!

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

fn extract_i64(json: &str, key: &str) -> Option<i64> {
    if let Some(s) = extract_str(json, key) {
        if let Ok(n) = s.trim().parse::<i64>() {
            return Some(n);
        }
    }
    let needle = format!("\"{key}\":");
    let start = json.find(&needle)? + needle.len();
    let rest = json[start..].trim_start();
    let end = rest
        .find(|c: char| !c.is_ascii_digit() && c != '-')
        .unwrap_or(rest.len());
    rest[..end].parse::<i64>().ok()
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

fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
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
    out
}

fn build_bar_svg(filtered: &[&Row]) -> String {
    let mut buckets: Vec<(String, i64)> = Vec::new();
    for r in filtered {
        if let Some((_, sum)) = buckets.iter_mut().find(|(k, _)| k == &r.region) {
            *sum += r.revenue;
        } else {
            buckets.push((r.region.clone(), r.revenue));
        }
    }
    buckets.sort_by(|a, b| a.0.cmp(&b.0));
    let max_val = buckets.iter().map(|(_, v)| *v).max().unwrap_or(1).max(1);
    let width = 520;
    let height = 136;
    let mut svg = format!(
        "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 {width} {height}' width='{width}' height='{height}'>"
    );
    svg.push_str("<rect width='100%' height='100%' fill='#070a10'/>");
    let colors = ["#f59e0b", "#22d3ee", "#34d399", "#a78bfa", "#fb7185"];
    let count = buckets.len().max(1);
    let slot = (width - 40) / count;
    let bar_w = (slot * 2 / 3).clamp(24, 90);
    for (i, (label, val)) in buckets.iter().enumerate() {
        let bar_h = ((*val as f64 / max_val as f64) * 84.0).round() as i32;
        let x = 20 + (i * slot) as i32 + ((slot as i32 - bar_w as i32) / 2);
        let y = 104 - bar_h;
        let color = colors[i % colors.len()];
        svg.push_str(&format!(
            "<rect x='{x}' y='{y}' width='{bar_w}' height='{bar_h}' rx='4' fill='{color}'/>"
        ));
        svg.push_str(&format!(
            "<text x='{}' y='{}' fill='#e2e8f0' font-size='11' font-family='monospace' text-anchor='middle'>${val}</text>",
            x + (bar_w as i32) / 2,
            (y - 5).max(12)
        ));
        svg.push_str(&format!(
            "<text x='{}' y='124' fill='#94a3b8' font-size='11' font-family='monospace' text-anchor='middle'>{}</text>",
            x + (bar_w as i32) / 2,
            xml_escape(label)
        ));
    }
    svg.push_str("</svg>");
    svg
}

fn emit_view(rows: &[Row], filter_region: &str, filter_query: &str, step: u32, note: &str) {
    let q_low = filter_query.to_ascii_lowercase();
    let filtered: Vec<&Row> = rows
        .iter()
        .filter(|r| {
            let reg_ok = filter_region.is_empty() || filter_region == "ALL" || r.region.eq_ignore_ascii_case(filter_region);
            let q_ok = q_low.is_empty()
                || r.product.to_ascii_lowercase().contains(&q_low)
                || r.region.to_ascii_lowercase().contains(&q_low);
            reg_ok && q_ok
        })
        .collect();

    let total_rev: i64 = filtered.iter().map(|r| r.revenue).sum();
    let total_units: i64 = filtered.iter().map(|r| r.units).sum();
    let avg_rev = if filtered.is_empty() { 0 } else { total_rev / (filtered.len() as i64) };
    let svg = build_bar_svg(&filtered);

    let mut table_rows = String::from("[");
    for (i, r) in filtered.iter().enumerate() {
        if i > 0 {
            table_rows.push(',');
        }
        table_rows.push_str(&format!(
            "[\"{}\",\"{}\",{},{}]",
            json_escape(&r.region),
            json_escape(&r.product),
            r.revenue,
            r.units
        ));
    }
    table_rows.push(']');

    let view = format!(
        concat!(
            "{{\"format\":\"chronolog-view/v1\",\"step\":{step},\"count\":{count},\"root\":{{",
            "\"type\":\"stack\",\"children\":[",
              "{{\"type\":\"row\",\"children\":[",
                "{{\"type\":\"heading\",\"level\":3,\"text\":\"Data Explorer (Wasm chronolog-view/v1)\"}},",
                "{{\"type\":\"badge\",\"tone\":\"info\",\"text\":\"step {step}\"}},",
                "{{\"type\":\"badge\",\"tone\":\"ok\",\"text\":\"{note}\"}}",
              "]}},",
              "{{\"type\":\"metrics\",\"items\":[",
                "{{\"label\":\"Total Revenue\",\"value\":\"${total_rev}\"}},",
                "{{\"label\":\"Total Units\",\"value\":\"{total_units}\"}},",
                "{{\"label\":\"Avg / Row\",\"value\":\"${avg_rev}\"}},",
                "{{\"label\":\"Rows\",\"value\":\"{count}/{total_rows}\"}}",
              "]}},",
              "{{\"type\":\"card\",\"title\":\"Revenue by Region (Wasm SVG)\",\"children\":[",
                "{{\"type\":\"svg\",\"svg\":\"{svg}\"}}",
              "]}},",
              "{{\"type\":\"row\",\"children\":[",
                "{{\"type\":\"button\",\"label\":\"All Regions\",\"action\":\"filter\",\"payload\":{{\"region\":\"ALL\",\"query\":\"\"}}}},",
                "{{\"type\":\"button\",\"label\":\"NA\",\"action\":\"filter\",\"payload\":{{\"region\":\"NA\"}}}},",
                "{{\"type\":\"button\",\"label\":\"EU\",\"action\":\"filter\",\"payload\":{{\"region\":\"EU\"}}}},",
                "{{\"type\":\"button\",\"label\":\"APAC\",\"action\":\"filter\",\"payload\":{{\"region\":\"APAC\"}}}},",
                "{{\"type\":\"button\",\"label\":\"Load /mnt/shared/sales.csv\",\"action\":\"load_csv\",\"payload\":{{\"path\":\"/mnt/shared/sales.csv\"}}}},",
                "{{\"type\":\"button\",\"label\":\"Export CSV\",\"action\":\"export_csv\",\"payload\":{{\"path\":\"/mnt/shared/sales-export.csv\"}}}},",
                "{{\"type\":\"button\",\"label\":\"Reset\",\"action\":\"reset\"}}",
              "]}},",
              "{{\"type\":\"form\",\"action\":\"filter\",\"submitLabel\":\"Search\",\"fields\":[",
                "{{\"name\":\"query\",\"label\":\"Search\",\"placeholder\":\"Filter product or region…\",\"value\":\"{filter_query}\"}}",
              "]}},",
              "{{\"type\":\"card\",\"title\":\"Add Row (Shared or Forked What-If)\",\"children\":[",
                "{{\"type\":\"form\",\"action\":\"add_row\",\"submitLabel\":\"Add Row\",\"fields\":[",
                  "{{\"name\":\"region\",\"label\":\"Region\",\"kind\":\"select\",\"value\":\"NA\",\"options\":[\"NA\",\"EU\",\"APAC\"]}},",
                  "{{\"name\":\"product\",\"label\":\"Product\",\"placeholder\":\"Edge Pro\",\"value\":\"Edge Pro\"}},",
                  "{{\"name\":\"revenue\",\"label\":\"Revenue\",\"kind\":\"number\",\"value\":\"2500\"}},",
                  "{{\"name\":\"units\",\"label\":\"Units\",\"kind\":\"number\",\"value\":\"20\"}}",
                "]}}",
              "]}},",
              "{{\"type\":\"table\",\"columns\":[\"Region\",\"Product\",\"Revenue\",\"Units\"],\"rows\":{table_rows}}}",
            "]}}}}"
        ),
        step = step,
        count = filtered.len(),
        total_rows = rows.len(),
        total_rev = total_rev,
        total_units = total_units,
        avg_rev = avg_rev,
        note = json_escape(note),
        filter_query = json_escape(filter_query),
        svg = json_escape(&svg),
        table_rows = table_rows,
    );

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

    emit_view(&rows, &filter_region, &filter_query, step, &note);

    let mut buf = vec![0u8; 8192];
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
            let outer = String::from_utf8_lossy(&buf[..take]).to_string();
            if outer.contains("\"SIGTERM\"") || outer.contains("\"SIGKILL\"") {
                return;
            }
            let msg = extract_str(&outer, "data").unwrap_or(outer);
            let action = extract_str(&msg, "action")
                .or_else(|| extract_str(&msg, "type"))
                .unwrap_or_default();

            match action.as_str() {
                "filter" => {
                    if let Some(r) = extract_str(&msg, "region") {
                        filter_region = r;
                    }
                    if let Some(q) = extract_str(&msg, "query") {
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
                    let region = extract_str(&msg, "region").unwrap_or_else(|| "NA".into());
                    let product = extract_str(&msg, "product").unwrap_or_else(|| "New Item".into());
                    let revenue = extract_i64(&msg, "revenue").unwrap_or(1000);
                    let units = extract_i64(&msg, "units").unwrap_or(10);
                    rows.push(Row { region, product, revenue, units });
                    step += 1;
                    note = format!("+1 row ({} total)", rows.len());
                    updated = true;
                }
                "load_csv" => {
                    let path = extract_str(&msg, "path").unwrap_or_else(|| "/mnt/shared/sales.csv".into());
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
                    let path = extract_str(&msg, "path").unwrap_or_else(|| "/mnt/shared/sales-export.csv".into());
                    let mut csv = String::from("region,product,revenue,units\n");
                    for r in &rows {
                        csv.push_str(&format!("{},{},{},{}\n", r.region, r.product, r.revenue, r.units));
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
            emit_view(&rows, &filter_region, &filter_query, step, &note);
        }
    }
}
