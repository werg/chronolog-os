//! Descriptors from 3 on, which stand for files: `exec 3> f`, `done 3< f`, `>&3`, `<&3` and
//! `read -u 3`; from 10 on `exec {name}< f` finds one, for `read -u "$name"` and `exec {name}<&-`.
//! A write appends to the file at once, and a reader takes it from where the last one stopped.
use super::{lookup, quoted, Dup, Fd, Shell, Token};
use crate::coreutils;
use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::rc::Rc;

/// The first number that `{name}<` gives.
const FIRST_FREE: u8 = 10;

pub(super) struct OpenFile {
    path: String,
    writes: bool,
    at: Cell<usize>,
}

pub(super) type Descriptors = BTreeMap<u8, Rc<OpenFile>>;

impl OpenFile {
    /// What is left to read.
    pub(super) fn rest(&self) -> Vec<u8> {
        let bytes = fs::read(&self.path).unwrap_or_default();
        bytes.get(self.at.get()..).map(<[u8]>::to_vec).unwrap_or_default()
    }

    pub(super) fn took(&self, bytes: usize) {
        self.at.set(self.at.get() + bytes);
    }
}

pub(super) fn redirects_descriptors(token: &Token) -> bool {
    matches!(token, Token::OpenFd { .. } | Token::DupFd { .. })
}

impl Shell {
    pub(super) fn reader(&self, fd: u8) -> Option<Rc<OpenFile>> {
        self.descriptors.get(&fd).filter(|f| !f.writes).cloned()
    }

    /// Run a command with its redirections of descriptors, which `exec` keeps.
    pub(super) fn exec_with_descriptors(&mut self, stage: &[Token], compound: usize, stdin: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> i32 {
        let saved = Rc::clone(&self.descriptors);
        let mut rest = stage[..compound].to_vec();
        let mut input = None;
        let mut tokens = stage[compound..].iter();
        while let Some(token) = tokens.next() {
            let failed = match token {
                Token::OpenFd { fd, reads, append } => {
                    let Some(Token::Word(word)) = tokens.next() else { break };
                    let name = self.expand_single(word, stdin, stderr);
                    let number = match fd {
                        Fd::Number(number) => Some(*number),
                        Fd::Named(_) => (FIRST_FREE..u8::MAX).find(|n| !self.descriptors.contains_key(n)),
                    };
                    match number {
                        None => Some("too many open files".into()),
                        Some(number) => match self.open(number, &name, *reads, *append) {
                            Err(e) => Some(format!("{name}: {}", coreutils::reason(&e))),
                            Ok(()) => match fd {
                                Fd::Named(name) => self.assign(name, number.to_string()).err(),
                                Fd::Number(_) => None,
                            },
                        },
                    }
                }
                Token::DupFd { fd, from } => {
                    let from = match from {
                        Dup::Close => "-".to_string(),
                        Dup::Number(number) => number.to_string(),
                        Dup::Word => {
                            let Some(Token::Word(word)) = tokens.next() else { break };
                            self.expand_single(word, stdin, stderr)
                        }
                    };
                    let number = match fd {
                        Fd::Number(number) => Ok(*number),
                        Fd::Named(name) => self.value_of(name).parse().map_err(|_| format!("{name}: ambiguous redirect")),
                    };
                    match (number, from.parse::<u8>()) {
                        (Err(e), _) => Some(e),
                        (Ok(fd), _) if from == "-" => {
                            if fd < 3 { Some(format!("{fd}: closing it is not supported here")) } else {
                                Rc::make_mut(&mut self.descriptors).remove(&fd);
                                None
                            }
                        }
                        (Ok(_), Err(_)) => Some(format!("{from}: ambiguous redirect")),
                        (Ok(fd), Ok(from)) if fd == from => None,
                        (Ok(1), Ok(2)) => {
                            rest.push(Token::OutToErr);
                            None
                        }
                        (Ok(2), Ok(1)) => {
                            rest.push(Token::ErrToOut);
                            None
                        }
                        (Ok(_), Ok(0..=2)) => Some(format!("{from}: only a file's descriptor can be copied here")),
                        (Ok(fd), Ok(from)) => match self.descriptors.get(&from).filter(|f| fd > 2 || f.writes != (fd == 0)).cloned() {
                            Some(file) => {
                                match fd {
                                    0 => input = Some(file),
                                    1 => rest.extend([Token::RedirAppend, Token::Word(quoted(&file.path).into_owned())]),
                                    2 => rest.extend([Token::RedirErrAppend, Token::Word(quoted(&file.path).into_owned())]),
                                    _ => { Rc::make_mut(&mut self.descriptors).insert(fd, file); }
                                }
                                None
                            }
                            None => Some(format!("{from}: Bad file descriptor")),
                        },
                    }
                }
                other => {
                    rest.push(other.clone());
                    None
                }
            };
            if let Some(why) = failed {
                let _ = writeln!(stderr, "sh: {why}");
                self.descriptors = saved;
                return 1;
            }
        }
        let first = match rest.first() {
            Some(Token::Word(word)) => word.as_str(),
            _ => "",
        };
        // `exec` alone: they are the shell's from here on
        if compound == 0 && rest.len() == 1 && first == "exec" && input.is_none() { return 0; }
        let rc = match input {
            Some(file) => {
                // These leave what they did not read to the next command
                let partly = compound > 0 || self.functions.contains_key(first) || lookup::is_builtin(first);
                let data = file.rest();
                let outer = std::mem::take(&mut self.input_offset);
                let rc = self.exec_simple(&rest, &data, stdout, stderr);
                file.took(if partly { self.input_offset } else { data.len() });
                self.input_offset = outer;
                rc
            }
            None => self.exec_simple(&rest, stdin, stdout, stderr),
        };
        self.descriptors = saved;
        rc
    }

    fn open(&mut self, fd: u8, name: &str, reads: bool, append: bool) -> std::io::Result<()> {
        let path = coreutils::resolve_path(&self.cwd, name);
        if reads {
            fs::File::open(&path)?;
        } else {
            let new = self.makes(&path);
            fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&path)?;
            if new { self.made(&path, false); }
        }
        Rc::make_mut(&mut self.descriptors).insert(fd, Rc::new(OpenFile { path, writes: !reads, at: Cell::new(0) }));
        Ok(())
    }
}
