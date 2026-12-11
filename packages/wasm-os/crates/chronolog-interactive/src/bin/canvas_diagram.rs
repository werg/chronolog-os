use chronolog_interactive::{mounted_path, next_event, present, wait, write_quoted, Event};
use std::collections::{BTreeMap, VecDeque};
use std::fmt::Write;
use std::fs;

#[derive(Clone)]
struct Node {
    kind: String,
    label: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    color: String,
}

#[derive(Clone)]
struct Edge {
    from: String,
    to: String,
    label: String,
    curved: bool,
    color: String,
}

#[derive(Clone, Default)]
struct Diagram {
    nodes: BTreeMap<String, Node>,
    edges: Vec<Edge>,
    pan: (f64, f64),
    zoom: f64,
    next_id: u64,
}

fn color(event: &Event, fallback: &str) -> String {
    let c = event.get("color");
    if (c.len() == 4 || c.len() == 7)
        && c.starts_with('#')
        && c[1..].bytes().all(|b| b.is_ascii_hexdigit())
    {
        c.into()
    } else {
        fallback.into()
    }
}

fn write_xml(out: &mut String, text: &str) {
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c >= ' ' || matches!(c, '\t' | '\r' | '\n') => out.push(c),
            _ => {}
        }
    }
}

type Point = (f64, f64);

impl Node {
    fn center(&self) -> Point {
        (self.x + self.w / 2.0, self.y + self.h / 2.0)
    }

    fn boundary(&self, target: Point) -> Point {
        let (x, y) = self.center();
        let (dx, dy) = (target.0 - x, target.1 - y);
        let (rx, ry) = (self.w / 2.0, self.h / 2.0);
        let distance = if self.kind == "circle" {
            ((dx / rx).powi(2) + (dy / ry).powi(2)).sqrt()
        } else {
            (dx.abs() / rx).max(dy.abs() / ry)
        };
        if distance == 0.0 {
            (x, y - ry)
        } else {
            (x + dx / distance, y + dy / distance)
        }
    }
}

impl Diagram {
    fn apply(&mut self, event: &Event) -> Result<(), String> {
        let id = event.get("id");
        let num = |key| {
            event
                .number(key)
                .filter(|n| n.abs() <= 100_000.0)
                .ok_or_else(|| format!("Invalid {key}"))
        };
        let position = || Ok::<_, String>((num("x")?, num("y")?));
        match event.action() {
            "add_node" => {
                if self.nodes.len() >= 96 {
                    return Err("Node limit reached".into());
                }
                let kind = event.get("kind");
                let label = event.get("label");
                let (x, y) = position()?;
                if !matches!(kind, "box" | "sticky" | "circle" | "database")
                    || label.len() > 256
                    || id.len() > 64
                {
                    return Err("Invalid node".into());
                }
                let id = if id.is_empty() {
                    loop {
                        self.next_id += 1;
                        let candidate = format!("node-{}", self.next_id);
                        if !self.nodes.contains_key(&candidate) {
                            break candidate;
                        }
                    }
                } else {
                    id.to_owned()
                };
                if self.nodes.contains_key(&id) {
                    return Err("Node already exists".into());
                }
                let w = event
                    .number("w")
                    .unwrap_or(if kind == "circle" { 84.0 } else { 132.0 })
                    .clamp(16.0, 1000.0);
                let h = if kind == "circle" {
                    w
                } else {
                    event.number("h").unwrap_or(64.0).clamp(16.0, 1000.0)
                };
                let fill = color(
                    event,
                    match kind {
                        "sticky" => "#854d0e",
                        "circle" => "#065f46",
                        "database" => "#5b21b6",
                        _ => "#1e40af",
                    },
                );
                self.nodes.insert(
                    id,
                    Node {
                        kind: kind.into(),
                        label: label.into(),
                        x,
                        y,
                        w,
                        h,
                        color: fill,
                    },
                );
            }
            "move_node" => {
                let (x, y) = position()?;
                let node = self.nodes.get_mut(id).ok_or("Unknown node")?;
                (node.x, node.y) = (x, y);
            }
            "delete_node" => {
                self.nodes.remove(id).ok_or("Unknown node")?;
                self.edges.retain(|edge| edge.from != id && edge.to != id);
            }
            "add_edge" => {
                let from = event.get("from");
                let to = event.get("to");
                let label = event.get("label");
                if !self.nodes.contains_key(from) || !self.nodes.contains_key(to) || from == to {
                    return Err("Expected two distinct existing nodes".into());
                }
                if self.edges.len() >= 192 || label.len() > 256 {
                    return Err("Edge limit exceeded".into());
                }
                self.edges.push(Edge {
                    from: from.into(),
                    to: to.into(),
                    label: label.into(),
                    curved: event.get("curved") == "true",
                    color: color(event, "#94a3b8"),
                });
            }
            "auto_layout" => {
                let columns = self.nodes.len().clamp(1, 4);
                let width = self.nodes.values().map(|n| n.w).fold(0.0, f64::max) + 52.0;
                let height = self.nodes.values().map(|n| n.h).fold(0.0, f64::max) + 48.0;
                for (i, node) in self.nodes.values_mut().enumerate() {
                    node.x = 48.0 + (i % columns) as f64 * width;
                    node.y = 64.0 + (i / columns) as f64 * height;
                }
            }
            "pan" => {
                let (dx, dy) = (num("dx")?, num("dy")?);
                self.pan = (
                    (self.pan.0 + dx).clamp(-100_000.0, 100_000.0),
                    (self.pan.1 + dy).clamp(-100_000.0, 100_000.0),
                );
            }
            "zoom" => self.zoom = num("scale")?.clamp(0.1, 8.0),
            "clear" => {
                self.nodes.clear();
                self.edges.clear();
            }
            _ => return Err("Unknown diagram operation".into()),
        }
        Ok(())
    }

    fn endpoints(&self, edge: &Edge) -> (Point, Point, Point) {
        let from = &self.nodes[&edge.from];
        let to = &self.nodes[&edge.to];
        let start = from.boundary(to.center());
        let end = to.boundary(from.center());
        let middle = ((start.0 + end.0) / 2.0, (start.1 + end.1) / 2.0);
        let control = (
            middle.0 - (end.1 - start.1) * 0.24,
            middle.1 + (end.0 - start.0) * 0.24,
        );
        (start, end, if edge.curved { control } else { middle })
    }

    fn svg(&self) -> String {
        let mut svg = String::with_capacity(512 + (self.nodes.len() + self.edges.len()) * 160);
        let _ = write!(
            svg,
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="640" viewBox="0 0 1000 640"><defs><marker id="arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 Z" fill="context-stroke"/></marker></defs><g transform="translate({} {}) scale({})">"#,
            self.pan.0, self.pan.1, self.zoom
        );
        for edge in &self.edges {
            let ((x, y), (a, b), (cx, cy)) = self.endpoints(edge);
            if edge.curved {
                let _ = write!(
                    svg,
                    r#"<path d="M{x} {y} Q{cx} {cy} {a} {b}" fill="none" stroke="{}" stroke-width="2" marker-end="url(#arrow)"/><text x="{cx}" y="{cy}" text-anchor="middle">"#,
                    edge.color
                );
            } else {
                let _ = write!(
                    svg,
                    r#"<path d="M{x} {y} L{a} {b}" fill="none" stroke="{}" stroke-width="2" marker-end="url(#arrow)"/><text x="{cx}" y="{cy}" text-anchor="middle">"#,
                    edge.color
                );
            }
            write_xml(&mut svg, &edge.label);
            svg.push_str("</text>");
        }
        for node in self.nodes.values() {
            let Node {
                x,
                y,
                w,
                h,
                color,
                label,
                kind,
            } = node;
            let (cx, cy) = node.center();
            if kind == "circle" {
                let _ = write!(
                    svg,
                    r#"<circle cx="{cx}" cy="{cy}" r="{}" fill="{color}"/>"#,
                    w / 2.0
                );
            } else {
                let _ = write!(
                    svg,
                    r#"<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="8" fill="{color}"/>"#
                );
                if kind == "database" {
                    let _ = write!(
                        svg,
                        r##"<ellipse cx="{cx}" cy="{}" rx="{}" ry="8" fill="{color}" stroke="#c4b5fd"/>"##,
                        y + 9.0,
                        w / 2.0
                    );
                }
            }
            let _ = write!(
                svg,
                r##"<text x="{cx}" y="{cy}" fill="#f8fafc" text-anchor="middle" dominant-baseline="middle">"##
            );
            write_xml(&mut svg, label);
            svg.push_str("</text>");
        }
        svg.push_str("</g></svg>");
        svg
    }

    fn draw(&self, frame: &mut String, step: u64, status: &str) {
        let point = |(x, y): Point| (x * self.zoom + self.pan.0, y * self.zoom + self.pan.1);
        frame.clear();
        let _ = write!(
            frame,
            r#"{{"format":"chronolog-canvas/v2","app":"canvas-diagram","width":1000,"height":640,"step":{step},"count":{},"status":"#,
            self.nodes.len()
        );
        write_quoted(frame, status);
        frame.push_str(r#","nodes":["#);
        for (i, (id, node)) in self.nodes.iter().enumerate() {
            if i != 0 {
                frame.push(',');
            }
            frame.push_str(r#"{"id":"#);
            write_quoted(frame, id);
            frame.push_str(r#","kind":"#);
            write_quoted(frame, &node.kind);
            frame.push_str(r#","label":"#);
            write_quoted(frame, &node.label);
            let _ = write!(
                frame,
                r#","x":{},"y":{},"w":{},"h":{}}}"#,
                node.x, node.y, node.w, node.h
            );
        }
        frame.push_str(
            r##"],"ops":[{"op":"roundRect","x":0,"y":0,"w":1000,"h":640,"r":12,"fill":"#0b1020"}"##,
        );
        for edge in &self.edges {
            let (start, end, control) = self.endpoints(edge);
            let ((x, y), (a, b), (cx, cy)) = (point(start), point(end), point(control));
            let (ax, ay) = if edge.curved {
                let _ = write!(
                    frame,
                    r#",{{"op":"path","d":"M{x} {y} Q{cx} {cy} {a} {b}","color":"{}","width":2}}"#,
                    edge.color
                );
                (
                    0.25 * x + 0.5 * cx + 0.25 * a,
                    0.25 * y + 0.5 * cy + 0.25 * b,
                )
            } else {
                (x, y)
            };
            let _ = write!(
                frame,
                r#",{{"op":"arrow","x1":{ax},"y1":{ay},"x2":{a},"y2":{b},"color":"{}","width":2,"curved":{}}},{{"op":"text","x":{cx},"y":{cy},"text":"#,
                edge.color, edge.curved
            );
            write_quoted(frame, &edge.label);
            frame.push_str(r##","color":"#cbd5e1"}"##);
        }
        for node in self.nodes.values() {
            let (x, y) = point((node.x, node.y));
            let (w, h) = (node.w * self.zoom, node.h * self.zoom);
            let (cx, cy) = point(node.center());
            if node.kind == "circle" {
                let _ = write!(
                    frame,
                    r#",{{"op":"circle","x":{cx},"y":{cy},"r":{},"fill":"{}"}}"#,
                    w / 2.0,
                    node.color
                );
            } else {
                let _ = write!(
                    frame,
                    r#",{{"op":"roundRect","x":{x},"y":{y},"w":{w},"h":{h},"r":8,"fill":"{}"}}"#,
                    node.color
                );
                if node.kind == "database" {
                    let r = 9.0 * self.zoom;
                    let right = x + w;
                    let _ = write!(
                        frame,
                        r##",{{"op":"path","d":"M{x} {y} Q{cx} {} {right} {y} Q{cx} {} {x} {y} Z","color":"#c4b5fd","width":1}}"##,
                        y - r,
                        y + r
                    );
                }
            }
            let _ = write!(frame, r#",{{"op":"text","x":{},"y":{cy},"text":"#, x + 8.0);
            write_quoted(frame, &node.label);
            frame.push_str(r##","color":"#f8fafc"}"##);
        }
        frame.push_str("]}");
        present(frame);
    }
}

fn main() {
    let mut diagram = Diagram {
        zoom: 1.0,
        ..Diagram::default()
    };
    let mut history: VecDeque<Diagram> = VecDeque::with_capacity(12);
    let mut frame_buf = String::with_capacity(4096);
    let mut step = 0;
    diagram.draw(&mut frame_buf, step, "");
    loop {
        wait();
        let mut saw_event = false;
        let mut last_err = String::new();
        while let Some(event) = next_event() {
            if matches!(event.signal(), "SIGTERM" | "SIGINT" | "SIGKILL") {
                return;
            }
            let result = match event.action() {
                "undo" => match history.pop_back() {
                    Some(previous) => {
                        diagram = previous;
                        Ok(())
                    }
                    None => Err("Nothing to undo".into()),
                },
                "export_svg" => mounted_path(event.get("path"))
                    .ok_or_else(|| "Expected an SVG file under /mnt".into())
                    .and_then(|path| fs::write(path, diagram.svg()).map_err(|err| err.to_string())),
                "pan" | "zoom" => diagram.apply(&event),
                "add_node" | "move_node" | "delete_node" | "add_edge" | "auto_layout" | "clear" => {
                    let previous = diagram.clone();
                    match diagram.apply(&event) {
                        Ok(()) => {
                            if history.len() >= 12 {
                                history.pop_front();
                            }
                            history.push_back(previous);
                            Ok(())
                        }
                        Err(err) => Err(err),
                    }
                }
                _ => Err("Unknown diagram operation".into()),
            };
            if result.is_ok() {
                step += 1;
                last_err.clear();
            } else if let Err(err) = result {
                last_err = err;
            }
            saw_event = true;
        }
        if saw_event {
            diagram.draw(&mut frame_buf, step, &last_err);
        }
    }
}
