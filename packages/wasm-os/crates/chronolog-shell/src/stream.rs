//! Commands that work on their input as it comes. An input that is there already is taken at once, as
//! before; of a pipe, a terminal or a socket a command takes what has come, and what it made of that
//! is written before it waits for more.
use crate::input::Input;
use chronolog_proc_sdk as sdk;
use std::cell::{Cell, RefCell};
use std::fs::File;
use std::io::{ErrorKind, Write};
use std::rc::Rc;

const SIGPIPE: i32 = 13;

/// Where a buffer of a command's output leads.
pub enum To {
    Stdout,
    Stderr,
    /// The end of the file at a path.
    File(String),
    Pipe(Rc<File>),
    Null,
}

thread_local! {
    /// The buffers that are this program's own output.
    static OWN: Cell<[*const Vec<u8>; 2]> = const { Cell::new([std::ptr::null(); 2]) };
    /// The buffer of the command that runs, where its output is redirected.
    static REDIRECTED: RefCell<Option<(*const Vec<u8>, To)>> = const { RefCell::new(None) };
}

pub fn owns(stdout: &Vec<u8>, stderr: &Vec<u8>) { OWN.set([stdout, stderr]); }

/// What a buffer was said to be for.
pub type Led = Option<(*const Vec<u8>, To)>;

/// What `buffer` collects is for `to`; what was so before is given back to `restore`.
pub fn redirected(buffer: &Vec<u8>, to: To) -> Led {
    REDIRECTED.with_borrow_mut(|at| at.replace((buffer, to)))
}

/// What was said of the buffer `from` holds for `to`: a copy of this process writes there itself.
pub fn moved(from: *const Vec<u8>, to: &Vec<u8>) {
    REDIRECTED.with_borrow_mut(|at| if let Some((buffer, _)) = at.as_mut().filter(|(buffer, _)| std::ptr::eq(*buffer, from)) { *buffer = to; });
}

pub fn is_redirected(buffer: &Vec<u8>) -> bool {
    REDIRECTED.with_borrow(|at| at.as_ref().is_some_and(|(of, _)| std::ptr::eq(*of, buffer)))
}

pub fn restore(before: Led) { REDIRECTED.with_borrow_mut(|at| *at = before); }

/// Write what `out` holds to where it leads, if that is known; else it is kept for who takes the buffer.
/// A reader that is gone ends the command as SIGPIPE does.
pub fn emit(out: &mut Vec<u8>) {
    if out.is_empty() { return; }
    let at: *const Vec<u8> = out;
    let own = OWN.get();
    let written = REDIRECTED.with_borrow(|redirected| {
        let to = match redirected {
            Some((buffer, to)) if std::ptr::eq(*buffer, at) => to,
            _ if std::ptr::eq(own[0], at) => &To::Stdout,
            _ if std::ptr::eq(own[1], at) => &To::Stderr,
            _ => return None,
        };
        Some(match to {
            To::Stdout => std::io::stdout().write_all(out).and_then(|()| std::io::stdout().flush()),
            To::Stderr => std::io::stderr().write_all(out),
            To::File(path) => std::fs::OpenOptions::new().append(true).open(path).and_then(|mut file| file.write_all(out)),
            To::Pipe(file) => (&**file).write_all(out),
            To::Null => Ok(()),
        })
    });
    match written {
        None => {}
        Some(Ok(())) => out.clear(),
        Some(Err(e)) if e.kind() == ErrorKind::BrokenPipe => sdk::die(SIGPIPE),
        // A file that was removed since it was opened: nobody can read it
        Some(Err(e)) if e.kind() == ErrorKind::NotFound => out.clear(),
        Some(Err(e)) => {
            let _ = writeln!(std::io::stderr(), "sh: write error: {}", crate::coreutils::reason(&e));
            std::process::exit(1);
        }
    }
}

/// End as SIGPIPE does where this program's output is a pipe that nobody reads any more: for a
/// command that may have nothing to write for ever.
pub fn end_without_reader() {
    let mut asked = libc::pollfd { fd: 1, events: libc::POLLOUT, revents: 0 };
    if unsafe { libc::poll(&mut asked, 1, 0) } == 1 && asked.revents & (libc::POLLERR | libc::POLLHUP) != 0 { sdk::die(SIGPIPE); }
}

/// Whether a command whose operands are `files` takes a live input piece by piece.
pub fn takes(input: &Input, files: &[String]) -> bool {
    (files.is_empty() || files.len() == 1 && files[0] == "-") && input.live()
}

/// What takes a piece of an input and writes into a buffer.
type Each<'a> = dyn FnMut(&[u8], &mut Vec<u8>) -> Option<usize> + 'a;

/// Call `each` with the input in pieces: all of it at once where it is there, else each as it comes.
/// `each` answers None for more, or how many bytes at the end of its piece it has no use for, which
/// stay to be read.
pub fn pieces(input: &Input, out: &mut Vec<u8>, each: &mut Each) {
    split(input, None, out, each);
}

/// As `pieces`, and each piece is whole lines, which `end` ends; only the last may have none.
pub fn lines(input: &Input, end: u8, out: &mut Vec<u8>, each: &mut Each) {
    split(input, Some(end), out, each);
}

fn split(input: &Input, end: Option<u8>, out: &mut Vec<u8>, each: &mut Each) {
    if !input.live() {
        let data: &[u8] = input;
        if data.is_empty() { return; }
        if let Some(left) = each(data, out) { input.leave(left); }
        return;
    }
    feed(&mut |buffer| input.piece(buffer), end, out, each, &mut |rest| input.unread(rest), &mut emit);
}

/// The loop of `split` for a live input: `read` appends what has come and answers how much, `rest`
/// takes back what was not used, `write` sends the output on.
fn feed(read: &mut dyn FnMut(&mut Vec<u8>) -> usize, end: Option<u8>, out: &mut Vec<u8>, each: &mut Each,
    rest: &mut dyn FnMut(&[u8]), write: &mut dyn FnMut(&mut Vec<u8>)) {
    let mut held = Vec::new();
    loop {
        let before = held.len();
        let read = read(&mut held);
        let whole = match end {
            _ if read == 0 => held.len(),
            // Only what is new may have an end
            Some(end) => held[before..].iter().rposition(|&b| b == end).map_or(0, |at| before + at + 1),
            None => held.len(),
        };
        if whole > 0 {
            if let Some(left) = each(&held[..whole], out) {
                write(out);
                rest(&held[whole - left.min(whole)..]);
                return;
            }
            held.drain(..whole);
        }
        write(out);
        if read == 0 { return; }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds `come` piece by piece; `stop` is the line after which enough is said.
    fn run(come: &[&str], end: Option<u8>, stop: Option<&str>) -> (Vec<String>, String, String, usize) {
        let mut pieces = come.iter();
        let (mut got, mut left, mut written, mut reads) = (Vec::new(), Vec::new(), Vec::new(), 0);
        let mut out = Vec::new();
        feed(&mut |buffer| {
            reads += 1;
            let piece = pieces.next().copied().unwrap_or("");
            buffer.extend_from_slice(piece.as_bytes());
            piece.len()
        }, end, &mut out, &mut |chunk, out| {
            got.push(String::from_utf8_lossy(chunk).into_owned());
            out.extend_from_slice(chunk);
            let chunk = String::from_utf8_lossy(chunk);
            stop.and_then(|stop| chunk.find(stop).map(|at| chunk.len() - at - stop.len()))
        }, &mut |rest| left.extend_from_slice(rest), &mut |out| written.append(out));
        (got, String::from_utf8(written).unwrap(), String::from_utf8(left).unwrap(), reads)
    }

    #[test]
    fn lines_are_whole_and_written_as_they_come() {
        let (got, written, ..) = run(&["a\nb", "c", "\nd"], Some(b'\n'), None);
        assert_eq!(got, ["a\n", "bc\n", "d"]);
        assert_eq!(written, "a\nbc\nd");
    }

    #[test]
    fn who_has_enough_reads_no_more_and_leaves_the_rest() {
        let (got, written, left, reads) = run(&["a\nb\nc", "d\n"], Some(b'\n'), Some("a\n"));
        assert_eq!((got, written.as_str(), left.as_str(), reads), (vec!["a\nb\n".to_string()], "a\nb\n", "b\nc", 1));
    }
}
