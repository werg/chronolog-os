// SPDX-License-Identifier: MIT
//! The `stacker` crate's interface for a program whose scarce stack is WebAssembly's call stack.
//!
//! Chronolog bounds the depth of the WebAssembly call stack (`WASM_MAX_CALL_DEPTH`), well below
//! what any engine's native stack holds, so that a program that recurses too far stops at the same
//! call on every device. An evaluator of a lazy language recurses much further than that: nixpkgs'
//! `hello` is thousands of frames deep. `stacker`'s callers already say where recursion happens,
//! and natively they continue on a new stack segment there.
//!
//! WebAssembly has no second call stack, but Binaryen's Asyncify can unwind the frames of this one
//! into memory and rewind them later, and a program may drive that itself: the four `asyncify`
//! imports below become internal functions of the module when `wasm-opt --asyncify` runs. So
//! [`grow`] unwinds the caller's frames into a buffer, [`run`]'s loop calls the closure on the now
//! empty call stack, and when it returns the loop rewinds the caller and it continues with the
//! result. All of this is ordinary code of the program: it is metered, checkpoints with the memory
//! and involves no host.
//!
//! Only the call stack moves. The stack in linear memory (locals whose address is taken) is one
//! region that all segments share, so pointers into the caller's frames stay valid for the closure.
//!
//! No instruction tells how deep the call stack is, so a segment is measured by what goes with
//! depth: the linear-memory stack its frames use, and how many checks ([`maybe_grow`]) are open.

/// When a segment is left for a new one: once the bytes of linear-memory stack it uses, and
/// `CHECK_BYTES` for each open check, add up to this. Evaluating nixpkgs' firefox (tens of thousands
/// of switches) that was at most 671 of the runtime's 1024 units of depth; `scripts/nix-stack-depth.mjs`
/// measures it.
const SEGMENT_BYTES: usize = 64 * 1024;
const CHECK_BYTES: usize = 600;
/// A loop near a segment's end leaves it again and again, and each time all its frames move. So a
/// segment left `PATIENCE` times is left `STEP_BYTES` earlier from then on, down to `LEAST_BYTES`:
/// fewer frames move, and what recurs below them runs on one new segment.
const PATIENCE: u32 = 16;
const STEP_BYTES: usize = 8 * 1024;
const LEAST_BYTES: usize = 32 * 1024;

#[cfg(target_arch = "wasm32")]
mod imp {
    use super::{CHECK_BYTES, LEAST_BYTES, PATIENCE, SEGMENT_BYTES, STEP_BYTES};

    /// The frames of one segment as Asyncify writes them. A segment is bounded in call depth, so
    /// its frames are bounded too; Asyncify traps rather than write past the end.
    const FRAME_BYTES: usize = 512 * 1024;

    #[link(wasm_import_module = "asyncify")]
    extern "C" {
        #[link_name = "start_unwind"]
        fn asyncify_start_unwind(buffer: *mut Buffer);
        #[link_name = "stop_unwind"]
        fn asyncify_stop_unwind();
        #[link_name = "start_rewind"]
        fn asyncify_start_rewind(buffer: *mut Buffer);
        #[link_name = "stop_rewind"]
        fn asyncify_stop_rewind();
    }

    /// Asyncify's own layout: where the next frame goes, and the end of the space for them.
    #[repr(C)]
    struct Buffer {
        next: *mut u8,
        end: *mut u8,
    }

    /// A closure to run on a segment of its own, by address: it lives in its caller's frame, which
    /// stays in linear memory while the caller is suspended.
    struct Task {
        call: unsafe fn(*mut ()),
        data: *mut (),
    }

    struct Segment {
        task: *const Task,
        buffer: Box<Buffer>,
        frames: Vec<u8>,
        /// When it is left: `SEGMENT_BYTES` at first.
        limit: usize,
        /// How often it was left.
        left: u32,
    }

    struct Scheduler {
        running: bool,
        /// The running segment, and below it those waiting for one to finish.
        segments: Vec<Segment>,
        /// Segments that finished, kept for their buffers.
        spare: Vec<Segment>,
        /// Set by [`switch`] for the loop: the task its caller waits for.
        next: *const Task,
        /// Set by the loop: the call of [`switch`] being reached is the end of a rewind.
        resuming: bool,
        switches: u64,
        deepest: usize,
    }

    // The program has one thread (wasm32-wasip1 without atomics), and no reference to these is held
    // across a call: that is what makes every use below sound.
    static mut SCHEDULER: Scheduler = Scheduler {
        running: false,
        segments: Vec::new(),
        spare: Vec::new(),
        next: std::ptr::null(),
        resuming: false,
        switches: 0,
        deepest: 0,
    };
    /// The address of the linear-memory stack where the running segment began.
    static mut TOP: usize = 0;
    /// The running segment's `limit`.
    static mut LIMIT: usize = SEGMENT_BYTES;
    /// The checks open on the running segment.
    static mut CHECKS: usize = 0;

    fn scheduler() -> *mut Scheduler {
        std::ptr::addr_of_mut!(SCHEDULER)
    }

    /// The bytes of linear-memory stack the running segment uses.
    #[inline(always)]
    fn used() -> usize {
        let marker = 0u8;
        unsafe { TOP }.wrapping_sub(std::ptr::addr_of!(marker) as usize)
    }

    /// `f` below one more check, on a segment of its own when this one is used up.
    #[inline(always)]
    pub fn checked<R>(f: impl FnOnce() -> R) -> R {
        unsafe {
            let checks = CHECKS;
            let result = if used() + checks * CHECK_BYTES >= LIMIT {
                grow(f)
            } else {
                CHECKS = checks + 1;
                f()
            };
            CHECKS = checks;
            result
        }
    }

    unsafe fn call<F: FnMut()>(data: *mut ()) {
        (*data.cast::<F>())()
    }

    fn task_of<F: FnMut()>(body: &mut F) -> Task {
        Task { call: call::<F>, data: std::ptr::from_mut(body).cast() }
    }

    /// Lets `scripts/nix-stack-depth.mjs` read the call depth at a switch.
    #[cfg(feature = "calibrate")]
    unsafe fn report() {
        #[link(wasm_import_module = "wasi_snapshot_preview1")]
        extern "C" {
            fn clock_res_get(id: u32, checks: usize) -> u32;
        }
        clock_res_get(1000 + used() as u32, CHECKS);
    }

    /// Leaves the call stack to `task` and returns when it has finished. Asyncify calls this again
    /// at the end of the rewind, which is when it returns to its caller for good.
    #[inline(never)]
    unsafe fn switch(task: *const Task) {
        let s = scheduler();
        if (*s).resuming {
            (*s).resuming = false;
            asyncify_stop_rewind();
            return;
        }
        #[cfg(feature = "calibrate")]
        report();
        (*s).next = task;
        let segment = (*s).segments.last_mut().expect("a segment is running");
        segment.buffer.next = segment.frames.as_mut_ptr();
        segment.buffer.end = segment.frames.as_mut_ptr().add(FRAME_BYTES);
        let buffer: *mut Buffer = &mut *segment.buffer;
        asyncify_start_unwind(buffer);
    }

    /// The first frame of every segment. A rewind enters it again with the same argument.
    #[inline(never)]
    unsafe fn enter(task: *const Task) {
        let task = std::hint::black_box(task);
        ((*task).call)((*task).data)
    }

    unsafe fn push(task: *const Task) {
        let s = scheduler();
        let mut segment = (*s).spare.pop().unwrap_or_else(|| Segment {
            task,
            buffer: Box::new(Buffer { next: std::ptr::null_mut(), end: std::ptr::null_mut() }),
            frames: Vec::with_capacity(FRAME_BYTES),
            limit: 0,
            left: 0,
        });
        segment.task = task;
        segment.limit = SEGMENT_BYTES;
        segment.left = 0;
        (*s).segments.push(segment);
        (*s).deepest = (*s).deepest.max((*s).segments.len());
        CHECKS = 0;
    }

    /// Runs tasks until the first one has finished. Asyncify leaves a function that starts rewinds
    /// uninstrumented, so this frame stays while the segments' frames come and go above it.
    #[inline(never)]
    unsafe fn drive(first: *const Task) {
        let s = scheduler();
        push(first);
        loop {
            let running = (*s).segments.last().expect("a segment is running");
            let task = running.task;
            LIMIT = running.limit;
            // A task lies in the frame of the call that waits for it, where its segment begins.
            TOP = task as usize;
            enter(task);
            if !(*s).next.is_null() {
                asyncify_stop_unwind();
                let next = std::mem::replace(&mut (*s).next, std::ptr::null());
                (*s).switches += 1;
                let left = (*s).segments.last_mut().expect("the segment that was left");
                left.left += 1;
                if left.left % PATIENCE == 0 {
                    left.limit = (left.limit - STEP_BYTES).max(LEAST_BYTES);
                }
                push(next);
                continue;
            }
            let done = (*s).segments.pop().expect("the segment that returned");
            (*s).spare.push(done);
            let Some(waiting) = (*s).segments.last_mut() else { return };
            (*s).resuming = true;
            let buffer: *mut Buffer = &mut *waiting.buffer;
            asyncify_start_rewind(buffer);
        }
    }

    pub fn grow<R>(f: impl FnOnce() -> R) -> R {
        let mut f = Some(f);
        let mut result = None;
        let mut body = || result = Some(f.take().expect("a task runs once")());
        // `body` and `task` outlive the switch, which returns only once `body` has run.
        unsafe {
            if (*scheduler()).running {
                let task = task_of(&mut body);
                switch(std::hint::black_box(&task));
            } else {
                body();
            }
        }
        result.expect("the task has run")
    }

    pub fn run<R>(f: impl FnOnce() -> R) -> R {
        let mut f = Some(f);
        let mut result = None;
        let mut body = || result = Some(f.take().expect("a task runs once")());
        unsafe {
            assert!(!(*scheduler()).running, "run is called once, outside of any segment");
            (*scheduler()).running = true;
            let task = task_of(&mut body);
            drive(std::hint::black_box(&task));
            (*scheduler()).running = false;
        }
        result.expect("the task has run")
    }

    pub fn counts() -> (u64, usize) {
        unsafe { ((*scheduler()).switches, (*scheduler()).deepest) }
    }
}

/// Natively nothing grows: this crate is for wasm32, and builds elsewhere only to be checked.
#[cfg(not(target_arch = "wasm32"))]
mod imp {
    pub fn checked<R>(f: impl FnOnce() -> R) -> R {
        f()
    }
    pub fn grow<R>(f: impl FnOnce() -> R) -> R {
        f()
    }
    pub fn run<R>(f: impl FnOnce() -> R) -> R {
        f()
    }
    pub fn counts() -> (u64, usize) {
        (0, 1)
    }
}

/// Runs the program's work on the first segment; [`grow`] needs it. Call it once, from `main`.
pub fn run<R>(f: impl FnOnce() -> R) -> R {
    imp::run(f)
}

/// How often a segment was left for a new one, and the most segments there were at once.
pub fn counts() -> (u64, usize) {
    imp::counts()
}

/// `stacker::remaining_stack`: not known here. Callers on wasm32 go through [`maybe_grow`].
pub fn remaining_stack() -> Option<usize> {
    None
}

/// `stacker::maybe_grow`; how much stack is asked for says nothing about call depth.
#[inline(always)]
pub fn maybe_grow<R, F: FnOnce() -> R>(_red_zone: usize, _stack_size: usize, callback: F) -> R {
    imp::checked(callback)
}

/// `stacker::grow`: `callback` on a segment of its own.
#[inline(never)]
pub fn grow<R, F: FnOnce() -> R>(_stack_size: usize, callback: F) -> R {
    imp::grow(callback)
}
