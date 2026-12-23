//! Variables and their attributes: which of them a command gets, which stay as they are, and the
//! builtins that declare and remove them.
use super::{builtins::identifier, quoted, tokenize, Shell, Token};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::rc::Rc;

/// What a variable's name has besides its value. What the shell was started with has nothing here.
#[derive(Clone, Default)]
pub struct Attributes {
    /// Set here and not exported: no command gets them.
    hidden: BTreeSet<String>,
    /// Exported before they have a value.
    later: BTreeSet<String>,
    readonly: BTreeSet<String>,
}

/// What a `local` variable hides until its function returns.
#[derive(Clone)]
pub struct Outer {
    value: Option<String>,
    array: Option<BTreeMap<usize, String>>,
    assoc: Option<BTreeMap<String, String>>,
    hidden: bool,
    later: bool,
}

impl Shell {
    /// The variables a command gets.
    pub fn exported(&self) -> Rc<BTreeMap<String, String>> {
        let hidden = &self.attributes.hidden;
        if !hidden.iter().any(|name| self.env.contains_key(name)) { return Rc::clone(&self.env); }
        Rc::new(self.env.iter().filter(|(k, _)| !hidden.contains(*k)).map(|(k, v)| (k.clone(), v.clone())).collect())
    }

    pub(super) fn is_exported(&self, name: &str) -> bool {
        self.env.contains_key(name) && !self.attributes.hidden.contains(name)
    }

    pub(super) fn export(&mut self, name: &str, on: bool) {
        let set = self.env.contains_key(name);
        let attributes = Rc::make_mut(&mut self.attributes);
        attributes.later.remove(name);
        attributes.hidden.remove(name);
        if !on { attributes.hidden.insert(name.into()); }
        else if !set { attributes.later.insert(name.into()); }
    }

    /// Give a variable a value; false when it is read-only and keeps its own.
    #[must_use]
    pub(super) fn assign(&mut self, name: &str, value: String) -> bool {
        if self.attributes.readonly.contains(name) { return false; }
        if self.assocs.contains_key(name) {
            Rc::make_mut(&mut self.assocs).entry(name.into()).or_default().insert("0".into(), value);
        } else if self.arrays.contains_key(name) {
            Rc::make_mut(&mut self.arrays).entry(name.into()).or_default().insert(0, value);
        } else if Rc::make_mut(&mut self.env).insert(name.into(), value).is_none() {
            // A new variable is the shell's own, unless it was to be exported
            if self.attributes.later.contains(name) { Rc::make_mut(&mut self.attributes).later.remove(name); }
            else if !self.allexport { Rc::make_mut(&mut self.attributes).hidden.insert(name.into()); }
            else { Rc::make_mut(&mut self.attributes).hidden.remove(name); }
        }
        true
    }

    /// As `assign`, and say so when the variable is read-only.
    pub(super) fn assign_or_say(&mut self, name: &str, value: String, stderr: &mut Vec<u8>) -> bool {
        let done = self.assign(name, value);
        if !done { let _ = writeln!(stderr, "sh: {name}: readonly variable"); }
        done
    }

    pub(super) fn is_readonly(&self, name: &str) -> bool {
        self.attributes.readonly.contains(name)
    }

    /// Set variables for one command (`A=1 cmd`), which gets them; what was there, to put back.
    pub(super) fn lend(&mut self, assigns: &[(String, String)], stderr: &mut Vec<u8>) -> Vec<(String, Option<String>, bool)> {
        let mut saved = Vec::new();
        for (name, value) in assigns {
            if self.is_readonly(name) {
                let _ = writeln!(stderr, "sh: {name}: readonly variable");
                continue;
            }
            let hidden = self.attributes.hidden.contains(name);
            if hidden { Rc::make_mut(&mut self.attributes).hidden.remove(name); }
            saved.push((name.clone(), Rc::make_mut(&mut self.env).insert(name.clone(), value.clone()), hidden));
        }
        saved
    }

    pub(super) fn give_back(&mut self, saved: Vec<(String, Option<String>, bool)>) {
        for (name, value, hidden) in saved.into_iter().rev() {
            if hidden { Rc::make_mut(&mut self.attributes).hidden.insert(name.clone()); }
            match value {
                Some(value) => { Rc::make_mut(&mut self.env).insert(name, value); }
                None => { Rc::make_mut(&mut self.env).remove(&name); }
            }
        }
    }

    /// A variable's value, or an array's first; empty when it has none.
    pub(super) fn value_of(&self, name: &str) -> Cow<'_, str> {
        self.env.get(name)
            .or_else(|| self.arrays.get(name)?.get(&0))
            .or_else(|| self.assocs.get(name)?.get("0"))
            .map_or(Cow::Borrowed(""), |v| Cow::Borrowed(v))
    }

    /// `[[ -v name ]]` and `[[ -v name[key] ]]`
    pub(super) fn is_set(&mut self, word: &str) -> bool {
        let Some((name, key)) = word.strip_suffix(']').and_then(|s| s.split_once('[')) else {
            return self.env.contains_key(word) || self.arrays.contains_key(word) || self.assocs.contains_key(word);
        };
        if let Some(assoc) = self.assocs.get(name) { return assoc.contains_key(key); }
        let Ok(index) = self.calculate(key) else { return false };
        match self.arrays.get(name) {
            Some(items) => {
                let last = items.last_key_value().map_or(0, |(&k, _)| k as i64 + 1);
                usize::try_from(if index < 0 { index + last } else { index }).is_ok_and(|i| items.contains_key(&i))
            }
            None => index == 0 && self.env.contains_key(name),
        }
    }

    pub(super) fn has_value(&self, name: &str) -> bool {
        self.env.contains_key(name) || self.arrays.contains_key(name) || self.assocs.contains_key(name)
    }

    /// Take a variable's value and whether it is exported away.
    pub(super) fn forget(&mut self, name: &str) {
        if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name); }
        if self.arrays.contains_key(name) { Rc::make_mut(&mut self.arrays).remove(name); }
        if self.assocs.contains_key(name) { Rc::make_mut(&mut self.assocs).remove(name); }
        if self.attributes.hidden.contains(name) || self.attributes.later.contains(name) {
            let attributes = Rc::make_mut(&mut self.attributes);
            attributes.hidden.remove(name);
            attributes.later.remove(name);
        }
    }

    /// Keep a variable's value until the function that runs returns, and begin without one.
    fn localize(&mut self, name: &str) {
        let Some(scope) = self.local_scopes.last() else { return };
        if scope.contains_key(name) { return; }
        let exported = self.is_exported(name);
        let outer = Outer {
            value: self.env.get(name).cloned(),
            array: self.arrays.get(name).cloned(),
            assoc: self.assocs.get(name).cloned(),
            hidden: self.attributes.hidden.contains(name),
            later: self.attributes.later.contains(name),
        };
        if let Some(scope) = self.local_scopes.last_mut() { scope.insert(name.into(), outer); }
        self.forget(name);
        // A local of an exported variable is exported too
        if exported { self.export(name, true); }
    }

    pub(super) fn restore(&mut self, scope: BTreeMap<String, Outer>) {
        for (name, outer) in scope {
            self.forget(&name);
            if outer.hidden { Rc::make_mut(&mut self.attributes).hidden.insert(name.clone()); }
            if outer.later { Rc::make_mut(&mut self.attributes).later.insert(name.clone()); }
            if let Some(value) = outer.value { Rc::make_mut(&mut self.env).insert(name, value); }
            else if let Some(array) = outer.array { Rc::make_mut(&mut self.arrays).insert(name, array); }
            else if let Some(assoc) = outer.assoc { Rc::make_mut(&mut self.assocs).insert(name, assoc); }
        }
    }

    /// Make `name` what `declare`'s flags say before `name=(...)` fills it.
    pub(super) fn prepare_array(&mut self, command: &str, flags: &[String], name: &str, stderr: &mut Vec<u8>) {
        let has = |letter| flags.iter().any(|f| f.starts_with('-') && f.contains(letter));
        if self.is_local(command, has('g')) { self.localize(name); }
        if has('A') { self.make_assoc(command, name, stderr); }
    }

    fn is_local(&self, command: &str, global: bool) -> bool {
        command == "local" || matches!(command, "declare" | "typeset") && !global && !self.local_scopes.is_empty()
    }

    fn make_assoc(&mut self, command: &str, name: &str, stderr: &mut Vec<u8>) -> bool {
        if self.arrays.contains_key(name) {
            let _ = writeln!(stderr, "sh: {command}: {name}: cannot convert indexed to associative array");
            return false;
        }
        if !self.assocs.contains_key(name) {
            let value = if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name) } else { None };
            let assoc = value.map(|v| ("0".to_string(), v)).into_iter().collect();
            Rc::make_mut(&mut self.assocs).insert(name.into(), assoc);
        }
        true
    }

    /// `export`, `readonly`, `declare`, `typeset` and `local`.
    pub(super) fn declare(&mut self, command: &str, args: &[String], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let flags = args.iter().take_while(|a| a.len() > 1 && a.starts_with(['-', '+'])).count();
        let (flags, names) = args.split_at(flags);
        let names = &names[usize::from(names.first().is_some_and(|a| a == "--"))..];
        let has = |sign, letter| flags.iter().any(|f| f.starts_with(sign) && f.contains(letter));
        if command == "local" && self.local_scopes.is_empty() {
            let _ = writeln!(stderr, "sh: local: can only be used in a function");
            return 1;
        }
        // Functions have no attributes here
        if has('-', 'f') || has('-', 'F') { return 0; }
        if names.is_empty() {
            if command == "export" || command == "readonly" {
                let chosen = if command == "export" { "-x" } else { "-r" };
                for (name, value) in self.env.iter() {
                    let listed = if command == "export" { !self.attributes.hidden.contains(name) } else { self.is_readonly(name) };
                    let value = value.replace('\\', "\\\\").replace('"', "\\\"").replace('$', "\\$").replace('`', "\\`");
                    if listed { let _ = writeln!(stdout, "declare {chosen} {name}=\"{value}\""); }
                }
            }
            return 0;
        }
        let local = self.is_local(command, has('-', 'g'));
        let export = command == "export" && !has('-', 'n') || has('-', 'x');
        let unexport = command == "export" && has('-', 'n') || has('+', 'x');
        let mut rc = 0;
        for word in names {
            let (name, value) = word.split_once('=').map_or((word.as_str(), None), |(name, value)| (name, Some(value)));
            if !identifier(name) {
                let _ = writeln!(stderr, "sh: {command}: `{word}': not a valid identifier");
                rc = 1;
                continue;
            }
            // `export` and `readonly` on their own leave a local as it is
            if local { self.localize(name); }
            if has('-', 'A') && !self.make_assoc(command, name, stderr) {
                rc = 1;
                continue;
            }
            if value.is_some_and(|value| !self.assign(name, value.to_string())) {
                let _ = writeln!(stderr, "sh: {command}: {name}: readonly variable");
                rc = 1;
                continue;
            }
            if export { self.export(name, true); }
            if unexport { self.export(name, false); }
            if command == "readonly" || has('-', 'r') { Rc::make_mut(&mut self.attributes).readonly.insert(name.into()); }
        }
        rc
    }

    /// `unset [-f|-v] name...`, where a name may be an array's element.
    pub(super) fn unset(&mut self, args: &[String], stderr: &mut Vec<u8>) -> i32 {
        let functions = args.first().is_some_and(|a| a == "-f");
        let mut rc = 0;
        for arg in args.iter().skip(usize::from(args.first().is_some_and(|a| matches!(a.as_str(), "-f" | "-v" | "--")))) {
            if functions {
                if self.functions.contains_key(arg) { Rc::make_mut(&mut self.functions).remove(arg); }
                continue;
            }
            let element = arg.strip_suffix(']').and_then(|s| s.split_once('['));
            let name = element.map_or(arg.as_str(), |(name, _)| name);
            if self.is_readonly(name) {
                let _ = writeln!(stderr, "sh: unset: {name}: cannot unset: readonly variable");
                rc = 1;
            } else if let Some((name, key)) = element {
                if self.assocs.contains_key(name) {
                    if let Some(assoc) = Rc::make_mut(&mut self.assocs).get_mut(name) { assoc.remove(key); }
                } else if self.arrays.contains_key(name) {
                    let index = self.calculate(key).ok();
                    if let Some(items) = Rc::make_mut(&mut self.arrays).get_mut(name) {
                        let last = items.last_key_value().map_or(0, |(&k, _)| k as i64 + 1);
                        if let Some(index) = index.and_then(|i| usize::try_from(if i < 0 { i + last } else { i }).ok()) { items.remove(&index); }
                    }
                } else if key == "0" {
                    self.forget(name);
                }
            } else if self.has_value(name) || self.attributes.later.contains(name) {
                self.forget(name);
            } else if self.functions.contains_key(name) {
                Rc::make_mut(&mut self.functions).remove(name);
            }
        }
        rc
    }

    /// `name=(...)`, `name+=(...)`, `name[key]=value` and `name[key]+=value`; None for another word.
    pub(super) fn array_assign(&mut self, raw: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> Option<i32> {
        let (lhs, rhs) = raw.split_once('=')?;
        let (lhs, append) = lhs.strip_suffix('+').map_or((lhs, false), |lhs| (lhs, true));
        let element = lhs.strip_suffix(']').and_then(|s| s.split_once('['));
        let name = element.map_or(lhs, |(name, _)| name);
        let items = match element {
            Some(_) => None,
            None => Some(rhs.strip_prefix('(')?.strip_suffix(')')?),
        };
        if !identifier(name) { return None; }
        if self.is_readonly(name) {
            self.fail(1, &format!("{name}: readonly variable"), stderr);
            return Some(1);
        }
        let assoc = self.assocs.contains_key(name);
        if let Some((_, key)) = element {
            let index = if assoc { None } else {
                let Some(index) = self.index(name, key, stdin, stderr) else { return Some(1) };
                Some(index)
            };
            let key = if assoc { self.expand_single(key, stdin, stderr) } else { String::new() };
            let mut value = self.expand_single(rhs, stdin, stderr);
            match index {
                None => {
                    let slot = Rc::make_mut(&mut self.assocs).entry(name.into()).or_default().entry(key).or_default();
                    if append { slot.push_str(&value); } else { *slot = value; }
                }
                Some(index) => {
                    let scalar = if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name) } else { None };
                    let array = Rc::make_mut(&mut self.arrays).entry(name.into()).or_default();
                    if let Some(scalar) = scalar { array.entry(0).or_insert(scalar); }
                    if append { value.insert_str(0, array.get(&index).map_or("", String::as_str)); }
                    array.insert(index, value);
                }
            }
            return Some(self.exit_requested.unwrap_or(0));
        }
        let mut array = BTreeMap::new();
        let mut keyed = BTreeMap::new();
        if append {
            if assoc { keyed = self.assocs.get(name).cloned().unwrap_or_default(); }
            else if let Some(prev) = self.arrays.get(name) { array.clone_from(prev); }
            else if let Some(prev) = self.env.get(name) { array.insert(0, prev.clone()); }
        }
        let mut next = array.last_key_value().map_or(0, |(&key, _)| key.saturating_add(1));
        for item in tokenize(items?) {
            let word = match item {
                Token::Newline => continue,
                Token::Word(word) => word,
                _ => return Some(2),
            };
            // `[key]=value`
            let keyed_word = word.strip_prefix('[').and_then(|rest| rest.split_once("]="));
            if assoc {
                let Some((key, value)) = keyed_word else {
                    self.fail(1, &format!("{name}: {word}: must use subscript when assigning associative array"), stderr);
                    return Some(1);
                };
                let key = self.expand_single(key, stdin, stderr);
                let value = self.expand_single(value, stdin, stderr);
                keyed.insert(key, value);
            } else if let Some((key, value)) = keyed_word {
                let Some(index) = self.index(name, key, stdin, stderr) else { return Some(1) };
                let value = self.expand_single(value, stdin, stderr);
                array.insert(index, value);
                next = index.saturating_add(1);
            } else {
                let mut values = Vec::new();
                self.expand_word_into(&word, stdin, stderr, &mut values);
                for value in values {
                    array.insert(next, value);
                    next = next.saturating_add(1);
                }
            }
        }
        if assoc {
            Rc::make_mut(&mut self.assocs).insert(name.into(), keyed);
        } else {
            if self.env.contains_key(name) { Rc::make_mut(&mut self.env).remove(name); }
            Rc::make_mut(&mut self.arrays).insert(name.into(), array);
        }
        Some(self.exit_requested.unwrap_or(0))
    }

    /// An indexed array's subscript; a negative one counts from the end.
    fn index(&mut self, name: &str, key: &str, stdin: &[u8], stderr: &mut Vec<u8>) -> Option<usize> {
        let index = self.arithmetic(key, stdin, stderr)?;
        let last = self.arrays.get(name).and_then(|a| a.last_key_value()).map_or(0, |(&k, _)| k as i64 + 1);
        let found = usize::try_from(if index < 0 { index + last } else { index }).ok();
        if found.is_none() { self.fail(1, &format!("{name}[{key}]: bad array subscript"), stderr); }
        found
    }

    /// The variables as `name=value` lines, as `set` without arguments lists them.
    pub(super) fn list_variables(&self, stdout: &mut Vec<u8>) {
        for (k, v) in self.env.iter() { let _ = writeln!(stdout, "{k}={}", quoted(v)); }
    }
}
