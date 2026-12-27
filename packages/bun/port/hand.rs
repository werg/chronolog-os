// What is a macro or a function's address in C, or has another shape there than `libc` gives it
use crate::prelude::*;
use crate::{sigset_t, siginfo_t};
pub const MAP_FAILED: *mut c_void = !0 as *mut c_void;

pub type sighandler_t = usize;
pub const SIG_DFL: sighandler_t = 0;
/// `SIG_IGN` and `SIG_ERR` are the addresses of two functions here: no Rust constant can hold one.
pub fn sig_ign() -> sighandler_t {
    extern "C" {
        fn __SIG_IGN(signal: c_int);
    }
    __SIG_IGN as *const () as usize
}
pub fn sig_err() -> sighandler_t {
    extern "C" {
        fn __SIG_ERR(signal: c_int);
    }
    __SIG_ERR as *const () as usize
}
#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub struct sigaction {
    /// `sa_handler` or `sa_sigaction`
    pub sa_sigaction: sighandler_t,
    pub sa_mask: sigset_t,
    pub sa_flags: c_int,
    pub sa_restorer: Option<extern "C" fn()>,
}
extern "C" {
    pub fn signal(signal: c_int, handler: sighandler_t) -> sighandler_t;
    pub fn sigaction(signal: c_int, act: *const sigaction, old: *mut sigaction) -> c_int;
}

// <sys/wait.h>
pub const fn WEXITSTATUS(s: c_int) -> c_int { (s & 0xff00) >> 8 }
pub const fn WTERMSIG(s: c_int) -> c_int { s & 0x7f }
pub const fn WSTOPSIG(s: c_int) -> c_int { WEXITSTATUS(s) }
pub const fn WCOREDUMP(s: c_int) -> bool { (s & 0x80) != 0 }
pub const fn WIFEXITED(s: c_int) -> bool { WTERMSIG(s) == 0 }
pub const fn WIFSTOPPED(s: c_int) -> bool { ((((s & 0xffff) as u32).wrapping_mul(0x10001) >> 8) as i16) as c_int > 0x7f00 }
pub const fn WIFSIGNALED(s: c_int) -> bool { ((s & 0xffff) as u32).wrapping_sub(1) < 0xff }
pub const fn WIFCONTINUED(s: c_int) -> bool { s == 0xffff }

// <dlfcn.h>: a pointer in C
pub const RTLD_DEFAULT: *mut c_void = core::ptr::null_mut();

// <net/if.h>
pub const IF_NAMESIZE: usize = 16;

// <sys/epoll.h>: the kernel has no epoll. The port's uSockets layer makes it from `poll`, with Linux's numbers.
#[repr(C)]
#[derive(Copy, Clone, Debug)]
pub struct epoll_event {
    pub events: u32,
    pub u64: u64,
}
pub const EPOLLIN: c_int = 0x1;
pub const EPOLLPRI: c_int = 0x2;
pub const EPOLLOUT: c_int = 0x4;
pub const EPOLLERR: c_int = 0x8;
pub const EPOLLHUP: c_int = 0x10;
pub const EPOLLRDHUP: c_int = 0x2000;
pub const EPOLLONESHOT: c_int = 0x4000_0000;
pub const EPOLLET: c_int = 0x8000_0000u32 as c_int;
pub const EPOLL_CTL_ADD: c_int = 1;
pub const EPOLL_CTL_DEL: c_int = 2;
pub const EPOLL_CTL_MOD: c_int = 3;
pub const EPOLL_CLOEXEC: c_int = crate::O_CLOEXEC;
extern "C" {
    pub fn epoll_create1(flags: c_int) -> c_int;
    pub fn epoll_ctl(epfd: c_int, op: c_int, fd: c_int, event: *mut epoll_event) -> c_int;
    pub fn epoll_wait(epfd: c_int, events: *mut epoll_event, maxevents: c_int, timeout: c_int) -> c_int;
}

// <sys/eventfd.h>: from the port's uSockets layer too
pub const EFD_CLOEXEC: c_int = crate::O_CLOEXEC;
pub const EFD_NONBLOCK: c_int = crate::O_NONBLOCK;
extern "C" {
    pub fn eventfd(initval: c_uint, flags: c_int) -> c_int;
}

// <signal.h>
pub const SA_RESETHAND: c_int = 0x8000_0000u32 as c_int;
/// There are no registers to hand a handler.
pub type ucontext_t = c_void;
impl crate::siginfo_t {
    pub unsafe fn si_addr(&self) -> *mut c_void {
        self.si_addr
    }
}

// <dlfcn.h>
#[repr(C)]
#[derive(Copy, Clone)]
pub struct Dl_info {
    pub dli_fname: *const c_char,
    pub dli_fbase: *mut c_void,
    pub dli_sname: *const c_char,
    pub dli_saddr: *mut c_void,
}

/// `net/if.h` of the C library has no IFF_RUNNING; this is Linux's.
pub const IFF_RUNNING: c_int = 0x40;
