// SPDX-License-Identifier: MIT
//! Synchronous per-invocation stores with a bounded cache of pre-linked compiled code.
//! Use Chronolog's instrumentation. Engine fuel uses different units.
use napi::{bindgen_prelude::Buffer, sys, Env, JsFunction, JsObject, JsUnknown, NapiRaw};
use napi_derive::napi;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    ffi::c_void,
    fs,
    path::{Path, PathBuf},
    ptr,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, LazyLock, Mutex,
    },
};
use wasmtime::{
    Cache as DiskCache, CacheConfig, Caller, Config, Engine, Error, ExternType, Global,
    InstanceAllocationStrategy, InstancePre, Linker, Memory, Module, OptLevel,
    PoolingAllocationConfig, Result, Store, Val, ValType,
};

const FUEL: &str = "__chronolog_fuel";
const DEPTH: &str = "__chronolog_depth";
const MAX_IMPORT_PARAMS: usize = 12;
const MODULE_CACHE_CAP: usize = 32;

fn build_base_config(cache: &Option<DiskCache>) -> Config {
    let mut config = Config::new();
    config.cranelift_nan_canonicalization(true);
    config.cranelift_opt_level(OptLevel::Speed);
    config.wasm_exceptions(true);
    // Their results may differ from one processor to the next
    config.wasm_relaxed_simd(false);
    config.memory_init_cow(true);
    config.cache(cache.clone());
    config
}

static CWASM_CACHE_HITS: AtomicUsize = AtomicUsize::new(0);
static CWASM_WRITES: AtomicUsize = AtomicUsize::new(0);

// Only a trusted operator can select this directory at process startup.
// Never deserialize native bytes from a log, CAS, guest path or shared mirror.
static ENGINE: LazyLock<Result<(Engine, Engine, Option<DiskCache>, Option<PathBuf>)>> =
    LazyLock::new(|| {
        let (cache, cache_dir) = match std::env::var_os("CHRONOLOG_WASI_CACHE_DIR") {
            Some(value) => {
                let path = PathBuf::from(value);
                let metadata = path.symlink_metadata()?;
                if !path.is_absolute() || !metadata.is_dir() {
                    return Err(Error::msg("expected a private absolute cache directory"));
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if metadata.permissions().mode() & 0o077 != 0 {
                        return Err(Error::msg("expected mode 0700 for cache directory"));
                    }
                }
                let mut policy = CacheConfig::new();
                policy.with_directory(path.clone());
                (Some(DiskCache::new(policy)?), Some(path))
            }
            None => (None, None),
        };
        let on_demand = Engine::new(&build_base_config(&cache))?;
        let mut pool = PoolingAllocationConfig::default();
        pool.total_memories(32)
            .total_tables(64)
            .max_memories_per_module(1)
            .max_tables_per_module(4)
            // All a 32-bit memory can grow to: the program's own maximum is the limit
            .max_memory_size(4 << 30)
            .max_core_instance_size(128 * 1024)
            .table_elements(65536);
        let mut pooled_cfg = build_base_config(&cache);
        pooled_cfg.allocation_strategy(InstanceAllocationStrategy::Pooling(pool));
        let pooled = Engine::new(&pooled_cfg).unwrap_or_else(|_| on_demand.clone());
        Ok((pooled, on_demand, cache, cache_dir))
    });

#[napi]
pub fn persistent_cache_hits() -> napi::Result<u32> {
    let (_, _, cache, _) = ENGINE
        .as_ref()
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    let cwasm_hits = CWASM_CACHE_HITS.load(Ordering::Relaxed);
    let wasmtime_hits = cache.as_ref().map_or(0, |c| c.cache_hits());
    Ok(cwasm_hits.saturating_add(wasmtime_hits).min(u32::MAX as usize) as u32)
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum ImportNs {
    Wasi,
    ChronologProc,
    /// The OS host's POSIX extensions (posix_spawn, waitpid, pipe, ...): the rebuilt shell imports them.
    WasiExt,
}

impl ImportNs {
    fn as_str(self) -> &'static str {
        match self {
            Self::Wasi => "wasi_snapshot_preview1",
            Self::ChronologProc => "chronolog_proc",
            Self::WasiExt => "wasi_ext",
        }
    }
}

#[derive(Clone)]
struct CachedModule {
    key: [u8; 32],
    byte_len: usize,
    pre: InstancePre<Host>,
    import_names: Arc<[(ImportNs, String)]>,
}

static MODULES: Mutex<VecDeque<CachedModule>> = Mutex::new(VecDeque::new());

fn parse_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let hi = match bytes[i * 2] {
            b'0'..=b'9' => bytes[i * 2] - b'0',
            b'a'..=b'f' => bytes[i * 2] - b'a' + 10,
            _ => return None,
        };
        let lo = match bytes[i * 2 + 1] {
            b'0'..=b'9' => bytes[i * 2 + 1] - b'0',
            b'a'..=b'f' => bytes[i * 2 + 1] - b'a' + 10,
            _ => return None,
        };
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_of(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

struct Sha256Hasher(Sha256);

impl std::hash::Hasher for Sha256Hasher {
    fn finish(&self) -> u64 {
        0
    }
    fn write(&mut self, bytes: &[u8]) {
        self.0.update(bytes);
    }
}

fn cwasm_cache_path(cache_dir: &Path, engine: &Engine, engine_tag: &str, key: &[u8; 32]) -> PathBuf {
    use std::hash::Hash;
    let mut hasher = Sha256Hasher(Sha256::new());
    engine.precompile_compatibility_hash().hash(&mut hasher);
    let compat_hash = hasher.0.finalize();
    cache_dir.join(format!(
        "chronolog-{}-{}-{}.cwasm",
        engine_tag,
        hex_of(key),
        hex_of(&compat_hash[..8])
    ))
}

fn load_or_compile_module(
    engine: &Engine,
    engine_tag: &str,
    bytes: &[u8],
    key: &[u8; 32],
    cache_dir: Option<&Path>,
) -> Result<Module> {
    if let Some(dir) = cache_dir {
        let path = cwasm_cache_path(dir, engine, engine_tag, key);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_file() {
                // SAFETY: `dir` is operator-selected private mode-0700 directory and `path` is
                // keyed by both the module SHA-256 and Wasmtime's precompile compatibility hash.
                if let Ok(module) = unsafe { Module::deserialize_file(engine, &path) } {
                    CWASM_CACHE_HITS.fetch_add(1, Ordering::Relaxed);
                    return Ok(module);
                }
                let _ = fs::remove_file(&path);
            }
        }
        let module = Module::new(engine, bytes)?;
        if let Ok(serialized) = module.serialize() {
            let tmp = dir.join(format!(
                ".chronolog-{}-{}.tmp",
                std::process::id(),
                // Two workers may compile one module at a time: a file they shared would be renamed half written
                CWASM_WRITES.fetch_add(1, Ordering::Relaxed)
            ));
            if fs::write(&tmp, serialized).is_ok() {
                let _ = fs::rename(&tmp, &path);
                let _ = fs::remove_file(&tmp);
            }
        }
        return Ok(module);
    }
    Module::new(engine, bytes)
}

fn compile_for_engine(
    engine: &Engine,
    engine_tag: &str,
    bytes: &[u8],
    key: &[u8; 32],
    cache_dir: Option<&Path>,
) -> Result<(InstancePre<Host>, Arc<[(ImportNs, String)]>)> {
    let module = load_or_compile_module(engine, engine_tag, bytes, key, cache_dir)?;
    let mut linker = Linker::<Host>::new(engine);
    let mut import_names: Vec<(ImportNs, String)> = Vec::new();
    let mut seen: HashMap<(ImportNs, String), usize> = HashMap::new();
    for import in module.imports() {
        let ExternType::Func(ty) = import.ty() else {
            return Err(Error::msg("non-function import"));
        };
        if ty.params().len() > MAX_IMPORT_PARAMS {
            return Err(Error::msg("too many import parameters"));
        }
        if ty.results().len() > 1 || ty.results().any(|ty| !matches!(ty, ValType::I32)) {
            return Err(Error::msg("unsupported import result"));
        }
        let ns = match import.module() {
            "wasi_snapshot_preview1" => ImportNs::Wasi,
            "chronolog_proc" => ImportNs::ChronologProc,
            "wasi_ext" => ImportNs::WasiExt,
            _ => return Err(Error::msg("unknown import module")),
        };
        let name = import.name().to_owned();
        let pair = (ns, name);
        if seen.contains_key(&pair) {
            continue;
        }
        let idx = import_names.len();
        seen.insert(pair.clone(), idx);
        linker.func_new(ns.as_str(), &pair.1, ty, move |caller, params, results| {
            invoke(caller, idx, params, results)
        })?;
        import_names.push(pair);
    }
    let pre = linker.instantiate_pre(&module)?;
    Ok((pre, Arc::from(import_names)))
}

fn compiled(bytes: &[u8], engine_hash: Option<&str>) -> Result<(CachedModule, bool)> {
    let (pooled_engine, on_demand_engine, _, cache_dir) =
        ENGINE.as_ref().map_err(|e| Error::msg(e.to_string()))?;
    let hinted_key = engine_hash.and_then(parse_hex_32);
    let lookup_key = match hinted_key {
        Some(k) => k,
        None => Sha256::digest(bytes).into(),
    };
    {
        let mut cache = MODULES
            .lock()
            .map_err(|_| Error::msg("cache unavailable"))?;
        if let Some(pos) = cache
            .iter()
            .position(|entry| entry.key == lookup_key && entry.byte_len == bytes.len())
        {
            let entry = cache.remove(pos).unwrap();
            let cloned = entry.clone();
            cache.push_back(entry);
            return Ok((cloned, true));
        }
    }
    let real_key: [u8; 32] = match hinted_key {
        Some(_) => Sha256::digest(bytes).into(),
        None => lookup_key,
    };
    if hinted_key.is_some() && real_key != lookup_key {
        let mut cache = MODULES
            .lock()
            .map_err(|_| Error::msg("cache unavailable"))?;
        if let Some(pos) = cache
            .iter()
            .position(|entry| entry.key == real_key && entry.byte_len == bytes.len())
        {
            let entry = cache.remove(pos).unwrap();
            let cloned = entry.clone();
            cache.push_back(entry);
            return Ok((cloned, true));
        }
    }
    let dir = cache_dir.as_deref();
    let (pre, import_names) = compile_for_engine(pooled_engine, "pooled", bytes, &real_key, dir)
        .or_else(|_| compile_for_engine(on_demand_engine, "ondemand", bytes, &real_key, dir))?;
    let entry = CachedModule {
        key: real_key,
        byte_len: bytes.len(),
        pre,
        import_names,
    };
    let mut cache = MODULES
        .lock()
        .map_err(|_| Error::msg("cache unavailable"))?;
    if !cache
        .iter()
        .any(|e| e.key == real_key && e.byte_len == bytes.len())
    {
        if cache.len() >= MODULE_CACHE_CAP {
            cache.pop_front();
        }
        cache.push_back(entry.clone());
    }
    Ok((entry, false))
}

struct Host {
    raw_env: sys::napi_env,
    trampoline: sys::napi_value,
    undefined: sys::napi_value,
    handlers: Vec<Option<sys::napi_value>>,
    /// What the host reads and writes of the instance's counters during a call: the fuel left (i64), then the call depth (i32).
    counters_ptr: *mut u8,
    memory: Option<Memory>,
    fuel: Option<Global>,
    depth: Option<Global>,
}

// Host is strictly used on the synchronous JS thread inside a single `run` call;
// Wasmtime's `InstancePre<Host>` does not require `Host: Send`, only `Store` usage.

unsafe extern "C" fn noop_finalize(
    _env: sys::napi_env,
    _finalize_data: *mut c_void,
    _finalize_hint: *mut c_void,
) {
}

struct ScopeGuard {
    env: sys::napi_env,
    scope: sys::napi_handle_scope,
}

impl Drop for ScopeGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = sys::napi_close_handle_scope(self.env, self.scope);
        }
    }
}

struct DetachGuard {
    env: sys::napi_env,
    ab: sys::napi_value,
}

impl Drop for DetachGuard {
    fn drop(&mut self) {
        unsafe {
            let mut detached = false;
            if sys::napi_is_detached_arraybuffer(self.env, self.ab, &mut detached)
                == sys::Status::napi_ok
                && !detached
            {
                let _ = sys::napi_detach_arraybuffer(self.env, self.ab);
            }
        }
    }
}

fn missing() -> Error {
    Error::msg("missing Chronolog export")
}

#[inline]
fn check_napi(status: i32, msg: &'static str) -> Result<()> {
    if status == sys::Status::napi_ok {
        Ok(())
    } else {
        Err(Error::msg(msg))
    }
}

fn invoke(
    mut caller: Caller<'_, Host>,
    import_idx: usize,
    params: &[Val],
    results: &mut [Val],
) -> Result<()> {
    let host = caller.data();
    let Some(handler) = host.handlers.get(import_idx).copied().flatten() else {
        return Err(Error::msg("missing host import"));
    };
    let memory = host.memory.ok_or_else(missing)?;
    let fuel = host.fuel.ok_or_else(missing)?;
    let depth = host.depth.ok_or_else(missing)?;
    let raw_env = host.raw_env;
    let trampoline = host.trampoline;
    let undefined = host.undefined;
    let counters_ptr = host.counters_ptr;

    let remaining = fuel.get(&mut caller).i64().ok_or_else(missing)?;
    let frames = depth.get(&mut caller).i32().ok_or_else(missing)?;
    unsafe {
        ptr::write_unaligned(counters_ptr.cast::<i64>(), remaining);
        ptr::write_unaligned(counters_ptr.add(8).cast::<i32>(), frames);
    }

    // Expose Wasmtime linear memory directly to JS for the exact duration of this
    // synchronous host call, then unconditionally detach the ArrayBuffer via RAII
    // before the Rust borrow of `caller` ends. Retained JS references become 0-byte
    // detached ArrayBuffers and can never observe freed or reallocated memory.
    let (mem_ptr, mem_len) = {
        let data = memory.data_mut(&mut caller);
        (data.as_mut_ptr(), data.len())
    };

    let value = unsafe {
        let mut scope: sys::napi_handle_scope = ptr::null_mut();
        check_napi(
            sys::napi_open_handle_scope(raw_env, &mut scope),
            "napi_open_handle_scope failed",
        )?;
        let _scope_guard = ScopeGuard {
            env: raw_env,
            scope,
        };

        let mut ab: sys::napi_value = ptr::null_mut();
        if mem_len == 0 {
            let mut _dummy: *mut c_void = ptr::null_mut();
            check_napi(
                sys::napi_create_arraybuffer(raw_env, 0, &mut _dummy, &mut ab),
                "napi_create_arraybuffer failed",
            )?;
        } else {
            check_napi(
                sys::napi_create_external_arraybuffer(
                    raw_env,
                    mem_ptr.cast::<c_void>(),
                    mem_len,
                    Some(noop_finalize),
                    ptr::null_mut(),
                    &mut ab,
                ),
                "napi_create_external_arraybuffer failed",
            )?;
        }
        let _detach_guard = DetachGuard { env: raw_env, ab };

        let mut argv: [sys::napi_value; 2 + MAX_IMPORT_PARAMS] = [ptr::null_mut(); 2 + MAX_IMPORT_PARAMS];
        argv[0] = handler;
        argv[1] = ab;
        for (i, v) in params.iter().enumerate() {
            let mut js_val: sys::napi_value = ptr::null_mut();
            match v {
                Val::I32(n) => check_napi(
                    sys::napi_create_int32(raw_env, *n, &mut js_val),
                    "napi_create_int32 failed",
                )?,
                Val::I64(n) => check_napi(
                    sys::napi_create_bigint_int64(raw_env, *n, &mut js_val),
                    "napi_create_bigint_int64 failed",
                )?,
                _ => return Err(Error::msg("unsupported import parameter")),
            }
            argv[2 + i] = js_val;
        }

        let mut ret: sys::napi_value = ptr::null_mut();
        check_napi(
            sys::napi_call_function(
                raw_env,
                undefined,
                trampoline,
                2 + params.len(),
                argv.as_ptr(),
                &mut ret,
            ),
            "host callback failed",
        )?;
        let mut out_val: i32 = 0;
        check_napi(
            sys::napi_get_value_int32(raw_env, ret, &mut out_val),
            "invalid host return value",
        )?;
        out_val
    };

    let next = unsafe { ptr::read_unaligned(counters_ptr.cast::<i64>()) };
    if next > remaining || next < 0 {
        return Err(Error::msg("invalid host result"));
    }
    fuel.set(&mut caller, Val::I64(next))?;
    if let Some(out) = results.first_mut() {
        *out = Val::I32(value);
    }
    Ok(())
}

#[napi(object)]
pub struct Execution {
    pub fuel: i64,
    pub depth: i32,
    /// The size its memory ended with, in bytes.
    pub memory_bytes: i64,
    pub trapped: bool,
    pub cache_hit: bool,
}

fn resolve_handlers(
    imports: &JsObject,
    specs: &[(ImportNs, String)],
) -> napi::Result<Vec<Option<sys::napi_value>>> {
    let get_ns = |name: &str| -> Option<JsObject> {
        if imports.has_own_property(name).unwrap_or(false) {
            imports.get_named_property::<JsObject>(name).ok()
        } else {
            None
        }
    };
    let wasi_ns = get_ns(ImportNs::Wasi.as_str());
    let proc_ns = get_ns(ImportNs::ChronologProc.as_str());
    let ext_ns = get_ns(ImportNs::WasiExt.as_str());
    let mut handlers = Vec::with_capacity(specs.len());
    for (ns, name) in specs {
        let ns_obj = match ns {
            ImportNs::Wasi => &wasi_ns,
            ImportNs::ChronologProc => &proc_ns,
            ImportNs::WasiExt => &ext_ns,
        };
        let handler = match ns_obj {
            Some(obj) if obj.has_own_property(name).unwrap_or(false) => obj
                .get_named_property::<JsUnknown>(name)
                .ok()
                .and_then(|v| {
                    if v.get_type().ok() == Some(napi::ValueType::Function) {
                        Some(unsafe { v.raw() })
                    } else {
                        None
                    }
                }),
            _ => None,
        };
        handlers.push(handler);
    }
    Ok(handlers)
}

fn execute(
    env: Env,
    bytes: &[u8],
    fuel: i64,
    counters_ptr: *mut u8,
    imports: &JsObject,
    trampoline: &JsFunction,
    engine_hash: Option<&str>,
) -> Result<Execution> {
    let (cached, cache_hit) = compiled(bytes, engine_hash)?;
    let handlers =
        resolve_handlers(imports, &cached.import_names).map_err(|e| Error::msg(e.to_string()))?;
    let undefined = env
        .get_undefined()
        .map_err(|e| Error::msg(e.to_string()))?;
    let host = Host {
        raw_env: env.raw(),
        trampoline: unsafe { trampoline.raw() },
        undefined: unsafe { undefined.raw() },
        handlers,
        counters_ptr,
        memory: None,
        fuel: None,
        depth: None,
    };
    let mut store = Store::new(cached.pre.module().engine(), host);
    let instance = cached.pre.instantiate(&mut store)?;
    let memory = instance.get_memory(&mut store, "memory").ok_or_else(missing)?;
    let fuel_global = instance.get_global(&mut store, FUEL).ok_or_else(missing)?;
    let depth = instance.get_global(&mut store, DEPTH).ok_or_else(missing)?;
    store.data_mut().memory = Some(memory);
    store.data_mut().fuel = Some(fuel_global);
    store.data_mut().depth = Some(depth);
    fuel_global.set(&mut store, Val::I64(fuel))?;
    depth.set(&mut store, Val::I32(0))?;
    let start = instance.get_typed_func::<(), ()>(&mut store, "_start")?;
    let trapped = start.call(&mut store, ()).is_err();
    Ok(Execution {
        fuel: fuel_global.get(&mut store).i64().ok_or_else(missing)?,
        depth: depth.get(&mut store).i32().ok_or_else(missing)?,
        memory_bytes: memory.data_size(&store) as i64,
        trapped,
        cache_hit,
    })
}

#[napi]
pub fn run(
    env: Env,
    bytes: Buffer,
    fuel: i64,
    mut counters: Buffer,
    imports: JsObject,
    trampoline: JsFunction,
    engine_hash: Option<String>,
) -> napi::Result<Execution> {
    if counters.len() < 12 {
        return Err(napi::Error::from_reason("counters must be at least 12 bytes"));
    }
    let counters_ptr = counters.as_mut_ptr();
    execute(
        env,
        &bytes,
        fuel,
        counters_ptr,
        &imports,
        &trampoline,
        engine_hash.as_deref(),
    )
    .map_err(|e| napi::Error::from_reason(format!("{e:#}")))
}
