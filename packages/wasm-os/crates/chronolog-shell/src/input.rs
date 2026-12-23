//! What a command reads as its standard input.

use std::cell::OnceCell;
use std::io::Read;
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
