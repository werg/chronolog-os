// internalBinding('serdes') (v8.Serializer and v8.Deserializer) and the messages between threads, over value_serializer.
#include "internal/napi_serdes.h"

#include "internal/napi_env.h"
#include "internal/napi_external.h"
#include "internal/napi_shared_array_buffer.h"
#include "internal/napi_util.h"
#include "internal/napi_value.h"
#include "internal/value_serializer.h"
#include "node_api.h"

#include <atomic>
#include <memory>
#include <new>
#include <string>

namespace quickjs::detail
{
    namespace
    {
        using value_serializer::Deserializer;
        using value_serializer::Serializer;

        std::atomic<const unofficial_napi_clone_hooks *> clone_hooks{nullptr};

        napi_value Wrap(napi_env env, JSValueConst value)
        {
            napi_value wrapped = nullptr;
            return napi_util__::wrap_dup(env, value, &wrapped) == napi_ok ? wrapped : nullptr;
        }

        // What the engine threw, or what a napi call left, is the exception that is pending
        bool Failed(napi_env env)
        {
            (void)napi_util__::return_pending_if_caught(env, "Unable to clone the value");
            return false;
        }

        bool Pending(napi_env env)
        {
            bool pending = false;
            return napi_is_exception_pending(env, &pending) == napi_ok && pending;
        }

        // Moves a pending exception of napi to the engine, for code that knows of the engine's only
        JSValue Rethrow(napi_env env)
        {
            JSContext *ctx = napi_util__::context(env);
            napi_value error = nullptr;
            if (Pending(env) && napi_get_and_clear_last_exception(env, &error) == napi_ok && error != nullptr)
                return JS_Throw(ctx, JS_DupValue(ctx, napi_quickjs_value_inner(env, error)));
            if (!JS_HasException(ctx))
                return JS_ThrowPlainError(ctx, "Unable to deserialize cloned data.");
            return JS_EXCEPTION;
        }

        // Calls the method `name` of `self`; false when there is none
        bool Method(JSContext *ctx, JSValueConst self, const char *name, JSValue *method)
        {
            *method = JS_GetPropertyStr(ctx, self, name);
            if (JS_IsFunction(ctx, *method))
                return true;
            JS_FreeValue(ctx, *method);
            return false;
        }

        // A message: what is written, and the memories that it shares with the sender
        struct Message
        {
            struct Shared { uint8_t *data; size_t len; int64_t max; };
            std::vector<uint8_t> bytes;
            std::vector<Shared> shared;
            bool refused = false;

            Message() = default;
            // moved, never copied: the memories are held once
            Message &operator=(Message &&) = default;
            ~Message()
            {
                for (const Shared &one : shared)
                    napi_shared_array_buffer__::free_data(one.data);
            }
        };

        struct MessageDelegate : value_serializer::Delegate
        {
            napi_env env;
            Message *message;
            const unofficial_napi_clone_hooks *hooks = clone_hooks.load();
            int inside = 0; // within a host object

            MessageDelegate(napi_env env, Message *message) : env(env), message(message) {}

            int write_host(Serializer &to, JSValueConst obj) override
            {
                if (hooks == nullptr)
                    return 0;
                napi_handle_scope scope = nullptr;
                napi_open_handle_scope(env, &scope);
                napi_value marker = hooks->write(env, Wrap(env, obj), inside > 0);
                int written = Pending(env) || JS_HasException(to.ctx) ? -1 : 0;
                if (written == 0 && marker == nullptr && napi_external__::get_wrap_record(to.ctx, obj) != nullptr)
                {
                    JSValue text = JS_NewString(to.ctx, "Cannot clone object of unsupported type.");
                    clone_error(to.ctx, text);
                    JS_FreeValue(to.ctx, text);
                    written = -1;
                }
                else if (written == 0 && marker != nullptr)
                {
                    to.write_byte('\\');
                    inside++;
                    written = to.write_object(napi_quickjs_value_inner(env, marker)) ? 1 : -1;
                    inside--;
                }
                napi_close_handle_scope(env, scope);
                return written;
            }

            JSValue read_host(Deserializer &from) override
            {
                JSValue marker = from.read_plain();
                if (JS_IsException(marker) || hooks == nullptr)
                    return marker;
                napi_escapable_handle_scope scope = nullptr;
                napi_open_escapable_handle_scope(env, &scope);
                napi_value made = hooks->read(env, Wrap(env, marker));
                JSValue result = made == nullptr || Pending(env) ? Rethrow(env) : JS_DupValue(from.ctx, napi_quickjs_value_inner(env, made));
                napi_close_escapable_handle_scope(env, scope);
                JS_FreeValue(from.ctx, marker);
                return result;
            }

            void clone_error(JSContext *ctx, JSValueConst text) override
            {
                const char *chars = JS_ToCString(ctx, text);
                if (hooks != nullptr && chars != nullptr)
                    hooks->refuse(env, chars);
                else
                    value_serializer::Delegate::clone_error(ctx, text);
                JS_FreeCString(ctx, chars);
            }

            int64_t shared_id(Serializer &, JSValueConst buffer) override
            {
                JSCloneBuffer info;
                JS_CloneBufferInfo(buffer, &info);
                napi_shared_array_buffer__::dup_data(info.data);
                message->shared.push_back({info.data, info.len, info.max});
                return static_cast<int64_t>(message->shared.size() - 1);
            }

            JSValue shared_from_id(Deserializer &from, uint32_t id) override
            {
                if (id >= message->shared.size())
                    return from.damaged();
                const Message::Shared &one = message->shared[id];
                return JS_CloneNewSharedBuffer(from.ctx, one.data, one.len, one.max);
            }
        };

        std::unique_ptr<Message> WriteMessage(napi_env env, napi_value value)
        {
            auto message = std::make_unique<Message>();
            MessageDelegate delegate(env, message.get());
            Serializer serializer(napi_util__::context(env), delegate);
            serializer.write_header();
            if (!serializer.write_value(napi_quickjs_value_inner(env, value)))
            {
                Failed(env);
                return nullptr;
            }
            message->bytes = std::move(serializer.bytes);
            return message;
        }

        napi_status ReadMessage(napi_env env, Message *message, napi_value *result_out)
        {
            MessageDelegate delegate(env, message);
            Deserializer deserializer(napi_util__::context(env), delegate, message->bytes.data(), message->bytes.size());
            JSValue value = deserializer.read_header() ? deserializer.read_value() : JS_EXCEPTION;
            if (JS_IsException(value))
            {
                Failed(env);
                return napi_pending_exception;
            }
            return napi_util__::wrap_owned(env, value, result_out);
        }
    }

    struct napi_serdes__::serializer : value_serializer::Delegate
    {
        napi_env env;
        JSValue self = JS_UNDEFINED; // the object whose method is running
        Serializer to;

        explicit serializer(napi_env env) : env(env), to(napi_util__::context(env), *this) {}

        // A native object is a host object, as an object with internal fields is in V8
        int write_host(Serializer &, JSValueConst obj) override
        {
            if (napi_external__::get_wrap_record(to.ctx, obj) == nullptr)
                return 0;
            to.write_byte('\\');
            return write_view(to, obj) ? 1 : -1;
        }

        bool write_view(Serializer &, JSValueConst view) override
        {
            JSValue method, argument = view;
            if (!Method(to.ctx, self, "_writeHostObject", &method))
                return to.fail("Unserializable host object");
            JSValue outer = JS_DupValue(to.ctx, self);
            JSValue result = JS_Call(to.ctx, method, outer, 1, &argument);
            JS_FreeValue(to.ctx, method);
            JS_FreeValue(to.ctx, outer);
            bool written = !JS_IsException(result);
            JS_FreeValue(to.ctx, result);
            return written;
        }

        void clone_error(JSContext *ctx, JSValueConst text) override
        {
            JSValue constructor;
            if (!Method(ctx, self, "_getDataCloneError", &constructor))
                return value_serializer::Delegate::clone_error(ctx, text);
            JSValue argument = text;
            JSValue error = JS_CallConstructor(ctx, constructor, 1, &argument);
            JS_FreeValue(ctx, constructor);
            if (!JS_IsException(error))
                JS_Throw(ctx, error);
        }

        int64_t shared_id(Serializer &, JSValueConst buffer) override
        {
            JSValue method, argument = buffer;
            if (!Method(to.ctx, self, "_getSharedArrayBufferId", &method))
                return value_serializer::Delegate::shared_id(to, buffer);
            JSValue result = JS_Call(to.ctx, method, self, 1, &argument);
            JS_FreeValue(to.ctx, method);
            uint32_t id = 0;
            bool failed = JS_IsException(result) || JS_ToUint32(to.ctx, &id, result) < 0;
            JS_FreeValue(to.ctx, result);
            return failed ? -1 : static_cast<int64_t>(id);
        }
    };

    struct napi_serdes__::deserializer : value_serializer::Delegate
    {
        napi_env env;
        JSValue self = JS_UNDEFINED;
        std::vector<uint8_t> bytes;
        std::unique_ptr<Deserializer> from;

        explicit deserializer(napi_env env) : env(env) {}

        JSValue read_host(Deserializer &reader) override
        {
            JSValue method;
            if (!Method(reader.ctx, self, "_readHostObject", &method))
                return reader.damaged();
            JSValue result = JS_Call(reader.ctx, method, self, 0, nullptr);
            JS_FreeValue(reader.ctx, method);
            if (JS_IsException(result) || JS_IsObject(result))
                return result;
            JS_FreeValue(reader.ctx, result);
            return JS_ThrowTypeError(reader.ctx, "readHostObject must return an object");
        }
    };

    struct napi_serdes__::serialized_value : Message {};

    namespace
    {
        struct Arguments
        {
            napi_value self = nullptr;
            napi_value argv[2] = {nullptr, nullptr};
            size_t argc = 2;
            JSValue value[2] = {JS_UNDEFINED, JS_UNDEFINED};

            bool Read(napi_env env, napi_callback_info info)
            {
                if (napi_get_cb_info(env, info, &argc, argv, &self, nullptr) != napi_ok || self == nullptr)
                    return false;
                for (size_t i = 0; i < 2 && i < argc; i++)
                    value[i] = napi_quickjs_value_inner(env, argv[i]);
                return true;
            }
        };

        napi_value Number(napi_env env, uint32_t number)
        {
            napi_value result = nullptr;
            napi_create_uint32(env, number, &result);
            return result;
        }

        napi_value True(napi_env env)
        {
            napi_value result = nullptr;
            napi_get_boolean(env, true, &result);
            return result;
        }

        napi_value Throw(napi_env env, const char *message)
        {
            napi_throw_error(env, nullptr, message);
            return nullptr;
        }

        template <typename T>
        void Finalize(napi_env, void *data, void *)
        {
            delete static_cast<T *>(data);
        }

        template <typename T>
        T *Unwrap(napi_env env, napi_value self)
        {
            void *data = nullptr;
            return napi_unwrap(env, self, &data) == napi_ok ? static_cast<T *>(data) : nullptr;
        }

        // The bytes of a TypedArray or a DataView
        bool ViewBytes(JSContext *ctx, JSValueConst value, const uint8_t **data, size_t *length)
        {
            if (!JS_IsObject(value) || JS_CloneClass(value) != JSC_VIEW)
                return false;
            JSCloneView view;
            JSCloneBuffer info;
            JSValue buffer = JS_CloneViewInfo(ctx, value, &view);
            JS_CloneBufferInfo(buffer, &info);
            JS_FreeValue(ctx, buffer);
            *data = view.outside || info.data == nullptr ? nullptr : info.data + view.offset;
            *length = view.outside || info.data == nullptr ? 0 : view.length;
            return true;
        }

        bool NewTarget(napi_env env, napi_callback_info info, const char *message)
        {
            napi_value target = nullptr;
            if (napi_get_new_target(env, info, &target) == napi_ok && target != nullptr)
                return true;
            napi_throw_type_error(env, "ERR_CONSTRUCT_CALL_REQUIRED", message);
            return false;
        }
    }

    // A method of the object's native state `state`
#define METHOD(kind, name)                                                              \
    napi_value napi_serdes__::kind##_##name(napi_env env, napi_callback_info info)      \
    {                                                                                   \
        Arguments args;                                                                 \
        if (!args.Read(env, info))                                                      \
            return nullptr;                                                             \
        auto *state = Unwrap<napi_serdes__::kind>(env, args.self);                      \
        if (state == nullptr)                                                           \
            return Throw(env, "Illegal invocation");                                    \
        state->self = napi_quickjs_value_inner(env, args.self);                         \
        JSContext *ctx = napi_util__::context(env);                                     \
        (void)ctx;

    napi_value napi_serdes__::serializer_new(napi_env env, napi_callback_info info)
    {
        Arguments args;
        if (!NewTarget(env, info, "Class constructor Serializer cannot be invoked without 'new'") || !args.Read(env, info))
            return nullptr;
        auto *state = new serializer(env);
        if (napi_wrap(env, args.self, state, Finalize<serializer>, nullptr, nullptr) != napi_ok)
        {
            delete state;
            return Throw(env, "Failed to initialize Serializer");
        }
        return nullptr;
    }

    METHOD(serializer, write_header)
        state->to.write_header();
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, write_value)
        if (!state->to.write_value(args.value[0]))
        {
            Failed(env);
            return nullptr;
        }
        return True(env);
    }

    // A plain Uint8Array: Buffer is the embedder's, which gives it its prototype where its API promises a Buffer (v8.serialize)
    METHOD(serializer, release_buffer)
        std::vector<uint8_t> bytes = std::move(state->to.bytes);
        state->to.bytes.clear();
        state->to.forget();
        void *data = nullptr;
        napi_value arraybuffer = nullptr, result = nullptr;
        if (napi_create_arraybuffer(env, bytes.size(), &data, &arraybuffer) != napi_ok ||
            napi_create_typedarray(env, napi_uint8_array, bytes.size(), arraybuffer, 0, &result) != napi_ok)
            return nullptr;
        if (!bytes.empty())
            std::memcpy(data, bytes.data(), bytes.size());
        return result;
    }

    METHOD(serializer, transfer_array_buffer)
        uint32_t id = 0;
        if (JS_ToUint32(ctx, &id, args.value[0]) < 0)
            return nullptr;
        if (!JS_IsArrayBuffer(args.value[1]) || JS_CloneClass(args.value[1]) != JSC_BUFFER)
        {
            napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "arrayBuffer must be an ArrayBuffer");
            return nullptr;
        }
        state->to.transfer_array_buffer(id, args.value[1]);
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, write_uint32)
        uint32_t value = 0;
        if (JS_ToUint32(ctx, &value, args.value[0]) < 0)
            return nullptr;
        state->to.write_varint(value);
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, write_uint64)
        uint32_t hi = 0, lo = 0;
        if (JS_ToUint32(ctx, &hi, args.value[0]) < 0 || JS_ToUint32(ctx, &lo, args.value[1]) < 0)
            return nullptr;
        state->to.write_varint((static_cast<uint64_t>(hi) << 32) | lo);
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, write_double)
        double value = 0;
        if (JS_ToFloat64(ctx, &value, args.value[0]) < 0)
            return nullptr;
        state->to.write_double(value);
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, write_raw_bytes)
        const uint8_t *data = nullptr;
        size_t length = 0;
        if (!ViewBytes(ctx, args.value[0], &data, &length))
        {
            napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "source must be a TypedArray or a DataView");
            return nullptr;
        }
        state->to.write_raw(data, length);
        return napi_util__::undefined_value(env);
    }

    METHOD(serializer, set_treat_array_buffer_views_as_host_objects)
        state->host_views = JS_ToBool(ctx, args.value[0]) > 0;
        return napi_util__::undefined_value(env);
    }

    napi_value napi_serdes__::deserializer_new(napi_env env, napi_callback_info info)
    {
        Arguments args;
        if (!NewTarget(env, info, "Class constructor Deserializer cannot be invoked without 'new'") || !args.Read(env, info))
            return nullptr;
        const uint8_t *data = nullptr;
        size_t length = 0;
        JSContext *ctx = napi_util__::context(env);
        if (!ViewBytes(ctx, args.value[0], &data, &length))
        {
            napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "buffer must be a TypedArray or a DataView");
            return nullptr;
        }
        auto *state = new deserializer(env);
        state->bytes.assign(data, data + length);
        state->from = std::make_unique<Deserializer>(ctx, *state, state->bytes.data(), state->bytes.size());
        if (napi_wrap(env, args.self, state, Finalize<deserializer>, nullptr, nullptr) != napi_ok)
        {
            delete state;
            return Throw(env, "Failed to initialize Deserializer");
        }
        napi_set_named_property(env, args.self, "buffer", args.argv[0]);
        return nullptr;
    }

    METHOD(deserializer, read_header)
        if (!state->from->read_header())
        {
            Failed(env);
            return nullptr;
        }
        return True(env);
    }

    METHOD(deserializer, read_value)
        JSValue value = state->from->read_value();
        if (JS_IsException(value))
        {
            Failed(env);
            return nullptr;
        }
        napi_value result = nullptr;
        return napi_util__::wrap_owned(env, value, &result) == napi_ok ? result : nullptr;
    }

    METHOD(deserializer, get_wire_format_version)
        return Number(env, state->from->version());
    }

    METHOD(deserializer, transfer_array_buffer)
        uint32_t id = 0;
        if (JS_ToUint32(ctx, &id, args.value[0]) < 0)
            return nullptr;
        if (!JS_IsArrayBuffer(args.value[1]))
        {
            napi_throw_type_error(env, "ERR_INVALID_ARG_TYPE", "arrayBuffer must be an ArrayBuffer or SharedArrayBuffer");
            return nullptr;
        }
        state->from->transfer_array_buffer(id, args.value[1]);
        return napi_util__::undefined_value(env);
    }

    METHOD(deserializer, read_uint32)
        uint32_t value = 0;
        if (!state->from->read_varint32(&value))
            return Throw(env, "ReadUint32() failed");
        return Number(env, value);
    }

    METHOD(deserializer, read_uint64)
        uint64_t value = 0;
        if (!state->from->read_varint(&value))
            return Throw(env, "ReadUint64() failed");
        napi_value result = nullptr;
        napi_create_array_with_length(env, 2, &result);
        napi_set_element(env, result, 0, Number(env, static_cast<uint32_t>(value >> 32)));
        napi_set_element(env, result, 1, Number(env, static_cast<uint32_t>(value)));
        return result;
    }

    METHOD(deserializer, read_double)
        double value = 0;
        if (!state->from->read_double(&value))
            return Throw(env, "ReadDouble() failed");
        napi_value result = nullptr;
        napi_create_double(env, value, &result);
        return result;
    }

    METHOD(deserializer, read_raw_bytes)
        int64_t length = 0;
        size_t offset = state->from->position();
        const uint8_t *data = nullptr;
        if (JS_ToInt64(ctx, &length, args.value[0]) < 0 || length < 0 || !state->from->read_raw(static_cast<size_t>(length), &data))
            return Throw(env, "ReadRawBytes() failed");
        return Number(env, static_cast<uint32_t>(offset));
    }
#undef METHOD

    napi_status napi_serdes__::serialize_value(napi_env env, napi_value value, void **payload_out)
    {
        if (!napi_util__::check_env(env) || value == nullptr || payload_out == nullptr)
            return napi_invalid_arg;
        std::unique_ptr<Message> message = WriteMessage(env, value);
        if (message == nullptr)
            return napi_pending_exception;
        auto *payload = new serialized_value();
        static_cast<Message &>(*payload) = std::move(*message);
        *payload_out = payload;
        return napi_ok;
    }

    napi_status napi_serdes__::deserialize_value(napi_env env, void *payload, napi_value *result_out)
    {
        if (!napi_util__::check_env(env) || payload == nullptr || result_out == nullptr)
            return napi_invalid_arg;
        return ReadMessage(env, static_cast<serialized_value *>(payload), result_out);
    }

    void napi_serdes__::release_serialized_value(void *payload)
    {
        delete static_cast<serialized_value *>(payload);
    }

    void *napi_serdes__::copy_serialized_value(void *payload)
    {
        auto *from = static_cast<serialized_value *>(payload);
        auto *copy = new serialized_value();
        copy->bytes = from->bytes;
        copy->shared = from->shared;
        for (const auto &one : copy->shared)
            napi_shared_array_buffer__::dup_data(one.data);
        return copy;
    }

    void napi_serdes__::set_clone_hooks(const unofficial_napi_clone_hooks *hooks)
    {
        clone_hooks.store(hooks);
    }
}
