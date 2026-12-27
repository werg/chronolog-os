// V8's value serialization format, version 15: see value_serializer.h.
#include "value_serializer.h"

#include <cmath>
#include <cstring>
#include <string>

namespace value_serializer
{
    namespace
    {
        constexpr uint32_t kVersion = 15;

        struct Level
        {
            unsigned &depth;
            explicit Level(unsigned &depth) : depth(depth) { depth++; }
            ~Level() { depth--; }
        };
        const char *const kErrorNames[] = {"EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError"};
        constexpr char kErrorTags[] = "ERFSTU";
        // by JSTypedArrayEnum: the tag of a view and the size of its elements
        constexpr char kViewTags[] = "CbBwWdDqQhfF";
        constexpr uint8_t kViewSizes[] = {1, 1, 1, 2, 2, 4, 4, 8, 8, 2, 4, 8};

        std::string Text(JSContext *ctx, JSValueConst value)
        {
            size_t length = 0;
            const char *text = JS_ToCStringLen(ctx, &length, value);
            if (text == nullptr)
            {
                JS_FreeValue(ctx, JS_GetException(ctx));
                return {};
            }
            std::string result(text, length);
            JS_FreeCString(ctx, text);
            return result;
        }

        // How V8 names a value that it cannot clone; no script of the value's runs
        std::string Describe(JSContext *ctx, JSValueConst value)
        {
            if (JS_IsSymbol(value))
            {
                JSAtom atom = JS_ValueToAtom(ctx, value);
                JSValue name = JS_AtomToString(ctx, atom);
                std::string text = "Symbol(" + Text(ctx, name) + ")";
                JS_FreeValue(ctx, name);
                JS_FreeAtom(ctx, atom);
                return text;
            }
            if (JS_IsFunction(ctx, value) && !JS_IsProxy(value))
                return Text(ctx, value);
            if (JS_IsProxy(value))
                return "#<Object>";
            std::string name;
            JSValue at = JS_DupValue(ctx, value);
            JSAtom constructor = JS_NewAtom(ctx, "constructor"), name_atom = JS_NewAtom(ctx, "name");
            while (JS_IsObject(at) && !JS_IsProxy(at))
            {
                JSPropertyDescriptor found;
                if (JS_GetOwnProperty(ctx, &found, at, constructor) > 0)
                {
                    JSPropertyDescriptor named;
                    if (JS_IsFunction(ctx, found.value) && JS_GetOwnProperty(ctx, &named, found.value, name_atom) > 0)
                    {
                        if (JS_IsString(named.value))
                            name = Text(ctx, named.value);
                        JS_FreeValue(ctx, named.value), JS_FreeValue(ctx, named.getter), JS_FreeValue(ctx, named.setter);
                    }
                    JS_FreeValue(ctx, found.value), JS_FreeValue(ctx, found.getter), JS_FreeValue(ctx, found.setter);
                    break;
                }
                JSValue next = JS_GetPrototype(ctx, at);
                JS_FreeValue(ctx, at);
                at = next;
            }
            JS_FreeValue(ctx, at);
            JS_FreeAtom(ctx, constructor);
            JS_FreeAtom(ctx, name_atom);
            if (!name.empty())
                return "#<" + name + ">";
            // no constructor of its own, as generators and iterators have none: as Object.prototype.toString says
            JSValue global = JS_GetGlobalObject(ctx), object = JS_GetPropertyStr(ctx, global, "Object");
            JSValue proto = JS_GetPropertyStr(ctx, object, "prototype"), to_string = JS_GetPropertyStr(ctx, proto, "toString");
            JSValue said = JS_Call(ctx, to_string, value, 0, nullptr);
            std::string text = JS_IsException(said) ? "#<Object>" : Text(ctx, said);
            if (JS_IsException(said))
                JS_FreeValue(ctx, JS_GetException(ctx));
            for (JSValue one : {global, object, proto, to_string, said})
                JS_FreeValue(ctx, one);
            return text;
        }

        // the index that a string is, as V8's element keys are: up to 2^32 - 2, written as it would be printed
    }

    size_t Ids::find(const void *key) const
    {
        size_t mask = slots.size() - 1, i = (reinterpret_cast<uintptr_t>(key) >> 3) * 0x9e3779b1u & mask;
        while (slots[i].key != nullptr && slots[i].key != key)
            i = (i + 1) & mask;
        return i;
    }

    uint32_t &Ids::at(const void *key, bool *fresh)
    {
        if (used * 2 >= slots.size())
        {
            std::vector<Slot> old(slots.empty() ? 16 : slots.size() * 2);
            old.swap(slots);
            for (const Slot &slot : old)
                if (slot.key != nullptr)
                    slots[find(slot.key)] = slot;
        }
        Slot &slot = slots[find(key)];
        *fresh = slot.key == nullptr;
        slot.key = key;
        used += *fresh;
        return slot.id;
    }

    bool Ids::has(const void *key) const { return !slots.empty() && slots[find(key)].key == key; }

    JSValue Delegate::read_host(Deserializer &from) { return from.damaged(); }

    void Delegate::clone_error(JSContext *ctx, JSValueConst message)
    {
        JSValue error = JS_NewError(ctx);
        JS_DefinePropertyValueStr(ctx, error, "message", JS_DupValue(ctx, message), JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE);
        JS_Throw(ctx, error);
    }

    int64_t Delegate::shared_id(Serializer &to, JSValueConst buffer)
    {
        std::string message = Describe(to.ctx, buffer) + " could not be cloned.";
        to.fail(message.c_str());
        return -1;
    }

    JSValue Delegate::shared_from_id(Deserializer &from, uint32_t) { return from.damaged(); }

    void Serializer::forget()
    {
        for (JSValue value : held)
            JS_FreeValue(ctx, value);
        held.clear();
        ids.clear();
        next_id = 0;
    }

    void Serializer::write_varint(uint64_t value)
    {
        for (; value >= 0x80; value >>= 7)
            bytes.push_back(static_cast<uint8_t>(value) | 0x80);
        bytes.push_back(static_cast<uint8_t>(value));
    }

    void Serializer::write_raw(const void *data, size_t length)
    {
        if (length == 0)
            return;
        // (insert() does much for each call, and most runs are a few bytes)
        size_t at = bytes.size();
        bytes.resize(at + length);
        memcpy(bytes.data() + at, data, length);
    }

    void Serializer::write_double(double value) { write_raw(&value, sizeof value); }

    void Serializer::write_header()
    {
        write_byte(0xff);
        write_varint(kVersion);
    }

    void Serializer::transfer_array_buffer(uint32_t id, JSValueConst buffer)
    {
        held.push_back(JS_DupValue(ctx, buffer));
        transfers[JS_VALUE_GET_PTR(buffer)] = id;
    }

    bool Serializer::fail(const char *message)
    {
        JSValue text = JS_NewString(ctx, message);
        delegate.clone_error(ctx, text);
        JS_FreeValue(ctx, text);
        return false;
    }

    bool Serializer::refuse(JSValueConst value)
    {
        return fail((Describe(ctx, value) + " could not be cloned.").c_str());
    }

    // Numbers that are whole and fit in 32 bits are V8's small integers
    bool Serializer::write_number(double value)
    {
        if (value >= INT32_MIN && value <= INT32_MAX && value == std::trunc(value) && !(value == 0 && std::signbit(value)))
        {
            int32_t whole = static_cast<int32_t>(value);
            write_byte('I');
            write_varint((static_cast<uint32_t>(whole) << 1) ^ static_cast<uint32_t>(whole >> 31));
        }
        else
        {
            write_byte('N');
            write_double(value);
        }
        return true;
    }

    void Serializer::write_chars(const uint8_t *narrow, const uint16_t *wide, uint32_t length)
    {
        // as the engine holds it: V8 too writes two bytes a character for a part of a string that has wider ones
        if (wide == nullptr)
        {
            write_byte('"');
            write_varint(length);
            write_raw(narrow, length);
        }
        else
        {
            uint64_t size = static_cast<uint64_t>(length) * 2;
            size_t prefix = 1;
            for (uint64_t rest = size; rest >= 0x80; rest >>= 7)
                prefix++;
            if ((bytes.size() + 1 + prefix) & 1) // the characters start at an even place
                write_byte(0);
            write_byte('c');
            write_varint(size);
            write_raw(wide, size);
        }
    }

    bool Serializer::write_string(JSValueConst value)
    {
        const uint8_t *narrow;
        const uint16_t *wide;
        uint32_t length;
        JSValue kept;
        if (JS_CloneString(ctx, value, &narrow, &wide, &length, &kept) < 0)
            return false;
        write_chars(narrow, wide, length);
        JS_FreeValue(ctx, kept);
        return true;
    }

    // the bitfield (sign, and length in bytes of 64-bit digits) and the digits
    bool Serializer::write_bigint(JSValueConst value)
    {
        int sign;
        uint32_t *words, count;
        if (JS_CloneBigInt(ctx, value, &sign, &words, &count) < 0)
            return false;
        uint32_t size = (count + 1) / 2 * 8;
        write_varint((size << 1) | (size != 0 && sign));
        write_raw(words, count * 4);
        for (uint32_t i = count * 4; i < size; i++)
            write_byte(0);
        js_free(ctx, words);
        return true;
    }

    bool Serializer::write_value(JSValueConst value)
    {
        if (JS_IsUndefined(value))
            write_byte('_');
        else if (JS_IsNull(value))
            write_byte('0');
        else if (JS_IsBool(value))
            write_byte(JS_VALUE_GET_BOOL(value) ? 'T' : 'F');
        else if (JS_VALUE_GET_TAG(value) == JS_TAG_INT)
        {
            int32_t whole = JS_VALUE_GET_INT(value);
            write_byte('I');
            write_varint((static_cast<uint32_t>(whole) << 1) ^ static_cast<uint32_t>(whole >> 31));
        }
        else if (JS_IsNumber(value))
        {
            double number;
            JS_ToFloat64(ctx, &number, value);
            write_number(number);
        }
        else if (JS_IsBigInt(value))
        {
            write_byte('Z');
            return write_bigint(value);
        }
        else if (JS_IsString(value))
            return write_string(value);
        else if (JS_IsObject(value))
        {
            // the buffer of a view goes before it, outside of it
            if (!delegate.host_views && JS_CloneClass(value) == JSC_VIEW && !ids.has(JS_VALUE_GET_PTR(value)))
            {
                JSCloneView view;
                JSValue buffer = JS_CloneViewInfo(ctx, value, &view);
                bool written = write_receiver(buffer);
                JS_FreeValue(ctx, buffer);
                if (!written)
                    return false;
            }
            return write_receiver(value);
        }
        else
            return refuse(value);
        return true;
    }

    bool Serializer::write_receiver(JSValueConst obj)
    {
        bool fresh;
        uint32_t &id = ids.at(JS_VALUE_GET_PTR(obj), &fresh);
        if (!fresh)
        {
            write_byte('^');
            write_varint(id);
            return true;
        }
        id = next_id++;
        held.push_back(JS_DupValue(ctx, obj));
        if (global == nullptr)
        {
            JSValue object = JS_GetGlobalObject(ctx);
            global = JS_VALUE_GET_PTR(object);
            JS_FreeValue(ctx, object);
        }
        if (JS_IsFunction(ctx, obj) || JS_IsProxy(obj) || JS_VALUE_GET_PTR(obj) == global)
            return refuse(obj);
        Level level(depth);
        if (depth > kMaxDepth || JS_CloneStackFull(ctx))
        {
            JS_ThrowRangeError(ctx, "Maximum call stack size exceeded");
            return false;
        }
        JSCloneClass kind = JS_CloneClass(obj);
        if (kind == JSC_ERROR || kind == JSC_OTHER || (kind == JSC_OBJECT && !JS_CloneIsPlain(ctx, obj)))
        {
            int host = delegate.write_host(*this, obj);
            if (host != 0)
                return host > 0;
        }
        switch (kind)
        {
        case JSC_OBJECT:
            return write_object(obj);
        case JSC_ARRAY:
            return write_array(obj);
        case JSC_DATE:
        case JSC_NUMBER:
        {
            JSValue inner = JS_CloneData(obj);
            double number;
            JS_ToFloat64(ctx, &number, inner);
            write_byte(kind == JSC_DATE ? 'D' : 'n');
            write_double(number);
            return true;
        }
        case JSC_BOOLEAN:
        case JSC_BIGINT:
        case JSC_STRING:
        {
            JSValue inner = JS_CloneData(obj);
            bool written = true;
            if (kind == JSC_BOOLEAN)
                write_byte(JS_VALUE_GET_BOOL(inner) ? 'y' : 'x');
            else if (kind == JSC_BIGINT)
                write_byte('z'), written = write_bigint(inner);
            else
                write_byte('s'), written = write_string(inner);
            JS_FreeValue(ctx, inner);
            return written;
        }
        case JSC_REGEXP:
        {
            JSValue source;
            int flags = JS_CloneRegExp(ctx, obj, &source);
            if (flags < 0)
                return false;
            write_byte('R');
            bool written = write_string(source);
            JS_FreeValue(ctx, source);
            write_varint(flags);
            return written;
        }
        case JSC_MAP:
        case JSC_SET:
        {
            // the entries as they are now: a getter may change the collection
            JSValue *entries;
            uint32_t count;
            if (JS_CloneEntries(ctx, obj, &entries, &count) < 0)
                return false;
            write_byte(kind == JSC_MAP ? ';' : '\'');
            bool written = true;
            for (uint32_t i = 0; i < count; i++)
            {
                written = written && write_value(entries[i]);
                JS_FreeValue(ctx, entries[i]);
            }
            js_free(ctx, entries);
            write_byte(kind == JSC_MAP ? ':' : ',');
            write_varint(count);
            return written;
        }
        case JSC_BUFFER:
        case JSC_SHARED_BUFFER:
            return write_buffer(obj, kind == JSC_SHARED_BUFFER);
        case JSC_VIEW:
            return write_view(obj);
        case JSC_ERROR:
            return write_error(obj);
        default:
            return refuse(obj);
        }
    }

    // an array index is written as a number
    bool Serializer::write_key(JSAtom atom)
    {
        uint32_t index, length;
        const uint8_t *narrow;
        const uint16_t *wide;
        if (JS_CloneKey(ctx, atom, &index, &narrow, &wide, &length))
            return write_number(index);
        write_chars(narrow, wide, length);
        return true;
    }

    // A property that a getter deleted before its turn is left out
    bool Serializer::write_property(JSValueConst obj, JSAtom atom, uint32_t *count)
    {
        JSValue value;
        if (!JS_CloneOwnData(ctx, obj, atom, &value))
        {
            int flags;
            int has = JS_GetOwnPropertyFlags(ctx, &flags, obj, atom);
            if (has <= 0)
                return has == 0;
            value = JS_GetProperty(ctx, obj, atom);
            if (JS_IsException(value))
                return false;
        }
        bool written = write_key(atom) && write_value(value);
        JS_FreeValue(ctx, value);
        ++*count;
        return written;
    }

    bool Serializer::write_properties(JSValueConst obj, const JSAtom *atoms, uint32_t length, uint32_t *count)
    {
        for (uint32_t i = 0; i < length; i++)
            if (!write_property(obj, atoms[i], count))
                return false;
        return true;
    }

    bool Serializer::write_own_properties(JSValueConst obj, uint32_t *count)
    {
        JSPropertyEnum *table;
        uint32_t length;
        if (JS_GetOwnPropertyNames(ctx, &table, &length, obj, JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0)
            return false;
        bool written = true;
        for (uint32_t i = 0; written && i < length; i++)
            written = write_property(obj, table[i].atom, count);
        JS_FreePropertyEnum(ctx, table, length);
        return written;
    }

    bool Serializer::write_object(JSValueConst obj)
    {
        uint32_t count = 0;
        write_byte('o');
        // the few keys of most objects, without the list that the engine would make of them
        JSAtom few[16];
        int names = JS_CloneClass(obj) == JSC_OBJECT ? JS_ClonePlainKeys(ctx, obj, few, 16) : -1;
        if (names < 0)
        {
            if (!write_own_properties(obj, &count))
                return false;
        }
        else
        {
            bool written = write_properties(obj, few, names, &count);
            for (int i = 0; i < names; i++)
                JS_FreeAtom(ctx, few[i]);
            if (!written)
                return false;
        }
        write_byte('{');
        write_varint(count);
        return true;
    }

    // Numbers alone, not all of them small integers: V8 holds such an array as doubles and writes each as one
    bool Serializer::holds_doubles(JSValueConst array, uint32_t length)
    {
        bool fraction = false;
        for (uint32_t i = 0; i < length; i++)
        {
            JSValue value;
            if (!JS_ClonePackedAt(array, i, &value))
                return false;
            if (!JS_IsNumber(value))
            {
                JS_FreeValue(ctx, value);
                return false;
            }
            double number;
            JS_ToFloat64(ctx, &number, value);
            fraction |= !(number >= INT32_MIN && number <= INT32_MAX && number == std::trunc(number) && !(number == 0 && std::signbit(number)));
        }
        return fraction;
    }

    bool Serializer::write_array(JSValueConst array)
    {
        uint32_t length, count = 0;
        if (!JS_ClonePacked(array, &length))
        {
            JSValue value = JS_GetPropertyStr(ctx, array, "length");
            JS_ToUint32(ctx, &length, value);
            JS_FreeValue(ctx, value);
            write_byte('a');
            write_varint(length);
            if (!write_own_properties(array, &count))
                return false;
            write_byte('@');
        }
        else
        {
            write_byte('A');
            write_varint(length);
            bool doubles = holds_doubles(array, length);
            for (uint32_t i = 0; i < length; i++)
            {
                JSValue value;
                if (!JS_ClonePackedAt(array, i, &value))
                {
                    // the array changed under a getter
                    JSAtom atom = JS_NewAtomUInt32(ctx, i);
                    int flags, has = JS_GetOwnPropertyFlags(ctx, &flags, array, atom);
                    value = has > 0 ? JS_GetProperty(ctx, array, atom) : has < 0 ? JS_EXCEPTION : JS_UNINITIALIZED;
                    JS_FreeAtom(ctx, atom);
                    if (JS_IsUninitialized(value))
                    {
                        write_byte('-');
                        continue;
                    }
                    if (JS_IsException(value))
                        return false;
                }
                bool written = true;
                if (doubles && JS_IsNumber(value))
                {
                    double number;
                    JS_ToFloat64(ctx, &number, value);
                    write_byte('N');
                    write_double(number);
                }
                else
                    written = write_value(value);
                JS_FreeValue(ctx, value);
                if (!written)
                    return false;
            }
            JSAtom *atoms;
            uint32_t names;
            if (JS_CloneNamedKeys(ctx, array, &atoms, &names) < 0)
                return false;
            bool written = write_properties(array, atoms, names, &count);
            for (uint32_t i = 0; i < names; i++)
                JS_FreeAtom(ctx, atoms[i]);
            js_free(ctx, atoms);
            if (!written)
                return false;
            write_byte('$');
        }
        write_varint(count);
        write_varint(length);
        return true;
    }

    bool Serializer::write_buffer(JSValueConst buffer, bool shared)
    {
        if (shared)
        {
            int64_t id = delegate.shared_id(*this, buffer);
            if (id < 0)
                return false;
            write_byte('u');
            write_varint(id);
            return true;
        }
        if (auto found = transfers.find(JS_VALUE_GET_PTR(buffer)); found != transfers.end())
        {
            write_byte('t');
            write_varint(found->second);
            return true;
        }
        JSCloneBuffer info;
        JS_CloneBufferInfo(buffer, &info);
        if (info.detached)
            return fail("An ArrayBuffer is detached and could not be cloned.");
        write_byte(info.max < 0 ? 'B' : '~');
        write_varint(info.len);
        if (info.max >= 0)
            write_varint(info.max);
        write_raw(info.data, info.len);
        return true;
    }

    bool Serializer::write_view(JSValueConst value)
    {
        if (delegate.host_views)
        {
            write_byte('\\');
            return delegate.write_view(*this, value);
        }
        JSCloneView view;
        JSValue buffer = JS_CloneViewInfo(ctx, value, &view);
        JSCloneBuffer info{};
        bool shared = JS_CloneClass(buffer) == JSC_SHARED_BUFFER;
        JS_CloneBufferInfo(buffer, &info);
        JS_FreeValue(ctx, buffer);
        if (view.outside)
            return info.detached ? fail("An ArrayBuffer is detached and could not be cloned.") : refuse(value);
        write_byte('V');
        write_byte(view.type < 0 ? '?' : kViewTags[view.type]);
        write_varint(view.offset);
        write_varint(view.tracking ? 0 : view.length);
        // bit 0: its length follows the buffer's; bit 1: the buffer can be resized
        write_varint((view.tracking ? 1 : 0) | (info.max >= 0 && !shared ? 2 : 0));
        return true;
    }

    bool Serializer::write_error(JSValueConst error)
    {
        JSAtom message_atom = JS_NewAtom(ctx, "message"), cause_atom = JS_NewAtom(ctx, "cause");
        JSPropertyDescriptor message, cause;
        int has_message = JS_GetOwnProperty(ctx, &message, error, message_atom);
        int has_cause = has_message < 0 ? -1 : JS_GetOwnProperty(ctx, &cause, error, cause_atom);
        JS_FreeAtom(ctx, message_atom);
        JS_FreeAtom(ctx, cause_atom);
        auto done = [&](bool result) {
            if (has_message > 0)
                JS_FreeValue(ctx, message.value), JS_FreeValue(ctx, message.getter), JS_FreeValue(ctx, message.setter);
            if (has_cause > 0)
                JS_FreeValue(ctx, cause.value), JS_FreeValue(ctx, cause.getter), JS_FreeValue(ctx, cause.setter);
            return result;
        };
        if (has_cause < 0)
            return done(false);
        write_byte('r');

        JSValue name = JS_GetPropertyStr(ctx, error, "name");
        JSValue text = JS_IsException(name) ? JS_EXCEPTION : JS_ToString(ctx, name);
        JS_FreeValue(ctx, name);
        if (JS_IsException(text))
            return done(false);
        std::string kind = Text(ctx, text);
        JS_FreeValue(ctx, text);
        for (int i = 0; i < 6; i++)
            if (kind == kErrorNames[i])
                write_byte(kErrorTags[i]);

        if (has_message > 0 && !(message.flags & JS_PROP_GETSET))
        {
            JSValue string = JS_ToString(ctx, message.value);
            if (JS_IsException(string))
                return done(false);
            write_byte('m');
            bool written = write_string(string);
            JS_FreeValue(ctx, string);
            if (!written)
                return done(false);
        }
        JSValue stack = JS_GetPropertyStr(ctx, error, "stack");
        if (JS_IsException(stack))
            return done(false);
        bool written = true;
        if (JS_IsString(stack))
            write_byte('s'), written = write_string(stack);
        JS_FreeValue(ctx, stack);
        if (written && has_cause > 0 && !(cause.flags & JS_PROP_GETSET))
        {
            write_byte('c');
            written = write_value(cause.value);
        }
        write_byte('.');
        return done(written);
    }

    Deserializer::~Deserializer()
    {
        for (JSValue value : objects)
            JS_FreeValue(ctx, value);
        for (auto &[id, value] : transfers)
            JS_FreeValue(ctx, value);
    }

    JSValue Deserializer::damaged()
    {
        return JS_ThrowPlainError(ctx, "Unable to deserialize cloned data.");
    }

    bool Deserializer::read_byte(uint8_t *byte)
    {
        if (offset >= length)
            return false;
        *byte = data[offset++];
        return true;
    }

    bool Deserializer::peek_tag(uint8_t *tag)
    {
        for (size_t at = offset; at < length; at++)
            if (data[at] != 0)
            {
                *tag = data[at];
                return true;
            }
        return false;
    }

    bool Deserializer::read_tag(uint8_t *tag)
    {
        while (read_byte(tag))
            if (*tag != 0)
                return true;
        return false;
    }

    bool Deserializer::read_varint(uint64_t *value, unsigned bits)
    {
        uint8_t byte;
        uint64_t result = 0;
        unsigned shift = 0;
        do // as V8, no more bytes than `bits` fill
        {
            if (!read_byte(&byte))
                return false;
            result |= static_cast<uint64_t>(byte & 0x7f) << shift;
            shift += 7;
        } while ((byte & 0x80) && shift < bits);
        if ((byte & 0x80) && offset == length)
            return false;
        *value = result;
        return true;
    }

    bool Deserializer::read_varint32(uint32_t *value)
    {
        uint64_t wide;
        if (!read_varint(&wide, 32))
            return false;
        *value = static_cast<uint32_t>(wide);
        return true;
    }

    bool Deserializer::read_raw(size_t size, const uint8_t **out)
    {
        if (size > length - offset)
            return false;
        *out = data + offset;
        offset += size;
        return true;
    }

    bool Deserializer::read_double(double *value)
    {
        const uint8_t *from;
        if (!read_raw(sizeof *value, &from))
            return false;
        memcpy(value, from, sizeof *value);
        return true;
    }

    bool Deserializer::read_header()
    {
        bool headed = offset < length && data[offset] == 0xff;
        if (headed)
            offset++;
        if (!headed || !read_varint32(&wire_version) || wire_version > kVersion || wire_version < 13)
        {
            JS_ThrowPlainError(ctx, "Unable to deserialize cloned data due to invalid or unsupported version.");
            return false;
        }
        return true;
    }

    void Deserializer::transfer_array_buffer(uint32_t id, JSValueConst buffer)
    {
        auto [found, fresh] = transfers.try_emplace(id, JS_UNDEFINED);
        JS_FreeValue(ctx, found->second);
        found->second = JS_DupValue(ctx, buffer);
    }

    uint32_t Deserializer::reserve()
    {
        objects.push_back(JS_UNINITIALIZED);
        return static_cast<uint32_t>(objects.size() - 1);
    }

    // notes `value` as object number `id`, and gives it on
    JSValue Deserializer::keep(uint32_t id, JSValue value)
    {
        if (!JS_IsException(value))
            objects[id] = JS_DupValue(ctx, value);
        return value;
    }

    JSValue Deserializer::read_value()
    {
        Level level(depth);
        if (depth > kMaxDepth + 1 || JS_CloneStackFull(ctx))
            return JS_ThrowRangeError(ctx, "Maximum call stack size exceeded");
        JSValue value = read_tagged();
        // a view comes behind its buffer
        uint8_t tag;
        if (JS_IsObject(value) && (JS_CloneClass(value) == JSC_BUFFER || JS_CloneClass(value) == JSC_SHARED_BUFFER) &&
            peek_tag(&tag) && tag == 'V')
        {
            read_tag(&tag);
            JSValue view = read_view(value);
            JS_FreeValue(ctx, value);
            return view;
        }
        return value;
    }

    JSValue Deserializer::read_string()
    {
        uint8_t tag;
        uint32_t size;
        const uint8_t *from;
        if (!read_tag(&tag) || !read_varint32(&size) || !read_raw(size, &from))
            return damaged();
        if (tag == '"')
            return JS_CloneNewString8(ctx, from, size);
        if (tag == 'S')
            return JS_NewStringLen(ctx, reinterpret_cast<const char *>(from), size);
        if (tag != 'c' || size % 2 != 0)
            return damaged();
        std::vector<uint16_t> wide(size / 2 + 1);
        memcpy(wide.data(), from, size);
        return JS_NewStringUTF16(ctx, wide.data(), size / 2);
    }

    JSValue Deserializer::read_bigint()
    {
        uint32_t field;
        const uint8_t *from;
        if (!read_varint32(&field) || !read_raw((field >> 1) & 0x3fffffff, &from))
            return damaged();
        return JS_CloneNewBigInt(ctx, field & 1, from, (field >> 1) & 0x3fffffff);
    }

    // keys and values up to `end`, as own properties of `obj`
    JSValue Deserializer::read_properties(JSValueConst obj, uint8_t end, uint32_t *count)
    {
        for (*count = 0;; ++*count)
        {
            uint8_t tag;
            if (!peek_tag(&tag))
                return damaged();
            if (tag == end)
            {
                read_tag(&tag);
                return JS_UNDEFINED;
            }
            JSAtom atom;
            if (tag == '"' && data[offset] == '"')
            {
                // a key of ASCII becomes a name at once, without a string before it
                uint32_t size;
                const uint8_t *from;
                offset++;
                if (!read_varint32(&size) || !read_raw(size, &from))
                    return damaged();
                uint8_t high = 0;
                for (uint32_t i = 0; i < size; i++)
                    high |= from[i];
                JSValue name = high < 0x80 ? JS_UNDEFINED : JS_CloneNewString8(ctx, from, size);
                atom = high < 0x80 ? JS_NewAtomLen(ctx, reinterpret_cast<const char *>(from), size) : JS_ValueToAtom(ctx, name);
                JS_FreeValue(ctx, name);
            }
            else
            {
                JSValue key = read_value();
                if (JS_IsException(key))
                    return key;
                if (!JS_IsString(key) && !JS_IsNumber(key))
                {
                    JS_FreeValue(ctx, key);
                    return damaged();
                }
                atom = JS_ValueToAtom(ctx, key);
                JS_FreeValue(ctx, key);
            }
            if (atom == JS_ATOM_NULL)
                return JS_EXCEPTION;
            JSValue value = read_value();
            // V8 refuses a property that is there already
            int there = JS_IsException(value) ? -1 : end == '{' && *count == 0 ? 0 : JS_GetOwnProperty(ctx, nullptr, obj, atom);
            if (there != 0 || JS_DefinePropertyValue(ctx, obj, atom, value, JS_PROP_C_W_E | JS_PROP_THROW) < 0)
            {
                JS_FreeAtom(ctx, atom);
                if (there > 0)
                {
                    JS_FreeValue(ctx, value);
                    return damaged();
                }
                if (there < 0)
                    JS_FreeValue(ctx, value);
                return JS_EXCEPTION;
            }
            JS_FreeAtom(ctx, atom);
        }
    }

    JSValue Deserializer::read_object(bool numbered)
    {
        uint32_t id = numbered ? reserve() : 0, count, expected;
        JSValue obj = JS_NewObject(ctx);
        if (numbered)
            keep(id, obj);
        if (JS_IsException(obj))
            return obj;
        JSValue result = read_properties(obj, '{', &count);
        if (!JS_IsException(result) && (!read_varint32(&expected) || expected != count))
            result = damaged();
        if (JS_IsException(result))
        {
            JS_FreeValue(ctx, obj);
            return result;
        }
        return obj;
    }

    JSValue Deserializer::read_plain()
    {
        uint8_t tag;
        Level level(depth);
        if (depth > kMaxDepth + 1 || JS_CloneStackFull(ctx))
            return JS_ThrowRangeError(ctx, "Maximum call stack size exceeded");
        return read_tag(&tag) && tag == 'o' ? read_object(false) : damaged();
    }

    JSValue Deserializer::read_array(bool dense)
    {
        uint32_t size, count, expected, expected_size;
        // each element of a dense array takes a byte at least
        if (!read_varint32(&size) || (dense && size > length - offset))
            return damaged();
        uint32_t id = reserve();
        JSValue array = keep(id, JS_NewArray(ctx));
        if (JS_IsException(array))
            return array;
        auto failed = [&](JSValue error) {
            JS_FreeValue(ctx, array);
            return error;
        };
        if (!dense && JS_SetLength(ctx, array, size) < 0)
            return failed(JS_EXCEPTION);
        for (uint32_t i = 0; dense && i < size; i++)
        {
            uint8_t tag;
            if (peek_tag(&tag) && tag == '-')
            {
                read_tag(&tag);
                continue;
            }
            JSValue value = read_value();
            if (JS_IsException(value) || JS_DefinePropertyValueUint32(ctx, array, i, value, JS_PROP_C_W_E | JS_PROP_THROW) < 0)
                return failed(JS_EXCEPTION);
        }
        if (dense)
        {
            // only where a hole was left at the end
            int64_t has = 0;
            if (JS_GetLength(ctx, array, &has) < 0 || (has != size && JS_SetLength(ctx, array, size) < 0))
                return failed(JS_EXCEPTION);
        }
        JSValue result = read_properties(array, dense ? '$' : '@', &count);
        if (JS_IsException(result))
            return failed(result);
        if (!read_varint32(&expected) || !read_varint32(&expected_size) || expected != count || expected_size != size)
            return failed(damaged());
        return array;
    }

    JSValue Deserializer::read_collection(bool set)
    {
        uint32_t id = reserve(), count = 0, expected;
        JSValue collection = keep(id, JS_CloneNewCollection(ctx, set));
        if (JS_IsException(collection))
            return collection;
        auto failed = [&](JSValue error) {
            JS_FreeValue(ctx, collection);
            return error;
        };
        for (uint8_t tag;;)
        {
            if (!peek_tag(&tag))
                return failed(damaged());
            if (tag == (set ? ',' : ':'))
            {
                read_tag(&tag);
                break;
            }
            JSValue key = read_value();
            if (JS_IsException(key))
                return failed(key);
            JSValue value = set ? JS_UNDEFINED : read_value();
            int added = JS_IsException(value) ? -1 : JS_CloneAdd(ctx, collection, key, value, set);
            JS_FreeValue(ctx, key);
            JS_FreeValue(ctx, value);
            if (added < 0)
                return failed(JS_EXCEPTION);
            count += set ? 1 : 2;
        }
        if (!read_varint32(&expected) || expected != count)
            return failed(damaged());
        return collection;
    }

    JSValue Deserializer::read_buffer(uint8_t tag)
    {
        uint32_t id = reserve(), size, max;
        if (tag == 'u')
            return read_varint32(&size) ? keep(id, delegate.shared_from_id(*this, size)) : damaged();
        if (tag == 't')
        {
            if (!read_varint32(&size))
                return damaged();
            auto found = transfers.find(size);
            return found == transfers.end() ? damaged() : keep(id, JS_DupValue(ctx, found->second));
        }
        const uint8_t *from;
        if (!read_varint32(&size) || (tag == '~' && (!read_varint32(&max) || size > max || max > INT32_MAX)) || !read_raw(size, &from))
            return damaged();
        return keep(id, JS_CloneNewBuffer(ctx, from, size, tag == '~' ? static_cast<int64_t>(max) : -1));
    }

    JSValue Deserializer::read_view(JSValueConst buffer)
    {
        uint8_t tag;
        uint32_t at, size, flags = 0;
        if (!read_byte(&tag) || !read_varint32(&at) || !read_varint32(&size) || (wire_version >= 14 && !read_varint32(&flags)))
            return damaged();
        JSCloneBuffer info;
        JS_CloneBufferInfo(buffer, &info);
        bool shared = JS_CloneClass(buffer) == JSC_SHARED_BUFFER, resizable = info.max >= 0;
        bool tracking = flags & 1, backed = flags & 2;
        if (at > info.len || size > info.len - at || info.detached || ((backed || tracking) && !resizable) || (backed && shared) ||
            (resizable && !shared && !backed))
            return damaged();
        int type = -1;
        uint32_t element = 1;
        if (tag != '?')
        {
            const char *found = tag ? strchr(kViewTags, tag) : nullptr;
            if (found == nullptr)
                return damaged();
            type = static_cast<int>(found - kViewTags);
            element = kViewSizes[type];
        }
        if (at % element != 0 || size % element != 0)
            return damaged();
        uint32_t id = reserve();
        return keep(id, JS_CloneNewView(ctx, buffer, type, at, tracking ? -1 : static_cast<int64_t>(size / element)));
    }

    JSValue Deserializer::read_error()
    {
        uint32_t id = reserve();
        uint8_t tag;
        int kind = 0;
        if (!read_byte(&tag))
            return damaged();
        if (const char *found = tag ? strchr(kErrorTags, tag) : nullptr)
        {
            kind = static_cast<int>(found - kErrorTags) + 1;
            if (!read_byte(&tag))
                return damaged();
        }
        JSValue error = JS_CloneNewError(ctx, kind);
        if (JS_IsException(error))
            return error;
        auto failed = [&](JSValue result) {
            JS_FreeValue(ctx, error);
            return result;
        };
        const int flags = JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE;
        for (const char *part : {"message", "stack"})
        {
            if (tag != (part[0] == 'm' ? 'm' : 's'))
                continue;
            JSValue text = read_string();
            if (JS_IsException(text))
                return failed(text);
            JS_DefinePropertyValueStr(ctx, error, part, text, flags);
            if (!read_byte(&tag))
                return failed(damaged());
        }
        keep(id, error);
        if (tag == 'c')
        {
            JSValue cause = read_value();
            if (JS_IsException(cause))
                return failed(cause);
            JS_DefinePropertyValueStr(ctx, error, "cause", cause, flags);
            if (!read_byte(&tag))
                return failed(damaged());
        }
        return tag == '.' ? error : failed(damaged());
    }

    JSValue Deserializer::read_tagged()
    {
        uint8_t tag;
        uint32_t number;
        double real;
        do
        {
            if (!read_tag(&tag))
                return damaged();
        } while (tag == '?' && read_varint32(&number)); // a count of objects that says nothing now
        switch (tag)
        {
        case '_':
            return JS_UNDEFINED;
        case '0':
            return JS_NULL;
        case 'T':
            return JS_TRUE;
        case 'F':
            return JS_FALSE;
        case 'I':
            if (!read_varint32(&number))
                return damaged();
            return JS_NewInt32(ctx, static_cast<int32_t>((number >> 1) ^ (0u - (number & 1))));
        case 'U':
            return read_varint32(&number) ? JS_NewUint32(ctx, number) : damaged();
        case 'N':
            return read_double(&real) ? JS_NewNumber(ctx, real) : damaged();
        case 'Z':
            return read_bigint();
        case 'S':
        case '"':
        case 'c':
            offset--;
            return read_string();
        case '^':
        {
            if (!read_varint32(&number) || number >= objects.size() || JS_IsUninitialized(objects[number]))
                return damaged();
            return JS_DupValue(ctx, objects[number]);
        }
        case 'o':
            return read_object(true);
        case 'a':
        case 'A':
            return read_array(tag == 'A');
        case 'D':
        {
            uint32_t id = reserve();
            return read_double(&real) ? keep(id, JS_NewDate(ctx, real)) : damaged();
        }
        case 'y':
        case 'x':
        case 'n':
        case 'z':
        case 's':
        {
            uint32_t id = reserve();
            JSValue inner = tag == 'y' ? JS_TRUE : tag == 'x' ? JS_FALSE : JS_UNDEFINED;
            if (tag == 'n')
                inner = read_double(&real) ? JS_NewNumber(ctx, real) : damaged();
            else if (tag == 'z')
                inner = read_bigint();
            else if (tag == 's')
                inner = read_string();
            if (JS_IsException(inner))
                return inner;
            JSValue boxed = JS_ToObject(ctx, inner);
            JS_FreeValue(ctx, inner);
            return keep(id, boxed);
        }
        case 'R':
        {
            uint32_t id = reserve();
            JSValue source = read_string();
            if (JS_IsException(source))
                return source;
            JSValue regexp = read_varint32(&number) ? JS_CloneNewRegExp(ctx, source, number) : damaged();
            JS_FreeValue(ctx, source);
            return keep(id, regexp);
        }
        case ';':
        case '\'':
            return read_collection(tag == '\'');
        case 'B':
        case '~':
        case 't':
        case 'u':
            return read_buffer(tag);
        case 'r':
            return read_error();
        case '\\':
        {
            uint32_t id = reserve();
            return keep(id, delegate.read_host(*this));
        }
        default:
            return damaged();
        }
    }
}
