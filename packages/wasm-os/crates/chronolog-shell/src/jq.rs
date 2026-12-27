//! `jq [-r] [-c] path [file...]`: the filters that only follow a path. Any other is for the program.
use crate::input::Input;
use crate::coreutils::{read_inputs, Given};
use crate::support::unsupported;
use serde::de::{Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::ser::{Serialize, SerializeMap, Serializer};
use std::io::{Read, Write};

/// JSON with its keys in the order they are written, as jq keeps them.
enum Json {
    Null,
    Bool(bool),
    Number(serde_json::Number),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

struct Reader;

impl<'de> Visitor<'de> for Reader {
    type Value = Json;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str("JSON") }
    fn visit_unit<E>(self) -> Result<Json, E> { Ok(Json::Null) }
    fn visit_bool<E>(self, v: bool) -> Result<Json, E> { Ok(Json::Bool(v)) }
    fn visit_i64<E>(self, v: i64) -> Result<Json, E> { Ok(Json::Number(v.into())) }
    fn visit_u64<E>(self, v: u64) -> Result<Json, E> { Ok(Json::Number(v.into())) }
    fn visit_f64<E>(self, v: f64) -> Result<Json, E> { Ok(serde_json::Number::from_f64(v).map_or(Json::Null, Json::Number)) }
    fn visit_str<E>(self, v: &str) -> Result<Json, E> { Ok(Json::String(v.into())) }

    fn visit_seq<A: SeqAccess<'de>>(self, mut items: A) -> Result<Json, A::Error> {
        let mut out = Vec::new();
        while let Some(item) = items.next_element()? { out.push(item); }
        Ok(Json::Array(out))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut entries: A) -> Result<Json, A::Error> {
        let mut out: Vec<(String, Json)> = Vec::new();
        let mut places = std::collections::HashMap::new();
        while let Some((key, value)) = entries.next_entry::<String, Json>()? {
            // The last value of a key counts, at its first place
            match places.get(&key) {
                Some(&at) => out[at] = (key, value),
                None => {
                    places.insert(key.clone(), out.len());
                    out.push((key, value));
                }
            }
        }
        Ok(Json::Object(out))
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> { from.deserialize_any(Reader) }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, to: S) -> Result<S::Ok, S::Error> {
        match self {
            Json::Null => to.serialize_unit(),
            Json::Bool(v) => to.serialize_bool(*v),
            // A whole number that was written as `1.0` stays one
            Json::Number(v) => v.serialize(to),
            Json::String(v) => to.serialize_str(v),
            Json::Array(items) => to.collect_seq(items),
            Json::Object(entries) => {
                let mut map = to.serialize_map(Some(entries.len()))?;
                for (key, value) in entries { map.serialize_entry(key, value)?; }
                map.end()
            }
        }
    }
}

enum Step {
    Key(String),
    At(i64),
}

/// The steps of a filter that only follows a path (`.`, `.rows[0].name`, `."a b"[-1]`), or None.
fn path(filter: &str) -> Option<Vec<Step>> {
    let mut steps = Vec::new();
    let mut rest = filter.trim().strip_prefix('.')?;
    // After the first `.` a name may follow at once
    let mut named = true;
    while !rest.is_empty() {
        if let Some(inner) = rest.strip_prefix('[') {
            let (index, after) = inner.split_once(']')?;
            steps.push(match index.strip_prefix('"').and_then(|t| t.strip_suffix('"')) {
                Some(key) if !key.contains(['"', '\\']) => Step::Key(key.to_string()),
                _ => Step::At(index.parse().ok()?),
            });
            (rest, named) = (after, false);
            continue;
        }
        if !std::mem::take(&mut named) { rest = rest.strip_prefix('.')?; }
        if let Some(quoted) = rest.strip_prefix('"') {
            let (key, after) = quoted.split_once('"')?;
            if key.contains('\\') { return None; }
            steps.push(Step::Key(key.to_string()));
            rest = after;
            continue;
        }
        let end = rest.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(rest.len());
        if end == 0 || rest.starts_with(|c: char| c.is_ascii_digit()) { return None; }
        steps.push(Step::Key(rest[..end].to_string()));
        rest = &rest[end..];
    }
    Some(steps)
}

fn follow<'a>(value: &'a Json, steps: &[Step]) -> Result<&'a Json, String> {
    let mut cur = value;
    for step in steps {
        cur = match (cur, step) {
            (Json::Null, _) => &Json::Null,
            (Json::Object(entries), Step::Key(key)) => entries.iter().find(|(k, _)| k == key).map_or(&Json::Null, |(_, v)| v),
            (Json::Array(items), Step::At(at)) => {
                let at = if *at < 0 { at + items.len() as i64 } else { *at };
                usize::try_from(at).ok().and_then(|at| items.get(at)).unwrap_or(&Json::Null)
            }
            (other, step) => {
                let kind = match other {
                    Json::Object(_) => "object",
                    Json::Array(_) => "array",
                    Json::String(_) => "string",
                    Json::Number(_) => "number",
                    _ => "boolean",
                };
                return Err(format!("Cannot index {kind} with {}", match step { Step::Key(key) => format!("\"{key}\""), Step::At(_) => "number".into() }));
            }
        };
    }
    Ok(cur)
}

pub fn run(args: &[String], cwd: &str, stdin: &Input, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
    let Some(mut given) = Given::read("jq", args, "rc", "", stderr) else { return 2 };
    let filter = if given.names.is_empty() { ".".to_string() } else { given.names.remove(0) };
    let Some(steps) = path(&filter) else {
        let _ = writeln!(stderr, "jq: {}", unsupported(format!("unsupported filter '{filter}'")));
        return 3;
    };
    let mut rc = 0;
    // Of an input that is still coming, one document after the other
    let live = crate::stream::takes(stdin, &given.names);
    let data = if live { Default::default() } else {
        match read_inputs(&given.names, cwd, stdin, stderr, "jq") {
            Ok(data) => data,
            Err(_) => return 2,
        }
    };
    let values: Box<dyn Iterator<Item = serde_json::Result<Json>> + '_> = if live {
        Box::new(serde_json::Deserializer::from_reader(Coming { input: stdin, bytes: Vec::new(), at: 0 }).into_iter::<Json>())
    } else {
        Box::new(serde_json::Deserializer::from_slice(&data).into_iter::<Json>())
    };
    for value in values {
        let value = match value {
            Ok(value) => value,
            Err(e) => {
                let _ = writeln!(stderr, "jq: parse error: {e}");
                return 2;
            }
        };
        let text = match follow(&value, &steps) {
            Ok(Json::String(text)) if given.has('r') => Ok(text.clone()),
            Ok(found) if given.has('c') => serde_json::to_string(found).map_err(|e| e.to_string()),
            Ok(found) => serde_json::to_string_pretty(found).map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        match text {
            Ok(text) => { let _ = writeln!(stdout, "{text}"); }
            Err(e) => {
                let _ = writeln!(stderr, "jq: error: {e}");
                rc = 5;
            }
        }
        if live { crate::stream::emit(stdout); }
    }
    rc
}

/// What has come of an input, for who reads it byte by byte.
struct Coming<'a> {
    input: &'a Input,
    bytes: Vec<u8>,
    at: usize,
}

impl Read for Coming<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        if self.at == self.bytes.len() {
            self.bytes.clear();
            self.at = 0;
            self.input.piece(&mut self.bytes);
        }
        let read = (&self.bytes[self.at..]).read(out)?;
        self.at += read;
        Ok(read)
    }
}
