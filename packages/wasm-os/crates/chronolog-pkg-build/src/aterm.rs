//! A `.drv` file as Nix writes it: `Derive([outputs],[input derivations],[input sources],system,builder,[args],[env])`.

use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq)]
pub struct Output {
    pub name: String,
    pub path: String,
    /// `sha256`, or `r:sha256` for a hash of the Nix archive; empty unless the output is fixed.
    pub algo: String,
    /// In hexadecimal.
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Derivation {
    pub outputs: Vec<Output>,
    pub input_drvs: Vec<(String, Vec<String>)>,
    pub input_srcs: Vec<String>,
    pub builder: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

struct Reader<'a>(&'a [u8], usize);

impl Reader<'_> {
    fn eat(&mut self, text: &str) -> Result<(), String> {
        if self.0[self.1..].starts_with(text.as_bytes()) {
            self.1 += text.len();
            return Ok(());
        }
        Err(format!("a derivation is damaged at byte {}: no `{text}`", self.1))
    }

    fn string(&mut self) -> Result<String, String> {
        self.eat("\"")?;
        let mut out = Vec::new();
        loop {
            let byte = *self.0.get(self.1).ok_or("a derivation ends inside a string")?;
            self.1 += 1;
            match byte {
                b'"' => return String::from_utf8(out).map_err(|_| "a derivation holds a string that is not UTF-8".into()),
                b'\\' => {
                    let escaped = *self.0.get(self.1).ok_or("a derivation ends inside a string")?;
                    self.1 += 1;
                    out.push(match escaped { b'n' => b'\n', b'r' => b'\r', b't' => b'\t', other => other });
                }
                other => out.push(other),
            }
        }
    }

    fn list<T>(&mut self, item: fn(&mut Self) -> Result<T, String>) -> Result<Vec<T>, String> {
        self.eat("[")?;
        let mut out = Vec::new();
        while self.eat("]").is_err() {
            if !out.is_empty() {
                self.eat(",")?;
            }
            out.push(item(self)?);
        }
        Ok(out)
    }

    /// `(a,b,…)`: strings between the marks.
    fn strings<const N: usize>(&mut self) -> Result<[String; N], String> {
        let mut out = [const { String::new() }; N];
        for (i, slot) in out.iter_mut().enumerate() {
            self.eat(if i == 0 { "(" } else { "," })?;
            *slot = self.string()?;
        }
        self.eat(")")?;
        Ok(out)
    }
}

impl Derivation {
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut r = Reader(text.as_bytes(), 0);
        r.eat("Derive(")?;
        let outputs = r.list(|r| r.strings().map(|[name, path, algo, hash]| Output { name, path, algo, hash }))?;
        r.eat(",")?;
        let input_drvs = r.list(|r| {
            r.eat("(")?;
            let path = r.string()?;
            r.eat(",")?;
            let outputs = r.list(Reader::string)?;
            r.eat(")")?;
            Ok((path, outputs))
        })?;
        r.eat(",")?;
        let input_srcs = r.list(Reader::string)?;
        r.eat(",")?;
        r.string()?; // the system it is for: its programs are this OS's own
        r.eat(",")?;
        let builder = r.string()?;
        r.eat(",")?;
        let args = r.list(Reader::string)?;
        r.eat(",")?;
        let env = r.list(|r| r.strings().map(|[key, value]| (key, value)))?.into_iter().collect();
        r.eat(")")?;
        Ok(Self { outputs, input_drvs, input_srcs, builder, args, env })
    }

    /// Whether it fetches: its output is known by its hash.
    pub fn is_fixed(&self) -> bool {
        self.outputs.iter().any(|o| !o.hash.is_empty())
    }

    pub fn output(&self, name: &str) -> Option<&Output> {
        self.outputs.iter().find(|o| o.name == name)
    }
}

/// `hello-2.12.3` of `/nix/store/<hash>-hello-2.12.3.drv`.
pub fn name_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    let name = name.get(33..).unwrap_or(name);
    name.strip_suffix(".drv").unwrap_or(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_nix_writes() {
        let text = r#"Derive([("out","/nix/store/a-x","r:sha256","00ff")],[("/nix/store/b.drv",["dev","out"])],["/nix/store/c.sh"],"x86_64-linux","/bin/sh",["-e","a\"b\\c"],[("k","one\ntwo"),("out","/nix/store/a-x")])"#;
        let drv = Derivation::parse(text).unwrap();
        assert_eq!(drv.output("out").unwrap().algo, "r:sha256");
        assert_eq!(drv.input_drvs, [("/nix/store/b.drv".to_owned(), vec!["dev".to_owned(), "out".to_owned()])]);
        assert_eq!(drv.args, ["-e", "a\"b\\c"]);
        assert_eq!(drv.env["k"], "one\ntwo");
        assert!(Derivation::parse(&text[..text.len() - 1]).is_err());
        assert_eq!(name_of("/nix/store/0mvzg2dqivqc8ndvy2dxsh1zx9385ysn-hello-2.12.3.drv"), "hello-2.12.3");
    }
}
