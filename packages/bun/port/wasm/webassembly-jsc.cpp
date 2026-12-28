// SPDX-License-Identifier: MIT
// `WebAssembly` for Bun: its JavaScriptCore under packages/nodejs/webassembly/js (engine.h says what that asks of an
// engine). JavaScriptCore's own WebAssembly needs its assembly, so it is switched off.
#include "root.h"

#include "engine.h"
#include "napi.h"
#include "ZigGlobalObject.h"
#include "BunBuiltinNames.h"
#include "BunClientData.h"
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/Strong.h>
#include <JavaScriptCore/StrongInlines.h>
#include <atomic>
#include <cstdlib>
#include <memory>
#include <wtf/Vector.h>

struct KeptFunction {
    JSC::Strong<JSC::JSObject> f;
};

namespace {

using namespace JSC;

Zig::GlobalObject* global(napi_env env) { return env->globalObject(); }

// A function of an export goes while the collector sweeps, and what it held runs finalizers: that waits for the next call
thread_local WTF::Vector<Exported*>* collected = nullptr;
void reap()
{
    while (collected && !collected->isEmpty())
        wasm_exported_delete(collected->takeLast());
}
struct Collected {
    void operator()(Exported* x) const
    {
        if (!collected)
            collected = new WTF::Vector<Exported*>();
        collected->append(x);
    }
};

struct Scope {
    napi_env env;
    napi_handle_scope scope;
    explicit Scope(napi_env env)
        : env(env)
    {
        napi_open_handle_scope(env, &scope);
    }
    ~Scope() { napi_close_handle_scope(env, scope); }
};

// false: an exception is pending in the VM
bool numberToWasm(JSGlobalObject* realm, wasm_valkind_t kind, JSValue v, void* to)
{
    auto scope = DECLARE_THROW_SCOPE(realm->vm());
    if (kind == WASM_I64) {
        const int64_t n = v.toBigInt64(realm);
        RETURN_IF_EXCEPTION(scope, false);
        memcpy(to, &n, 8);
    } else if (kind == WASM_I32) {
        const int32_t n = v.toInt32(realm);
        RETURN_IF_EXCEPTION(scope, false);
        memcpy(to, &n, 4);
    } else {
        const double n = v.toNumber(realm);
        RETURN_IF_EXCEPTION(scope, false);
        if (kind == WASM_F64)
            memcpy(to, &n, 8);
        else {
            const float f = static_cast<float>(n);
            memcpy(to, &f, 4);
        }
    }
    return true;
}

JSValue numberToJS(JSGlobalObject* realm, wasm_valkind_t kind, const void* from)
{
    int32_t i;
    int64_t l;
    float f;
    double d;
    switch (kind) {
    case WASM_I32:
        memcpy(&i, from, 4);
        return jsNumber(i);
    case WASM_I64:
        memcpy(&l, from, 8);
        return JSBigInt::createFrom(realm, l);
    case WASM_F32:
        memcpy(&f, from, 4);
        return jsNumber(purifyNaN(static_cast<double>(f)));
    default:
        memcpy(&d, from, 8);
        return jsNumber(purifyNaN(d));
    }
}

// What a call left pending, thrown in the VM
EncodedJSValue rethrow(napi_env env)
{
    env->throwPendingException();
    return {};
}

EncodedJSValue callExport(Exported* x, JSGlobalObject* realm, CallFrame* frame)
{
    reap();
    VM& vm = realm->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    const Signature& g = x->g;
    napi_env env = x->env;
    const size_t np = g.params.size(), nr = g.results.size();
    if (g.numbers && np <= 32 && nr <= 1) {
        uint64_t v[33];
        for (size_t i = 0; i < np; i++) {
            const bool ok = numberToWasm(realm, g.params[i], frame->argument(i), &v[i]);
            EXCEPTION_ASSERT_UNUSED(ok, !!scope.exception() == !ok);
            RETURN_IF_EXCEPTION(scope, {});
        }
        wasm_trap_t* const trap = cwasm_func_call_raw(x->f, v);
        if ((trap || cwasm_growths(x->store) != *x->growths) && !wasm_after_raw(x->s, trap))
            RELEASE_AND_RETURN(scope, rethrow(env));
        RELEASE_AND_RETURN(scope, JSValue::encode(nr ? numberToJS(realm, g.results[0], v) : jsUndefined()));
    }
    Scope handles(env);
    WTF::Vector<napi_value, 8> in;
    for (size_t i = 0; i < np; i++)
        in.append(toNapi(frame->argument(i), global(env)));
    const napi_value r = wasm_call(x, np, in.begin());
    if (!r)
        RELEASE_AND_RETURN(scope, rethrow(env));
    RELEASE_AND_RETURN(scope, JSValue::encode(WebCore::toJS(r)));
}

} // namespace

bool engine_setup(napi_env, std::string*) { return true; }

napi_value engine_export(napi_env env, Exported* x, const char* name)
{
    reap();
    VM& vm = global(env)->vm();
    std::shared_ptr<Exported> held(x, Collected {});
    auto* f = JSNativeStdFunction::create(vm, global(env), x->g.params.size(), WTF::String::fromUTF8(name),
        [held](JSGlobalObject* realm, CallFrame* frame) -> EncodedJSValue { return callExport(held.get(), realm, frame); });
    return toNapi(f, global(env));
}

KeptFunction* engine_function_keep(napi_env env, napi_value f)
{
    return new KeptFunction { Strong<JSObject>(global(env)->vm(), asObject(WebCore::toJS(f))) };
}
napi_value engine_function_value(napi_env env, KeptFunction* f) { return toNapi(f->f.get(), global(env)); }
void engine_function_drop(napi_env, KeptFunction* f) { delete f; }

bool engine_call_numbers(napi_env env, KeptFunction* f, const Signature& g, const wasm_val_t* args, wasm_val_t* result)
{
    auto* realm = global(env);
    VM& vm = realm->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    MarkedArgumentBuffer in;
    for (size_t i = 0; i < g.params.size(); i++) {
        in.append(numberToJS(realm, g.params[i], &args[i].of));
        RETURN_IF_EXCEPTION(scope, false);
    }
    JSObject* callee = f->f.get();
    const JSValue r = JSC::call(realm, callee, JSC::getCallData(callee), jsUndefined(), in);
    RETURN_IF_EXCEPTION(scope, false);
    if (result) {
        numberToWasm(realm, g.results[0], r, &result->of);
        RETURN_IF_EXCEPTION(scope, false);
    }
    return true;
}

napi_value engine_thrown(napi_env env)
{
    VM& vm = global(env)->vm();
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    Exception* exception = scope.exception();
    // the end of a thread stays pending: engine_terminating says so
    if (!exception || vm.isTerminationException(exception))
        return nullptr;
    const JSValue thrown = exception->value();
    (void)scope.tryClearException();
    return toNapi(thrown, global(env));
}

bool engine_terminating(napi_env env) { return global(env)->vm().hasTerminationRequest(); }

// ---- the bytes of shared memories: one region for all threads, counted by who holds it ----
namespace {
struct alignas(16) Bytes {
    std::atomic<size_t> holders;
    size_t room;
};
Bytes* bytesOf(void* data) { return static_cast<Bytes*>(data) - 1; }
void* makeBytes(size_t room)
{
    auto* b = static_cast<Bytes*>(calloc(1, sizeof(Bytes) + room));
    if (!b)
        return nullptr;
    b->holders = 1;
    b->room = room;
    return b + 1;
}
void keepBytes(void* data) { bytesOf(data)->holders.fetch_add(1); }
void endBytes(void* data)
{
    if (bytesOf(data)->holders.fetch_sub(1) == 1)
        free(bytesOf(data));
}
size_t roomOfBytes(void* data) { return bytesOf(data)->room; }
}

const cwasm_bytes_t* engine_shared_bytes()
{
    static const cwasm_bytes_t bytes { makeBytes, keepBytes, endBytes, roomOfBytes };
    return &bytes;
}

napi_status engine_shared_buffer(napi_env env, void* data, size_t size, napi_value* result)
{
    auto* realm = global(env);
    VM& vm = realm->vm();
    keepBytes(data);
    Ref<ArrayBuffer> buffer = ArrayBuffer::createFromBytes({ static_cast<const uint8_t*>(data), size }, createSharedTask<void(void*)>([](void* p) { endBytes(p); }));
    buffer->makeShared();
    *result = toNapi(JSArrayBuffer::create(vm, realm->arrayBufferStructure(ArrayBufferSharingMode::Shared), WTF::move(buffer)), realm);
    return napi_ok;
}

// ---- the global ----
namespace {
// Messages between threads cannot take a Module or a Memory yet (ObjectBindings.cpp makes that a DataCloneError)
bool mark(Zig::GlobalObject* realm)
{
    VM& vm = realm->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    const JSValue all = realm->get(realm, Identifier::fromString(vm, "WebAssembly"_s));
    RETURN_IF_EXCEPTION(scope, false);
    for (auto name : { "Module"_s, "Memory"_s }) {
        const JSValue type = all.get(realm, Identifier::fromString(vm, name));
        RETURN_IF_EXCEPTION(scope, false);
        const JSValue prototype = type.get(realm, vm.propertyNames->prototype);
        RETURN_IF_EXCEPTION(scope, false);
        asObject(prototype)->putDirect(vm, WebCore::builtinNames(vm).isWebAssemblyPrototypePrivateName(), jsBoolean(true), static_cast<unsigned>(PropertyAttribute::DontEnum));
        // The module loader makes its Modules by this one, whatever the program puts in its place
        if (name == "Module"_s)
            realm->putDirect(vm, WebCore::builtinNames(vm).isWebAssemblyPrototypePrivateName(), type, static_cast<unsigned>(PropertyAttribute::DontEnum));
    }
    return true;
}
}

// `WebAssembly` is made when a program first names it: ZigGlobalObject.cpp has this for its getter
extern "C" bool Bun__installWebAssembly(Zig::GlobalObject* realm, std::string* error)
{
    napi_env env = &realm->makeNapiEnv(napi_module {
        .nm_version = 10,
        .nm_flags = 0,
        .nm_filename = "node:wasm",
        .nm_register_func = nullptr,
        .nm_modname = "[WebAssembly]",
        .nm_priv = nullptr,
        .reserved = {},
    }).leakRef();
    Scope handles(env);
    State* state = wasm_install(env, error);
    if (!state)
        return false;
    napi_add_env_cleanup_hook(env, [](void* p) { reap(); wasm_uninstall(static_cast<State*>(p)); }, state);
    return mark(realm);
}

// The WebAssembly.Module of a file that a program imports by its source (BunModuleSource.cpp). A CompileError names the file. Empty when it has thrown.
extern "C" EncodedJSValue Bun__createWebAssemblyModuleFromBytes(JSGlobalObject* lexical, const uint8_t* bytes, size_t length, const BunString* path)
{
    auto* realm = defaultGlobalObject(lexical);
    VM& vm = realm->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    const auto& name = WebCore::builtinNames(vm).isWebAssemblyPrototypePrivateName();
    JSValue type = realm->getDirect(vm, name);
    if (!type) {
        realm->get(realm, Identifier::fromString(vm, "WebAssembly"_s));
        RETURN_IF_EXCEPTION(scope, {});
        type = realm->getDirect(vm, name);
    }
    if (!type)
        return throwVMTypeError(realm, scope, "WebAssembly was replaced before its first use"_s);
    auto buffer = ArrayBuffer::tryCreate(std::span { bytes, length });
    if (!buffer) {
        throwOutOfMemoryError(realm, scope);
        return {};
    }
    MarkedArgumentBuffer in;
    in.append(JSArrayBuffer::create(vm, realm->arrayBufferStructure(ArrayBufferSharingMode::Default), WTF::move(buffer)));
    JSObject* module = JSC::construct(realm, type, in, "WebAssembly.Module is no constructor"_s);
    if (Exception* exception = scope.exception()) [[unlikely]] {
        if (vm.isTerminationException(exception) || !exception->value().isObject())
            return {};
        JSObject* error = asObject(exception->value());
        (void)scope.tryClearException();
        const auto message = error->get(realm, vm.propertyNames->message);
        RETURN_IF_EXCEPTION(scope, {});
        const auto text = message.toWTFString(realm);
        RETURN_IF_EXCEPTION(scope, {});
        error->putDirect(vm, vm.propertyNames->message, jsString(vm, makeString(path->toWTFString(), ": "_s, text)), static_cast<unsigned>(PropertyAttribute::DontEnum));
        throwException(realm, scope, error);
        return {};
    }
    return JSValue::encode(module);
}
