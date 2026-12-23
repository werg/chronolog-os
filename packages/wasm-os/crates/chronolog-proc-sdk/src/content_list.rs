//! Content lists (`chronolog-content-list/v1`, chronolog's docs/WASI_PROCESSES.md): a text that
//! names other content, such as a directory of a source repository, as a node that links the text
//! and all it names. The service takes a commit only when it holds everything its list links.

use serde_json::Value;

const FORMAT: &str = "chronolog-content-list/v1";
/// A node with more names than this links groups of them, by the next hex digit of their hashes.
const MAX_LINKS: usize = 64;

/// The hash in a `cas:` reference.
pub fn hash_of(cas_ref: &Value) -> Option<&str> {
    cas_ref.as_str()?.strip_prefix("cas:sha256-").filter(|h| h.len() == 64)
}

pub fn cas_ref(hash: &str) -> String {
    format!("cas:sha256-{hash}")
}

/// Store the list with the text `text`, a reference as JSON, whose content has the hash
/// `text_hash`, and which names `names`. `put` stores a node with its links. Answers the root node's hash.
pub fn store<E>(text: &str, text_hash: &str, names: &[String], put: &mut dyn FnMut(&[u8], &[String]) -> Result<String, E>) -> Result<String, E> {
    let mut names = names.to_vec();
    names.sort();
    names.dedup();
    node(&format!(r#","text":{text}"#), Some(text_hash), names, 0, put)
}

fn node<E>(head: &str, text_hash: Option<&str>, names: Vec<String>, digit: usize, put: &mut dyn FnMut(&[u8], &[String]) -> Result<String, E>) -> Result<String, E> {
    let (mut links, groups) = if names.len() <= MAX_LINKS {
        (names, String::new())
    } else {
        let mut groups = Vec::new();
        // Sorted names that share their first digits stand together
        for group in names.chunk_by(|a, b| a.as_bytes()[digit] == b.as_bytes()[digit]) {
            groups.push(node("", None, group.to_vec(), digit + 1, put)?);
        }
        groups.sort();
        let list = format!(r#","groups":["{}"]"#, groups.join("\",\""));
        (groups, list)
    };
    links.extend(text_hash.map(str::to_string));
    links.sort();
    links.dedup();
    put(format!(r#"{{"format":"{FORMAT}"{head}{groups}}}"#).as_bytes(), &links)
}

/// What a node of a list says.
pub struct ListNode {
    /// The reference of the text as the node has it, and the hash of its content. Only in the root.
    pub text: Option<(String, String)>,
    pub groups: Vec<String>,
}

/// Read a node of a list. None when `bytes` are none.
pub fn parse(bytes: &[u8]) -> Option<ListNode> {
    let value: Value = serde_json::from_slice(bytes).ok()?;
    if value["format"].as_str() != Some(FORMAT) {
        return None;
    }
    let groups = match value.get("groups") {
        None => Vec::new(),
        Some(groups) => groups.as_array()?.iter().map(|g| g.as_str().map(str::to_string)).collect::<Option<_>>()?,
    };
    let text = match value.get("text") {
        None => None,
        Some(text) => {
            let hash = hash_of(text).or_else(|| text["hash"].as_str())?.to_string();
            // As it stands there, so that the same node can be made again
            let whole = std::str::from_utf8(bytes).ok()?;
            let from = whole.find(r#""text":"#)? + 7;
            let to = whole.rfind(r#","groups":["#).unwrap_or(whole.len().checked_sub(1)?);
            Some((whole.get(from..to)?.to_string(), hash))
        }
    };
    Some(ListNode { text, groups })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    fn names(n: usize) -> Vec<String> {
        (0..n).map(|i| format!("{:016x}", (i as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15)).repeat(4)).collect()
    }

    /// The nodes of a list, each under a made-up hash that depends on its bytes and links.
    fn stored(text: &str, names: &[String]) -> (String, BTreeMap<String, (Vec<u8>, Vec<String>)>) {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut nodes = BTreeMap::new();
        let root = store::<()>(text, &"f".repeat(64), names, &mut |bytes, links| {
            let mut hasher = DefaultHasher::new();
            (bytes, links).hash(&mut hasher);
            let hash = format!("{:016x}", hasher.finish()).repeat(4);
            nodes.insert(hash.clone(), (bytes.to_vec(), links.to_vec()));
            Ok(hash)
        }).unwrap();
        (root, nodes)
    }

    #[test]
    fn links_the_text_and_every_name_few_in_each_node() {
        for n in [0, 1, 64, 65, 3000] {
            let all = names(n);
            let (root, nodes) = stored(r#""cas:sha256-x""#, &all);
            assert!(nodes.values().all(|(_, links)| links.len() <= MAX_LINKS + 1));
            let linked: BTreeSet<&String> = nodes.values().flat_map(|(_, links)| links).collect();
            assert!(all.iter().all(|name| linked.contains(name)), "{n}");
            assert!(nodes[&root].1.contains(&"f".repeat(64)));
            assert_eq!(nodes.len() == 1, n <= 64);
        }
    }

    #[test]
    fn reads_the_text_as_it_stands_and_the_groups() {
        let hash = "a".repeat(64);
        for text in [format!(r#""cas:sha256-{hash}""#), format!(r#"{{"visibility":"public","hash":"{hash}","bytes":1}}"#)] {
            for n in [1, 100] {
                let (root, nodes) = stored(&text, &names(n));
                let node = parse(&nodes[&root].0).unwrap();
                assert_eq!(node.text, Some((text.clone(), hash.clone())));
                assert!(node.groups.iter().all(|group| parse(&nodes[group].0).unwrap().text.is_none()));
                assert_eq!(node.groups.is_empty(), n == 1);
            }
        }
        for none in [&b"no JSON"[..], br#"{"format":"other"}"#, br#"{"format":"chronolog-content-list/v1","text":1}"#] {
            assert!(parse(none).is_none());
        }
    }
}
