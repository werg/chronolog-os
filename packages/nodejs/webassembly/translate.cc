// SPDX-License-Identifier: MIT
// One pass over a module's code: it checks each instruction as the standard says and writes the side module's at once.
//
// A memory is a part of the program's own, so an access checks the index against the memory's size and adds where it begins; a table is
// an array of (function, type) pairs. What the checks find goes to a block at the end of the function, which ends it with a trap.
// See README.md for the form of the output.
#include "translate.h"
#include <algorithm>

namespace cwasm {

bool subtype(const Module &m, Type a, Type b);
Type read_type(Module &m, Reader &r);
Type read_heap(Module &m, Reader &r);

namespace {

struct Out {
  uint8_t *at = nullptr; uint32_t n = 0, room = 0;
  ~Out() { free(at); }
  Out() = default; Out(const Out &) = delete; Out &operator=(const Out &) = delete;
  void need(uint32_t more) {
    if (room - n >= more) return;
    if (more > 0x7fffffffu - n) bad("module too large");
    room = room + room / 2 > n + more ? room + room / 2 : n + more + 256;
    at = static_cast<uint8_t *>(realloc(at, room));
    if (!at) bad("out of memory");
  }
  void u8(uint8_t b) { need(1); at[n++] = b; }
  void u32(uint32_t v) { need(5); while (v >= 0x80) { at[n++] = uint8_t(v) | 0x80; v >>= 7; } at[n++] = uint8_t(v); }
  void s64(int64_t v) { need(10); for (;;) { const uint8_t b = v & 0x7f; v >>= 7; if ((v == 0 && !(b & 0x40)) || (v == -1 && (b & 0x40))) { at[n++] = b; return; } at[n++] = b | 0x80; } }
  void bytes(const void *from, uint32_t k) { need(k); if (k) memcpy(at + n, from, k); n += k; }
  void text(const char *s) { const uint32_t k = uint32_t(strlen(s)); u32(k); bytes(s, k); }
  void op(uint8_t o, uint32_t i) { u8(o); u32(i); }
  // A number of five bytes, whatever it is, to be written later
  uint32_t gap() { need(5); n += 5; return n - 5; }
  void fill(uint32_t where, uint32_t v) { for (int i = 0; i < 5; i++, v >>= 7) at[where + i] = uint8_t(v & 0x7f) | (i < 4 ? 0x80 : 0); }
};

enum Helper {
  hTrap, hGrow, hMemoryInit, hDataDrop, hTableSet, hTableGrow, hTableFill, hTableCopy, hTableInit, hElemDrop, hHost, hThrow, hCaught, hThrowRef,
  hWait32, hWait64, hNotify, hTailTarget, hSeen, kHelpers
};
// What the program exports to every side module (runtime.cc), with its type: parameters, then the result
const struct { const char *name, *type; } helpers[kHelpers] = {
  {"cwasm_trap", "i:"}, {"cwasm_grow", "iii:i"}, {"cwasm_memory_init", "iiiiii:"}, {"cwasm_data_drop", "ii:"}, {"cwasm_table_set", "iiii:"},
  {"cwasm_table_grow", "iiii:i"}, {"cwasm_table_fill", "iiiii:"}, {"cwasm_table_copy", "iiiiii:"}, {"cwasm_table_init", "iiiiii:"}, {"cwasm_elem_drop", "ii:"},
  {"cwasm_host", "ii:"}, {"cwasm_throw", "ii:"}, {"cwasm_caught", "i:i"}, {"cwasm_throw_ref", "i:"}, {"cwasm_wait32", "iiIi:i"}, {"cwasm_wait64", "iIIi:i"},
  {"cwasm_notify", "iii:i"}, {"cwasm_tail_target", "i:i"}, {"cwasm_seen", "ii:"},
};
// Of an exception object: its tag, then its values (runtime.h has the same)
constexpr uint32_t kExnTag = 8, kExnValues = 16;
// Where a tail call leaves its target and arguments (`TailCell` in runtime.h)
constexpr uint32_t kTailTarget = 0, kTailThunk = 4, kTailValues = 16;

// Stack that one unit of Chronolog's call depth stands for: 8 MiB end before the 65,536 units do
constexpr uint32_t kUnit = 176;
constexpr uint32_t kChunk = 32; // checks that share one block at the end

// What an instruction takes and gives, for the plain ones 0x45 to 0xc4
struct Sig { uint8_t a, b, r; };
Sig plain(uint8_t op) {
  const uint8_t i = 0x7f, l = 0x7e, f = 0x7d, d = 0x7c;
  if (op == 0x45) return {i, 0, i};
  if (op <= 0x4f) return {i, i, i};
  if (op == 0x50) return {l, 0, i};
  if (op <= 0x5a) return {l, l, i};
  if (op <= 0x60) return {f, f, i};
  if (op <= 0x66) return {d, d, i};
  if (op <= 0x69) return {i, 0, i};
  if (op <= 0x78) return {i, i, i};
  if (op <= 0x7b) return {l, 0, l};
  if (op <= 0x8a) return {l, l, l};
  if (op <= 0x91) return {f, 0, f};
  if (op <= 0x98) return {f, f, f};
  if (op <= 0x9f) return {d, 0, d};
  if (op <= 0xa6) return {d, d, d};
  static const Sig rest[] = {
    {l, 0, i}, {f, 0, i}, {f, 0, i}, {d, 0, i}, {d, 0, i}, {i, 0, l}, {i, 0, l}, {f, 0, l}, {f, 0, l}, {d, 0, l}, {d, 0, l}, // a7..b1
    {i, 0, f}, {i, 0, f}, {l, 0, f}, {l, 0, f}, {d, 0, f}, {i, 0, d}, {i, 0, d}, {l, 0, d}, {l, 0, d}, {f, 0, d},            // b2..bb
    {f, 0, i}, {d, 0, l}, {i, 0, f}, {l, 0, d}, {i, 0, i}, {i, 0, i}, {l, 0, l}, {l, 0, l}, {l, 0, l},                       // bc..c4
  };
  return rest[op - 0xa7];
}

// What a SIMD instruction without an immediate takes: u one vector, b two, t three, s a vector and a shift; i gives an i32; - there is none
char simd_kind(uint32_t op) {
  if (op >= 35 && op <= 76) return 'b';
  switch (op) {
    case 77: case 94: case 95: case 96: case 97: case 98: case 103: case 104: case 105: case 106: case 116: case 117: case 122:
    case 124: case 125: case 126: case 127: case 128: case 129: case 135: case 136: case 137: case 138: case 148: case 160: case 161:
    case 167: case 168: case 169: case 170: case 192: case 193: case 199: case 200: case 201: case 202: case 224: case 225: case 227:
    case 236: case 237: case 239: case 248: case 249: case 250: case 251: case 252: case 253: case 254: case 255: return 'u';
    case 14: return 'b';
    case 82: return 't';
    case 83: case 99: case 100: case 131: case 132: case 163: case 164: case 195: case 196: return 'i';
    case 107: case 108: case 109: case 139: case 140: case 141: case 171: case 172: case 173: case 203: case 204: case 205: return 's';
    case 154: case 162: case 165: case 166: case 175: case 176: case 178: case 179: case 180: case 187: case 194: case 197: case 198:
    case 207: case 208: case 210: case 211: case 212: case 226: case 238: return '-';
  }
  return op >= 78 && op < 256 ? 'b' : '-';
}

constexpr uint32_t kNowhere = ~0u;

// A value on the operand stack, with what is known of it
struct Val {
  Type type;
  uint8_t is = 0;                       // 1: a constant, 2: what local `a` has held since its change `b`
  uint32_t a = 0, b = 0; int64_t c = 0;
  uint32_t from = kNowhere, to = 0;     // where the one instruction lies in the output that gives it, if nothing more is needed
};

enum FrameKind : uint8_t { fFunction, fBlock, fLoop, fIf, fElse, fTry, fCatch, fCatchAll, fTryTable };
struct Frame {
  FrameKind kind; bool dead, any = false; // dead: what follows is never reached; any: and its operand stack has whatever is asked of it
  bool outer_dead, branched = false;
  uint32_t base, label;                 // its first operand; the open blocks of the output with its own
  uint32_t inits, facts, floor;
  const Type *params, *results; uint32_t np, nr;
  uint32_t hdr = 0, exn = 0;            // locals of a try: the exception as the engine has it, and as we have it
  uint32_t handler = 0;                 // the open blocks with the one that exceptions end
  uint32_t clauses = 0;                 // try_table: where its clauses begin
};

struct Fact { uint32_t local, change, memory; uint64_t end; }; // an access of [local, local + end) is inside the memory

struct Translator {
  Module &m;
  Out &out;
  bool with_tags;                       // exceptions are used
  std::vector<bool> tail_calls, tail_types; // functions with a tail call, and the types of what they call
  bool tags_missing = false, tails_missing = false;

  uint32_t first_type = 0;              // of our own types
  uint32_t t_init = 0, t_setter = 0, t_enter = 0, t_exn = 0;
  std::vector<uint32_t> no_params;      // of each type with several results: one without the parameters
  uint32_t nfuncs_out = 0, defined = 0; // functions of the output; where the module's own begin
  uint32_t first_global = 2;            // after __table_base and __stack_pointer
  std::vector<uint32_t> id_global;      // of each type: the global with its number, if it does not fit in one
  std::vector<uint32_t> body_function;  // of a function with tail calls: the output's function with its code

  // ---- of the function at hand ----
  Reader r{};
  Out code, whole;
  std::vector<Val> stack; std::vector<Frame> frames;
  std::vector<Type> locals; std::vector<uint32_t> changes; std::vector<bool> set; std::vector<uint32_t> inits;
  std::vector<Fact> facts; std::vector<uint32_t> fact_of; std::vector<uint32_t> fact_before;
  uint32_t change = 0, depth = 0, floor = 0;
  uint32_t scratch[5] = {}, ntemps = 0; std::vector<uint8_t> temps; std::vector<uint32_t> free_temps[5];
  bool calls = false; uint32_t sp = 0;
  uint32_t used = 0, traps = 0, sites = 0; // bits of the trap blocks used; the last one; checks of memory accesses
  bool in_tail = false; uint32_t function = 0;

  uint32_t global(uint32_t k) const { return first_global + k; }
  uint32_t mem_base(uint32_t x) const { return global(m.layout.memories + 4 * x); }
  uint32_t mem_size(uint32_t x) const { return global(m.layout.memories + 4 * x + 1); }
  // Where an access of 4 or 8 bytes no longer fits: the size less 3 or 7, or 0
  uint32_t mem_limit(uint32_t x, uint32_t bytes) const { return global(m.layout.memories + 4 * x + (bytes == 4 ? 2 : 3)); }
  uint32_t tab_base(uint32_t x) const { return global(m.layout.tables + 2 * x); }
  uint32_t tab_size(uint32_t x) const { return global(m.layout.tables + 2 * x + 1); }

  // ---- output of single instructions ----
  void get(uint32_t l) { code.op(0x20, l); }
  void put(uint32_t l) { code.op(0x21, l); }
  void tee(uint32_t l) { code.op(0x22, l); }
  void gget(uint32_t g) { code.op(0x23, g); }
  void i32c(int64_t v) { code.u8(0x41); code.s64(int32_t(v)); }
  void i64c(int64_t v) { code.u8(0x42); code.s64(v); }
  void op(uint8_t o) { code.u8(o); }
  void mem(uint8_t o, uint32_t align, uint32_t offset) { code.u8(o); code.u32(align); code.u32(offset); }
  void call(Helper h) { code.op(0x10, h); }

  static int kind_of(Type t) { switch (lowered(t)) { case 0x7f: return 0; case 0x7e: return 1; case 0x7d: return 2; case 0x7c: return 3; case 0x7b: return 4; default: return 0; } }
  uint32_t temp(Type t) {
    auto &have = free_temps[kind_of(t)];
    if (!have.empty()) { const uint32_t l = have.back(); have.pop_back(); return l; }
    temps.push_back(t == kBot ? uint8_t(0x7f) : lowered(t));
    return uint32_t(locals.size()) + ntemps++;
  }
  void release(uint32_t l, Type t) { free_temps[kind_of(t)].push_back(l); }
  // A local for one value for a few instructions, one of each type
  uint32_t quick(Type t) { uint32_t &l = scratch[kind_of(t)]; if (!l) l = temp(t) + 1; return l - 1; }

  static uint8_t load_op(Type t) { switch (lowered(t)) { case 0x7f: return 0x28; case 0x7e: return 0x29; case 0x7d: return 0x2a; case 0x7c: return 0x2b; default: return 0; } }
  void load(Type t, uint32_t offset) { if (t == kV128) { code.u8(0xfd); code.u32(0); code.u32(3); code.u32(offset); } else mem(load_op(t), t == kI64 || t == kF64 ? 3 : 2, offset); }
  void store(Type t, uint32_t offset) { if (t == kV128) { code.u8(0xfd); code.u32(11); code.u32(3); code.u32(offset); } else mem(load_op(t) + 0x0e, t == kI64 || t == kF64 ? 3 : 2, offset); }

  // The label of a trap's block, outside all others
  uint32_t trap_label(uint32_t k) { used |= k < 32 ? 1u << k : 0; if (k > traps) traps = k; return depth - 1 + k; }
  void trap_if(uint32_t k) { code.op(0x0d, trap_label(k)); }
  // The checks of accesses take turns: a block with thousands of ways into it is dear to compile
  uint32_t memory_block() { const uint32_t c = sites++ / kChunk; return c == 0 ? uint32_t(kTrapMemory) : uint32_t(kTraps) + c; }

  // ---- operand stack ----
  Frame &top() { return frames.back(); }
  void push(Type t) { Val v; v.type = t; stack.push_back(v); }
  void push_simple(Type t, uint8_t is, uint32_t a, uint32_t b, int64_t c, uint32_t from) {
    Val v; v.type = t; v.is = is; v.a = a; v.b = b; v.c = c; v.from = from; v.to = code.n; stack.push_back(v);
  }
  Val pop_any() {
    if (stack.size() == top().base) { if (!top().any) bad("not enough operands at %u", r.pos()); Val v; v.type = kBot; return v; }
    const Val v = stack.back(); stack.pop_back(); return v;
  }
  Val pop(Type t) { const Val v = pop_any(); if (v.type != t && !subtype(m, v.type, t)) mismatch(t, v.type); return v; }
  [[noreturn]] void mismatch(Type want, Type have) { bad("type mismatch at %u: expected %s, got %s", r.pos(), name(want).c_str(), name(have).c_str()); }
  std::string name(Type t) {
    switch (t) {
      case kI32: return "i32"; case kI64: return "i64"; case kF32: return "f32"; case kF64: return "f64"; case kV128: return "v128"; case kBot: return "any";
      case kFuncRef: return "funcref"; case kExternRef: return "externref"; case kExnRef: return "exnref";
    }
    static const char *const named[] = {"func", "extern", "exn", "nofunc", "noextern", "noexn", "bottom"};
    return std::string(t & kNull ? "(ref null " : "(ref ") + (t & kNamed ? std::string(named[t & 15]) : std::to_string(t & kHeap)) + ")";
  }
  void pop_all(const Type *t, uint32_t n) { while (n > 0) pop(t[--n]); }
  void push_all(const Type *t, uint32_t n) { for (uint32_t i = 0; i < n; i++) push(t[i]); }
  bool last(const Val &v) const { return v.from != kNowhere && v.to == code.n; }
  // Local `a` still holds what it did when the value was taken from it
  bool current(const Val &v) const { return v.is == 2 && changes[v.a] == v.b; }

  void dead() { stack.resize(top().base); top().dead = top().any = true; }

  Frame &label(uint32_t l) {
    if (l >= frames.size()) bad("unknown label %u at %u", l, r.pos());
    return frames[frames.size() - 1 - l];
  }
  static const Type *label_types(const Frame &f, uint32_t &n) { n = f.kind == fLoop ? f.np : f.nr; return f.kind == fLoop ? f.params : f.results; }
  uint32_t to(Frame &f) { f.branched = true; return depth - f.label; }

  void open(FrameKind kind, uint32_t np, const Type *params, uint32_t nr, const Type *results, bool outer_dead) {
    Frame f{}; f.kind = kind; f.dead = f.outer_dead = outer_dead;
    f.base = uint32_t(stack.size()); f.label = depth; f.inits = uint32_t(inits.size()); f.facts = uint32_t(facts.size()); f.floor = floor;
    f.np = np; f.params = params; f.nr = nr; f.results = results;
    if (kind == fLoop) floor = uint32_t(facts.size()) + 1;
    frames.push_back(f);
    push_all(params, np);
  }

  // ---- what is known of locals ----
  void changed(uint32_t l) { changes[l] = ++change; }
  void forget(uint32_t since) { while (facts.size() > since) { fact_of[facts.back().local] = fact_before.back(); facts.pop_back(); fact_before.pop_back(); } }
  const Fact *known(uint32_t l) const { const uint32_t f = fact_of[l]; return f && f >= floor && facts[f - 1].change == changes[l] ? &facts[f - 1] : nullptr; }
  void learn(uint32_t l, uint32_t memory, uint64_t end) { facts.push_back({l, changes[l], memory, end}); fact_before.push_back(fact_of[l]); fact_of[l] = uint32_t(facts.size()); }

  // ---- memories ----
  static uint64_t least(const Limits &l) { return l.min >= 65536 ? uint64_t(1) << 32 : l.min << 16; }
  // A memory whose size never changes has it in the code
  static bool fixed(const Limits &l) { return l.has_max && l.max == l.min && l.min < 65536; }

  struct Access { uint32_t align, memory; uint64_t offset; };
  Access memarg(uint32_t natural, bool exact = false) {
    Access a{}; a.align = r.u32();
    if (a.align & 64) { a.align &= ~64u; a.memory = r.u32(); }
    if (a.align > 31) bad("malformed memop flags");
    if (a.align > natural) bad("alignment must not be larger than natural at %u", r.pos());
    if (exact && a.align != natural) bad("atomic alignment must be natural at %u", r.pos());
    if (a.memory >= m.memories.size()) bad("unknown memory %u at %u", a.memory, r.pos());
    a.offset = m.memories[a.memory].is64 ? r.u64() : r.u32();
    return a;
  }
  Type index_type(uint32_t memory) const { return m.memories[memory].is64 ? kI64 : kI32; }

  // Makes an i64 on top of the stack an i32; one that does not fit becomes the largest, which is outside everything
  void narrow() {
    const uint32_t t = quick(kI64);
    tee(t); op(0xa7); i32c(-1); get(t); i64c(0xffffffff); op(0x58); op(0x1b);
  }

  // `outside` leaves whether an access is. Another thread may have made a shared memory larger since this instance saw its size: it looks again before it gives up
  template <class F> void check(const Limits &l, uint32_t memory, const F &outside) {
    outside();
    if (l.shared && !fixed(l)) { op(0x04); op(0x40); depth++; seen(memory); outside(); trap_if(memory_block()); op(0x0b); depth--; }
    else trap_if(memory_block());
  }
  void seen(uint32_t memory) { gget(global(m.layout.inst)); i32c(memory); call(hSeen); }

  // The index `a` lies on top: checks `size` bytes at it, and leaves the address, to which the offset it gives still belongs
  uint32_t address(Val a, const Access &x, uint32_t size) {
    const Limits &l = m.memories[x.memory]; const uint64_t min = least(l);
    const uint64_t end = x.offset + size;
    const bool never = x.offset > 0xffffffffu - size;
    if (a.is == 1 && !never) {
      const uint64_t at = l.is64 ? uint64_t(a.c) : uint32_t(a.c);
      if (at <= 0xffffffffu && at + end <= min) {
        if (last(a)) { code.n = a.from; gget(mem_base(x.memory)); return uint32_t(at + x.offset); }
        if (l.is64) op(0xa7);
        gget(mem_base(x.memory)); op(0x6a);
        return uint32_t(x.offset);
      }
    }
    if (l.is64) { narrow(); a.is = 0; }
    if (never) { op(0x1a); code.op(0x0c, trap_label(kTrapMemory)); i32c(0); return 0; }
    const bool from_local = current(a);
    const Fact *f = from_local ? known(a.a) : nullptr;
    if (!f || f->memory != x.memory || f->end < end) {
      uint32_t t = a.a; if (!from_local) tee(t = quick(kI32));
      check(l, x.memory, [&] {
        get(t);
        if (end == 1 || end == 4 || end == 8) {
          if (fixed(l)) i32c(int64_t(min ? min - end + 1 : 0)); else gget(end == 1 ? mem_size(x.memory) : mem_limit(x.memory, uint32_t(end)));
          op(0x4f);
        } else if (end <= min) {
          if (fixed(l)) i32c(int64_t(min - end)); else { gget(mem_size(x.memory)); i32c(int64_t(end)); op(0x6b); }
          op(0x4b);
        } else {
          op(0xad); i64c(int64_t(end)); op(0x7c); gget(mem_size(x.memory)); op(0xad); op(0x56);
        }
      });
      if (from_local) learn(a.a, x.memory, end);
    }
    gget(mem_base(x.memory)); op(0x6a);
    return uint32_t(x.offset);
  }

  // `v` lies on top of `a`: calls `below` with `a` on top, then has `v` there again
  template <class F> void under(const Val &v, const F &below) {
    if (last(v)) {
      uint8_t keep[24]; const uint32_t n = v.to - v.from;
      memcpy(keep, code.at + v.from, n); code.n = v.from;
      below(); code.bytes(keep, n);
    } else { const uint32_t t = temp(v.type); put(t); below(); get(t); release(t, v.type); }
  }

  void load_instruction(uint32_t natural, uint32_t size, Type t, const uint8_t *opcode, uint32_t opcode_n) {
    const Access x = memarg(natural); const Val a = pop(index_type(x.memory));
    const uint32_t offset = address(a, x, size);
    code.bytes(opcode, opcode_n); code.u32(x.align); code.u32(offset);
    push(t);
  }
  void store_instruction(uint32_t natural, uint32_t size, Type t, const uint8_t *opcode, uint32_t opcode_n) {
    const Access x = memarg(natural); const Val v = pop(t); const Val a = pop(index_type(x.memory));
    uint32_t offset = 0;
    under(v, [&] { offset = address(a, x, size); });
    code.bytes(opcode, opcode_n); code.u32(x.align); code.u32(offset);
  }

  // The operands of a bulk instruction into locals; those of a memory or table with 64-bit indices are narrowed
  void operands(const bool *wide, uint32_t *t, uint32_t n) {
    for (uint32_t i = n; i-- > 0;) { if (wide[i]) narrow(); t[i] = temp(kI32); put(t[i]); }
  }
  void done(const uint32_t *t, uint32_t n) { for (uint32_t i = 0; i < n; i++) release(t[i], kI32); }
  void range(uint32_t at, uint32_t n, uint32_t memory) {
    check(m.memories[memory], memory, [&] { get(at); op(0xad); get(n); op(0xad); op(0x7c); gget(mem_size(memory)); op(0xad); op(0x56); });
  }

  // ---- calls ----
  void arguments(uint32_t type) { pop_all(m.params(type), m.functypes[type].np); }
  void give(uint32_t type) { push_all(m.results(type), m.functypes[type].nr); }
  void type_number(uint32_t type) { const uint32_t c = m.functypes[type].canon; if (m.functypes[c].id) i32c(m.functypes[c].id); else gget(id_global[c]); }
  // A function's place in the table, as a number on the stack
  void reference(uint32_t f) {
    if (f < m.nfi) gget(global(m.layout.funcs + f));
    else { gget(0); i32c(m.slot[f]); op(0x6a); }
  }
  // The index of an element lies on top: leaves the address of the pair
  void element(const Val &v, uint32_t table) {
    const Table &t = m.tables[table];
    uint32_t l;
    if (t.lim.is64) { narrow(); l = quick(kI32); put(l); }
    else if (current(v) && last(v)) { code.n = v.from; l = v.a; }
    else { l = quick(kI32); put(l); }
    get(l);
    if (t.lim.has_max && t.lim.max == t.lim.min) i32c(int64_t(t.lim.min)); else gget(tab_size(table));
    op(0x4f); trap_if(kTrapTableIndex);
    gget(tab_base(table)); get(l); i32c(3); op(0x74); op(0x6a);
  }
  // Leaves the function's place in the table for a call_indirect of the output
  void indirect_target(uint32_t type, uint32_t table) {
    if (table >= m.tables.size()) bad("unknown table %u at %u", table, r.pos());
    if (type >= m.functypes.size()) bad("unknown type %u at %u", type, r.pos());
    if (!subtype(m, m.tables[table].type, kFuncRef)) bad("type mismatch at %u: call_indirect needs a table of functions", r.pos());
    const Val i = pop(m.tables[table].lim.is64 ? kI64 : kI32);
    element(i, table);
    const uint32_t t = quick(kI32);
    tee(t); mem(0x28, 2, 4); type_number(type); op(0x47); trap_if(kTrapSignature);
    get(t); mem(0x28, 2, 0);
  }
  void call_by_place(uint32_t type) { code.op(0x11, type); code.u8(0); calls = true; }
  void non_null(uint32_t trap) { const uint32_t t = quick(kI32); tee(t); op(0x45); trap_if(trap); get(t); }

  // The arguments of a tail call lie on the stack, below the target's place if `place` has it: leaves them for `drive`
  void leave_tail(uint32_t type, uint32_t place) {
    const FuncType &f = m.functypes[type]; const uint32_t cell = temp(kI32);
    std::vector<uint32_t> t(f.np);
    for (uint32_t i = f.np; i-- > 0;) { t[i] = temp(m.params(type)[i]); put(t[i]); }
    gget(global(m.layout.inst)); mem(0x28, 2, 0); put(cell);
    get(cell); get(place); call(hTailTarget); mem(0x36, 2, kTailTarget);
    get(cell); gget(0); i32c(tail_thunk(type)); op(0x6a); mem(0x36, 2, kTailThunk);
    uint32_t at = kTailValues;
    for (uint32_t i = 0; i < f.np; i++) { const Type v = m.params(type)[i]; get(cell); get(t[i]); store(v, at); at += slotBytes(v); release(t[i], v); }
    release(cell, kI32);
  }
  uint32_t tail_thunk(uint32_t type) { for (const auto &t : m.thunks) if (t.type == m.functypes[type].canon) return t.tail; return 0; }
  void zeros(const Type *t, uint32_t n) {
    for (uint32_t i = 0; i < n; i++) switch (lowered(t[i])) {
      case 0x7f: i32c(0); break; case 0x7e: i64c(0); break;
      case 0x7d: { const uint8_t z[5] = {0x43}; code.bytes(z, 5); break; }
      case 0x7c: { const uint8_t z[9] = {0x44}; code.bytes(z, 9); break; }
      default: { const uint8_t z[18] = {0xfd, 0x0c}; code.bytes(z, 18); }
    }
  }
  // The rest of return_call and its kin: the target is function `f` or its place is in local `place`
  void tail(uint32_t type, int64_t f, uint32_t place) {
    const Frame &own = frames.front(); const FuncType &t = m.functypes[type];
    if (t.nr != own.nr) bad("type mismatch at %u: a tail call of another result type", r.pos());
    for (uint32_t i = 0; i < t.nr; i++) if (!subtype(m, m.results(type)[i], own.results[i])) bad("type mismatch at %u: a tail call of another result type", r.pos());
    if (!in_tail) { // found only now: the module is written again
      tails_missing = true; tail_calls[function] = true; tail_types[m.functypes[type].canon] = true;
    } else {
      if (f >= 0) { reference(uint32_t(f)); put(place); }
      leave_tail(type, place);
      zeros(own.results, own.nr);
      code.op(0x0c, to(frames.front()));
    }
    dead();
  }

  // ---- blocks ----
  struct Shape { uint32_t np, nr; const Type *params, *results; uint32_t at, n, index; };
  std::vector<Type *> single; Type one[8]{};
  Shape shape() {
    Shape s{}; s.at = r.pos(); s.index = kNowhere;
    if (r.done()) bad("unexpected end");
    const uint8_t b = *r.p;
    if (b == 0x40) r.p++;
    else if ((b & 0xc0) == 0x40) {
      const Type t = read_type(m, r);
      s.nr = 1;
      switch (t) {
        case kI32: s.results = &one[0]; break; case kI64: s.results = &one[1]; break; case kF32: s.results = &one[2]; break; case kF64: s.results = &one[3]; break;
        case kV128: s.results = &one[4]; break; case kFuncRef: s.results = &one[5]; break; case kExternRef: s.results = &one[6]; break; case kExnRef: s.results = &one[7]; break;
        default: single.push_back(new Type(t)); s.results = single.back();
      }
    } else {
      const int64_t t = r.s33();
      if (t < 0 || t >= int64_t(m.functypes.size())) bad("unknown type at %u", r.pos());
      s.index = uint32_t(t); s.np = m.functypes[t].np; s.nr = m.functypes[t].nr; s.params = m.params(s.index); s.results = m.results(s.index);
    }
    s.n = r.pos() - s.at;
    return s;
  }
  void block_type(const Shape &s) {
    if (s.index != kNowhere) code.s64(s.index); else code.u8(s.nr ? lowered(s.results[0]) : 0x40);
  }
  // The type of a block with these results and no parameters
  void result_type(const Shape &s) {
    if (s.nr == 0) code.u8(0x40); else if (s.nr == 1) code.u8(lowered(s.results[0])); else code.s64(no_params[s.index]);
  }

  // `block` (results) `block` (i32) `try_table`: an exception ends the inner block with what the engine holds of it
  void open_try(FrameKind kind, const Shape &s, uint32_t clauses, bool was_dead) {
    if (!with_tags) tags_missing = true;
    calls = true;
    std::vector<uint32_t> t(s.np);
    if (!was_dead) for (uint32_t i = s.np; i-- > 0;) { t[i] = temp(s.params[i]); put(t[i]); }
    const uint32_t outer = depth;
    if (!was_dead) {
      op(0x02); result_type(s); op(0x02); op(0x7f); op(0x1f); result_type(s);
      code.u32(1); op(0x00); code.u32(0); code.u32(0);
      depth += 3;
      for (uint32_t i = 0; i < s.np; i++) { get(t[i]); release(t[i], s.params[i]); }
    }
    open(kind, s.np, s.params, s.nr, s.results, was_dead);
    Frame &f = top();
    f.label = outer + 1; f.handler = outer + 2; f.clauses = clauses;
    if (!was_dead) { f.hdr = temp(kI32); f.exn = temp(kI32); }
  }
  // After the code of a try: from here on its exceptions are handled
  void handle(Frame &f) {
    op(0x0b); code.op(0x0c, 1); op(0x0b); depth -= 2;
    put(f.hdr); get(sp_local()); code.op(0x24, 1);
    get(f.hdr); call(hCaught); tee(f.exn); op(0x45); op(0x04); op(0x40); rethrow(f); op(0x0b);
  }
  void rethrow(const Frame &f) { get(f.hdr); code.op(0x08, 0); }
  // A new one, as the prologue sets it: one that had another use would have lost it
  uint32_t sp_local() { if (!sp) { temps.push_back(0x7f); sp = uint32_t(locals.size()) + ++ntemps; } return sp - 1; }
  void values_of(const Frame &f, uint32_t tag) {
    const uint32_t t = m.tags[tag]; uint32_t at = kExnValues;
    for (uint32_t i = 0; i < m.functypes[t].np; i++) { const Type v = m.params(t)[i]; get(f.exn); load(v, at); at += slotBytes(v); }
  }
  void has_tag(const Frame &f, uint32_t tag) { get(f.exn); mem(0x28, 2, kExnTag); gget(global(m.layout.tags + tag)); op(0x46); }
  uint32_t tag_index() { const uint32_t t = r.u32(); if (t >= m.tags.size()) bad("unknown tag %u at %u", t, r.pos()); return t; }

  void check_results(const Frame &f) {
    pop_all(f.results, f.nr);
    if (stack.size() != f.base) bad("type mismatch at %u: values remaining on stack at end of block", r.pos());
  }
  void reset(Frame &f) {
    while (inits.size() > f.inits) { set[inits.back()] = false; inits.pop_back(); }
  }

  void end_clause(Frame &f) { // of a legacy catch, whose code is checked
    if (f.kind == fCatch) { if (!f.dead) code.op(0x0c, 1); op(0x0b); depth--; }
  }

  void end() {
    Frame f = top();
    if (f.kind == fIf) {
      if (f.np != f.nr) bad("type mismatch at %u: an if without else changes the stack", r.pos());
      for (uint32_t i = 0; i < f.np; i++) if (!subtype(m, f.params[i], f.results[i])) bad("type mismatch at %u: an if without else changes the stack", r.pos());
    }
    check_results(f);
    if (!f.outer_dead) switch (f.kind) {
      case fTry: handle(f); rethrow(f); op(0x0b); depth--; break;
      case fCatch: end_clause(f); rethrow(f); op(0x0b); depth--; break;
      case fTryTable: {
        handle(f);
        Reader c = r; c.p = r.base + f.clauses;
        bool all = false;
        for (uint32_t n = c.u32(); n > 0; n--) {
          const uint8_t kind = c.u8(); const uint32_t tag = kind < 2 ? c.u32() : 0; const uint32_t l = c.u32();
          Frame &target = frames[frames.size() - 2 - l];
          if (all) continue;
          if (kind < 2) { has_tag(f, tag); op(0x04); op(0x40); depth++; values_of(f, tag); }
          if (kind & 1) get(f.exn);
          code.op(0x0c, to(target));
          if (kind < 2) { op(0x0b); depth--; } else all = true;
        }
        if (!all) rethrow(f);
        op(0x0b); depth--; break;
      }
      default: if (f.kind != fFunction) { op(0x0b); depth--; }
    }
    if (f.hdr) { release(f.hdr, kI32); release(f.exn, kI32); }
    reset(f);
    // What was checked in a loop, or in a block that nothing leaves early, holds after it
    if (!(f.kind == fLoop || (f.kind == fBlock && !f.branched))) forget(f.facts);
    if (f.kind == fLoop) floor = f.floor;
    frames.pop_back();
    if (!frames.empty()) push_all(f.results, f.nr);
  }

  // ---- numbers ----
  void divide(uint8_t o) {
    const bool wide = o >= 0x7f; const Type t = wide ? kI64 : kI32;
    const Val b = pop(t), a = pop(t); (void)a;
    const bool is_signed = o == 0x6d || o == 0x7f;
    const bool zero = b.is != 1 || b.c == 0, minus = is_signed && (b.is != 1 || b.c == -1);
    if (zero || minus) {
      const uint32_t y = temp(t), x = temp(t);
      put(y);
      if (zero) { get(y); op(wide ? 0x50 : 0x45); trap_if(o == 0x6f || o == 0x70 || o >= 0x81 ? kTrapRemainder : kTrapDivZero); }
      if (minus) {
        tee(x); get(x);
        if (wide) i64c(INT64_MIN); else i32c(INT32_MIN);
        op(wide ? 0x51 : 0x46); get(y); if (wide) i64c(-1); else i32c(-1);
        op(wide ? 0x51 : 0x46); op(0x71); trap_if(kTrapOverflow);
      }
      get(y); release(y, t); release(x, t);
    }
    op(o); push(t);
  }
  void f32c(float v) { op(0x43); code.bytes(&v, 4); }
  void f64c(double v) { op(0x44); code.bytes(&v, 8); }
  void truncate(uint8_t o) {
    const Sig s = plain(o); pop(s.a);
    const bool wide = s.r == 0x7e, uns = o & 1;
    // 0xa8 i32 f32 s, a9 u, aa i32 f64 s, ab u; ae i64 f32 s, af u, b0 i64 f64 s, b1 u
    const uint32_t x = quick(s.a);
    tee(x); get(x);
    const double most = wide ? (uns ? 18446744073709551616.0 : 9223372036854775808.0) : uns ? 4294967296.0 : 2147483648.0;
    if (s.a == 0x7d) { // of the numbers below -2^31 (or -2^63) the next one an f32 has is far below
      if (uns) { f32c(-1); op(0x5e); } else { f32c(float(-most)); op(0x60); }
      get(x); f32c(float(most)); op(0x5d);
    } else {
      if (uns) { f64c(-1); op(0x64); } else if (wide) { f64c(-most); op(0x66); } else { f64c(-2147483649.0); op(0x64); }
      get(x); f64c(most); op(0x63);
    }
    op(0x71); op(0x45); trap_if(kTrapConversion);
    op(o); push(s.r);
  }

  void body(uint32_t index);
  void instruction(uint8_t o, uint32_t at);
  void bulk(uint32_t sub, uint32_t at);
  void vector(uint32_t sub, uint32_t at);
  void atomic(uint32_t sub, uint32_t at);
  void finish(uint32_t type, uint32_t groups_at, uint32_t groups_n);
  void copy(uint32_t at) { code.bytes(r.base + at, r.pos() - at); }

  void drive(uint32_t f);
  void host_function(uint32_t f);
  void thunk(uint32_t type, bool tail);
  void setters();
  void own_function(std::initializer_list<std::pair<uint32_t, uint8_t>> l);
  void close_function();
  void run();
  ~Translator() { for (Type *t : single) delete t; }
};

void Translator::bulk(uint32_t sub, uint32_t at) {
  static const Type from[] = {kF32, kF32, kF64, kF64, kF32, kF32, kF64, kF64};
  const uint32_t inst = global(m.layout.inst);
  if (sub < 8) { pop(from[sub]); copy(at); push(sub < 4 ? kI32 : kI64); return; }
  const auto table = [&](uint32_t t) { if (t >= m.tables.size()) bad("unknown table %u at %u", t, r.pos()); return t; };
  const auto memory = [&](uint32_t x) { if (x >= m.memories.size()) bad("unknown memory %u at %u", x, r.pos()); return x; };
  const auto table_index = [&](uint32_t t) { return m.tables[t].lim.is64 ? kI64 : kI32; };
  uint32_t t[3];
  switch (sub) {
    case 8: { // memory.init
      const uint32_t s = r.u32(), x = memory(r.u32());
      if (m.data_count < 0) bad("data count section required");
      if (s >= m.data_count) bad("unknown data segment %u at %u", s, r.pos());
      pop(kI32); pop(kI32); pop(index_type(x));
      const bool wide[3] = {m.memories[x].is64, false, false}; operands(wide, t, 3);
      for (uint32_t l : t) get(l);
      gget(inst); i32c(x); i32c(s); call(hMemoryInit); done(t, 3); return;
    }
    case 9: {
      const uint32_t s = r.u32();
      if (m.data_count < 0) bad("data count section required");
      if (s >= m.data_count) bad("unknown data segment %u at %u", s, r.pos());
      gget(inst); i32c(s); call(hDataDrop); return;
    }
    case 10: { // memory.copy
      const uint32_t d = memory(r.u32()), s = memory(r.u32()); const bool dw = m.memories[d].is64, sw = m.memories[s].is64;
      pop(dw && sw ? kI64 : kI32); pop(index_type(s)); pop(index_type(d));
      const bool wide[3] = {dw, sw, dw && sw}; operands(wide, t, 3);
      range(t[0], t[2], d); range(t[1], t[2], s);
      gget(mem_base(d)); get(t[0]); op(0x6a); gget(mem_base(s)); get(t[1]); op(0x6a); get(t[2]);
      op(0xfc); code.u32(10); op(0); op(0); done(t, 3); return;
    }
    case 11: { // memory.fill
      const uint32_t x = memory(r.u32()); const bool w = m.memories[x].is64;
      pop(index_type(x)); pop(kI32); pop(index_type(x));
      const bool wide[3] = {w, false, w}; operands(wide, t, 3);
      range(t[0], t[2], x);
      gget(mem_base(x)); get(t[0]); op(0x6a); get(t[1]); get(t[2]); op(0xfc); code.u32(11); op(0); done(t, 3); return;
    }
    case 12: { // table.init
      const uint32_t s = r.u32(), x = table(r.u32());
      if (s >= m.elems.size()) bad("unknown elem segment %u at %u", s, r.pos());
      if (!subtype(m, m.elems[s].type, m.tables[x].type)) bad("type mismatch at %u: elements of another type than their table's", r.pos());
      pop(kI32); pop(kI32); pop(table_index(x));
      const bool wide[3] = {m.tables[x].lim.is64, false, false}; operands(wide, t, 3);
      for (uint32_t l : t) get(l);
      gget(inst); i32c(x); i32c(s); call(hTableInit); done(t, 3); return;
    }
    case 13: { const uint32_t s = r.u32(); if (s >= m.elems.size()) bad("unknown elem segment %u at %u", s, r.pos()); gget(inst); i32c(s); call(hElemDrop); return; }
    case 14: { // table.copy
      const uint32_t d = table(r.u32()), s = table(r.u32()); const bool dw = m.tables[d].lim.is64, sw = m.tables[s].lim.is64;
      if (!subtype(m, m.tables[s].type, m.tables[d].type)) bad("type mismatch at %u: tables of two types", r.pos());
      pop(dw && sw ? kI64 : kI32); pop(table_index(s)); pop(table_index(d));
      const bool wide[3] = {dw, sw, dw && sw}; operands(wide, t, 3);
      for (uint32_t l : t) get(l);
      gget(inst); i32c(d); i32c(s); call(hTableCopy); done(t, 3); return;
    }
    case 15: { // table.grow
      const uint32_t x = table(r.u32()); const bool w = m.tables[x].lim.is64;
      pop(table_index(x)); pop(m.tables[x].type);
      if (w) narrow();
      gget(inst); i32c(x); call(hTableGrow); if (w) op(0xac); push(table_index(x)); return;
    }
    case 16: { const uint32_t x = table(r.u32()); gget(tab_size(x)); if (m.tables[x].lim.is64) op(0xad); push(table_index(x)); return; }
    case 17: { // table.fill
      const uint32_t x = table(r.u32()); const bool w = m.tables[x].lim.is64;
      pop(table_index(x)); pop(m.tables[x].type); pop(table_index(x));
      const bool wide[3] = {w, false, w}; operands(wide, t, 3);
      for (uint32_t l : t) get(l);
      gget(inst); i32c(x); call(hTableFill); done(t, 3); return;
    }
  }
  bad("illegal opcode 0xfc 0x%x at %u", sub, r.pos());
}

void Translator::vector(uint32_t sub, uint32_t at) {
  const uint8_t *const opcode = r.base + at; const uint32_t opcode_n = r.pos() - at;
  static const Type lane_type[] = {kI32, kI32, kI32, kI64, kF32, kF64};
  static const uint8_t lanes[] = {16, 8, 4, 2, 4, 2};
  if (sub <= 10 || sub == 92 || sub == 93) {
    static const uint8_t natural[] = {4, 3, 3, 3, 3, 3, 3, 0, 1, 2, 3};
    const uint32_t n = sub == 92 ? 2 : sub == 93 ? 3 : natural[sub];
    return load_instruction(n, 1u << n, kV128, opcode, opcode_n);
  }
  if (sub == 11) return store_instruction(4, 16, kV128, opcode, opcode_n);
  if (sub >= 84 && sub <= 91) {
    const uint32_t n = (sub - 84) & 3; const Access x = memarg(n); const uint8_t lane = r.u8();
    if (lane >= 16 >> n) bad("invalid lane index at %u", r.pos());
    const Val v = pop(kV128), a = pop(index_type(x.memory)); uint32_t offset = 0;
    under(v, [&] { offset = address(a, x, 1u << n); });
    code.bytes(opcode, opcode_n); code.u32(x.align); code.u32(offset); code.u8(lane);
    if (sub < 88) push(kV128);
    return;
  }
  if (sub == 12) { r.skip(16); const uint32_t from = code.n; copy(at); return push_simple(kV128, 1, 0, 0, 0, from); }
  if (sub == 13) { for (int i = 0; i < 16; i++) if (r.u8() >= 32) bad("invalid lane index at %u", r.pos()); pop(kV128); pop(kV128); copy(at); return push(kV128); }
  if (sub >= 15 && sub <= 20) { pop(lane_type[sub - 15]); copy(at); return push(kV128); }
  if (sub >= 21 && sub <= 34) {
    static const uint8_t shape_of[] = {0, 0, 0, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5}; const uint32_t s = shape_of[sub - 21];
    if (r.u8() >= lanes[s]) bad("invalid lane index at %u", r.pos());
    const bool replace = sub == 23 || (sub >= 26 && !(sub & 1));
    if (replace) pop(lane_type[s]);
    pop(kV128); copy(at); return push(replace ? Type(kV128) : lane_type[s]);
  }
  if (sub >= 256) { // the relaxed ones have several allowed results; the same one is taken everywhere
    const auto simple = [&](uint32_t o) { op(0xfd); code.u32(o); };
    if (sub >= 257 && sub <= 260) { static const uint8_t sat[] = {248, 249, 252, 253}; pop(kV128); simple(sat[sub - 257]); return push(kV128); }
    if (sub >= 261 && sub <= 264) {
      pop(kV128); pop(kV128); pop(kV128); const uint32_t t = quick(kV128); const bool wide = sub >= 263, minus = !(sub & 1);
      put(t); simple(wide ? 242 : 230); if (minus) simple(wide ? 237 : 225); get(t); simple(wide ? 240 : 228); return push(kV128);
    }
    if (sub >= 265 && sub <= 268) { pop(kV128); pop(kV128); pop(kV128); simple(82); return push(kV128); }
    const uint32_t two = sub == 256 ? 14 : sub == 269 ? 232 : sub == 270 ? 233 : sub == 271 ? 244 : sub == 272 ? 245 : sub == 273 ? 130 : 0;
    if (two) { pop(kV128); pop(kV128); simple(two); return push(kV128); }
    if (sub == 274 || sub == 275) { // i16x8.relaxed_dot_i8x16_i7x16_s, and i32x4 with a sum
      uint32_t c = 0;
      if (sub == 275) { pop(kV128); c = temp(kV128); put(c); }
      pop(kV128); pop(kV128);
      const uint32_t a = temp(kV128), b = temp(kV128), low = temp(kV128), high = temp(kV128);
      put(b); put(a); get(a); get(b); simple(156); put(low); get(a); get(b); simple(157); put(high);
      static const uint8_t even[16] = {0, 1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29}, odd[16] = {2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23, 26, 27, 30, 31};
      get(low); get(high); simple(13); code.bytes(even, 16); get(low); get(high); simple(13); code.bytes(odd, 16); simple(142);
      for (uint32_t l : {a, b, low, high}) release(l, kV128);
      if (sub == 275) { simple(126); get(c); simple(174); release(c, kV128); }
      return push(kV128);
    }
    bad("illegal opcode 0xfd 0x%x at %u", sub, r.pos());
  }
  switch (simd_kind(sub)) {
    case 'u': pop(kV128); break;
    case 'b': pop(kV128); pop(kV128); break;
    case 't': pop(kV128); pop(kV128); pop(kV128); break;
    case 's': pop(kI32); pop(kV128); break;
    case 'i': pop(kV128); copy(at); return push(kI32);
    default: bad("illegal opcode 0xfd 0x%x at %u", sub, r.pos());
  }
  copy(at); push(kV128);
}

void Translator::atomic(uint32_t sub, uint32_t at) {
  const uint8_t *const opcode = r.base + at; const uint32_t opcode_n = r.pos() - at;
  if (sub == 3) { if (r.u8() != 0) bad("malformed atomic.fence"); return; }
  if (sub > 0x4e || (sub > 2 && sub < 0x10)) bad("illegal opcode 0xfe 0x%x at %u", sub, r.pos());
  // The bytes (as a power of two) and whether it is i64, for i32, i64, i32.8, i32.16, i64.8, i64.16, i64.32
  static const uint8_t log[] = {2, 3, 0, 1, 0, 1, 2}, wide[] = {0, 1, 0, 0, 1, 1, 1};
  const uint32_t which = sub < 0x10 ? 0 : (sub - 0x10) % 7, group = sub < 0x10 ? 9 : (sub - 0x10) / 7;
  const uint32_t n = sub < 0x10 ? (sub == 2 ? 3 : 2) : log[which]; const Type t = sub < 0x10 ? (sub == 2 ? kI64 : kI32) : wide[which] ? kI64 : kI32;
  const Access x = memarg(n, true);
  // Everything above the address goes to locals while it is checked
  Type above[2]; uint32_t k = 0;
  if (sub == 0) above[k++] = kI32; else if (sub <= 2) { above[k++] = t; above[k++] = kI64; }
  else if (group >= 1) { above[k++] = t; if (group == 8) above[k++] = t; }
  uint32_t l[2];
  for (uint32_t i = k; i-- > 0;) { pop(above[i]); l[i] = temp(above[i]); put(l[i]); }
  const Val a = pop(index_type(x.memory));
  if (n && !a.is) { const Type w = index_type(x.memory); const uint32_t here = quick(w); tee(here); get(here); if (w == kI64) op(0xa7); }
  else if (n && a.is == 2) { if (last(a)) get(a.a); else { const uint32_t here = quick(index_type(x.memory)); tee(here); get(here); } if (index_type(x.memory) == kI64) op(0xa7); }
  if (n && a.is == 1) { if ((uint64_t(a.c) + x.offset) & ((1u << n) - 1)) code.op(0x0c, trap_label(kTrapUnaligned)); }
  else if (n) {
    if (const uint32_t odd = x.offset & ((1u << n) - 1)) { i32c(odd); op(0x6a); }
    i32c((1 << n) - 1); op(0x71); trap_if(kTrapUnaligned);
  }
  const uint32_t offset = address(a, x, 1u << n);
  if (sub < 3 && offset) { i32c(offset); op(0x6a); }
  for (uint32_t i = 0; i < k; i++) { get(l[i]); release(l[i], above[i]); }
  if (sub < 3) { i32c(m.memories[x.memory].shared); call(sub == 0 ? hNotify : sub == 1 ? hWait32 : hWait64); return push(kI32); }
  code.bytes(opcode, opcode_n); code.u32(x.align); code.u32(offset);
  if (group != 1) push(t);
}

void Translator::instruction(uint8_t o, uint32_t at) {
  const bool was_dead = top().dead;
  switch (o) {
    case 0x00: code.op(0x0c, trap_label(kTrapUnreachable)); dead(); break;
    case 0x01: break;
    case 0x02: case 0x03: {
      const Shape s = shape(); pop_all(s.params, s.np);
      if (!was_dead) { op(o); block_type(s); depth++; }
      open(o == 0x02 ? fBlock : fLoop, s.np, s.params, s.nr, s.results, was_dead); break;
    }
    case 0x04: {
      const Shape s = shape(); pop(kI32); pop_all(s.params, s.np);
      if (!was_dead) { op(o); block_type(s); depth++; }
      open(fIf, s.np, s.params, s.nr, s.results, was_dead); break;
    }
    case 0x05: {
      Frame &f = top(); if (f.kind != fIf) bad("else does not match an if at %u", r.pos());
      check_results(f); reset(f); forget(f.facts);
      if (!f.outer_dead) op(0x05);
      f.kind = fElse; f.dead = f.outer_dead; f.any = false; push_all(f.params, f.np); break;
    }
    case 0x06: { const Shape s = shape(); pop_all(s.params, s.np); open_try(fTry, s, 0, was_dead); break; }
    case 0x07: case 0x19: {
      Frame &f = top(); if (f.kind != fTry && f.kind != fCatch) bad("catch does not match a try at %u", r.pos());
      const uint32_t t = o == 0x07 ? tag_index() : 0;
      check_results(f); reset(f); forget(f.facts);
      if (!f.outer_dead) { if (f.kind == fTry) handle(f); else end_clause(f); }
      if (o == 0x07) {
        if (!f.outer_dead) { has_tag(f, t); op(0x04); op(0x40); depth++; values_of(f, t); }
        f.kind = fCatch; f.dead = f.outer_dead; f.any = false; push_all(m.params(m.tags[t]), m.functypes[m.tags[t]].np);
      } else { f.kind = fCatchAll; f.dead = f.outer_dead; f.any = false; }
      break;
    }
    case 0x18: { // delegate: the exception goes to the handler of an outer try, past those between
      const uint32_t l = r.u32(); Frame f = top();
      if (f.kind != fTry) bad("delegate does not match a try at %u", r.pos());
      if (l + 1 >= frames.size()) bad("unknown label %u at %u", l, r.pos());
      check_results(f);
      if (!f.outer_dead) {
        op(0x0b); code.op(0x0c, 1); op(0x0b); depth -= 2;
        size_t k = frames.size() - 2 - l;
        while (k > 0 && frames[k].kind != fTry && frames[k].kind != fTryTable) k--;
        if (k > 0) code.op(0x0c, depth - frames[k].handler);
        else { put(quick(kI32)); code.op(0x0c, trap_label(kTraps)); }
        op(0x0b); depth--;
        release(f.hdr, kI32); release(f.exn, kI32);
      }
      reset(f); forget(f.facts); frames.pop_back(); push_all(f.results, f.nr); break;
    }
    case 0x09: {
      Frame &f = label(r.u32()); if (f.kind != fCatch && f.kind != fCatchAll) bad("invalid rethrow label at %u", r.pos());
      get(f.exn); call(hThrowRef); op(0x00); calls = true; dead(); break;
    }
    case 0x08: {
      const uint32_t t = tag_index(), type = m.tags[t]; const uint32_t np = m.functypes[type].np; const Type *p = m.params(type);
      pop_all(p, np); calls = true;
      std::vector<uint32_t> l(np); uint32_t bytes = 0;
      for (uint32_t i = np; i-- > 0;) { l[i] = temp(p[i]); put(l[i]); bytes += slotBytes(p[i]); }
      const uint32_t buffer = quick(kI32), room = (bytes + 15) & ~15u;
      gget(1); if (room) { i32c(room); op(0x6b); tee(buffer); code.op(0x24, 1); } else put(buffer);
      uint32_t place = 0;
      for (uint32_t i = 0; i < np; i++) { get(buffer); get(l[i]); store(p[i], place); place += slotBytes(p[i]); release(l[i], p[i]); }
      gget(global(m.layout.tags + t)); get(buffer); call(hThrow); op(0x00); dead(); break;
    }
    case 0x0a: { pop(kExnRef); non_null(kTrapRethrow); call(hThrowRef); op(0x00); calls = true; dead(); break; }
    case 0x1f: {
      const Shape s = shape(); const uint32_t clauses = r.pos();
      for (uint32_t n = r.u32(); n > 0; n--) {
        const uint8_t kind = r.u8(); if (kind > 3) bad("malformed catch clause at %u", r.pos());
        const uint32_t t = kind < 2 ? tag_index() : 0; Frame &f = label(r.u32());
        uint32_t want; const Type *to = label_types(f, want);
        const uint32_t np = kind < 2 ? m.functypes[m.tags[t]].np : 0;
        if (want != np + (kind & 1)) bad("type mismatch at %u: a catch clause gives other values than its label takes", r.pos());
        for (uint32_t i = 0; i < want; i++) if (!subtype(m, i < np ? m.params(m.tags[t])[i] : Type(kRef | kHExn), to[i])) bad("type mismatch at %u: a catch clause gives other values than its label takes", r.pos());
        f.branched = true;
      }
      pop_all(s.params, s.np); open_try(fTryTable, s, clauses, was_dead); break;
    }
    case 0x0b: end(); break;
    case 0x0c: { Frame &f = label(r.u32()); uint32_t n; const Type *t = label_types(f, n); pop_all(t, n); code.op(0x0c, to(f)); dead(); break; }
    case 0x0d: { Frame &f = label(r.u32()); uint32_t n; const Type *t = label_types(f, n); pop(kI32); pop_all(t, n); code.op(0x0d, to(f)); push_all(t, n); break; }
    case 0x0e: {
      const uint32_t n = r.u32(); if (n > uint32_t(r.end - r.p)) bad("unexpected end");
      if (n > 65520) bad("br_table of %u labels is over the limit", n);
      pop(kI32); op(0x0e); code.u32(n);
      uint32_t arity = 0; std::vector<Val> have;
      const Reader start = r;
      for (uint32_t i = 0; i < n; i++) r.u32();
      { const Frame &f = label(r.u32()); label_types(f, arity); }
      const Reader after = r; r = start;
      for (uint32_t i = 0; i <= n; i++) {
        Frame &f = label(r.u32()); uint32_t k; const Type *t = label_types(f, k);
        if (k != arity) bad("type mismatch at %u: br_table labels have different numbers of values", r.pos());
        if (k) { // the operands stay as they are for the next label
          for (uint32_t j = k; j-- > 0;) have.push_back(pop(t[j]));
          for (; !have.empty(); have.pop_back()) stack.push_back(have.back());
        }
        code.u32(to(f));
      }
      r = after; dead(); break;
    }
    case 0x0f: { Frame &f = frames.front(); pop_all(f.results, f.nr); code.op(0x0c, to(f)); dead(); break; }
    case 0x10: {
      const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u at %u", f, r.pos());
      const uint32_t t = m.funcs[f]; arguments(t); calls = true;
      if (f < m.nfi) { gget(global(m.layout.funcs + f)); call_by_place(t); } else code.op(0x10, defined + f - m.nfi);
      give(t); break;
    }
    case 0x11: { const uint32_t t = r.u32(), x = r.u32(); indirect_target(t, x); arguments(t); call_by_place(t); give(t); break; }
    case 0x12: { const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u at %u", f, r.pos()); arguments(m.funcs[f]); tail(m.funcs[f], f, in_tail ? temp(kI32) : 0); break; }
    case 0x13: { const uint32_t t = r.u32(), x = r.u32(); indirect_target(t, x); const uint32_t l = temp(kI32); put(l); arguments(t); tail(t, -1, l); break; }
    case 0x14: case 0x15: {
      const uint32_t t = r.u32(); if (t >= m.functypes.size()) bad("unknown type %u at %u", t, r.pos());
      const Val v = pop(kRef | kNull | t);
      if (v.type & kNull) non_null(kTrapNullRef);
      if (o == 0x14) { arguments(t); call_by_place(t); give(t); }
      else { const uint32_t l = temp(kI32); put(l); arguments(t); tail(t, -1, l); }
      break;
    }
    case 0x1a: pop_any(); op(o); break;
    case 0x1b: {
      pop(kI32); const Val b = pop_any(), a = pop_any();
      if (isRef(a.type) || isRef(b.type)) bad("type mismatch at %u: select without a type takes no references", r.pos());
      if (a.type != b.type && a.type != kBot && b.type != kBot) mismatch(a.type, b.type);
      op(o); push(a.type == kBot ? b.type : a.type); break;
    }
    case 0x1c: { if (r.u32() != 1) bad("invalid result arity of select at %u", r.pos()); const Type t = read_type(m, r); pop(kI32); pop(t); pop(t); op(0x1b); push(t); break; }
    case 0x20: {
      const uint32_t l = r.u32(); if (l >= locals.size()) bad("unknown local %u at %u", l, r.pos());
      if (!set[l]) bad("uninitialized local %u at %u", l, r.pos());
      const uint32_t from = code.n; get(l); push_simple(locals[l], 2, l, changes[l], 0, from); break;
    }
    case 0x21: case 0x22: {
      const uint32_t l = r.u32(); if (l >= locals.size()) bad("unknown local %u at %u", l, r.pos());
      const Val v = pop(locals[l]); code.op(o, l);
      const Fact *f = current(v) && v.a != l ? known(v.a) : nullptr; const Fact same = f ? *f : Fact{};
      if (!(v.is == 2 && v.a == l && current(v))) { changed(l); if (f && !was_dead) learn(l, same.memory, same.end); }
      if (!set[l]) { set[l] = true; inits.push_back(l); }
      if (o == 0x22) { Val w; w.type = locals[l]; w.is = 2; w.a = l; w.b = changes[l]; stack.push_back(w); }
      break;
    }
    case 0x23: case 0x24: {
      const uint32_t g = r.u32(); if (g >= m.globals.size()) bad("unknown global %u at %u", g, r.pos());
      const Global &x = m.globals[g]; const uint32_t k = global(m.layout.globals + g);
      if (o == 0x23) { gget(k); if (x.cell) load(x.type, 0); push(x.type); break; }
      if (!x.mut) bad("global %u is immutable at %u", g, r.pos());
      const Val v = pop(x.type);
      if (x.cell) { under(v, [&] { gget(k); }); store(x.type, 0); } else code.op(0x24, k);
      break;
    }
    case 0x25: { // table.get
      const uint32_t t = r.u32(); if (t >= m.tables.size()) bad("unknown table %u at %u", t, r.pos());
      element(pop(m.tables[t].lim.is64 ? kI64 : kI32), t); mem(0x28, 2, 0); push(m.tables[t].type); break;
    }
    case 0x26: {
      const uint32_t t = r.u32(); if (t >= m.tables.size()) bad("unknown table %u at %u", t, r.pos());
      const Val v = pop(m.tables[t].type); pop(m.tables[t].lim.is64 ? kI64 : kI32);
      if (m.tables[t].lim.is64) under(v, [&] { narrow(); });
      gget(global(m.layout.inst)); i32c(t); call(hTableSet); break;
    }
    case 0x28: load_instruction(2, 4, kI32, &o, 1); break;
    case 0x29: load_instruction(3, 8, kI64, &o, 1); break;
    case 0x2a: load_instruction(2, 4, kF32, &o, 1); break;
    case 0x2b: load_instruction(3, 8, kF64, &o, 1); break;
    case 0x2c: case 0x2d: load_instruction(0, 1, kI32, &o, 1); break;
    case 0x2e: case 0x2f: load_instruction(1, 2, kI32, &o, 1); break;
    case 0x30: case 0x31: load_instruction(0, 1, kI64, &o, 1); break;
    case 0x32: case 0x33: load_instruction(1, 2, kI64, &o, 1); break;
    case 0x34: case 0x35: load_instruction(2, 4, kI64, &o, 1); break;
    case 0x36: store_instruction(2, 4, kI32, &o, 1); break;
    case 0x37: store_instruction(3, 8, kI64, &o, 1); break;
    case 0x38: store_instruction(2, 4, kF32, &o, 1); break;
    case 0x39: store_instruction(3, 8, kF64, &o, 1); break;
    case 0x3a: store_instruction(0, 1, kI32, &o, 1); break;
    case 0x3b: store_instruction(1, 2, kI32, &o, 1); break;
    case 0x3c: store_instruction(0, 1, kI64, &o, 1); break;
    case 0x3d: store_instruction(1, 2, kI64, &o, 1); break;
    case 0x3e: store_instruction(2, 4, kI64, &o, 1); break;
    case 0x3f: case 0x40: {
      const uint32_t x = r.u32(); if (x >= m.memories.size()) bad("unknown memory %u at %u", x, r.pos());
      const bool w = m.memories[x].is64;
      if (o == 0x3f) { if (m.memories[x].shared) seen(x); gget(mem_size(x)); i32c(16); op(0x76); if (w) op(0xad); }
      else { pop(index_type(x)); if (w) narrow(); gget(global(m.layout.inst)); i32c(x); call(hGrow); if (w) op(0xac); }
      push(index_type(x)); break;
    }
    case 0x41: { const int32_t v = r.s32(); const uint32_t from = code.n; copy(at); push_simple(kI32, 1, 0, 0, v, from); break; }
    case 0x42: { const int64_t v = r.s64(); const uint32_t from = code.n; copy(at); push_simple(kI64, 1, 0, 0, v, from); break; }
    case 0x43: { r.skip(4); const uint32_t from = code.n; copy(at); push_simple(kF32, 1, 0, 0, 0, from); break; }
    case 0x44: { r.skip(8); const uint32_t from = code.n; copy(at); push_simple(kF64, 1, 0, 0, 0, from); break; }
    case 0x6d: case 0x6e: case 0x6f: case 0x70: case 0x7f: case 0x80: case 0x81: case 0x82: divide(o); break;
    case 0xa8: case 0xa9: case 0xaa: case 0xab: case 0xae: case 0xaf: case 0xb0: case 0xb1: truncate(o); break;
    case 0xd0: { const Type h = read_heap(m, r); const uint32_t from = code.n; i32c(0); push_simple(kRef | kNull | h, 1, 0, 0, 0, from); break; }
    case 0xd1: { const Val v = pop_any(); if (v.type != kBot && !isRef(v.type)) bad("type mismatch at %u: ref.is_null of a number", r.pos()); op(0x45); push(kI32); break; }
    case 0xd2: {
      const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u at %u", f, r.pos());
      if (!m.declared[f]) bad("undeclared function reference %u at %u", f, r.pos());
      reference(f); push(kRef | m.funcs[f]); break;
    }
    case 0xd4: {
      const Val v = pop_any(); if (v.type != kBot && !isRef(v.type)) bad("type mismatch at %u: ref.as_non_null of a number", r.pos());
      non_null(kTrapNullRef); push(v.type == kBot ? Type(kRef | kHBot) : v.type & ~kNull); break;
    }
    case 0xd5: case 0xd6: { // br_on_null, br_on_non_null
      Frame &f = label(r.u32()); uint32_t n; const Type *t = label_types(f, n);
      const Val v = pop_any(); if (v.type != kBot && !isRef(v.type)) bad("type mismatch at %u: a branch on a number as a reference", r.pos());
      const uint32_t l = temp(kI32); const Type some = v.type == kBot ? Type(kRef | kHBot) : v.type & ~kNull;
      if (o == 0xd5) {
        put(l); get(l); op(0x45); pop_all(t, n); code.op(0x0d, to(f)); get(l); push_all(t, n); push(some);
      } else {
        if (n == 0 || !isRef(t[n - 1])) bad("type mismatch at %u: the label takes no reference", r.pos());
        if (!subtype(m, some, t[n - 1])) mismatch(t[n - 1], some);
        tee(l); get(l); pop_all(t, n - 1); code.op(0x0d, to(f)); op(0x1a); push_all(t, n - 1);
      }
      release(l, kI32); break;
    }
    case 0xfb: case 0xd3: bad("garbage-collected types are not supported (at %u)", r.pos());
    case 0xfc: bulk(r.u32(), at); break;
    case 0xfd: vector(r.u32(), at); break;
    case 0xfe: atomic(r.u32(), at); break;
    default: {
      if (o < 0x45 || o > 0xc4) bad("illegal opcode 0x%x at %u", o, r.pos());
      const Sig s = plain(o); if (s.b) pop(s.b); pop(s.a); op(o); push(s.r);
    }
  }
}

void Translator::body(uint32_t index) {
  function = index; in_tail = body_function[index] != 0;
  const uint32_t type = m.funcs[index]; const FuncType &t = m.functypes[type];
  code.n = 0; stack.clear(); frames.clear(); locals.assign(m.params(type), m.params(type) + t.np); set.assign(t.np, true);
  inits.clear(); facts.clear(); fact_before.clear(); temps.clear(); ntemps = 0; for (auto &f : free_temps) f.clear();
  memset(scratch, 0, sizeof scratch); change = 0; floor = 0; calls = false; sp = 0; used = traps = sites = 0;
  const uint32_t groups = r.u32(), groups_at = r.pos(); uint64_t count = t.np;
  for (uint32_t i = 0; i < groups; i++) {
    const uint32_t n = r.u32(); const Type v = read_type(m, r); count += n;
    if (count > 50000) bad("local count too large");
    locals.insert(locals.end(), n, v); set.insert(set.end(), n, !isRef(v) || (v & kNull));
  }
  const uint32_t n = uint32_t(locals.size());
  changes.assign(n, 0); if (fact_of.size() < n) fact_of.resize(n); std::fill(fact_of.begin(), fact_of.begin() + n, 0);
  depth = 1;
  open(fFunction, 0, nullptr, t.nr, m.results(type), false);
  while (!frames.empty()) {
    const uint32_t at = r.pos(), had = code.n; const bool skip = top().dead; const uint32_t was = depth;
    const uint8_t o = r.u8();
    instruction(o, at);
    // What is never reached is checked, not written; the ends of blocks write by themselves
    if (skip && o != 0x0b && o != 0x05 && o != 0x07 && o != 0x19 && o != 0x18) { code.n = had; depth = was; }
  }
  if (!r.done()) bad("operators remaining after end of function at %u", r.pos());
  finish(type, groups_at, groups);
}

// Writes the function around `code`: its locals, the blocks that its traps end, the count of its depth
void Translator::finish(uint32_t type, uint32_t, uint32_t) {
  const FuncType &t = m.functypes[type];
  if (calls) trap_label(kTrapStack);
  const uint32_t l = calls ? sp ? sp - 1 : quick(kI32) : 0;
  whole.n = 0;
  uint32_t groups = 0;
  const auto runs = [&](bool write) {
    const uint32_t n = uint32_t(locals.size()), all = n + ntemps;
    for (uint32_t i = t.np; i < all;) {
      const uint8_t v = i < n ? lowered(locals[i]) : temps[i - n]; uint32_t e = i;
      while (e < all && (e < n ? lowered(locals[e]) : temps[e - n]) == v) e++;
      if (write) { whole.u32(e - i); whole.u8(v); } else groups++;
      i = e;
    }
  };
  runs(false); whole.u32(groups); runs(true);
  if (locals.size() + ntemps > 50000) bad("function %u has too many locals", function);
  for (uint32_t k = traps; k > 0; k--) { whole.u8(0x02); whole.u8(0x40); }
  uint32_t frame = 0;
  if (calls) {
    // As the kernel counts it: 1, and 1 more for each 16 locals; some are its own
    frame = ((uint32_t(locals.size()) + ntemps + 24) / 16 + 1) * kUnit; if (frame > 60000) frame = 60000;
    whole.op(0x23, 1); whole.u8(0x41); whole.s64(frame); whole.u8(0x6b); whole.op(0x22, l);
    whole.op(0x23, global(m.layout.stack)); whole.u8(0x49); whole.op(0x0d, kTrapStack - 1);
    whole.op(0x20, l); whole.op(0x24, 1);
  }
  const bool own_block = traps || calls;
  if (own_block) {
    whole.u8(0x02);
    if (t.nr == 0) whole.u8(0x40); else if (t.nr == 1) whole.u8(lowered(m.results(type)[0])); else whole.s64(no_params[type]);
  }
  whole.bytes(code.at, code.n);
  if (own_block) {
    whole.u8(0x0b);
    if (calls) { if (sp) whole.op(0x20, l); else whole.op(0x23, 1); whole.u8(0x41); whole.s64(frame); whole.u8(0x6a); whole.op(0x24, 1); }
    if (traps) whole.u8(0x0f);
    for (uint32_t k = 1; k <= traps; k++) {
      whole.u8(0x0b);
      if (k < 32 && !(used >> k & 1) && k <= kTraps) continue;
      if (k == kTraps) { whole.op(0x20, scratch[0] - 1); whole.op(0x08, 0); continue; } // a delegated exception that nobody here handles
      whole.u8(0x41); whole.s64(k > kTraps ? uint32_t(kTrapMemory) : k); whole.op(0x10, hTrap); whole.u8(0x00);
    }
  }
  whole.u8(0x0b);
  if (whole.n > 7654321) bad("function %u is too large", function);
  out.u32(whole.n); out.bytes(whole.at, whole.n);
}

// ---- functions of our own; `code` holds one's bytes from its locals on ----
void Translator::own_function(std::initializer_list<std::pair<uint32_t, uint8_t>> l) {
  code.n = 0; code.u32(uint32_t(l.size())); for (const auto &x : l) { code.u32(x.first); code.u8(x.second); }
}
void Translator::close_function() { op(0x0b); out.u32(code.n); out.bytes(code.at, code.n); }

// An imported function that is none of ours: its arguments go to a buffer, and its results come from there
void Translator::host_function(uint32_t f) {
  const uint32_t t = m.funcs[f]; const FuncType &x = m.functypes[t];
  uint32_t a = 0, b = 0;
  for (uint32_t i = 0; i < x.np; i++) a += slotBytes(m.params(t)[i]);
  for (uint32_t i = 0; i < x.nr; i++) b += slotBytes(m.results(t)[i]);
  const uint32_t room = ((a > b ? a : b) + 15) & ~15u, l = x.np;
  own_function({{1, 0x7f}});
  gget(1); i32c(room); op(0x6b); tee(l); code.op(0x24, 1);
  a = 0; for (uint32_t i = 0; i < x.np; i++) { const Type v = m.params(t)[i]; get(l); get(i); store(v, a); a += slotBytes(v); }
  gget(global(m.layout.inst)); mem(0x28, 2, 4); mem(0x28, 2, 4 * f); get(l); call(hHost);
  b = 0; for (uint32_t i = 0; i < x.nr; i++) { const Type v = m.results(t)[i]; get(l); load(v, b); b += slotBytes(v); }
  get(l); i32c(room); op(0x6a); code.op(0x24, 1);
  close_function();
}

// Calls the function at a place in the table with arguments from a buffer. The one for tail calls leaves the buffer alone if another waits in it
void Translator::thunk(uint32_t t, bool tail) {
  const FuncType &x = m.functypes[t];
  code.n = 0; code.u32(x.nr);
  for (uint32_t i = 0; i < x.nr; i++) { code.u32(1); code.u8(lowered(m.results(t)[i])); }
  uint32_t a = 0; for (uint32_t i = 0; i < x.np; i++) { const Type v = m.params(t)[i]; get(1); load(v, a); a += slotBytes(v); }
  get(0); code.op(0x11, t); code.u8(0);
  for (uint32_t i = x.nr; i-- > 0;) put(2 + i);
  if (tail) { get(1); i32c(kTailValues); op(0x6b); mem(0x28, 2, kTailTarget); op(0x45); op(0x04); op(0x40); }
  a = 0; for (uint32_t i = 0; i < x.nr; i++) { const Type v = m.results(t)[i]; get(1); get(2 + i); store(v, a); a += slotBytes(v); }
  if (tail) op(0x0b);
  close_function();
}

// A function with tail calls: runs its code, then what each tail call left, one after the other
void Translator::drive(uint32_t f) {
  const uint32_t t = m.funcs[f]; const FuncType &x = m.functypes[t]; const uint32_t cell = x.np, target = x.np + 1;
  code.n = 0; code.u32(1 + x.nr); code.u32(2); code.u8(0x7f);
  for (uint32_t i = 0; i < x.nr; i++) { code.u32(1); code.u8(lowered(m.results(t)[i])); }
  const uint32_t frame = 4 * kUnit;
  op(0x02); op(0x40);
  gget(1); i32c(frame); op(0x6b); tee(target); gget(global(m.layout.stack)); op(0x49); code.op(0x0d, 0);
  get(target); code.op(0x24, 1);
  for (uint32_t i = 0; i < x.np; i++) get(i);
  code.op(0x10, body_function[f]);
  for (uint32_t i = x.nr; i-- > 0;) put(x.np + 2 + i);
  gget(global(m.layout.inst)); mem(0x28, 2, 0); tee(cell); mem(0x28, 2, kTailTarget); tee(target);
  op(0x04); op(0x40); op(0x03); op(0x40);
  get(cell); i32c(0); mem(0x36, 2, kTailTarget);
  get(target); get(cell); i32c(kTailValues); op(0x6a); get(cell); mem(0x28, 2, kTailThunk); code.op(0x11, t_enter); op(0);
  get(cell); mem(0x28, 2, kTailTarget); tee(target); code.op(0x0d, 0); op(0x0b);
  uint32_t a = kTailValues; for (uint32_t i = 0; i < x.nr; i++) { const Type v = m.results(t)[i]; get(cell); load(v, a); put(x.np + 2 + i); a += slotBytes(v); }
  op(0x0b);
  gget(1); i32c(frame); op(0x6a); code.op(0x24, 1);
  for (uint32_t i = 0; i < x.nr; i++) get(x.np + 2 + i);
  op(0x0f); op(0x0b);
  i32c(kTrapStack); call(hTrap); op(0x00);
  close_function();
}

// Slots 0 and 1: (which, where, size) after a memory or table moved or grew
void Translator::setters() {
  for (int tables = 0; tables < 2; tables++) {
    own_function({});
    const uint32_t n = uint32_t(tables ? m.tables.size() : m.memories.size());
    for (uint32_t i = 0; i < n; i++) {
      get(0); i32c(i); op(0x46); op(0x04); op(0x40);
      get(1); code.op(0x24, tables ? tab_base(i) : mem_base(i)); get(2); code.op(0x24, tables ? tab_size(i) : mem_size(i));
      if (!tables) for (uint32_t b = 4; b <= 8; b += 4) { get(2); i32c(b - 1); op(0x6b); i32c(0); get(2); op(0x1b); code.op(0x24, mem_limit(i, b)); }
      op(0x0b);
    }
    close_function();
  }
  // cwasm_init: every global from where its argument points; gives where the table slots begin
  own_function({});
  uint32_t k = 0;
  const auto from = [&](Type t) { get(0); load(t, m.layout.at[k]); code.op(0x24, global(k)); k++; };
  while (k < m.layout.globals) from(kI32);
  for (const Global &g : m.globals) from(g.cell ? Type(kI32) : g.type);
  gget(0);
  close_function();
}

void Translator::run() {
  one[0] = kI32; one[1] = kI64; one[2] = kF32; one[3] = kF64; one[4] = kV128; one[5] = kFuncRef; one[6] = kExternRef; one[7] = kExnRef;
  const uint32_t nf = uint32_t(m.funcs.size()), own = nf - m.nfi;
  std::vector<uint32_t> bodies; // the functions with tail calls
  body_function.assign(nf, 0);
  for (uint32_t f = m.nfi; f < nf; f++) if (tail_calls[f]) bodies.push_back(f);
  // The same again for a module that was translated before
  for (auto &t : m.tail_body) t = 0;
  for (uint32_t f = m.nfi; f < nf; f++) if (!m.declared[f] && f != m.start) m.slot[f] = 0;
  while (!m.thunks.empty() && !m.thunks.back().enter) m.thunks.pop_back();
  for (auto &t : m.thunks) t.tail = 0;
  // Slots after those `parse` gave: the thunks for tail calls, then the functions' code
  uint32_t slots = kFirstSlot + m.nfi + uint32_t(m.slot_funcs.size());
  for (auto &t : m.thunks) t.enter = t.enter ? slots++ : 0;
  std::vector<uint32_t> extra_slots;
  if (!bodies.empty()) {
    m.has_tail = true;
    for (uint32_t t = 0; t < m.functypes.size(); t++) if (tail_types[t]) {
      bool found = false; for (auto &x : m.thunks) if (x.type == t) { x.tail = 1; found = true; }
      if (!found) m.thunks.push_back({t, 0, 1});
    }
    for (auto &t : m.thunks) if (t.tail) t.tail = slots++;
    // A tail call names its target by its place, so each function called by one has a place
    for (uint32_t f = m.nfi; f < nf; f++) if (!m.slot[f]) { m.slot[f] = slots++; extra_slots.push_back(f); }
    for (uint32_t f : bodies) m.tail_body[f] = slots++;
  }

  static const uint8_t magic[8] = {0, 'a', 's', 'm', 1, 0, 0, 0}; out.bytes(magic, 8);
  Out s; const auto section = [&](uint8_t id) { out.u8(id); out.u32(s.n); out.bytes(s.at, s.n); s.n = 0; };
  { Out d; d.u32(0); d.u32(0); d.u32(slots); d.u32(0); s.text("dylink.0"); s.u8(1); s.u32(d.n); s.bytes(d.at, d.n); section(0); }

  // Types: the module's in their order, then ours
  Out types; uint32_t ntypes = 0;
  const auto begin = [&] { types.u8(0x60); return ntypes++; };
  const auto list = [&](const Type *t, uint32_t n) { types.u32(n); for (uint32_t i = 0; i < n; i++) types.u8(lowered(t[i])); };
  for (uint32_t t = 0; t < m.functypes.size(); t++) { begin(); list(m.params(t), m.functypes[t].np); list(m.results(t), m.functypes[t].nr); }
  no_params.assign(m.functypes.size(), 0);
  for (uint32_t t = 0; t < m.functypes.size(); t++) if (m.functypes[t].nr > 1) {
    if (m.functypes[t].np == 0) no_params[t] = t; else { no_params[t] = begin(); list(nullptr, 0); list(m.results(t), m.functypes[t].nr); }
  }
  static const Type i32s[6] = {kI32, kI32, kI32, kI32, kI32, kI32};
  t_init = begin(); list(i32s, 1); list(i32s, 1);
  t_setter = begin(); list(i32s, 3); list(nullptr, 0);
  t_enter = begin(); list(i32s, 2); list(nullptr, 0);
  t_exn = begin(); list(i32s, 1); list(nullptr, 0);
  uint32_t helper_type[kHelpers];
  for (int h = 0; h < kHelpers; h++) {
    Type a[2][8]; uint32_t n[2] = {0, 0}; int side = 0;
    for (const char *c = helpers[h].type; *c; c++) { if (*c == ':') side = 1; else a[side][n[side]++] = *c == 'I' ? kI64 : kI32; }
    helper_type[h] = begin(); list(a[0], n[0]); list(a[1], n[1]);
  }
  s.u32(ntypes); s.bytes(types.at, types.n); section(1);

  s.u32(kHelpers + 4 + (with_tags ? 1 : 0));
  for (int h = 0; h < kHelpers; h++) { s.text("env"); s.text(helpers[h].name); s.u8(0); s.u32(helper_type[h]); }
  s.text("env"); s.text("memory"); s.u8(2); s.u8(0); s.u32(0);
  s.text("env"); s.text("__indirect_function_table"); s.u8(1); s.u8(0x70); s.u8(0); s.u32(0);
  s.text("env"); s.text("__table_base"); s.u8(3); s.u8(0x7f); s.u8(0);
  s.text("env"); s.text("__stack_pointer"); s.u8(3); s.u8(0x7f); s.u8(1);
  if (with_tags) { s.text("env"); s.text("__cpp_exception"); s.u8(4); s.u8(0); s.u32(t_exn); }
  section(2);

  // Functions: the helpers, the module's own, those that call imports, thunks, setters, cwasm_init, the code of those with tail calls
  defined = kHelpers;
  const uint32_t hosts = defined + own, first_thunk = hosts + m.nfi; uint32_t nthunks = 0;
  for (const auto &t : m.thunks) nthunks += (t.enter != 0) + (t.tail != 0);
  const uint32_t set0 = first_thunk + nthunks, init = set0 + 2, first_body = init + 1;
  for (size_t i = 0; i < bodies.size(); i++) body_function[bodies[i]] = first_body + uint32_t(i);
  const uint32_t nout = own + m.nfi + nthunks + 3 + uint32_t(bodies.size());
  s.u32(nout);
  for (uint32_t f = m.nfi; f < nf; f++) s.u32(m.funcs[f]);
  for (uint32_t f = 0; f < m.nfi; f++) s.u32(m.funcs[f]);
  for (uint32_t i = 0; i < nthunks; i++) s.u32(t_enter);
  s.u32(t_setter); s.u32(t_setter); s.u32(t_init);
  for (uint32_t f : bodies) s.u32(m.funcs[f]);
  section(3);

  s.u32(m.layout.count);
  const auto variable = [&](Type t) {
    s.u8(lowered(t)); s.u8(1);
    switch (lowered(t)) {
      case 0x7f: s.u8(0x41); s.u8(0); break; case 0x7e: s.u8(0x42); s.u8(0); break;
      case 0x7d: { const uint8_t z[5] = {0x43}; s.bytes(z, 5); break; } case 0x7c: { const uint8_t z[9] = {0x44}; s.bytes(z, 9); break; }
      default: { const uint8_t z[18] = {0xfd, 0x0c}; s.bytes(z, 18); }
    }
    s.u8(0x0b);
  };
  for (uint32_t k = 0; k < m.layout.globals; k++) variable(kI32);
  for (const Global &g : m.globals) variable(g.cell ? Type(kI32) : g.type);
  section(6);
  id_global.assign(m.functypes.size(), 0);
  for (size_t i = 0; i < m.long_ids.size(); i++) id_global[m.long_ids[i]] = global(m.layout.ids + uint32_t(i));

  s.u32(1); s.text("cwasm_init"); s.u8(0); s.u32(init); section(7);

  s.u32(1); s.u32(0); s.u8(0x23); s.u32(0); s.u8(0x0b); s.u32(slots);
  s.u32(set0); s.u32(set0 + 1);
  for (uint32_t f = 0; f < m.nfi; f++) s.u32(hosts + f);
  for (uint32_t f : m.slot_funcs) s.u32(defined + f - m.nfi);
  uint32_t k = first_thunk;
  for (const auto &t : m.thunks) if (t.enter) s.u32(k++);
  for (const auto &t : m.thunks) if (t.tail) s.u32(k++);
  for (uint32_t f : extra_slots) s.u32(defined + f - m.nfi);
  for (uint32_t f : bodies) s.u32(body_function[f]);
  section(9);

  out.u8(10); const uint32_t size_at = out.gap(), from = out.n;
  out.u32(nout);
  // The function's code may be written elsewhere: those with tail calls come last
  Reader all{m.bytes, m.bytes + m.code_at, m.bytes + m.code_at + m.code_n}; std::vector<Reader> later;
  if (own) all.u32();
  for (uint32_t f = m.nfi; f < nf; f++) {
    const uint32_t n = all.u32(); if (n > uint32_t(all.end - all.p)) bad("unexpected end: function body size mismatch");
    if (n > 7654321) bad("function %u is over the size limit", f);
    r = {m.bytes, all.p, all.p + n}; all.p += n;
    if (body_function[f]) { later.push_back(r); drive(f); } else body(f);
  }
  if (own && !all.done()) bad("section size mismatch");
  if (tags_missing || tails_missing) return;
  for (uint32_t f = 0; f < m.nfi; f++) host_function(f);
  for (const auto &t : m.thunks) if (t.enter) thunk(t.type, false);
  for (const auto &t : m.thunks) if (t.tail) thunk(t.type, true);
  setters();
  for (size_t i = 0; i < bodies.size(); i++) { r = later[i]; body(bodies[i]); }
  out.fill(size_at, out.n - from);
}
} // namespace

std::vector<uint8_t> translate(Module &m) {
  bool tags = !m.tags.empty(); std::vector<bool> calls(m.funcs.size()), types(m.functypes.size());
  for (;;) {
    Out out; Translator t{m, out, tags, calls, types};
    out.need(m.size + m.size / 2 + 4096);
    t.run();
    if (!t.tags_missing && !t.tails_missing) return std::vector<uint8_t>(out.at, out.at + out.n);
    tags = tags || t.tags_missing;
    for (size_t i = 0; i < calls.size(); i++) if (t.tail_calls[i]) calls[i] = true;
    for (size_t i = 0; i < types.size(); i++) if (t.tail_types[i]) types[i] = true;
  }
}
} // namespace cwasm
