// V8's value serialization format, version 15 (the format of v8/src/objects/value-serializer.cc of Node 24),
// written here against QuickJS: what v8.serialize, structuredClone and messages between threads give.
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <unordered_map>
#include <vector>

#include "quickjs.h"
#include "quickjs-clone.h"

namespace value_serializer
{
    // How deep a value may be nested: more than Node's own stack allows, and little enough for the stack of the
    // WebAssembly engine, which QuickJS's check does not see
    constexpr unsigned kMaxDepth = 4000;

    class Serializer;
    class Deserializer;

    // What a use of the format does itself; a result below zero or an exception leaves an exception pending
    struct Delegate
    {
        bool host_views = false; // ArrayBuffer views are host objects
        // 1: it wrote `obj`; 0: `obj` is no host object
        virtual int write_host(Serializer &, JSValueConst obj) { return 0; }
        virtual bool write_view(Serializer &, JSValueConst view) { return false; }
        virtual JSValue read_host(Deserializer &);
        virtual void clone_error(JSContext *ctx, JSValueConst message);
        // the number under which a SharedArrayBuffer travels, or -1
        virtual int64_t shared_id(Serializer &, JSValueConst buffer);
        virtual JSValue shared_from_id(Deserializer &, uint32_t id);
    };

    // The numbers of the objects that have been written, by address: open addressing, without a block for each
    class Ids
    {
      public:
        // where the number of `key` is, or where it goes (then `fresh`)
        uint32_t &at(const void *key, bool *fresh);
        bool has(const void *key) const;
        void clear() { slots.clear(), used = 0; }

      private:
        struct Slot { const void *key; uint32_t id; };
        size_t find(const void *key) const;
        std::vector<Slot> slots; // a power of two of them, at most half in use
        size_t used = 0;
    };

    class Serializer
    {
    public:
        Serializer(JSContext *ctx, Delegate &delegate) : ctx(ctx), delegate(delegate) {}
        ~Serializer() { forget(); }

        void write_header();
        bool write_value(JSValueConst value);
        // the properties of `obj` as a plain object, which gets no number of its own
        bool write_object(JSValueConst obj);
        void write_byte(uint8_t byte) { bytes.push_back(byte); }
        void write_varint(uint64_t value);
        void write_double(double value);
        void write_raw(const void *data, size_t length);
        void transfer_array_buffer(uint32_t id, JSValueConst buffer);
        bool fail(const char *message);
        // lets go of the objects that have been written, and of their numbers
        void forget();

        JSContext *const ctx;
        std::vector<uint8_t> bytes;

    private:
        bool write_receiver(JSValueConst obj);
        bool write_string(JSValueConst value);
        bool write_bigint(JSValueConst value);
        bool write_number(double value);
        bool write_array(JSValueConst array);
        bool holds_doubles(JSValueConst array, uint32_t length);
        bool write_key(JSAtom atom);
        void write_chars(const uint8_t *narrow, const uint16_t *wide, uint32_t length);
        bool write_property(JSValueConst obj, JSAtom atom, uint32_t *count);
        bool write_properties(JSValueConst obj, const JSAtom *atoms, uint32_t length, uint32_t *count);
        bool write_own_properties(JSValueConst obj, uint32_t *count);
        bool write_buffer(JSValueConst buffer, bool shared);
        bool write_view(JSValueConst view);
        bool write_error(JSValueConst error);
        bool refuse(JSValueConst value);

        Delegate &delegate;
        Ids ids;
        std::vector<JSValue> held;
        std::unordered_map<void *, uint32_t> transfers;
        uint32_t next_id = 0;
        unsigned depth = 0;
        void *global = nullptr; // refused, as V8 refuses it
    };

    // Reads `length` bytes at `data`, which stay where they are while it lives. The bytes are not trusted.
    class Deserializer
    {
    public:
        Deserializer(JSContext *ctx, Delegate &delegate, const uint8_t *data, size_t length)
            : ctx(ctx), delegate(delegate), data(data), length(length) {}
        ~Deserializer();

        bool read_header();
        JSValue read_value();
        // the plain object that write_object wrote
        JSValue read_plain();
        bool read_varint(uint64_t *value, unsigned bits = 64);
        bool read_varint32(uint32_t *value);
        bool read_double(double *value);
        bool read_raw(size_t length, const uint8_t **data);
        void transfer_array_buffer(uint32_t id, JSValueConst buffer);
        size_t position() const { return offset; }
        uint32_t version() const { return wire_version; }
        JSValue damaged();

        JSContext *const ctx;

    private:
        bool read_byte(uint8_t *byte);
        bool peek_tag(uint8_t *tag);
        bool read_tag(uint8_t *tag);
        JSValue read_tagged();
        JSValue read_string();
        JSValue read_bigint();
        JSValue read_properties(JSValueConst obj, uint8_t end, uint32_t *count);
        JSValue read_object(bool numbered);
        JSValue read_array(bool dense);
        JSValue read_collection(bool set);
        JSValue read_buffer(uint8_t tag);
        JSValue read_view(JSValueConst buffer);
        JSValue read_error();
        uint32_t reserve();
        JSValue keep(uint32_t id, JSValue value);

        Delegate &delegate;
        const uint8_t *data;
        size_t length;
        size_t offset = 0;
        uint32_t wire_version = 0;
        unsigned depth = 0;
        std::vector<JSValue> objects;
        std::unordered_map<uint32_t, JSValue> transfers;
    };
}
