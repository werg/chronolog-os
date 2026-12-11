// SPDX-License-Identifier: MIT
//! Synchronous per-invocation stores with a bounded cache of compiled code.
//! Use Chronolog's instrumentation. Engine fuel uses different units.
use napi::{bindgen_prelude::Buffer, Env, JsArrayBuffer, JsFunction};
use napi_derive::napi;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    sync::{LazyLock, Mutex},
};
use wasmtime::{
    Cache as DiskCache, CacheConfig, Caller, Config, Engine, Error, ExternType, Func, Instance,
    Module, Result, Store, Val, ValType,
};

const FUEL: &str = "__chronolog_fuel";
const DEPTH: &str = "__chronolog_depth";
const GROW_REFUSED: &str = "__chronolog_grow_refused";
// Only a trusted operator can select this directory at process startup.
// Never deserialize native bytes from a log, CAS, guest path or shared mirror.
static ENGINE: LazyLock<Result<(Engine, Option<DiskCache>)>> = LazyLock::new(|| {
    let mut config = Config::new();
    config.cranelift_nan_canonicalization(true);
    config.wasm_exceptions(true);
    let cache = match std::env::var_os("CHRONOLOG_WASI_CACHE_DIR") {
        Some(value) => {
            let path = std::path::PathBuf::from(value);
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
            policy.with_directory(path);
            Some(DiskCache::new(policy)?)
        }
        None => None,
    };
    config.cache(cache.clone());
    Ok((Engine::new(&config)?, cache))
});

#[napi]
pub fn persistent_cache_hits() -> napi::Result<u32> {
    let (_, cache) = ENGINE
        .as_ref()
        .map_err(|e| napi::Error::from_reason(e.to_string()))?;
    Ok(cache
        .as_ref()
        .map_or(0, |c| c.cache_hits().min(u32::MAX as usize) as u32))
}

type Cache = VecDeque<([u8; 32], Module)>;
static MODULES: Mutex<Cache> = Mutex::new(VecDeque::new());

fn compiled(bytes: &[u8]) -> Result<(Module, bool)> {
    let key: [u8; 32] = Sha256::digest(bytes).into();
    let (engine, _) = ENGINE.as_ref().map_err(|e| Error::msg(e.to_string()))?;
    let mut cache = MODULES
        .lock()
        .map_err(|_| Error::msg("cache unavailable"))?;
    if let Some((_, m)) = cache.iter().find(|(k, _)| *k == key) {
        return Ok((m.clone(), true));
    }
    let m = Module::new(engine, bytes)?;
    if cache.len() >= 16 {
        cache.pop_front();
    }
    cache.push_back((key, m.clone()));
    Ok((m, false))
}

struct Host {
    env: Env,
    callback: JsFunction,
}
fn missing() -> Error {
    Error::msg("missing Chronolog export")
}

fn invoke(
    mut caller: Caller<'_, Host>,
    module: &str,
    name: &str,
    params: &[Val],
    results: &mut [Val],
) -> Result<()> {
    let memory = caller
        .get_export("memory")
        .and_then(|m| m.into_memory())
        .ok_or_else(missing)?;
    let fuel = caller
        .get_export(FUEL)
        .and_then(|g| g.into_global())
        .ok_or_else(missing)?;
    let remaining = fuel.get(&mut caller).i64().ok_or_else(missing)?;
    // JS may retain or detach the buffer or synchronously re-enter via spawn.
    // Never expose a pointer into Wasmtime memory beyond its Rust borrow.
    let host = caller.data();
    let env = &host.env;
    let (next, value, updated) = env
        .run_in_scope(|| {
            let mut args = env.create_array_with_length(params.len())?;
            for (i, v) in params.iter().enumerate() {
                match v {
                    Val::I32(n) => args.set_element(i as u32, env.create_int32(*n)?)?,
                    Val::I64(n) => args.set_element(i as u32, env.create_bigint_from_i64(*n)?)?,
                    _ => return Err(napi::Error::from_reason("unsupported import parameter")),
                }
            }
            let buffer = env.create_arraybuffer_with_data(memory.data(&caller).to_vec())?;
            let response = host
                .callback
                .call(
                    None,
                    &[
                        env.create_string(module)?.into_unknown(),
                        env.create_string(name)?.into_unknown(),
                        args.into_unknown(),
                        buffer.into_unknown(),
                        env.create_bigint_from_i64(remaining)?.into_unknown()?,
                    ],
                )?
                .coerce_to_object()?;
            let next: i64 = response.get_named_property("fuel")?;
            let value: i32 = response.get_named_property("value")?;
            let bytes: JsArrayBuffer = response.get_named_property("buffer")?;
            Ok((next, value, bytes.into_value()?.as_ref().to_vec()))
        })
        .map_err(|e| Error::msg(e.to_string()))?;
    if updated.len() != memory.data_size(&caller) || next > remaining || next < 0 {
        return Err(Error::msg("invalid host result"));
    }
    memory.data_mut(&mut caller).copy_from_slice(&updated);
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
    pub grow_refused: i32,
    pub trapped: bool,
    pub cache_hit: bool,
}

fn execute(bytes: &[u8], fuel: i64, host: Host) -> Result<Execution> {
    let (module, cache_hit) = compiled(bytes)?;
    let mut store = Store::new(module.engine(), host);
    let mut imports = Vec::new();
    for import in module.imports() {
        let ExternType::Func(ty) = import.ty() else {
            return Err(Error::msg("non-function import"));
        };
        if ty.results().len() > 1 || ty.results().any(|ty| !matches!(ty, ValType::I32)) {
            return Err(Error::msg("unsupported import result"));
        }
        let namespace = import.module().to_owned();
        let name = import.name().to_owned();
        if !matches!(
            namespace.as_str(),
            "wasi_snapshot_preview1" | "chronolog_proc"
        ) {
            return Err(Error::msg("unknown import module"));
        }
        imports.push(
            Func::new(&mut store, ty, move |caller, params, results| {
                invoke(caller, &namespace, &name, params, results)
            })
            .into(),
        );
    }
    let instance = Instance::new(&mut store, &module, &imports)?;
    let fuel_global = instance.get_global(&mut store, FUEL).ok_or_else(missing)?;
    let depth = instance.get_global(&mut store, DEPTH).ok_or_else(missing)?;
    let grow_refused_global = instance.get_global(&mut store, GROW_REFUSED);
    fuel_global.set(&mut store, Val::I64(fuel))?;
    depth.set(&mut store, Val::I32(0))?;
    if let Some(g) = &grow_refused_global {
        g.set(&mut store, Val::I32(0))?;
    }
    let start = instance.get_typed_func::<(), ()>(&mut store, "_start")?;
    let trapped = start.call(&mut store, ()).is_err();
    let grow_refused = match grow_refused_global {
        Some(g) => g.get(&mut store).i32().ok_or_else(missing)?,
        None => 0,
    };
    Ok(Execution {
        fuel: fuel_global.get(&mut store).i64().ok_or_else(missing)?,
        depth: depth.get(&mut store).i32().ok_or_else(missing)?,
        grow_refused,
        trapped,
        cache_hit,
    })
}

#[napi]
pub fn run(env: Env, bytes: Buffer, fuel: i64, callback: JsFunction) -> napi::Result<Execution> {
    execute(&bytes, fuel, Host { env, callback })
        .map_err(|e| napi::Error::from_reason(format!("{e:#}")))
}
