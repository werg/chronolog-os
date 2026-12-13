//! Zero-dependency Node N-API v8 native Cranelift JIT jet for `chronolog-riscv-core`.
//!
//! Exposes the exact `chronolog-machine-reactor/v1` semantics (`init`, `boot`, `step`, `resume`,
//! `stopArg0`, `stopArg1`, `cycles`, `mtime`, `read9p`, `complete9p`, `vsockPush`, `vsockDrain`,
//! `uartDrain`, `snapshot`, `commit`, `close`) while calling back into the host's `MerklePageFile`
//! (`pages.open/read/write/commit/close`) so RAM paging, `PAGE_MISSING` faults, and `FuelMeter`
//! charges are 100% bit-identical to `reactor.wasm`.

#![allow(non_camel_case_types)]

use chronolog_riscv_core::machine::AnyMachine;
use chronolog_riscv_core::memory::NativePagesHost;
use chronolog_riscv_core::StopReason;
use core::ffi::{c_char, c_void};
use core::ptr;

type napi_env = *mut c_void;
type napi_value = *mut c_void;
type napi_callback_info = *mut c_void;
type napi_ref = *mut c_void;
type napi_handle_scope = *mut c_void;
type napi_status = i32;
type napi_callback = unsafe extern "C" fn(env: napi_env, info: napi_callback_info) -> napi_value;
type napi_finalize = unsafe extern "C" fn(env: napi_env, finalize_data: *mut c_void, finalize_hint: *mut c_void);

const NAPI_OK: napi_status = 0;
const NAPI_AUTO_LENGTH: usize = usize::MAX;
const NAPI_UINT8_ARRAY: i32 = 1;
const TAG_PAGE_MISSING: u32 = 7;
const TAG_PAGE_LOST: u32 = 8;

extern "C" {
    fn napi_create_function(
        env: napi_env,
        utf8name: *const c_char,
        length: usize,
        cb: napi_callback,
        data: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_set_named_property(env: napi_env, object: napi_value, utf8name: *const c_char, value: napi_value) -> napi_status;
    fn napi_get_named_property(env: napi_env, object: napi_value, utf8name: *const c_char, result: *mut napi_value) -> napi_status;
    fn napi_get_cb_info(
        env: napi_env,
        cbinfo: napi_callback_info,
        argc: *mut usize,
        argv: *mut napi_value,
        this_arg: *mut napi_value,
        data: *mut *mut c_void,
    ) -> napi_status;
    fn napi_create_external(
        env: napi_env,
        data: *mut c_void,
        finalize_cb: Option<napi_finalize>,
        finalize_hint: *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_get_value_external(env: napi_env, value: napi_value, result: *mut *mut c_void) -> napi_status;
    fn napi_create_reference(env: napi_env, value: napi_value, initial_refcount: u32, result: *mut napi_ref) -> napi_status;
    fn napi_delete_reference(env: napi_env, r: napi_ref) -> napi_status;
    fn napi_get_reference_value(env: napi_env, r: napi_ref, result: *mut napi_value) -> napi_status;
    fn napi_call_function(
        env: napi_env,
        recv: napi_value,
        func: napi_value,
        argc: usize,
        argv: *const napi_value,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_get_undefined(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_get_null(env: napi_env, result: *mut napi_value) -> napi_status;
    fn napi_create_int32(env: napi_env, value: i32, result: *mut napi_value) -> napi_status;
    fn napi_create_uint32(env: napi_env, value: u32, result: *mut napi_value) -> napi_status;
    fn napi_get_value_int32(env: napi_env, value: napi_value, result: *mut i32) -> napi_status;
    fn napi_get_value_uint32(env: napi_env, value: napi_value, result: *mut u32) -> napi_status;
    fn napi_get_value_double(env: napi_env, value: napi_value, result: *mut f64) -> napi_status;
    fn napi_create_bigint_uint64(env: napi_env, value: u64, result: *mut napi_value) -> napi_status;
    fn napi_create_buffer_copy(
        env: napi_env,
        length: usize,
        data: *const c_void,
        result_data: *mut *mut c_void,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_create_arraybuffer(env: napi_env, byte_length: usize, data: *mut *mut c_void, result: *mut napi_value) -> napi_status;
    fn napi_create_typedarray(
        env: napi_env,
        typ: i32,
        length: usize,
        arraybuffer: napi_value,
        byte_offset: usize,
        result: *mut napi_value,
    ) -> napi_status;
    fn napi_get_typedarray_info(
        env: napi_env,
        typedarray: napi_value,
        typ: *mut i32,
        length: *mut usize,
        data: *mut *mut c_void,
        arraybuffer: *mut napi_value,
        byte_offset: *mut usize,
    ) -> napi_status;
    fn napi_get_buffer_info(env: napi_env, value: napi_value, data: *mut *mut c_void, length: *mut usize) -> napi_status;
    fn napi_is_buffer(env: napi_env, value: napi_value, result: *mut bool) -> napi_status;
    fn napi_get_value_string_utf8(env: napi_env, value: napi_value, buf: *mut c_char, bufsize: usize, result: *mut usize) -> napi_status;
    fn napi_open_handle_scope(env: napi_env, result: *mut napi_handle_scope) -> napi_status;
    fn napi_close_handle_scope(env: napi_env, scope: napi_handle_scope) -> napi_status;
    fn napi_is_exception_pending(env: napi_env, result: *mut bool) -> napi_status;
    fn napi_throw_error(env: napi_env, code: *const c_char, msg: *const c_char) -> napi_status;
}

const REUSABLE_PAGE_BYTES: usize = 65536;

struct JetReactor {
    machine: Option<AnyMachine>,
    arg0: u64,
    arg1: u64,
    pages_obj_ref: napi_ref,
    read_fn_ref: napi_ref,
    write_fn_ref: napi_ref,
    commit_fn_ref: napi_ref,
    page_u8_ref: napi_ref,
    page_buf_ptr: *mut u8,
    page_handle: i32,
    closed: bool,
}

struct CallCtx {
    env: napi_env,
    reactor: *mut JetReactor,
}

unsafe fn bytes_from_js<'a>(env: napi_env, val: napi_value) -> &'a [u8] {
    let mut is_buf = false;
    if napi_is_buffer(env, val, &mut is_buf) == NAPI_OK && is_buf {
        let mut ptr: *mut c_void = ptr::null_mut();
        let mut len: usize = 0;
        if napi_get_buffer_info(env, val, &mut ptr, &mut len) == NAPI_OK && !ptr.is_null() && len > 0 {
            return core::slice::from_raw_parts(ptr as *const u8, len);
        }
        return &[];
    }
    let mut typ: i32 = 0;
    let mut len: usize = 0;
    let mut ptr: *mut c_void = ptr::null_mut();
    let mut ab: napi_value = ptr::null_mut();
    let mut off: usize = 0;
    if napi_get_typedarray_info(env, val, &mut typ, &mut len, &mut ptr, &mut ab, &mut off) == NAPI_OK && !ptr.is_null() && len > 0 {
        return core::slice::from_raw_parts(ptr as *const u8, len);
    }
    &[]
}

unsafe fn js_buffer_from(env: napi_env, bytes: &[u8]) -> napi_value {
    let mut out: napi_value = ptr::null_mut();
    let mut dummy: *mut c_void = ptr::null_mut();
    let src = if bytes.is_empty() { ptr::null() } else { bytes.as_ptr() as *const c_void };
    napi_create_buffer_copy(env, bytes.len(), src, &mut dummy, &mut out);
    out
}

unsafe fn undef(env: napi_env) -> napi_value {
    let mut u: napi_value = ptr::null_mut();
    napi_get_undefined(env, &mut u);
    u
}

unsafe fn get_reactor(env: napi_env, val: napi_value) -> Option<*mut JetReactor> {
    let mut ptr: *mut c_void = ptr::null_mut();
    if napi_get_value_external(env, val, &mut ptr) != NAPI_OK || ptr.is_null() {
        return None;
    }
    let r = ptr as *mut JetReactor;
    if (*r).closed {
        return None;
    }
    Some(r)
}

unsafe extern "C" fn native_pages_read(ctx_ptr: *mut c_void, offset: i32, dest: *mut u8, len: i32) -> i32 {
    let c = &*(ctx_ptr as *const CallCtx);
    let r = &*c.reactor;
    let env = c.env;
    let mut scope: napi_handle_scope = ptr::null_mut();
    if napi_open_handle_scope(env, &mut scope) != NAPI_OK {
        return -1;
    }
    let rc = (|| -> i32 {
        let len_usize = len as usize;
        let (u8_arr, buf_ptr) = if len_usize == REUSABLE_PAGE_BYTES && !r.page_u8_ref.is_null() && !r.page_buf_ptr.is_null() {
            let mut arr: napi_value = ptr::null_mut();
            if napi_get_reference_value(env, r.page_u8_ref, &mut arr) != NAPI_OK {
                return -1;
            }
            (arr, r.page_buf_ptr)
        } else {
            let mut ab_data: *mut c_void = ptr::null_mut();
            let mut ab: napi_value = ptr::null_mut();
            if napi_create_arraybuffer(env, len_usize, &mut ab_data, &mut ab) != NAPI_OK {
                return -1;
            }
            let mut arr: napi_value = ptr::null_mut();
            if napi_create_typedarray(env, NAPI_UINT8_ARRAY, len_usize, ab, 0, &mut arr) != NAPI_OK {
                return -1;
            }
            (arr, ab_data as *mut u8)
        };
        let mut recv: napi_value = ptr::null_mut();
        let mut func: napi_value = ptr::null_mut();
        let mut arg_h: napi_value = ptr::null_mut();
        let mut arg_off: napi_value = ptr::null_mut();
        napi_get_reference_value(env, r.pages_obj_ref, &mut recv);
        napi_get_reference_value(env, r.read_fn_ref, &mut func);
        napi_create_int32(env, r.page_handle, &mut arg_h);
        napi_create_uint32(env, offset as u32, &mut arg_off);
        let argv = [arg_h, arg_off, u8_arr];
        let mut res: napi_value = ptr::null_mut();
        if napi_call_function(env, recv, func, argv.len(), argv.as_ptr(), &mut res) != NAPI_OK {
            return -1;
        }
        let mut out_rc: i32 = -1;
        if napi_get_value_int32(env, res, &mut out_rc) != NAPI_OK {
            return -1;
        }
        if out_rc > 0 && !buf_ptr.is_null() {
            let copy_len = (out_rc as usize).min(len_usize);
            ptr::copy_nonoverlapping(buf_ptr as *const u8, dest, copy_len);
        }
        out_rc
    })();
    napi_close_handle_scope(env, scope);
    rc
}

unsafe extern "C" fn native_pages_write(ctx_ptr: *mut c_void, offset: i32, src: *const u8, len: i32) -> i32 {
    let c = &*(ctx_ptr as *const CallCtx);
    let r = &*c.reactor;
    let env = c.env;
    let mut scope: napi_handle_scope = ptr::null_mut();
    if napi_open_handle_scope(env, &mut scope) != NAPI_OK {
        return -1;
    }
    let rc = (|| -> i32 {
        let len_usize = len as usize;
        let u8_arr = if len_usize == REUSABLE_PAGE_BYTES && !r.page_u8_ref.is_null() && !r.page_buf_ptr.is_null() {
            ptr::copy_nonoverlapping(src, r.page_buf_ptr, len_usize);
            let mut arr: napi_value = ptr::null_mut();
            if napi_get_reference_value(env, r.page_u8_ref, &mut arr) != NAPI_OK {
                return -1;
            }
            arr
        } else {
            let mut ab_data: *mut c_void = ptr::null_mut();
            let mut ab: napi_value = ptr::null_mut();
            if napi_create_arraybuffer(env, len_usize, &mut ab_data, &mut ab) != NAPI_OK {
                return -1;
            }
            if !ab_data.is_null() && len > 0 {
                ptr::copy_nonoverlapping(src, ab_data as *mut u8, len_usize);
            }
            let mut arr: napi_value = ptr::null_mut();
            if napi_create_typedarray(env, NAPI_UINT8_ARRAY, len_usize, ab, 0, &mut arr) != NAPI_OK {
                return -1;
            }
            arr
        };
        let mut recv: napi_value = ptr::null_mut();
        let mut func: napi_value = ptr::null_mut();
        let mut arg_h: napi_value = ptr::null_mut();
        let mut arg_off: napi_value = ptr::null_mut();
        napi_get_reference_value(env, r.pages_obj_ref, &mut recv);
        napi_get_reference_value(env, r.write_fn_ref, &mut func);
        napi_create_int32(env, r.page_handle, &mut arg_h);
        napi_create_uint32(env, offset as u32, &mut arg_off);
        let argv = [arg_h, arg_off, u8_arr];
        let mut res: napi_value = ptr::null_mut();
        if napi_call_function(env, recv, func, argv.len(), argv.as_ptr(), &mut res) != NAPI_OK {
            return -1;
        }
        let mut out_rc: i32 = -1;
        if napi_get_value_int32(env, res, &mut out_rc) != NAPI_OK {
            return -1;
        }
        out_rc
    })();
    napi_close_handle_scope(env, scope);
    rc
}

unsafe extern "C" fn native_pages_commit(ctx_ptr: *mut c_void, out_hash: *mut u8) -> i32 {
    let c = &*(ctx_ptr as *const CallCtx);
    let r = &*c.reactor;
    let env = c.env;
    let mut scope: napi_handle_scope = ptr::null_mut();
    if napi_open_handle_scope(env, &mut scope) != NAPI_OK {
        return -1;
    }
    let rc = (|| -> i32 {
        let mut recv: napi_value = ptr::null_mut();
        let mut func: napi_value = ptr::null_mut();
        let mut arg_h: napi_value = ptr::null_mut();
        napi_get_reference_value(env, r.pages_obj_ref, &mut recv);
        napi_get_reference_value(env, r.commit_fn_ref, &mut func);
        napi_create_int32(env, r.page_handle, &mut arg_h);
        let argv = [arg_h];
        let mut res: napi_value = ptr::null_mut();
        if napi_call_function(env, recv, func, argv.len(), argv.as_ptr(), &mut res) != NAPI_OK {
            return -1;
        }
        let mut buf = [0u8; 65];
        let mut written: usize = 0;
        if napi_get_value_string_utf8(env, res, buf.as_mut_ptr() as *mut c_char, buf.len(), &mut written) != NAPI_OK {
            return -1;
        }
        if written != 64 {
            return -1;
        }
        ptr::copy_nonoverlapping(buf.as_ptr(), out_hash, 64);
        64
    })();
    napi_close_handle_scope(env, scope);
    rc
}

unsafe fn with_ctx<R>(env: napi_env, r: *mut JetReactor, f: impl FnOnce(&mut JetReactor) -> R) -> R {
    let mut ctx = CallCtx { env, reactor: r };
    if let Some(ref mut m) = (*r).machine {
        m.mem_mut().set_native_pages_ctx((&mut ctx as *mut CallCtx) as *mut c_void);
    }
    let out = f(&mut *r);
    if let Some(ref mut m) = (*r).machine {
        m.mem_mut().set_native_pages_ctx(ptr::null_mut());
    }
    out
}

fn lost(mach: &AnyMachine) -> Option<u32> {
    match mach.mem().missing {
        Some(page) if !mach.resumable() => Some(page),
        _ => None,
    }
}

fn stop_tag(r: &mut JetReactor, stop: StopReason) -> u32 {
    let mach = r.machine.as_ref().unwrap();
    let missing = mach.mem().missing;
    let (tag, a0, a1) = match stop {
        StopReason::CycleBudgetExhausted => (0, 0, 0),
        StopReason::WfiWait { wake_at_mtime } => (1, wake_at_mtime.unwrap_or(0), wake_at_mtime.is_some() as u64),
        StopReason::Virtio9pRequest { req_addr, req_len, .. } => (2, req_addr, req_len as u64),
        StopReason::Halted { exit_code } => (3, exit_code as i64 as u64, 0),
        StopReason::FatalTrap { cause, tval, .. } => (4, cause, tval),
        StopReason::VirtioMmio9p { req_len } => (5, req_len as u64, 0),
        StopReason::VirtioMmioVsock { pending_tx } => (6, pending_tx as u64, 0),
        StopReason::PageMissing { page } => (TAG_PAGE_MISSING, page as u64, 0),
    };
    let (tag, a0, a1) = match missing {
        Some(page) if tag != TAG_PAGE_MISSING || lost(mach).is_some() => (TAG_PAGE_LOST, page as u64, 0),
        _ => (tag, a0, a1),
    };
    r.arg0 = a0;
    r.arg1 = a1;
    tag
}

fn missed(r: &mut JetReactor) -> Option<i32> {
    let mach = r.machine.as_ref().unwrap();
    let page = mach.mem().missing?;
    r.arg0 = page as u64;
    Some(if lost(mach).is_some() { -3 } else { -2 })
}

unsafe fn release_refs(env: napi_env, r: &mut JetReactor) {
    if !r.closed {
        r.closed = true;
        r.machine = None;
        if !r.pages_obj_ref.is_null() {
            napi_delete_reference(env, r.pages_obj_ref);
            r.pages_obj_ref = ptr::null_mut();
        }
        if !r.read_fn_ref.is_null() {
            napi_delete_reference(env, r.read_fn_ref);
            r.read_fn_ref = ptr::null_mut();
        }
        if !r.write_fn_ref.is_null() {
            napi_delete_reference(env, r.write_fn_ref);
            r.write_fn_ref = ptr::null_mut();
        }
        if !r.commit_fn_ref.is_null() {
            napi_delete_reference(env, r.commit_fn_ref);
            r.commit_fn_ref = ptr::null_mut();
        }
        if !r.page_u8_ref.is_null() {
            napi_delete_reference(env, r.page_u8_ref);
            r.page_u8_ref = ptr::null_mut();
            r.page_buf_ptr = ptr::null_mut();
        }
    }
}

unsafe extern "C" fn finalize_reactor(env: napi_env, data: *mut c_void, _hint: *mut c_void) {
    if !data.is_null() {
        let mut boxed = Box::from_raw(data as *mut JetReactor);
        release_refs(env, &mut boxed);
    }
}

unsafe extern "C" fn js_create(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    if argc < 1 {
        napi_throw_error(env, c"JET_ARGS".as_ptr(), c"create(pages) requires pages callbacks".as_ptr());
        return ptr::null_mut();
    }
    let pages_obj = argv[0];
    let mut read_fn: napi_value = ptr::null_mut();
    let mut write_fn: napi_value = ptr::null_mut();
    let mut commit_fn: napi_value = ptr::null_mut();
    let mut open_fn: napi_value = ptr::null_mut();
    napi_get_named_property(env, pages_obj, c"read".as_ptr(), &mut read_fn);
    napi_get_named_property(env, pages_obj, c"write".as_ptr(), &mut write_fn);
    napi_get_named_property(env, pages_obj, c"commit".as_ptr(), &mut commit_fn);
    napi_get_named_property(env, pages_obj, c"open".as_ptr(), &mut open_fn);

    let mut slot_val: napi_value = ptr::null_mut();
    napi_create_int32(env, 0, &mut slot_val);
    let mut open_res: napi_value = ptr::null_mut();
    if napi_call_function(env, pages_obj, open_fn, 1, &slot_val, &mut open_res) != NAPI_OK {
        return ptr::null_mut();
    }
    let mut page_handle: i32 = -1;
    napi_get_value_int32(env, open_res, &mut page_handle);
    if page_handle <= 0 {
        napi_throw_error(env, c"JET_PAGES_OPEN".as_ptr(), c"pages.open(0) failed".as_ptr());
        return ptr::null_mut();
    }

    let mut pages_obj_ref: napi_ref = ptr::null_mut();
    let mut read_fn_ref: napi_ref = ptr::null_mut();
    let mut write_fn_ref: napi_ref = ptr::null_mut();
    let mut commit_fn_ref: napi_ref = ptr::null_mut();
    napi_create_reference(env, pages_obj, 1, &mut pages_obj_ref);
    napi_create_reference(env, read_fn, 1, &mut read_fn_ref);
    napi_create_reference(env, write_fn, 1, &mut write_fn_ref);
    napi_create_reference(env, commit_fn, 1, &mut commit_fn_ref);

    let mut page_u8_ref: napi_ref = ptr::null_mut();
    let mut page_buf_ptr: *mut u8 = ptr::null_mut();
    let mut ab_data: *mut c_void = ptr::null_mut();
    let mut ab: napi_value = ptr::null_mut();
    if napi_create_arraybuffer(env, REUSABLE_PAGE_BYTES, &mut ab_data, &mut ab) == NAPI_OK && !ab_data.is_null() {
        let mut u8_arr: napi_value = ptr::null_mut();
        if napi_create_typedarray(env, NAPI_UINT8_ARRAY, REUSABLE_PAGE_BYTES, ab, 0, &mut u8_arr) == NAPI_OK {
            if napi_create_reference(env, u8_arr, 1, &mut page_u8_ref) == NAPI_OK {
                page_buf_ptr = ab_data as *mut u8;
            }
        }
    }

    let reactor = Box::new(JetReactor {
        machine: None,
        arg0: 0,
        arg1: 0,
        pages_obj_ref,
        read_fn_ref,
        write_fn_ref,
        commit_fn_ref,
        page_u8_ref,
        page_buf_ptr,
        page_handle,
        closed: false,
    });
    let mut ext: napi_value = ptr::null_mut();
    napi_create_external(env, Box::into_raw(reactor) as *mut c_void, Some(finalize_reactor), ptr::null_mut(), &mut ext);
    ext
}

unsafe extern "C" fn js_init(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 4;
    let mut argv = [ptr::null_mut(); 4];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else {
        napi_throw_error(env, c"JET_CLOSED".as_ptr(), c"reactor closed".as_ptr());
        return ptr::null_mut();
    };
    let snap = bytes_from_js(env, argv[1]);
    let mut profile: u32 = 1;
    let mut ram_size_f: f64 = 0.0;
    napi_get_value_uint32(env, argv[2], &mut profile);
    napi_get_value_double(env, argv[3], &mut ram_size_f);
    let ram_size = ram_size_f as u64;

    let mut machine = if snap.is_empty() {
        AnyMachine::new(profile as u8, ram_size, [0; 16], 1)
    } else {
        match AnyMachine::restore(snap) {
            Ok(m) => m,
            Err(_) => {
                let mut res: napi_value = ptr::null_mut();
                napi_create_int32(env, -1, &mut res);
                return res;
            }
        }
    };
    machine.mem_mut().attach_native_pages(NativePagesHost {
        ctx: ptr::null_mut(),
        read: native_pages_read,
        write: native_pages_write,
        commit: native_pages_commit,
    });
    (*r).machine = Some(machine);
    let mut res: napi_value = ptr::null_mut();
    napi_create_int32(env, 0, &mut res);
    res
}

unsafe extern "C" fn js_boot(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 2;
    let mut argv = [ptr::null_mut(); 2];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else {
        napi_throw_error(env, c"JET_CLOSED".as_ptr(), c"reactor closed".as_ptr());
        return ptr::null_mut();
    };
    let b = bytes_from_js(env, argv[1]);
    let rc = with_ctx(env, r, |rr| {
        if b.len() < 16 {
            return -1;
        }
        let rd = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap()) as usize;
        let lens = [rd(0), rd(4), rd(8), rd(12)];
        let mut parts: [&[u8]; 4] = [&[]; 4];
        let mut p = 16;
        for i in 0..4 {
            match b.get(p..p + lens[i]) {
                Some(s) => parts[i] = s,
                None => return -2,
            }
            p += lens[i];
        }
        let Ok(args) = core::str::from_utf8(parts[3]) else { return -3 };
        match rr.machine.as_mut().unwrap().boot_linux(parts[0], parts[1], parts[2], args) {
            Ok(()) => 0,
            Err(_) => -4,
        }
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    let mut res: napi_value = ptr::null_mut();
    napi_create_int32(env, rc, &mut res);
    res
}

unsafe extern "C" fn js_step(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 3;
    let mut argv = [ptr::null_mut(); 3];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else {
        napi_throw_error(env, c"JET_CLOSED".as_ptr(), c"reactor closed".as_ptr());
        return ptr::null_mut();
    };
    let mut max_c: f64 = 0.0;
    let mut adv_m: f64 = 0.0;
    napi_get_value_double(env, argv[1], &mut max_c);
    napi_get_value_double(env, argv[2], &mut adv_m);
    let tag = with_ctx(env, r, |rr| {
        let mach = rr.machine.as_mut().unwrap();
        mach.mem_mut().missing = None;
        if adv_m as u64 > 0 {
            mach.advance_mtime_to(adv_m as u64);
        }
        let stop = mach.step(max_c as u64);
        stop_tag(rr, stop)
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    let mut res: napi_value = ptr::null_mut();
    napi_create_uint32(env, tag, &mut res);
    res
}

unsafe extern "C" fn js_resume(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 2;
    let mut argv = [ptr::null_mut(); 2];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else {
        napi_throw_error(env, c"JET_CLOSED".as_ptr(), c"reactor closed".as_ptr());
        return ptr::null_mut();
    };
    let mut max_c: f64 = 0.0;
    napi_get_value_double(env, argv[1], &mut max_c);
    let tag = with_ctx(env, r, |rr| {
        let mach = rr.machine.as_mut().unwrap();
        mach.mem_mut().missing = None;
        let stop = mach.resume(max_c as u64);
        stop_tag(rr, stop)
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    let mut res: napi_value = ptr::null_mut();
    napi_create_uint32(env, tag, &mut res);
    res
}

unsafe extern "C" fn js_stop_arg0(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut res: napi_value = ptr::null_mut();
    napi_create_bigint_uint64(env, (*r).arg0, &mut res);
    res
}

unsafe extern "C" fn js_stop_arg1(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut res: napi_value = ptr::null_mut();
    napi_create_bigint_uint64(env, (*r).arg1, &mut res);
    res
}

unsafe extern "C" fn js_cycles(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut res: napi_value = ptr::null_mut();
    napi_create_bigint_uint64(env, (*r).machine.as_ref().unwrap().cycles(), &mut res);
    res
}

unsafe extern "C" fn js_jit_instructions(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut res: napi_value = ptr::null_mut();
    match (*r).machine.as_ref().and_then(|m| m.jit_instructions()) {
        Some(n) => napi_create_bigint_uint64(env, n, &mut res),
        None => napi_get_null(env, &mut res),
    };
    res
}

unsafe extern "C" fn js_mtime(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut res: napi_value = ptr::null_mut();
    napi_create_bigint_uint64(env, (*r).machine.as_ref().unwrap().mtime(), &mut res);
    res
}

unsafe extern "C" fn js_read9p(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let inflight = (*r)
        .machine
        .as_mut()
        .unwrap()
        .virtio_mmio_9p()
        .inflight
        .as_ref();
    let req: &[u8] = match inflight {
        Some(x) => &x.request_bytes,
        None => &[],
    };
    js_buffer_from(env, req)
}

unsafe extern "C" fn js_complete9p(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 2;
    let mut argv = [ptr::null_mut(); 2];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let bytes = bytes_from_js(env, argv[1]);
    let rc = with_ctx(env, r, |rr| {
        let mach = rr.machine.as_mut().unwrap();
        mach.mem_mut().missing = None;
        let done = mach.complete_9p(bytes);
        match missed(rr) {
            Some(c) => c,
            None if done.is_ok() => 0,
            None => -1,
        }
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    let mut res: napi_value = ptr::null_mut();
    napi_create_int32(env, rc, &mut res);
    res
}

unsafe extern "C" fn js_vsock_push(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 2;
    let mut argv = [ptr::null_mut(); 2];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let bytes = bytes_from_js(env, argv[1]).to_vec();
    let rc = with_ctx(env, r, |rr| {
        let mach = rr.machine.as_mut().unwrap();
        mach.mem_mut().missing = None;
        mach.push_vsock_rx(bytes);
        missed(rr).unwrap_or(0)
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    let mut res: napi_value = ptr::null_mut();
    napi_create_int32(env, rc, &mut res);
    res
}

unsafe extern "C" fn js_vsock_drain(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let mut out = Vec::new();
    for p in (*r).machine.as_mut().unwrap().drain_vsock_tx() {
        out.extend_from_slice(&(p.len() as u32).to_le_bytes());
        out.extend_from_slice(&p);
    }
    js_buffer_from(env, &out)
}

unsafe extern "C" fn js_uart_drain(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let out = (*r).machine.as_mut().unwrap().drain_uart_output();
    js_buffer_from(env, &out)
}

unsafe extern "C" fn js_snapshot(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let s = (*r).machine.as_ref().unwrap().serialize();
    js_buffer_from(env, &s)
}

unsafe extern "C" fn js_commit(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let Some(r) = get_reactor(env, argv[0]) else { return ptr::null_mut() };
    let out = with_ctx(env, r, |rr| {
        match rr.machine.as_mut().unwrap().mem_mut().commit_chronolog_pages() {
            Ok(Some(root)) => root.to_vec(),
            _ => Vec::new(),
        }
    });
    let mut pending = false;
    if napi_is_exception_pending(env, &mut pending) == NAPI_OK && pending {
        return ptr::null_mut();
    }
    js_buffer_from(env, &out)
}

unsafe extern "C" fn js_close(env: napi_env, info: napi_callback_info) -> napi_value {
    let mut argc: usize = 1;
    let mut argv = [ptr::null_mut(); 1];
    napi_get_cb_info(env, info, &mut argc, argv.as_mut_ptr(), ptr::null_mut(), ptr::null_mut());
    let mut ptr_val: *mut c_void = ptr::null_mut();
    if napi_get_value_external(env, argv[0], &mut ptr_val) == NAPI_OK && !ptr_val.is_null() {
        release_refs(env, &mut *(ptr_val as *mut JetReactor));
    }
    undef(env)
}

unsafe fn export_fn(env: napi_env, exports: napi_value, name: &core::ffi::CStr, cb: napi_callback) {
    let mut f: napi_value = ptr::null_mut();
    napi_create_function(env, name.as_ptr(), NAPI_AUTO_LENGTH, cb, ptr::null_mut(), &mut f);
    napi_set_named_property(env, exports, name.as_ptr(), f);
}

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: napi_env, exports: napi_value) -> napi_value {
    export_fn(env, exports, c"create", js_create);
    export_fn(env, exports, c"init", js_init);
    export_fn(env, exports, c"boot", js_boot);
    export_fn(env, exports, c"step", js_step);
    export_fn(env, exports, c"resume", js_resume);
    export_fn(env, exports, c"stopArg0", js_stop_arg0);
    export_fn(env, exports, c"stopArg1", js_stop_arg1);
    export_fn(env, exports, c"cycles", js_cycles);
    export_fn(env, exports, c"mtime", js_mtime);
    export_fn(env, exports, c"jitInstructions", js_jit_instructions);
    export_fn(env, exports, c"read9p", js_read9p);
    export_fn(env, exports, c"complete9p", js_complete9p);
    export_fn(env, exports, c"vsockPush", js_vsock_push);
    export_fn(env, exports, c"vsockDrain", js_vsock_drain);
    export_fn(env, exports, c"uartDrain", js_uart_drain);
    export_fn(env, exports, c"snapshot", js_snapshot);
    export_fn(env, exports, c"commit", js_commit);
    export_fn(env, exports, c"close", js_close);
    exports
}
