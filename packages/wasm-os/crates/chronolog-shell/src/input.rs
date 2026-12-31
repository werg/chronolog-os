//! What a command reads as its standard input.
//!
//! An input has one place that it is read to, for all who read it: a subshell, a copy of the descriptor (`3<&0`) and
//! the programs that are started go on where the last one stopped. This program's own input is shared with who started it
//! (`subprocess.run(["mkdir", "d"])` in Python, `!cmd` in ed), so it is read only when a command wants it, `read` takes no
//! more than its line, and of a file what was not used is given back.

use chronolog_proc_sdk::Patient;
use chronolog_proc_sdk::Stdin;
use std::cell::{Cell, OnceCell, RefCell};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::mem::ManuallyDrop;
use std::ops::Deref;
use std::rc::Rc;

pub struct Input {
    content: Content,
    /// How many of its bytes were read.
    at: Rc<Cell<usize>>,
    /// Whether the command that runs has looked at what is left, and what it said it left of it.
    looked: Cell<bool>,
    unread: Cell<usize>,
}

enum Content {
    Bytes(Vec<u8>),
    /// A file, which is read when a command looks; a program is given the file itself.
    File { path: String, bytes: OnceCell<Vec<u8>> },
    /// A FIFO: what was read of it until `all` is.
    Pipe { file: Rc<File>, first: RefCell<Vec<u8>>, all: OnceCell<Vec<u8>> },
    /// This program's own: what was read of it until `all` is, and where it was then, if it is a file.
    Own { first: RefCell<Vec<u8>>, all: OnceCell<Vec<u8>>, from: Cell<Option<u64>> },
}

/// Descriptor 0 itself: nothing is read ahead of what is asked for.
fn own_file() -> ManuallyDrop<File> {
    use std::os::fd::FromRawFd;
    ManuallyDrop::new(unsafe { File::from_raw_fd(0) })
}

impl Input {
    fn new(content: Content, at: Rc<Cell<usize>>) -> Rc<Self> {
        Rc::new(Self { content, at, looked: Cell::new(false), unread: Cell::new(0) })
    }

    pub fn of(bytes: impl Into<Vec<u8>>) -> Rc<Self> { Self::new(Content::Bytes(bytes.into()), Rc::default()) }
    pub fn none() -> Rc<Self> { Self::of([]) }
    /// The file at `path`, read from `at` on.
    pub fn file(path: String, at: Rc<Cell<usize>>) -> Rc<Self> { Self::new(Content::File { path, bytes: OnceCell::new() }, at) }
    pub fn own() -> Rc<Self> { Self::new(Content::Own { first: RefCell::default(), all: OnceCell::new(), from: Cell::new(None) }, Rc::default()) }

    pub fn pipe(file: Rc<File>) -> Rc<Self> { Self::new(Content::Pipe { file, first: RefCell::default(), all: OnceCell::new() }, Rc::default()) }

    /// The descriptor that is read, where there is one: this program's own, or a pipe's or terminal's.
    pub fn fd(&self) -> Option<i32> {
        use std::os::fd::AsRawFd;
        match &self.content {
            Content::Own { .. } => Some(0),
            Content::Pipe { file, .. } => Some(file.as_raw_fd()),
            _ => None,
        }
    }

    /// Whether it is a pipe, a terminal or a socket of which not all was read: more may still come.
    pub fn live(&self) -> bool {
        match &self.content {
            Content::Pipe { file, all, .. } => all.get().is_none() && file.metadata().is_ok_and(|m| !m.is_file()),
            Content::Own { all, .. } => all.get().is_none() && own_file().stream_position().is_err(),
            _ => false,
        }
    }

    /// Append to `into` what has come of a live input, waiting only while there is nothing: how many
    /// bytes, none at its end. They are read, and not kept.
    pub fn piece(&self, into: &mut Vec<u8>) -> usize {
        const PIECE: usize = 65_536;
        let (file, first) = match &self.content {
            Content::Pipe { file, first, all } if all.get().is_none() => (Some(&**file), first),
            Content::Own { first, all, .. } if all.get().is_none() => (None, first),
            _ => return 0,
        };
        let (first, at) = (first.borrow(), self.at.get());
        if at < first.len() {
            let some = &first[at..first.len().min(at + PIECE)];
            into.extend_from_slice(some);
            self.at.set(at + some.len());
            return some.len();
        }
        let from = into.len();
        into.resize(from + PIECE, 0);
        let read = loop {
            let read = match file {
                Some(mut file) => Patient(&mut file).read(&mut into[from..]),
                None => Patient(&mut *own_file()).read(&mut into[from..]),
            };
            match read {
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                read => break read.unwrap_or(0),
            }
        };
        into.truncate(from + read);
        read
    }

    /// Bytes of the last pieces that were not used are the next to be read.
    pub fn unread(&self, rest: &[u8]) {
        match &self.content {
            Content::Pipe { first, all, .. } | Content::Own { first, all, .. } if all.get().is_none() => {
                let mut first = first.borrow_mut();
                let used = self.at.get().min(first.len());
                let after = first.split_off(used);
                first.clear();
                first.extend_from_slice(rest);
                first.extend(after);
                self.at.set(0);
            }
            _ => {}
        }
    }

    pub fn is_own(&self) -> bool { matches!(self.content, Content::Own { .. }) }

    /// All its bytes, also those that were read.
    fn whole(&self) -> &[u8] {
        match &self.content {
            Content::Bytes(bytes) => bytes,
            Content::File { path, bytes } => bytes.get_or_init(|| std::fs::read(path).unwrap_or_default()),
            Content::Pipe { file, first, all } => all.get_or_init(|| {
                let mut bytes = first.take();
                let _ = Patient(&**file).read_to_end(&mut bytes);
                bytes
            }),
            Content::Own { first, all, from } => all.get_or_init(|| {
                let (mut file, mut bytes) = (own_file(), first.take());
                from.set(file.stream_position().ok());
                let _ = Patient(&mut *file).read_to_end(&mut bytes);
                bytes
            }),
        }
    }

    fn rest(&self) -> &[u8] {
        let whole = self.whole();
        &whole[self.at.get().min(whole.len())..]
    }

    /// Whether some of it is left; what of this program's own was not asked for does not count.
    pub fn has_rest(&self) -> bool {
        match &self.content {
            Content::Own { all, .. } | Content::Pipe { all, .. } if all.get().is_none() => false,
            _ => !self.rest().is_empty(),
        }
    }

    /// Whether `next` need not wait for longer than `seconds` (for ever without them): the byte is there, or the input ended.
    /// None: a signal came first.
    pub fn ready(&self, seconds: Option<f64>) -> Option<bool> {
        use std::os::fd::AsRawFd;
        let (fd, first) = match &self.content {
            Content::Pipe { file, first, all } if all.get().is_none() => (file.as_raw_fd(), first),
            Content::Own { first, all, .. } if all.get().is_none() => (0, first),
            _ => return Some(true),
        };
        if self.at.get() < first.borrow().len() { return Some(true); }
        let mut asked = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
        let within = seconds.map_or(-1, |seconds| (seconds.max(0.0) * 1000.0).ceil().min(f64::from(i32::MAX)) as i32);
        match unsafe { libc::poll(&mut asked, 1, within) } {
            0 => Some(false),
            -1 => None,
            _ => Some(true),
        }
    }

    /// The next byte, and no more is read than that.
    pub fn next(&self) -> Option<u8> {
        let mut at = self.at.get();
        // What `read` has taken of an input without end is not kept for ever
        if let Content::Pipe { first, all, .. } | Content::Own { first, all, .. } = &self.content {
            if all.get().is_none() && at >= 4096 && at == first.borrow().len() && self.live() {
                first.borrow_mut().clear();
                at = 0;
                self.at.set(0);
            }
        }
        let byte = match &self.content {
            Content::Pipe { file, first, all } if all.get().is_none() => one_more(&mut Patient(&**file), first, at),
            Content::Own { first, all, .. } if all.get().is_none() && own_file().stream_position().is_err() => one_more(&mut Patient(&mut *own_file()), first, at),
            _ => self.whole().get(at).copied(),
        }?;
        self.at.set(at + 1);
        Some(byte)
    }

    /// The byte that `next` gave is still to be read.
    pub fn back(&self) { self.at.set(self.at.get() - 1); }

    /// The command that looked at it ended without the last `bytes` of it.
    pub fn leave(&self, bytes: usize) { self.unread.set(bytes); }

    /// A command has ended: what it looked at was read.
    pub fn settle(&self) {
        let unread = self.unread.take();
        if self.looked.take() { self.at.set(self.whole().len().saturating_sub(unread).max(self.at.get())); }
    }

    /// What a program that is started now reads.
    pub fn for_program(&self) -> Stdin<'_> {
        match &self.content {
            Content::Bytes(_) => Stdin::Bytes(self.rest()),
            Content::File { path, .. } => {
                let open = File::open(path).and_then(|mut file| file.seek(SeekFrom::Start(self.at.get() as u64)).map(|_| file));
                open.map_or_else(|_| Stdin::Bytes(self.rest()), Stdin::File)
            }
            Content::Pipe { file, first, all } if all.get().is_none() && self.at.get() >= first.borrow().len() => Stdin::Shared(file),
            Content::Pipe { .. } => Stdin::Bytes(self.rest()),
            Content::Own { first, all, from } => {
                if all.get().is_none() && self.at.get() >= first.borrow().len() { return Stdin::Own; }
                let rest = self.rest();
                if from.get().is_none() && !rest.is_empty() { return Stdin::Bytes(rest); }
                self.give_back();
                Stdin::Own
            }
        }
    }

    /// The program that read it has ended, and told how far it came.
    pub fn read_by_program(&self, read: Option<usize>) {
        self.looked.set(false);
        match (&self.content, read) {
            (_, Some(read)) => self.at.set(self.at.get() + read),
            (Content::Own { all, from, .. }, None) => if let (Some(_), Some(from), Ok(now)) = (all.get(), from.get(), own_file().stream_position()) {
                self.at.set(now.saturating_sub(from) as usize);
            },
            _ => {}
        }
    }

    /// Of a file that this program shares with who started it, what no command wanted is still to be read.
    pub fn give_back(&self) {
        if let Content::Own { all, from, .. } = &self.content {
            if let (Some(_), Some(from)) = (all.get(), from.get()) { let _ = own_file().seek(SeekFrom::Start(from + self.at.get() as u64)); }
        }
    }

    /// The bytes it was made of, for others to take their place.
    pub fn into_bytes(self) -> Vec<u8> {
        match self.content {
            Content::Bytes(bytes) => bytes,
            _ => Vec::new(),
        }
    }

    pub fn reader(&self) -> Reader<'_> { Reader(self) }

    /// An owned streaming reader that tracks consumption on `self` without eagerly reading live pipes to EOF.
    pub fn into_reader(self: Rc<Self>) -> OwnedReader { OwnedReader(self) }

    /// Write this program's own input to `out` as it comes: who writes a line to `cat` and waits for
    /// it would otherwise wait for ever. None where it is given or was read.
    pub fn pass_on(&self, out: &mut impl Write) -> Option<io::Result<()>> {
        match &self.content {
            Content::Own { all, .. } if all.get().is_none() => Some(copy(&mut Patient(&mut *own_file()), out)),
            Content::Pipe { file, first, all } if all.get().is_none() && self.at.get() >= first.borrow().len() => Some(copy(&mut Patient(&**file), out)),
            _ => None,
        }
    }
}

/// The byte at `at` of what `first` begins and `from` goes on with.
fn one_more(from: &mut impl Read, first: &RefCell<Vec<u8>>, at: usize) -> Option<u8> {
    let mut first = first.borrow_mut();
    if at >= first.len() {
        let mut byte = [0];
        from.read_exact(&mut byte).ok()?;
        first.push(byte[0]);
    }
    first.get(at).copied()
}

/// Each piece goes out before the next is waited for.
fn copy(from: &mut impl Read, out: &mut impl Write) -> io::Result<()> {
    let mut piece = vec![0; 65_536];
    loop {
        let read = match from.read(&mut piece) {
            Ok(0) => return Ok(()),
            Ok(read) => read,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        out.write_all(&piece[..read])?;
        out.flush()?;
    }
}

/// Read at most `out.len()` bytes from `input`, advancing its position and never blocking a live
/// pipe or stdin for EOF once bytes are available.
fn read_streaming(input: &Input, out: &mut [u8]) -> io::Result<usize> {
    if out.is_empty() { return Ok(0); }
    match &input.content {
        Content::Pipe { file, first, all } if all.get().is_none() => {
            let first = first.borrow();
            let at = input.at.get();
            if at < first.len() {
                let take = (first.len() - at).min(out.len());
                out[..take].copy_from_slice(&first[at..at + take]);
                input.at.set(at + take);
                return Ok(take);
            }
            drop(first);
            Patient(&**file).read(out)
        }
        Content::Own { first, all, .. } if all.get().is_none() => {
            let first = first.borrow();
            let at = input.at.get();
            if at < first.len() {
                let take = (first.len() - at).min(out.len());
                out[..take].copy_from_slice(&first[at..at + take]);
                input.at.set(at + take);
                return Ok(take);
            }
            drop(first);
            Patient(&mut *own_file()).read(out)
        }
        _ => {
            let read = input.rest().read(out)?;
            input.at.set(input.at.get() + read);
            Ok(read)
        }
    }
}

/// Reads an input piece by piece, and the rest is left for others.
pub struct Reader<'a>(&'a Input);

impl Read for Reader<'_> {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        read_streaming(self.0, out)
    }
}

/// Owned streaming reader over an `Rc<Input>`.
pub struct OwnedReader(Rc<Input>);

impl Read for OwnedReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        read_streaming(&self.0, out)
    }
}

/// What is left of it, which the command that looks at it takes unless it says otherwise (`leave`).
impl Deref for Input {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        self.looked.set(true);
        self.rest()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    /// Gives its next piece only once the ones before have come back.
    struct Asker { pieces: VecDeque<&'static str>, given: String, back: Rc<RefCell<Vec<u8>>> }

    impl Read for Asker {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            assert_eq!(self.given.as_bytes(), &self.back.borrow()[..], "it asked for more before it had written what it had");
            let Some(piece) = self.pieces.pop_front() else { return Ok(0) };
            self.given.push_str(piece);
            out[..piece.len()].copy_from_slice(piece.as_bytes());
            Ok(piece.len())
        }
    }

    struct Back(Rc<RefCell<Vec<u8>>>, bool);

    impl Write for Back {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.1 { return Err(io::ErrorKind::BrokenPipe.into()); }
            self.0.borrow_mut().extend(bytes);
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> { Ok(()) }
    }

    #[test]
    fn input_goes_out_piece_by_piece() {
        let back = Rc::new(RefCell::new(Vec::new()));
        let mut asker = Asker { pieces: ["one\n", "two", "\n"].into(), given: String::new(), back: back.clone() };
        copy(&mut asker, &mut Back(back.clone(), false)).unwrap();
        assert_eq!(&back.borrow()[..], b"one\ntwo\n");
    }

    #[test]
    fn a_reader_that_is_gone_ends_it() {
        let back = Rc::new(RefCell::new(Vec::new()));
        let mut asker = Asker { pieces: ["one\n", "two\n"].into(), given: String::new(), back: back.clone() };
        assert_eq!(copy(&mut asker, &mut Back(back, true)).unwrap_err().kind(), io::ErrorKind::BrokenPipe);
        assert_eq!(asker.pieces.len(), 1);
    }

    #[test]
    fn a_given_input_is_not_passed_on() {
        assert!(Input::of("x").pass_on(&mut Vec::new()).is_none());
    }

    #[test]
    fn what_a_piece_did_not_use_is_read_next() {
        // A reader of a pipe or terminal is given what has come; this stands for one
        let path = std::env::temp_dir().join(format!("chronolog-shell-input-{}", std::process::id()));
        std::fs::write(&path, "one\ntwo\n").unwrap();
        let input = Input::pipe(Rc::new(File::open(&path).unwrap()));
        std::fs::remove_file(&path).unwrap();
        let mut piece = Vec::new();
        assert_eq!(input.piece(&mut piece), 8);
        input.unread(&piece[4..]);
        assert_eq!(input.next(), Some(b't'));
        piece.clear();
        assert_eq!((input.piece(&mut piece), &piece[..]), (3, &b"wo\n"[..]));
        assert_eq!(input.piece(&mut piece), 0);
    }

    #[test]
    fn a_command_takes_what_it_looks_at_and_leaves_the_rest() {
        let input = Input::of("one\ntwo\nthree\n");
        assert_eq!((input.next(), input.at.get()), (Some(b'o'), 1));
        input.back();
        input.settle();
        assert_eq!(&input[..4], b"one\n");
        input.leave(10);
        input.settle();
        let mut three = [0; 4];
        input.reader().read_exact(&mut three).unwrap();
        assert_eq!(&three, b"two\n");
        input.settle();
        assert_eq!(&input[..], b"three\n");
        input.settle();
        assert!(input.is_empty() && input.next().is_none());
    }
}
