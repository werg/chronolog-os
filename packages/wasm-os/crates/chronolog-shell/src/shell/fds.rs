//! Where a command reads and writes. Its redirections apply in the order they are written, `exec`
//! alone keeps them, and a descriptor from 3 on stands for a file (`exec 3> f`, `done 3< f`) or for
//! what another one was when it was copied (`exec 6>&1`, `7<&0`). From 10 on `exec {name}< f` finds one.
//!
//! What a command writes is in a buffer until it ends. Every place such a buffer goes to has a
//! number, so that `>&6` inside `{ ... } > log` finds the buffer around it: what it writes is held
//! until that one is written to again, and comes in the order it was written.
use super::{sdk, Dup, Fd, Shell, Token};
use crate::{access, coreutils};
use crate::input::Input;
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use crate::files as fs;
use std::io::{Seek, SeekFrom, Write};
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};

/// The first number that `{name}<` gives.
const FIRST_FREE: u8 = 10;

enum Source {
    File(String),
    Null,
    /// Copied from stdin (`4<&0`) or another input redirection.
    Copied,
    /// The output of this shell, or of a part of it whose output goes elsewhere.
    Stream,
}

/// How an open shell descriptor is wired into a child process on fd `>= 4`.
pub(super) enum ChildFd {
    /// Borrowed OS descriptor owned by `OpenFile` (`pipe`/`shared`), process stdin (`0`), or a pipe `Input`.
    Borrowed(i32),
    /// Newly opened OS file (e.g. `/dev/null`) kept alive until spawn finishes.
    Owned(fs::File),
    /// Copied `Input` backed by a file: tracks its starting offset to advance `Input` on child completion.
    CopiedFile(Rc<Input>, fs::File, u64),
    /// Copied `Input` materialized into a `Spool` so buffered stdin bytes are readable by the child.
    CopiedSpool(Rc<Input>, sdk::Spool),
    /// Copied shell output stream (`Source::Stream`) routed to process stdio or a captured spool.
    Stream,
}

pub(super) struct OpenFile {
    /// Which file, output or input it is: copies are the same one.
    pub(super) id: u32,
    source: Source,
    writes: bool,
    /// `<>`: it is read and written, both from the same place on.
    both: bool,
    /// Where a file that is written and read goes on.
    at: Rc<Cell<usize>>,
    /// The last offset synchronized between `at` and `shared`.
    synced_at: Cell<usize>,
    /// What is read from it.
    input: RefCell<Rc<Input>>,
    /// A FIFO, or an exchange with the outside (`/dev/http`), which is open for as long as this is.
    pipe: Option<Rc<fs::File>>,
    /// One shared open-file description for `Source::File`, retained across aliases and child spawns.
    shared: RefCell<Option<Rc<fs::File>>>,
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
        Self::of(source, writes, false)
    }

    fn of(source: Source, writes: bool, both: bool) -> Rc<Self> {
        let at = Rc::<Cell<usize>>::default();
        let input = match &source {
            Source::File(path) if both || !writes => Input::file(path.clone(), Rc::clone(&at)),
            _ => Input::none(),
        };
        Rc::new(Self {
            id: new_id(),
            source,
            writes,
            both,
            at,
            synced_at: Cell::new(0),
            input: RefCell::new(input),
            pipe: None,
            shared: RefCell::new(None),
        })
    }

    /// The FIFO at `path`, if it is one: not opened again for each command, or its other end would see it closed.
    fn fifo(path: &str, reads: bool, writes: bool) -> std::io::Result<Option<Rc<Self>>> {
        Ok(access::open_fifo(path, reads, writes)?.map(|file| Self::held(path, file, reads, writes)))
    }

    /// `file` itself, for all who read or write it.
    fn held(path: &str, file: fs::File, reads: bool, writes: bool) -> Rc<Self> {
        let file = Rc::new(file);
        let input = if reads { Input::pipe(Rc::clone(&file)) } else { Input::none() };
        Rc::new(Self {
            id: new_id(),
            source: Source::File(path.into()),
            writes,
            both: reads && writes,
            at: Rc::default(),
            synced_at: Cell::new(0),
            input: RefCell::new(input),
            pipe: Some(file),
            shared: RefCell::new(None),
        })
    }

    /// The copy of an input that another descriptor is.
    pub(super) fn copy_of(input: &Rc<Input>) -> Rc<Self> {
        Rc::new(Self {
            id: new_id(),
            source: Source::Copied,
            writes: false,
            both: false,
            at: Rc::default(),
            synced_at: Cell::new(0),
            input: RefCell::new(Rc::clone(input)),
            pipe: None,
            shared: RefCell::new(None),
        })
    }

    /// Whether this descriptor is open for reading.
    pub(super) fn is_readable(&self) -> bool {
        !self.writes || self.both
    }

    /// Pull any offset advance performed by child processes on the shared OS open-file description
    /// back into `self.at` and invalidate cached file input bytes when needed.
    pub(super) fn sync_position(&self) {
        let Some(file) = self.shared.borrow().as_ref().cloned() else { return };
        if !(self.both || !self.writes) { return; }
        let Ok(pos) = (&*file).stream_position() else { return };
        let pos = pos as usize;
        let moved = pos != self.synced_at.get();
        if moved {
            self.at.set(pos);
            self.synced_at.set(pos);
        }
        if (moved || self.both) && matches!(self.source, Source::File(_)) {
            if let Source::File(path) = &self.source {
                *self.input.borrow_mut() = Input::file(path.clone(), Rc::clone(&self.at));
            }
        }
    }

    /// What a command reads from it: of a file, what it has now, if it was written to or all of it was read.
    pub(super) fn input(&self) -> Rc<Input> {
        self.sync_position();
        let mut input = self.input.borrow_mut();
        if self.pipe.is_some() { return Rc::clone(&input); }
        if let (Source::File(path), true) = (&self.source, self.both || self.at.get() > 0 && !input.has_rest()) {
            *input = Input::file(path.clone(), Rc::clone(&self.at));
        }
        Rc::clone(&input)
    }

    /// The path of a file that is only written, and what is written goes to its end.
    pub(super) fn plain_file(&self) -> Option<&str> {
        match &self.source {
            Source::File(path) if self.writes && !self.both && self.pipe.is_none() => Some(path),
            Source::Null if self.writes => Some("/dev/null"),
            _ => None,
        }
    }

    /// The FIFO that is written, if it is one.
    pub(super) fn pipe(&self) -> Option<Rc<fs::File>> {
        self.pipe.clone().filter(|_| self.writes)
    }

    /// Open (or reuse) an OS file descriptor for passing to a child process on fd >= 4.
    pub(super) fn open_for_child(&self) -> Option<ChildFd> {
        if let Some(pipe) = &self.pipe {
            return Some(ChildFd::Borrowed(super::control::raw(pipe)));
        }
        match &self.source {
            Source::Null => {
                let file = fs::OpenOptions::new().read(!self.writes || self.both).write(self.writes).open("/dev/null").ok()?;
                Some(ChildFd::Owned(file))
            }
            Source::Copied => {
                let input = Rc::clone(&self.input.borrow());
                match input.for_program() {
                    sdk::Stdin::Own => Some(ChildFd::Borrowed(0)),
                    sdk::Stdin::Shared(file) => Some(ChildFd::Borrowed(super::control::raw(file))),
                    sdk::Stdin::File(mut file) => {
                        let start = file.stream_position().unwrap_or(0);
                        Some(ChildFd::CopiedFile(input, file, start))
                    }
                    sdk::Stdin::Bytes(bytes) => {
                        let mut spool = sdk::Spool::new().ok()?;
                        spool.file_mut().write_all(bytes).ok()?;
                        spool.file_mut().rewind().ok()?;
                        Some(ChildFd::CopiedSpool(input, spool))
                    }
                }
            }
            Source::File(path) => {
                let mut slot = self.shared.borrow_mut();
                if slot.is_none() {
                    let mut opts = fs::OpenOptions::new();
                    if self.both {
                        opts.read(true).write(true);
                    } else if self.writes {
                        opts.write(true).append(true);
                    } else {
                        opts.read(true);
                    }
                    let mut file = opts.open(path).ok()?;
                    let at = self.at.get();
                    if self.both || !self.writes {
                        let _ = file.seek(SeekFrom::Start(at as u64));
                    }
                    self.synced_at.set(at);
                    *slot = Some(Rc::new(file));
                } else if let Some(file) = slot.as_ref() {
                    let at = self.at.get();
                    if (self.both || !self.writes) && at != self.synced_at.get() {
                        let _ = (&**file).seek(SeekFrom::Start(at as u64));
                        self.synced_at.set(at);
                    }
                }
                Some(ChildFd::Borrowed(super::control::raw(slot.as_ref()?)))
            }
            Source::Stream => Some(ChildFd::Stream),
        }
    }

    pub(super) fn stream() -> Rc<Self> {
        Self::new(Source::Stream, true)
    }
}

pub(super) enum Given<'a> {
    Text(Cow<'a, [u8]>),
    File(String),
    Copy(Rc<OpenFile>),
}

/// A command's input, where it is not the one around it, and its two outputs.
pub(super) struct Redirected<'a> {
    pub(super) input: Option<Given<'a>>,
    pub(super) to: [Rc<OpenFile>; 2],
}

pub(super) fn redirects_descriptors(token: &Token) -> bool {
    matches!(token, Token::OpenFd { .. } | Token::DupFd { .. })
}

/// How many tokens the redirection that begins with `token` takes: with a file's name two. 0 where none begins.
pub(super) fn redirection_len(token: &Token) -> usize {
    match token {
        Token::RedirOut | Token::RedirOver | Token::RedirAppend | Token::RedirIn | Token::RedirErr | Token::RedirErrAppend | Token::RedirBoth
        | Token::RedirBothAppend | Token::HereString | Token::OpenFd { .. } | Token::DupFd { from: Dup::Word, .. } => 2,
        Token::ErrToOut | Token::OutToErr | Token::Heredoc { .. } | Token::DupFd { .. } => 1,
        _ => 0,
    }
}

/// `exec` with redirections and no command, which stay.
pub(super) fn lone_exec(stage: &[Token]) -> bool {
    if !matches!(stage.first(), Some(Token::Word(w)) if w == "exec") { return false; }
    let mut i = 1;
    while let Some(token) = stage.get(i) {
        match redirection_len(token) { 0 => return false, len => i += len }
    }
    stage.len() > 1
}

impl Shell {
    /// Whether what goes to stderr goes to the same place as stdout, as in a block with `2>&1`.
    pub(super) fn merged(&self) -> bool {
        self.streams[0] == self.streams[1]
    }

    /// `set -x`: a line before the command, where errors go. In a block with `2>&1` that is before what the command writes.
    pub(super) fn trace(&self, line: &str, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let _ = writeln!(if self.merged() { stdout } else { stderr }, "+ {line}");
    }

    /// The buffer that what this shell writes goes to from here on is a new one.
    pub(super) fn capture(&mut self) {
        self.captured = true;
        self.to[0] = OpenFile::stream();
        self.streams[0] = self.to[0].id;
        self.collects = Some(self.streams[0]);
    }

    pub(super) fn reader(&self, fd: u8) -> Option<Rc<Input>> {
        self.descriptors.get(&fd).filter(|f| !f.writes || f.both).map(|file| file.input())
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
        } else if let (Source::File(path), Some(pipe)) = (&to.source, &to.pipe) {
            (&**pipe).write_all(bytes).map_err(|e| format!("{path}: {}", coreutils::reason(&e)))?;
        } else if let (Source::File(path), true) = (&to.source, to.both) {
            to.sync_position();
            let at = to.at.get();
            let written = if let Some(file) = to.shared.borrow().as_ref() {
                (&**file).seek(SeekFrom::Start(at as u64)).and_then(|_| (&**file).write_all(bytes))
            } else {
                fs::OpenOptions::new().write(true).open(path).and_then(|mut file| {
                    file.seek(SeekFrom::Start(at as u64))?;
                    file.write_all(bytes)
                })
            };
            written.map_err(|e| format!("{path}: {}", coreutils::reason(&e)))?;
            to.at.set(at + bytes.len());
            if to.shared.borrow().is_some() { to.synced_at.set(at + bytes.len()); }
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

    /// What a command reads. A program that runs `alone`, with nothing to put another file in its place, gets the file itself.
    pub(super) fn input(&self, given: Given, alone: bool) -> Result<Rc<Input>, String> {
        let name = match given {
            Given::Text(text) => return Ok(Input::of(text)),
            Given::Copy(file) => return Ok(file.input()),
            Given::File(name) => name,
        };
        if name == "/dev/null" { return Ok(Input::none()); }
        if let Some(fd) = name.strip_prefix("/dev/fd/").or_else(|| name.strip_prefix("/proc/self/fd/")).and_then(|s| s.parse::<u8>().ok()) {
            if let Some(input) = self.reader(fd) { return Ok(input); }
            if fd >= 3 { return Err(format!("{name}: Bad file descriptor")); }
        }
        let path = coreutils::resolve_path(&self.cwd, &name);
        if let Some(bytes) = coreutils::read_virtual_file(&path, &self.cwd, &self.env, &self.identity) { return Ok(Input::of(bytes)); }
        let failed = |e: std::io::Error| format!("{name}: {}", coreutils::reason(&e));
        if let Some(file) = access::open_fifo(&path, true, false).map_err(failed)? { return Ok(Input::pipe(Rc::new(file))); }
        // A terminal is read as it is typed at, not to its end first
        if path == "/dev/tty" || path.starts_with("/dev/pts/") {
            return Ok(Input::pipe(Rc::new(fs::File::open(&path).map_err(failed)?)));
        }
        if alone && !["/dev/", "/proc/", "/etc/"].iter().any(|dir| path.starts_with(dir)) && fs::File::open(&path).and_then(|file| file.metadata()).map_err(failed)?.is_file() {
            return Ok(Input::file(path, Rc::default()));
        }
        fs::read(&path).map(Input::of).map_err(failed)
    }

    /// Apply the redirections that begin at `places` of `tail`, in their order; or the status the command ends with.
    pub(super) fn redirected<'a>(&mut self, tail: &'a [Token], places: &[usize], stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Result<Redirected<'a>, i32> {
        let mut io = Redirected { input: None, to: self.to.clone() };
        for &i in places {
            if let Err((status, why)) = self.redirect(tail, i, &mut io, stdin, stderr) {
                let _ = writeln!(stderr, "sh: {why}");
                return Err(status);
            }
        }
        Ok(io)
    }

    fn redirect<'a>(&mut self, tail: &'a [Token], i: usize, io: &mut Redirected<'a>, stdin: &Rc<Input>, stderr: &mut Vec<u8>) -> Result<(), (i32, String)> {
        let failed = |why: String| (1, why);
        let name = match tail.get(i + 1) {
            _ if redirection_len(&tail[i]) < 2 => String::new(),
            Some(Token::Word(word)) => self.expand_single(word, stdin, stderr),
            _ => return Err((2, "invalid syntax".into())),
        };
        match &tail[i] {
            Token::RedirOut | Token::RedirOver | Token::RedirAppend => io.to[0] = self.writer(&name, tail[i] == Token::RedirAppend, tail[i] == Token::RedirOver, io).map_err(failed)?,
            Token::RedirErr | Token::RedirErrAppend => io.to[1] = self.writer(&name, tail[i] == Token::RedirErrAppend, false, io).map_err(failed)?,
            Token::RedirBoth | Token::RedirBothAppend => {
                io.to[0] = self.writer(&name, tail[i] == Token::RedirBothAppend, false, io).map_err(failed)?;
                io.to[1] = Rc::clone(&io.to[0]);
            }
            Token::ErrToOut => io.to[1] = Rc::clone(&io.to[0]),
            Token::OutToErr => io.to[0] = Rc::clone(&io.to[1]),
            Token::RedirIn => io.input = Some(Given::File(name)),
            Token::HereString => io.input = Some(Given::Text(Cow::Owned((name + "\n").into_bytes()))),
            Token::Heredoc { body, expand } => io.input = Some(Given::Text(if *expand {
                Cow::Owned(self.expand_heredoc(body, stdin, stderr).into_bytes())
            } else {
                Cow::Borrowed(body.as_bytes())
            })),
            Token::OpenFd { fd: Fd::Number(fd @ 0..=2), reads: true, append: true } => {
                let file = self.both(&name).map_err(failed)?;
                if *fd == 0 { io.input = Some(Given::Copy(file)); } else { io.to[usize::from(*fd) - 1] = file; }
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
                    let refused = |e: std::io::Error| failed(format!("{name}: {}", coreutils::reason(&e)));
                    if name == "/dev/null" { OpenFile::new(Source::Null, false) } else if let Some(fifo) = OpenFile::fifo(&path, true, false).map_err(refused)? { fifo } else {
                        fs::File::open(&path).map_err(refused)?;
                        OpenFile::new(Source::File(path), false)
                    }
                } else {
                    self.writer(&name, *append, false, io).map_err(failed)?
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
                        0 => io.input = Some(Given::Text(Cow::Borrowed(&[]))),
                        1 | 2 => io.to[usize::from(fd) - 1] = OpenFile::new(Source::Null, true),
                        _ => { Rc::make_mut(&mut self.descriptors).remove(&fd); }
                    }
                } else {
                    let from: u8 = from.parse().map_err(|_| failed(format!("{from}: ambiguous redirect")))?;
                    if from != fd { self.copy(fd, from, io, stdin).map_err(failed)?; }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// `fd>&from` and `fd<&from`
    fn copy(&mut self, fd: u8, from: u8, io: &mut Redirected<'_>, stdin: &Rc<Input>) -> Result<(), String> {
        let file = match from {
            0 => match io.input.take() {
                None => OpenFile::copy_of(stdin),
                Some(Given::Copy(file)) => {
                    io.input = Some(Given::Copy(Rc::clone(&file)));
                    file
                }
                Some(input) => {
                    let file = OpenFile::copy_of(&self.input(input, false)?);
                    io.input = Some(Given::Copy(Rc::clone(&file)));
                    file
                }
            },
            1 | 2 => Rc::clone(&io.to[usize::from(from) - 1]),
            _ => self.descriptors.get(&from).cloned().ok_or_else(|| format!("{from}: Bad file descriptor"))?,
        };
        if fd < 3 && !file.both && file.writes != (fd > 0) { return Err(format!("{from}: Bad file descriptor")); }
        match fd {
            0 => io.input = Some(Given::Copy(file)),
            1 | 2 => io.to[usize::from(fd) - 1] = file,
            _ => { Rc::make_mut(&mut self.descriptors).insert(fd, file); }
        }
        Ok(())
    }

    /// The file `name` to read and to write, made where it is not there.
    fn both(&self, name: &str) -> Result<Rc<OpenFile>, String> {
        if name == "/dev/null" { return Ok(OpenFile::of(Source::Null, true, true)); }
        let path = coreutils::resolve_path(&self.cwd, name);
        if let Some(fifo) = OpenFile::fifo(&path, true, true).map_err(|e| format!("{name}: {}", coreutils::reason(&e)))? { return Ok(fifo); }
        crate::files::set_umask(self.umask);
        let file = fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(|e| format!("{name}: {}", coreutils::reason(&e)))?;
        // Each time that is opened it is another exchange
        if path == "/dev/http" { return Ok(OpenFile::held(&path, file, true, true)); }
        Ok(OpenFile::of(Source::File(path), true, true))
    }

    /// The file `name` to write to, made or emptied now.
    fn writer(&self, name: &str, append: bool, over: bool, io: &Redirected<'_>) -> Result<Rc<OpenFile>, String> {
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
        if let Some(fifo) = OpenFile::fifo(&path, false, true).map_err(|e| format!("{name}: {}", coreutils::reason(&e)))? { return Ok(fifo); }
        // With `set -C` only one of several scripts gets the file, which is how they lock
        let first = self.noclobber && !append && !over && fs::metadata(&path).map_or(true, |meta| meta.is_file());
        crate::files::set_umask(self.umask);
        fs::OpenOptions::new().create(true).create_new(first).write(true).append(append).truncate(!append).open(&path).map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists if first => format!("{name}: cannot overwrite existing file"),
            _ => format!("{name}: {}", coreutils::reason(&e)),
        })?;
        Ok(OpenFile::new(Source::File(path), true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn temp_path(tag: &str) -> String {
        let dir = std::env::temp_dir().join(format!("chronolog-shell-fds-{}-{tag}", std::process::id()));
        dir.to_string_lossy().into_owned()
    }

    #[test]
    fn open_for_child_preserves_copied_nonempty_stdin() {
        let input = Input::of("payload");
        let desc = OpenFile::copy_of(&input);
        let child_fd = desc.open_for_child().expect("copied stdin should produce a child fd");
        let ChildFd::CopiedSpool(backed, mut spool) = child_fd else {
            panic!("expected CopiedSpool for buffered copied stdin");
        };
        assert!(Rc::ptr_eq(&backed, &input));
        let mut got = Vec::new();
        spool.file_mut().read_to_end(&mut got).unwrap();
        assert_eq!(got, b"payload");
    }

    #[test]
    fn open_for_child_shares_position_for_aliased_reads_and_rw_writes() {
        // Aliased read opens on the same OpenFile must share one open-file description.
        let rpath = temp_path("aliased-read");
        std::fs::write(&rpath, "abc").unwrap();
        let desc = OpenFile::new(Source::File(rpath.clone()), false);
        let ChildFd::Borrowed(fd1) = desc.open_for_child().unwrap() else { panic!("expected Borrowed"); };
        let ChildFd::Borrowed(fd2) = desc.open_for_child().unwrap() else { panic!("expected Borrowed"); };
        assert_eq!(fd1, fd2, "aliases must reuse the same shared OS descriptor");
        let mut b1 = [0u8; 1];
        let mut b2 = [0u8; 1];
        unsafe {
            assert_eq!(libc::read(fd1, b1.as_mut_ptr().cast(), 1), 1);
            assert_eq!(libc::read(fd2, b2.as_mut_ptr().cast(), 1), 1);
        }
        assert_eq!((b1[0], b2[0]), (b'a', b'b'));
        desc.sync_position();
        assert_eq!(&**desc.input(), b"c");
        let _ = std::fs::remove_file(&rpath);

        // Successive read-write child writes on `abc` produce `XYc`, not `Ybc`.
        let rwpath = temp_path("rw-writes");
        std::fs::write(&rwpath, "abc").unwrap();
        let rw = OpenFile::of(Source::File(rwpath.clone()), true, true);
        let ChildFd::Borrowed(wfd1) = rw.open_for_child().unwrap() else { panic!("expected Borrowed"); };
        unsafe { assert_eq!(libc::write(wfd1, b"X".as_ptr().cast(), 1), 1); }
        rw.sync_position();
        let ChildFd::Borrowed(wfd2) = rw.open_for_child().unwrap() else { panic!("expected Borrowed"); };
        unsafe { assert_eq!(libc::write(wfd2, b"Y".as_ptr().cast(), 1), 1); }
        rw.sync_position();
        assert_eq!(std::fs::read(&rwpath).unwrap(), b"XYc");
        assert_eq!(&**rw.input(), b"c");
        let _ = std::fs::remove_file(&rwpath);
    }

    #[test]
    fn open_for_child_exposes_stream_descriptors() {
        let stream = OpenFile::stream();
        assert!(matches!(stream.open_for_child(), Some(ChildFd::Stream)));
    }
}
