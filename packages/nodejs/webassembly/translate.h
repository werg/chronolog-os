// SPDX-License-Identifier: MIT
// Reads and checks a WebAssembly module and writes it anew as a side module (`dylink.0`) of the program that runs it.
#pragma once
#include <cstdint>
#include <cstring>
#include <cstdlib>
#include <string>
#include <vector>

namespace cwasm {

// A value type: a number type is its code in the format, a reference has kRef, kNull and a heap type (a type's index, or one of the named ones)
using Type = uint32_t;
enum : Type {
  kBot = 0, kI32 = 0x7f, kI64 = 0x7e, kF32 = 0x7d, kF64 = 0x7c, kV128 = 0x7b,
  kRef = 1u << 30, kNull = 1u << 29, kHeap = kNull - 1, kNamed = 1u << 28,
  kHFunc = kNamed, kHExtern, kHExn, kHNoFunc, kHNoExtern, kHNoExn, kHBot,
  kFuncRef = kRef | kNull | kHFunc, kExternRef = kRef | kNull | kHExtern, kExnRef = kRef | kNull | kHExn,
};
inline bool isRef(Type t) { return (t & kRef) != 0; }
// What stands for it in the side module: a reference is a number (a function's place in the table, or an object's address)
inline uint8_t lowered(Type t) { return isRef(t) ? 0x7f : uint8_t(t); }
inline uint32_t slotBytes(Type t) { return t == kV128 ? 16 : 8; }

struct Error { std::string text; };
[[noreturn]] void bad(const char *format, ...) __attribute__((format(printf, 1, 2)));

struct Bytes { const char *at = nullptr; uint32_t n = 0; };
struct FuncType { uint32_t at = 0, np = 0, nr = 0, canon = 0, id = 0; }; // types from `at` in `Module::types`; id: 0 for one that a process gives
struct Limits { uint64_t min = 0, max = 0; bool has_max = false, shared = false, is64 = false; };
struct Table { Type type; Limits lim; uint32_t init = 0; };              // init: where its expression begins, 0 for none
struct Global { Type type; bool mut; uint32_t init = 0; bool cell = false; };
enum Kind : uint8_t { kFunc, kTable, kMemory, kGlobal, kTag };
struct Import { Bytes module, name; Kind kind; uint32_t index; };        // index: in the space of its kind
struct Export { Bytes name; Kind kind; uint32_t index; };
struct Elem { uint8_t mode; bool exprs; Type type; uint32_t table, offset, n, items; std::vector<uint32_t> funcs; }; // mode 0 active, 1 passive, 2 declared
struct Data { bool active; uint32_t memory, offset, at, n; };

// The globals of the side module that `cwasm_init` sets, in their order, each with its place in what it reads them from
struct Layout {
  uint32_t inst, stack, memories, tables, funcs, tags, ids, globals, count;
  std::vector<uint32_t> at; // of each global
  uint32_t bytes = 0;
};

struct Module {
  const uint8_t *bytes = nullptr; uint32_t size = 0;
  std::vector<Type> types;
  std::vector<FuncType> functypes; std::vector<std::string> keys; // keys: what two types have the same of if they are the same
  std::vector<uint32_t> funcs, tags;        // their types
  std::vector<Table> tables; std::vector<Limits> memories; std::vector<Global> globals;
  std::vector<Import> imports; std::vector<Export> exports; std::vector<Elem> elems; std::vector<Data> datas;
  uint32_t nfi = 0, nti = 0, nmi = 0, ngi = 0, nxi = 0; // imported ones
  int64_t start = -1, data_count = -1;
  std::vector<uint32_t> slot;               // of each function: its place among the side module's table slots, or 0
  std::vector<bool> declared;               // what something outside the code names: `ref.func` may take it
  std::vector<uint32_t> slot_funcs;         // the functions that have one, from kFirstSlot + nfi on
  std::vector<uint32_t> long_ids;           // canonical types whose number a process gives
  struct Thunk { uint32_t type, enter, tail; }; // the slots of the functions that call one of a type with a buffer
  std::vector<Thunk> thunks;
  std::vector<uint32_t> tail_body;          // of each function: the slot of the form its tail calls go to, or 0
  bool has_tail = false;
  Layout layout;
  uint32_t code_at = 0, code_n = 0;

  const Type *params(uint32_t t) const { return types.data() + functypes[t].at; }
  const Type *results(uint32_t t) const { return types.data() + functypes[t].at + functypes[t].np; }
};
enum { kSetMemory = 0, kSetTable = 1, kFirstSlot = 2 }; // slots: the two setters, a function for each import, the named functions, thunks

// Reads an unsigned or signed LEB number; ends with `bad` at anything malformed
struct Reader {
  const uint8_t *base, *p, *end;
  uint32_t pos() const { return uint32_t(p - base); }
  bool done() const { return p == end; }
  uint8_t u8() { if (p >= end) bad("unexpected end"); return *p++; }
  void skip(uint64_t n) { if (n > uint64_t(end - p)) bad("unexpected end"); p += n; }
  uint32_t u32() { if (p < end && *p < 0x80) return *p++; return uint32_t(uleb(32)); }
  uint64_t u64() { return uleb(64); }
  int32_t s32() { return int32_t(sleb(32)); }
  int64_t s33() { return sleb(33); }
  int64_t s64() { return sleb(64); }
  uint64_t uleb(int bits); int64_t sleb(int bits);
};

// The value of a constant expression's instructions is the caller's to work out: `translate` has checked them
void parse(Module &m, const uint8_t *bytes, uint32_t size);
// Checks the functions and gives the side module's bytes; the same for the same module
std::vector<uint8_t> translate(Module &m);

enum Trap : uint32_t {
  kTrapNone, kTrapMemory, kTrapStack, kTrapUnreachable, kTrapTableIndex, kTrapSignature, kTrapDivZero, kTrapOverflow, kTrapConversion,
  kTrapNullRef, kTrapUnaligned, kTrapNullElement, kTrapTable, kTrapData, kTrapElem, kTrapWait, kTrapRemainder, kTrapRethrow, kTraps
};
} // namespace cwasm
