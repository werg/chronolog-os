//! What a command reads as its standard input.

use std::cell::OnceCell;
use std::io::{self, Read, Write};
use std::ops::Deref;

/// The bytes of a command's standard input. This program's own is read when a command first looks
/// at it: started by another program (`subprocess.run(["mkdir", "d"])` in Python), it shares that
/// input with it, and what no command here wants stays there.
pub enum Input<'a> {
    Given(&'a [u8]),
    Own(OnceCell<Vec<u8>>),
}

impl Input<'_> {
    pub fn own() -> Self { Input::Own(OnceCell::new()) }
    pub fn reader(&self) -> Reader<'_> { Reader { input: self, at: 0 } }

    /// Write this program's own input to `out` as it comes: who writes a line to `cat` and waits for
    /// it would otherwise wait for ever. None where it is given or was read.
    pub fn pass_on(&self, out: &mut impl Write) -> Option<io::Result<()>> {
        match self {
            Input::Own(read) if read.get().is_none() => Some(copy(&mut io::stdin().lock(), out)),
            _ => None,
        }
    }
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

/// Reads an input from its start; the first read is the first look at it.
pub struct Reader<'a> {
    input: &'a Input<'a>,
    at: usize,
}

impl Read for Reader<'_> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        let read = (&self.input[self.at..]).read(out)?;
        self.at += read;
        Ok(read)
    }
}

impl Deref for Input<'_> {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Input::Given(bytes) => bytes,
            Input::Own(read) => read.get_or_init(|| {
                let mut bytes = Vec::new();
                let _ = std::io::stdin().read_to_end(&mut bytes);
                bytes
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{cell::RefCell, collections::VecDeque, rc::Rc};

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
        assert!(Input::Given(b"x").pass_on(&mut Vec::new()).is_none());
    }
}
