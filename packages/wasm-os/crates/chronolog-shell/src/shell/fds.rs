//! Where a command reads and writes. Its redirections apply in the order they are written, `exec`
//! alone keeps them, and a descriptor from 3 on stands for a file (`exec 3> f`, `done 3< f`) or for
//! what another one was when it was copied (`exec 6>&1`, `7<&0`). From 10 on `exec {name}< f` finds one.
//!
//! What a command writes is in a buffer until it ends. Every place such a buffer goes to has a
//! number, so that `>&6` inside `{ ... } > log` finds the buffer around it: what it writes is held
//! until that one is written to again, and comes in the order it was written.
use super::{Dup, Fd, Shell, Token};
use crate::coreutils;
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Seek, SeekFrom, Write};
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};

/// The first number that `{name}<` gives.
const FIRST_FREE: u8 = 10;

enum Source {
    File(String),
    Null,
    /// The output of this shell, or of a part of it whose output goes elsewhere.
    Stream,
    /// All of an input.
    Input(Vec<u8>),
}

pub(super) struct OpenFile {
    /// Which file, output or input it is: copies are the same one.
    pub(super) id: u32,
    source: Source,
    writes: bool,
    /// `<>`: it is read and written, both from the same place on.
    both: bool,
    at: Cell<usize>,
}

pub(super) type Descriptors = BTreeMap<u8, Rc<OpenFile>>;
/// What was written to outputs that are not written to now, by their number.
pub(super) type Held = Rc<RefCell<BTreeMap<u32, Vec<u8>>>>;

pub(super) fn new_id() -> u32 {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

impl OpenFile {
    fn new(source: Source, writes: bool) -> Rc<Self> {
        Rc::new(Self { id: new_id(), source, writes, both: false, at: Cell::new(0) })
    }

    pub(super) fn stream() -> Rc<Self> {
        Self::new(Source::Stream, true)
    }
}

pub(super) enum Input<'a> {
    Text(Cow<'a, [u8]>),
    File(String),
    Copy(Rc<OpenFile>),
}

impl Input<'_> {
    pub(super) fn copied(&self) -> Option<Rc<OpenFile>> {
        match self {
            Self::Copy(file) => Some(Rc::clone(file)),
            _ => None,
        }
    }
}

/// The file whose bytes are a command's input.
#[derive(Clone)]
pub(super) struct InputFile {
    path: String,
    len: usize,
    /// Where its bytes end, which tells them from another input.
    end: usize,
}

impl InputFile {
    pub(super) fn new(path: String, bytes: &[u8]) -> Self {
        Self { path, len: bytes.len(), end: bytes.as_ptr_range().end as usize }
    }

    /// The file at the place `rest`, what is left to read of the input, begins.
    pub(super) fn open(&self, rest: &[u8]) -> Option<fs::File> {
        if rest.as_ptr_range().end as usize != self.end { return None; }
        let mut file = fs::File::open(&self.path).ok()?;
        file.seek(SeekFrom::Start(self.len.checked_sub(rest.len())? as u64)).ok()?;
        Some(file)
    }
}

/// A command's input, where it is not the one around it, and its two outputs.
pub(super) struct Redirected<'a> {
    pub(super) input: Option<Input<'a>>,
    pub(super) to: [Rc<OpenFile>; 2],
}

pub(super) fn redirects_descriptors(token: &Token) -> bool {
    matches!(token, Token::OpenFd { .. } | Token::DupFd { .. })
}

/// `exec` with redirections and no command, which stay.
pub(super) fn lone_exec(stage: &[Token]) -> bool {
    let mut tokens = stage.iter();
    if !matches!(tokens.next(), Some(Token::Word(w)) if w == "exec") { return false; }
    while let Some(token) = tokens.next() {
        match token {
            Token::ErrToOut | Token::OutToErr | Token::Heredoc { .. } | Token::DupFd { from: Dup::Close | Dup::Number(_), .. } => {}
            Token::Word(_) => return false,
            // The file's name
            _ => { tokens.next(); }
        }
    }
    stage.len() > 1
}

impl Shell {
    /// Whether what goes to stderr goes to the same place as stdout, as in a block with `2>&1`.
    pub(super) fn merged(&self) -> bool {
        self.streams[0] == self.streams[1]
    }

    /// The buffer that what this shell writes goes to from here on is a new one.
    pub(super) fn capture(&mut self) {
        self.to[0] = OpenFile::stream();
        self.streams[0] = self.to[0].id;
    }

    pub(super) fn reader(&self, fd: u8) -> Option<Rc<OpenFile>> {
        self.descriptors.get(&fd).filter(|f| !f.writes || f.both).cloned()
    }

    /// All of a file, also what was read of it.
    fn whole(&self, file: &OpenFile) -> Vec<u8> {
        match &file.source {
            Source::File(path) => fs::read(path).unwrap_or_default(),
            Source::Input(bytes) => bytes.clone(),
            Source::Null | Source::Stream => Vec::new(),
        }
    }

    /// What is left to read of a file.
    pub(super) fn rest(&self, file: &OpenFile) -> Vec<u8> {
        self.keep_place();
        let mut bytes = self.whole(file);
        bytes.drain(..file.at.get().min(bytes.len()));
        bytes
    }

    pub(super) fn took(&mut self, file: &OpenFile, bytes: usize) {
        self.read_to(file, file.at.get() + bytes);
    }

    /// A file was read up to `at`, for all its copies.
    pub(super) fn read_to(&mut self, file: &OpenFile, at: usize) {
        file.at.set(at);
        for copy in self.descriptors.values().filter(|copy| copy.id == file.id) { copy.at.set(at); }
        self.find_place();
    }

    /// Another input takes the place of this one: a copy goes on where it was read to.
    pub(super) fn begin(&mut self, copied: Option<&OpenFile>) {
        self.keep_place();
        (self.input_id, self.input_offset) = copied.map_or_else(|| (new_id(), 0), |file| (file.id, file.at.get()));
    }

    /// Before another input takes its place: the copies of this one know how far it was read.
    fn keep_place(&self) {
        for copy in self.descriptors.values().filter(|copy| copy.id == self.input_id) { copy.at.set(self.input_offset); }
    }

    /// The input goes on where its copies have left it.
    pub(super) fn find_place(&mut self) {
        if let Some(copy) = self.descriptors.values().find(|copy| copy.id == self.input_id) { self.input_offset = copy.at.get(); }
    }

    /// Put `bytes` where `to` leads; `stdout` and `stderr` are the buffers `streams` numbers.
    pub(super) fn deliver(&self, to: &OpenFile, bytes: &[u8], stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) -> Result<(), String> {
        if bytes.is_empty() { return Ok(()); }
        if to.id == self.streams[0] {
            stdout.extend_from_slice(bytes);
        } else if to.id == self.streams[1] {
            stderr.extend_from_slice(bytes);
        } else if matches!(to.source, Source::Stream) || self.around.contains(&to.id) {
            self.held.borrow_mut().entry(to.id).or_default().extend_from_slice(bytes);
        } else if let (Source::File(path), true) = (&to.source, to.both) {
            let at = to.at.get();
            let written = fs::OpenOptions::new().write(true).open(path).and_then(|mut file| {
                file.seek(SeekFrom::Start(at as u64))?;
                file.write_all(bytes)
            });
            written.map_err(|e| format!("{path}: {}", coreutils::reason(&e)))?;
            to.at.set(at + bytes.len());
            for copy in self.descriptors.values().filter(|copy| copy.id == to.id) { copy.at.set(at + bytes.len()); }
        } else if let Source::File(path) = &to.source {
            match fs::OpenOptions::new().append(true).open(path).and_then(|mut file| file.write_all(bytes)) {
                // Removed since it was opened: nobody can read it
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("{path}: {}", coreutils::reason(&e))),
                Ok(()) => {}
            }
        }
        Ok(())
    }

    /// What was held for the outputs written to now.
    pub(super) fn release(&self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let mut held = self.held.borrow_mut();
        if held.is_empty() { return; }
        if let Some(bytes) = held.remove(&self.streams[0]) { stdout.extend(bytes); }
        if let Some(bytes) = held.remove(&self.streams[1]) { stderr.extend(bytes); }
    }

    /// The file an input is, where it is one and not text this shell makes up.
    pub(super) fn file_of(&self, input: &Input) -> Option<String> {
        let path = match input {
            Input::File(name) => coreutils::resolve_path(&self.cwd, name),
            Input::Copy(file) => match &file.source {
                Source::File(path) => path.clone(),
                _ => return None,
            },
            Input::Text(_) => return None,
        };
        (!["/dev/", "/proc/", "/etc/"].iter().any(|dir| path.starts_with(dir))).then_some(path)
    }

    /// The bytes of a command's input; `begin` says where a copy goes on.
    pub(super) fn input<'a>(&self, input: Input<'a>) -> Result<Cow<'a, [u8]>, String> {
        let name = match input {
            Input::Text(text) => return Ok(text),
            Input::Copy(file) => return Ok(self.whole(&file).into()),
            Input::File(name) => name,
        };
        if name == "/dev/null" { return Ok(Cow::Borrowed(&[])); }
        let path = coreutils::resolve_path(&self.cwd, &name);
        match coreutils::read_virtual_file(&path, &self.cwd, &self.env, &self.identity) {
            Some(bytes) => Ok(bytes.into()),
            None => fs::read(&path).map(Cow::Owned).map_err(|e| format!("{name}: {}", coreutils::reason(&e))),
        }
    }

    /// Apply the redirection at `i` to `io`, and step over it; false when there is none. An error
    /// has the status the command ends with.
    pub(super) fn redirect<'a>(&mut self, tail: &'a [Token], i: &mut usize, io: &mut Redirected<'a>, stdin: &[u8], stderr: &mut Vec<u8>) -> Result<bool, (i32, String)> {
        let failed = |why: String| (1, why);
        let named = matches!(&tail[*i], Token::RedirOut | Token::RedirAppend | Token::RedirIn | Token::RedirErr | Token::RedirErrAppend | Token::RedirBoth
            | Token::RedirBothAppend | Token::HereString | Token::OpenFd { .. } | Token::DupFd { from: Dup::Word, .. });
        let name = match tail.get(*i + 1) {
            _ if !named => String::new(),
            Some(Token::Word(word)) => self.expand_single(word, stdin, stderr),
            _ => return Err((2, "invalid syntax".into())),
        };
        match &tail[*i] {
            Token::RedirOut | Token::RedirAppend => io.to[0] = self.writer(&name, tail[*i] == Token::RedirAppend, io).map_err(failed)?,
            Token::RedirErr | Token::RedirErrAppend => io.to[1] = self.writer(&name, tail[*i] == Token::RedirErrAppend, io).map_err(failed)?,
            Token::RedirBoth | Token::RedirBothAppend => {
                io.to[0] = self.writer(&name, tail[*i] == Token::RedirBothAppend, io).map_err(failed)?;
                io.to[1] = Rc::clone(&io.to[0]);
            }
            Token::ErrToOut => io.to[1] = Rc::clone(&io.to[0]),
            Token::OutToErr => io.to[0] = Rc::clone(&io.to[1]),
            Token::RedirIn => io.input = Some(Input::File(name)),
            Token::HereString => io.input = Some(Input::Text(Cow::Owned((name + "\n").into_bytes()))),
            Token::Heredoc { body, expand } => io.input = Some(Input::Text(if *expand {
                Cow::Owned(self.expand_heredoc(body, stdin, stderr).into_bytes())
            } else {
                Cow::Borrowed(body.as_bytes())
            })),
            Token::OpenFd { fd: Fd::Number(fd @ 0..=2), reads: true, append: true } => {
                let file = self.both(&name).map_err(failed)?;
                if *fd == 0 { io.input = Some(Input::Copy(file)); } else { io.to[usize::from(*fd) - 1] = file; }
            }
            Token::OpenFd { fd, reads, append } => {
                let number = match fd {
                    Fd::Number(number) => *number,
                    Fd::Named(_) => (FIRST_FREE..u8::MAX).find(|n| !self.descriptors.contains_key(n)).ok_or_else(|| failed("too many open files".into()))?,
                };
                let file = if *reads && *append {
                    self.both(&name).map_err(failed)?
                } else if *reads {
                    let path = coreutils::resolve_path(&self.cwd, &name);
                    if name == "/dev/null" { OpenFile::new(Source::Null, false) } else {
                        fs::File::open(&path).map_err(|e| failed(format!("{name}: {}", coreutils::reason(&e))))?;
                        OpenFile::new(Source::File(path), false)
                    }
                } else {
                    self.writer(&name, *append, io).map_err(failed)?
                };
                Rc::make_mut(&mut self.descriptors).insert(number, file);
                if let Fd::Named(name) = fd { self.assign(name, number.to_string()).map_err(failed)?; }
            }
            Token::DupFd { fd, from } => {
                let from = match from {
                    Dup::Close => "-".to_string(),
                    Dup::Number(number) => number.to_string(),
                    Dup::Word => name,
                };
                let fd = match fd {
                    Fd::Number(number) => *number,
                    Fd::Named(name) => self.value_of(name).parse().map_err(|_| failed(format!("{name}: ambiguous redirect")))?,
                };
                if from == "-" {
                    match fd {
                        // Nothing to read, and what is written is lost
                        0 => io.input = Some(Input::Text(Cow::Borrowed(&[]))),
                        1 | 2 => io.to[usize::from(fd) - 1] = OpenFile::new(Source::Null, true),
                        _ => { Rc::make_mut(&mut self.descriptors).remove(&fd); }
                    }
                } else {
                    let from: u8 = from.parse().map_err(|_| failed(format!("{from}: ambiguous redirect")))?;
                    if from != fd { self.copy(fd, from, io, stdin).map_err(failed)?; }
                }
            }
            _ => return Ok(false),
        }
        *i += 1 + usize::from(named);
        Ok(true)
    }

    /// `fd>&from` and `fd<&from`
    fn copy(&mut self, fd: u8, from: u8, io: &mut Redirected<'_>, stdin: &[u8]) -> Result<(), String> {
        let file = match from {
            0 => match io.input.take() {
                None => {
                    Rc::new(OpenFile { id: self.input_id, source: Source::Input(stdin.to_vec()), writes: false, both: false, at: Cell::new(self.input_offset) })
                }
                Some(Input::Copy(file)) => {
                    io.input = Some(Input::Copy(Rc::clone(&file)));
                    file
                }
                Some(input) => {
                    let file = OpenFile::new(Source::Input(self.input(input)?.into_owned()), false);
                    io.input = Some(Input::Copy(Rc::clone(&file)));
                    file
                }
            },
            1 | 2 => Rc::clone(&io.to[usize::from(from) - 1]),
            _ => self.descriptors.get(&from).cloned().ok_or_else(|| format!("{from}: Bad file descriptor"))?,
        };
        if fd < 3 && !file.both && file.writes != (fd > 0) { return Err(format!("{from}: Bad file descriptor")); }
        match fd {
            0 => io.input = Some(Input::Copy(file)),
            1 | 2 => io.to[usize::from(fd) - 1] = file,
            _ => { Rc::make_mut(&mut self.descriptors).insert(fd, file); }
        }
        Ok(())
    }

    /// The file `name` to read and to write, made where it is not there.
    fn both(&self, name: &str) -> Result<Rc<OpenFile>, String> {
        if name == "/dev/null" { return Ok(Rc::new(OpenFile { id: new_id(), source: Source::Null, writes: true, both: true, at: Cell::new(0) })); }
        let path = coreutils::resolve_path(&self.cwd, name);
        let new = self.makes(&path);
        fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(|e| format!("{name}: {}", coreutils::reason(&e)))?;
        if new { self.made(&path, false); }
        Ok(Rc::new(OpenFile { id: new_id(), source: Source::File(path), writes: true, both: true, at: Cell::new(0) }))
    }

    /// The file `name` to write to, made or emptied now.
    fn writer(&self, name: &str, append: bool, io: &Redirected<'_>) -> Result<Rc<OpenFile>, String> {
        match name {
            "/dev/null" => return Ok(OpenFile::new(Source::Null, true)),
            "/dev/stdout" | "/dev/fd/1" => return Ok(Rc::clone(&io.to[0])),
            "/dev/stderr" | "/dev/fd/2" => return Ok(Rc::clone(&io.to[1])),
            _ => {}
        }
        if let Some(file) = name.strip_prefix("/dev/fd/").and_then(|fd| fd.parse().ok()).and_then(|fd: u8| self.descriptors.get(&fd)).filter(|file| file.writes) {
            return Ok(Rc::clone(file));
        }
        let path = coreutils::resolve_path(&self.cwd, name);
        let new = self.makes(&path);
        fs::OpenOptions::new().create(true).write(true).append(append).truncate(!append).open(&path).map_err(|e| format!("{name}: {}", coreutils::reason(&e)))?;
        if new { self.made(&path, false); }
        Ok(OpenFile::new(Source::File(path), true))
    }
}
