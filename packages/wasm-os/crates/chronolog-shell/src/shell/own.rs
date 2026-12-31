//! The output of a shell that is a program's whole life (`sh script`, `sh -c commands`) goes out while
//! it runs: before a program starts or is waited for, and else after some commands. Whoever reads it
//! sees it come, and a shell that a signal ends has written what it had to say.
use super::{sdk, Shell};
use std::io::{ErrorKind, Write};

pub(super) const SIGPIPE: i32 = 13;
/// The most commands and bytes that output waits for.
const COMMANDS: u32 = 64;
const BYTES: usize = 32 << 10;

/// Which buffers are this program's own output, by address (they outlive the shell), and how many
/// commands ended since they were written. A command's output that goes elsewhere has other buffers.
#[derive(Clone, Copy, Default)]
pub(super) struct Output {
    buffers: Option<[*const Vec<u8>; 2]>,
    commands: u32,
}

impl Shell {
    /// `stdout` and `stderr` are this program's own output, for as long as this shell is used.
    pub fn owns(&mut self, stdout: &Vec<u8>, stderr: &Vec<u8>) {
        self.own.buffers = Some([stdout, stderr]);
        crate::stream::owns(stdout, stderr);
        self.is_process = true;
        self.ctl.direct.set(cfg!(target_os = "wasi"));
        self.ctl.ids.set([self.to[0].id, self.to[1].id]);
        self.tell_signals();
    }

    pub(super) fn statement_done(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        if self.own.buffers.is_none() { return; }
        self.own.commands += 1;
        // Who is at a terminal sees it at once, and what runs beside the shell writes after it
        let seen = self.ctl.seen.get() || self.has_programs() || !self.ctl.jobs.borrow().list.is_empty();
        if seen || self.own.commands >= COMMANDS || stdout.len() + stderr.len() >= BYTES { self.write_out(stdout, stderr); }
    }

    /// Whether `buffer` is for this program's own output.
    pub(super) fn is_own_output(&self, buffer: &Vec<u8>) -> bool {
        self.own.buffers.is_some_and(|[out, _]| std::ptr::eq(out, buffer))
    }

    pub(super) fn is_own_errors(&self, buffer: &Vec<u8>) -> bool {
        self.own.buffers.is_some_and(|[_, err]| std::ptr::eq(err, buffer))
    }

    /// Whether this shell writes to this process's own stdout/stderr buffers.
    pub(super) fn has_own_buffers(&self) -> bool { self.own.buffers.is_some() }

    /// This program's own descriptor that `buffer` is for, if it is.
    pub(super) fn own_descriptor(&self, buffer: &Vec<u8>) -> Option<i32> {
        if self.is_own_output(buffer) { Some(1) } else if self.is_own_errors(buffer) { Some(2) } else { None }
    }

    /// Write what there is of this program's own output. After `1>&2` a command's output is in the buffer for errors.
    pub(super) fn write_out(&mut self, stdout: &mut Vec<u8>, stderr: &mut Vec<u8>) {
        let Some([out, err]) = self.own.buffers else { return };
        self.own.commands = 0;
        if self.merged() { stdout.append(stderr); }
        let written = pass(out, stdout, &mut std::io::stdout()).and(pass(out, stderr, &mut std::io::stdout()));
        for buffer in [stdout, stderr] { let _ = pass(err, buffer, &mut std::io::stderr()); }
        if written.is_err_and(|e| e.kind() == ErrorKind::BrokenPipe) { sdk::die(SIGPIPE); }
    }
}

fn pass(own: *const Vec<u8>, buffer: &mut Vec<u8>, to: &mut impl Write) -> std::io::Result<()> {
    if !std::ptr::eq(own, buffer) || buffer.is_empty() { return Ok(()); }
    let written = to.write_all(buffer).and_then(|()| to.flush());
    buffer.clear();
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_own_buffer_goes_out() {
        let (mut own, mut other, mut to) = (b"own".to_vec(), b"other".to_vec(), Vec::new());
        let at: *const Vec<u8> = &own;
        pass(at, &mut other, &mut to).unwrap();
        assert_eq!((&other[..], &to[..]), (&b"other"[..], &b""[..]));
        pass(at, &mut own, &mut to).unwrap();
        assert_eq!((&own[..], &to[..]), (&b""[..], &b"own"[..]));
    }
}
