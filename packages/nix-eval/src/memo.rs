// SPDX-License-Identifier: LGPL-2.1-or-later
//! Evaluations kept on the drive, which peers share: the same evaluator, sources, system, arguments
//! and files read give the same answer, so a device whose peer has evaluated reads one small file
//! and no nixpkgs. An entry names everything its answer depended on, and is used only while all of it
//! is as it was. Who can write the drive can write an entry, as they can any program on it;
//! `--no-eval-cache` evaluates again and replaces it.

use brix_store::{CanonPath, Hash, HashAlgo, HashFormat};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;

const FORMAT: &str = "chronolog-nix-eval/v1";
/// What an answer depends on besides its inputs: the evaluator, by its revision and our patches'.
const EVALUATOR: &str = "brix-9d36409d+1";
const DIR: &str = "/mnt/.chronolog/nix/eval";
/// An answer above this is not kept: reading it back would cost a device more than it saves.
const MAX_ANSWER: usize = 256 * 1024;

/// What an evaluation asked the drive, and a digest of each answer.
pub static READS: Mutex<BTreeMap<String, String>> = Mutex::new(BTreeMap::new());

pub fn digest(bytes: &[u8]) -> String {
    Hash::of(HashAlgo::Sha256, bytes).to_string(HashFormat::Base16, false)
}

/// Notes that the drive answered the question `kind` (`stat`, `dir`, `file` or `link`) about `path`.
pub fn note(kind: &str, path: &CanonPath, answer: &[u8]) {
    READS.lock().expect("one thread").insert(format!("{kind} {}", path.abs()), digest(answer));
}

pub struct Memo {
    file: String,
    key: String,
}

impl Memo {
    pub fn new(question: &Value) -> Memo {
        let key = digest(json!([FORMAT, EVALUATOR, question]).to_string().as_bytes());
        Memo { file: format!("{DIR}/{key}.json"), key }
    }

    /// The kept answer, when what it was made from has not changed.
    pub fn answer(&self) -> Option<Vec<u8>> {
        let entry: Value = serde_json::from_slice(&std::fs::read(&self.file).ok()?).ok()?;
        if entry["format"] != FORMAT || entry["key"] != self.key.as_str() {
            return None;
        }
        for (question, digest) in entry["reads"].as_object()? {
            let (kind, path) = question.split_once(' ')?;
            if crate::host::ask(kind, &CanonPath::new(path).ok()?)? != digest.as_str()? {
                return None;
            }
        }
        Some(entry["answer"].as_str()?.as_bytes().to_vec())
    }

    /// Keeps `answer`, when the drive lets this account.
    pub fn keep(&self, answer: &[u8]) {
        let Ok(text) = std::str::from_utf8(answer) else { return };
        if text.len() > MAX_ANSWER {
            return;
        }
        let entry = json!({ "format": FORMAT, "key": self.key, "reads": *READS.lock().expect("one thread"), "answer": text });
        let _ = std::fs::create_dir_all(DIR).and_then(|()| std::fs::write(&self.file, entry.to_string()));
    }
}
