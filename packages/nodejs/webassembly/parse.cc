// SPDX-License-Identifier: MIT
// Everything of a module but its functions' code: read, checked and kept for `translate` and for its instances.
#include "translate.h"
#include <cstdarg>
#include <cstdio>
#include <unordered_map>

namespace cwasm {

void bad(const char *format, ...) {
  char text[256]; va_list args;
  va_start(args, format); vsnprintf(text, sizeof text, format, args); va_end(args);
  throw Error{text};
}

uint64_t Reader::uleb(int bits) {
  uint64_t out = 0;
  for (int shift = 0;; shift += 7) {
    if (p >= end) bad("unexpected end");
    const uint8_t b = *p++;
    out |= uint64_t(b & 0x7f) << shift;
    if (shift + 7 >= bits) {
      if (b & 0x80) bad("integer representation too long at %u", pos());
      if ((b & 0x7f) >> (bits - shift)) bad("integer too large at %u", pos());
      return out;
    }
    if (!(b & 0x80)) return out;
  }
}
int64_t Reader::sleb(int bits) {
  uint64_t out = 0;
  for (int shift = 0;; shift += 7) {
    if (p >= end) bad("unexpected end");
    const uint8_t b = *p++;
    out |= uint64_t(b & 0x7f) << shift;
    if (shift + 7 >= bits) {
      if (b & 0x80) bad("integer representation too long at %u", pos());
      const int rest = int8_t(b << 1) >> (bits - shift); // the sign, and what lies past the number's own bits
      if (rest != 0 && rest != -1) bad("integer too large at %u", pos());
      return bits - shift < 7 ? int64_t(out << (64 - bits)) >> (64 - bits) : int64_t(out);
    }
    if (!(b & 0x80)) return shift + 7 < 64 && (b & 0x40) ? int64_t(out | (~uint64_t(0) << (shift + 7))) : int64_t(out);
  }
}

namespace {

struct Parser {
  Module &m;
  Reader r;
  std::unordered_map<std::string, uint32_t> canon;
  std::vector<bool> named; // functions that something outside the code names
  uint32_t functions_with_code = 0;

  Bytes name() {
    const uint32_t n = r.u32(), at = r.pos();
    r.skip(n);
    const uint8_t *s = m.bytes + at, *e = s + n;
    while (s < e) {
      const uint32_t c = *s++;
      if (c < 0x80) continue;
      const int more = c >= 0xf0 && c < 0xf5 ? 3 : c >= 0xe0 && c < 0xf0 ? 2 : c >= 0xc2 && c < 0xe0 ? 1 : -1;
      if (more < 0 || e - s < more) bad("malformed UTF-8 encoding");
      if ((c == 0xe0 && s[0] < 0xa0) || (c == 0xed && s[0] > 0x9f) || (c == 0xf0 && s[0] < 0x90) || (c == 0xf4 && s[0] > 0x8f)) bad("malformed UTF-8 encoding");
      for (int i = 0; i < more; i++) if ((*s++ & 0xc0) != 0x80) bad("malformed UTF-8 encoding");
    }
    return {reinterpret_cast<const char *>(m.bytes + at), n};
  }

  uint32_t known_types() const { return types_end ? types_end : uint32_t(m.functypes.size()); }
  uint32_t types_end = 0; // while a group is read: the first index past it

  Type heap(int64_t h) {
    if (h >= 0) { if (h >= known_types()) bad("unknown type %lld", (long long)h); return Type(h); }
    switch (h) {
      case -0x10: return kHFunc;
      case -0x11: return kHExtern;
      case -0x17: return kHExn;
      case -0x0d: return kHNoFunc;
      case -0x0e: return kHNoExtern;
      case -0x0c: return kHNoExn;
      case -0x12: case -0x13: case -0x14: case -0x15: case -0x16: case -0x0f: bad("garbage-collected types are not supported");
      default: bad("malformed reference type");
    }
  }
  Type valtype() {
    const uint8_t b = r.u8();
    switch (b) {
      case 0x7f: case 0x7e: case 0x7d: case 0x7c: case 0x7b: return b;
      case 0x63: return kRef | kNull | heap(r.s33());
      case 0x64: return kRef | heap(r.s33());
      default:
        if (b < 0x69 || b > 0x74) bad("malformed value type 0x%x at %u", b, r.pos());
        return kRef | kNull | heap(int64_t(b) - 0x80);
    }
  }
  Type reftype() { const Type t = valtype(); if (!isRef(t)) bad("malformed reference type"); return t; }

  Limits limits(bool memory) {
    Limits l; const uint8_t flags = r.u8();
    if (flags & 8) bad("custom page sizes are not supported");
    if (flags > 7 || (!memory && (flags & 2))) bad(memory ? "malformed limits flags" : "malformed limits flags for a table");
    l.has_max = flags & 1; l.shared = flags & 2; l.is64 = flags & 4;
    l.min = l.is64 ? r.u64() : r.u32();
    if (l.has_max) l.max = l.is64 ? r.u64() : r.u32();
    if (l.shared && !l.has_max) bad("shared memory must have maximum");
    const uint64_t most = memory ? (l.is64 ? uint64_t(1) << 48 : 65536) : (l.is64 ? ~uint64_t(0) : 0xffffffffu);
    if (l.min > most || (l.has_max && l.max > most)) bad("%s size must be at most %s", memory ? "memory" : "table", memory ? "65536 pages (4GiB)" : "2^32-1");
    if (l.has_max && l.min > l.max) bad("size minimum must not be greater than maximum");
    return l;
  }
  Table table(bool imported) {
    Table t;
    if (!imported && r.p < r.end && *r.p == 0x40) {
      r.u8(); if (r.u8() != 0) bad("malformed table");
      t.type = reftype(); t.lim = limits(false); t.init = expression(t.type);
    } else {
      t.type = reftype(); t.lim = limits(false);
      if (!imported && !(t.type & kNull)) bad("type mismatch: a table of a non-nullable type needs an initial value");
    }
    if (t.lim.min > 10000000) bad("table of %llu elements is over the limit of 10000000", (unsigned long long)t.lim.min);
    return t;
  }
  Global global() { Global g; g.type = valtype(); const uint8_t mut = r.u8(); if (mut > 1) bad("malformed mutability"); g.mut = mut; g.cell = mut && isRef(g.type); return g; }
  uint32_t tag() {
    if (r.u8() != 0) bad("malformed tag attribute");
    const uint32_t t = r.u32(); if (t >= m.functypes.size()) bad("unknown type %u", t);
    if (m.functypes[t].nr) bad("non-empty tag result type");
    return t;
  }

  // Checks a constant expression and gives where it begins
  uint32_t expression(Type expected) {
    const uint32_t at = r.pos();
    std::vector<Type> stack;
    for (;;) {
      const uint8_t op = r.u8();
      const auto pop = [&](Type t) { if (stack.empty() || !subtype(m, stack.back(), t)) bad("type mismatch in a constant expression"); stack.pop_back(); };
      switch (op) {
        case 0x41: r.s32(); stack.push_back(kI32); break;
        case 0x42: r.s64(); stack.push_back(kI64); break;
        case 0x43: r.skip(4); stack.push_back(kF32); break;
        case 0x44: r.skip(8); stack.push_back(kF64); break;
        case 0x23: {
          const uint32_t g = r.u32();
          if (g >= m.globals.size()) bad("unknown global %u", g);
          if (m.globals[g].mut) bad("constant expression required: global %u is mutable", g);
          stack.push_back(m.globals[g].type); break;
        }
        case 0xd0: stack.push_back(kRef | kNull | heap(r.s33())); break;
        case 0xd2: { const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u", f); named[f] = true; stack.push_back(kRef | m.funcs[f]); break; }
        case 0x6a: case 0x6b: case 0x6c: pop(kI32); pop(kI32); stack.push_back(kI32); break;
        case 0x7c: case 0x7d: case 0x7e: pop(kI64); pop(kI64); stack.push_back(kI64); break;
        case 0xfd: if (r.u32() != 12) bad("constant expression required"); r.skip(16); stack.push_back(kV128); break;
        case 0xfb: bad("garbage-collected types are not supported");
        case 0x0b:
          pop(expected);
          if (!stack.empty()) bad("type mismatch in a constant expression");
          return at;
        default: bad(op > 0xd2 || (op > 0x1c && op < 0x20) ? "illegal opcode 0x%x" : "constant expression required, got opcode 0x%x", op);
      }
    }
  }

  static bool subtype(const Module &m, Type a, Type b) {
    if (a == b || a == kBot) return true;
    if (!isRef(a) || !isRef(b) || ((a & kNull) && !(b & kNull))) return false;
    const Type x = a & kHeap, y = b & kHeap;
    if (x == y) return true;
    if (!(x & kNamed)) return y & kNamed ? y == kHFunc : m.functypes[x].canon == m.functypes[y].canon;
    if (x == kHBot) return true;
    return x == kHNoFunc ? !(y & kNamed) || y == kHFunc : x == kHNoExtern ? y == kHExtern : x == kHNoExn && y == kHExn;
  }

  void describe(std::string &key, Type t, uint32_t group) {
    if (!isRef(t)) { key += char(t); return; }
    const Type h = t & kHeap;
    key += t & kNull ? 'n' : 'r';
    if (h & kNamed) key += char('0' + (h & 15));
    else if (h >= group) key += "i" + std::to_string(h - group) + ";";
    else key += "<" + m.keys[m.functypes[h].canon] + ">";
    if (key.size() > 1 << 16) bad("types nested too deeply");
  }
  void function_type(uint8_t form) {
    if (form == 0x4f) { if (r.u32() != 0) bad("garbage-collected types are not supported (a supertype)"); form = r.u8(); }
    if (form == 0x50 || form == 0x5e || form == 0x5f) bad("garbage-collected types are not supported");
    if (form != 0x60) bad("malformed type form 0x%x", form);
    FuncType t; t.at = uint32_t(m.types.size());
    t.np = r.u32(); if (t.np > 1000) bad("a function type has %u parameters, over the limit of 1000", t.np);
    for (uint32_t i = 0; i < t.np; i++) m.types.push_back(valtype());
    t.nr = r.u32(); if (t.nr > 1000) bad("a function type has %u results, over the limit of 1000", t.nr);
    for (uint32_t i = 0; i < t.nr; i++) m.types.push_back(valtype());
    m.functypes.push_back(t);
  }
  void type_section() {
    const uint32_t n = r.u32();
    for (uint32_t i = 0; i < n; i++) {
      const uint32_t group = uint32_t(m.functypes.size());
      uint8_t form = r.u8(); uint32_t members = 1;
      if (form == 0x4e) {
        members = r.u32(); types_end = group + members;
        if (types_end < group || types_end > 1000000) bad("too many types");
        for (uint32_t k = 0; k < members; k++) function_type(r.u8());
      } else { types_end = group + 1; function_type(form); }
      types_end = 0;
      std::string all;
      for (uint32_t t = group; t < group + members; t++) {
        const FuncType &f = m.functypes[t];
        all += "(";
        for (uint32_t k = 0; k < f.np + f.nr; k++) { if (k == f.np) all += ")"; describe(all, m.types[f.at + k], group); }
        all += f.nr ? "|" : ")|";
      }
      for (uint32_t t = group; t < group + members; t++) {
        FuncType &f = m.functypes[t];
        m.keys.push_back(members == 1 ? all : all + "#" + std::to_string(t - group));
        f.canon = canon.emplace(m.keys.back(), t).first->second;
        if (f.canon != t) { f.id = m.functypes[f.canon].id; m.keys.back().clear(); continue; }
        // Up to nine types fit in a number: a one, then three bits each, with 0 between parameters and results
        bool fits = f.np + f.nr <= 9 && members == 1; uint32_t id = 1;
        for (uint32_t k = 0; k <= f.np + f.nr && fits; k++) {
          if (k == f.np) { id <<= 3; }
          if (k == f.np + f.nr) break;
          const Type v = m.types[f.at + k];
          const uint32_t code = v == kFuncRef ? 6 : v == kExternRef ? 7 : isRef(v) ? 0 : 0x80 - v;
          if (code == 0) fits = false;
          id = id << 3 | code;
        }
        if (fits) f.id = id; else m.long_ids.push_back(t);
      }
    }
  }

  void import_section() {
    for (uint32_t n = r.u32(); n > 0; n--) {
      Import i; i.module = name(); i.name = name();
      const uint8_t kind = r.u8();
      switch (kind) {
        case 0: {
          const uint32_t t = r.u32(); if (t >= m.functypes.size()) bad("unknown type %u", t);
          i.index = uint32_t(m.funcs.size()); m.funcs.push_back(t); m.nfi++; break;
        }
        case 1: i.index = uint32_t(m.tables.size()); m.tables.push_back(table(true)); m.nti++; break;
        case 2: i.index = uint32_t(m.memories.size()); m.memories.push_back(limits(true)); m.nmi++; break;
        case 3: i.index = uint32_t(m.globals.size()); m.globals.push_back(global()); m.globals.back().cell = m.globals.back().mut; m.ngi++; break;
        case 4: i.index = uint32_t(m.tags.size()); m.tags.push_back(tag()); m.nxi++; break;
        default: bad("malformed import kind %u", kind);
      }
      i.kind = Kind(kind);
      m.imports.push_back(i);
    }
  }
  void export_section() {
    std::unordered_map<std::string, bool> seen;
    for (uint32_t n = r.u32(); n > 0; n--) {
      Export e; e.name = name();
      const uint8_t kind = r.u8(); e.index = r.u32();
      const size_t have[] = {m.funcs.size(), m.tables.size(), m.memories.size(), m.globals.size(), m.tags.size()};
      if (kind > 4) bad("malformed export kind");
      static const char *const kinds[] = {"function", "table", "memory", "global", "tag"};
      if (e.index >= have[kind]) bad("unknown %s %u", kinds[kind], e.index);
      e.kind = Kind(kind);
      if (!seen.emplace(std::string(e.name.at, e.name.n), true).second) bad("duplicate export name");
      if (kind == kFunc) named[e.index] = true;
      if (kind == kGlobal && m.globals[e.index].mut) m.globals[e.index].cell = true;
      m.exports.push_back(e);
    }
  }
  void element_section() {
    for (uint32_t n = r.u32(); n > 0; n--) {
      const uint32_t flags = r.u32();
      if (flags > 7) bad("malformed elements segment kind");
      Elem e; e.mode = !(flags & 1) ? 0 : flags & 2 ? 2 : 1; e.exprs = flags & 4; e.table = e.offset = 0; e.type = kFuncRef;
      if (e.mode == 0) {
        if (flags & 2) e.table = r.u32();
        if (e.table >= m.tables.size()) bad("unknown table %u", e.table);
        e.offset = expression(m.tables[e.table].lim.is64 ? kI64 : kI32);
      }
      if (flags & 3) { if (e.exprs) e.type = reftype(); else if (r.u8() != 0) bad("malformed element kind"); }
      else if (!e.exprs) e.type = kRef | kHFunc;
      if ((flags & 3) && !e.exprs) e.type = kRef | kHFunc;
      if (e.mode == 0 && !subtype(m, e.type, m.tables[e.table].type)) bad("type mismatch: elements of another type than their table's");
      e.n = r.u32(); e.items = r.pos();
      if (e.n > 10000000) bad("too many elements");
      if (e.exprs) for (uint32_t i = 0; i < e.n; i++) expression(e.type);
      else {
        e.funcs.reserve(e.n < size_t(r.end - r.p) ? e.n : 0);
        for (uint32_t i = 0; i < e.n; i++) { const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u", f); named[f] = true; e.funcs.push_back(f); }
      }
      m.elems.push_back(std::move(e));
    }
  }
  void data_section() {
    const uint32_t count = r.u32();
    if (m.data_count >= 0 && uint64_t(m.data_count) != count) bad("data count and data section have inconsistent lengths");
    for (uint32_t n = count; n > 0; n--) {
      const uint32_t flags = r.u32();
      if (flags > 2) bad("malformed data segment kind");
      Data d{}; d.active = flags != 1;
      if (flags == 2) d.memory = r.u32();
      if (d.active) { if (d.memory >= m.memories.size()) bad("unknown memory %u", d.memory); d.offset = expression(m.memories[d.memory].is64 ? kI64 : kI32); }
      d.n = r.u32(); d.at = r.pos(); r.skip(d.n);
      m.datas.push_back(d);
    }
  }

  void section(uint8_t id) {
    switch (id) {
      case 1: type_section(); break;
      case 2: import_section(); break;
      case 3:
        functions_with_code = r.u32();
        if (functions_with_code > 1000000) bad("too many functions");
        for (uint32_t n = functions_with_code; n > 0; n--) { const uint32_t t = r.u32(); if (t >= m.functypes.size()) bad("unknown type %u", t); m.funcs.push_back(t); }
        break;
      case 4: for (uint32_t n = r.u32(); n > 0; n--) m.tables.push_back(table(false)); break;
      case 5: for (uint32_t n = r.u32(); n > 0; n--) m.memories.push_back(limits(true)); break;
      case 13: for (uint32_t n = r.u32(); n > 0; n--) m.tags.push_back(tag()); break;
      case 6: for (uint32_t n = r.u32(); n > 0; n--) { Global g = global(); g.init = expression(g.type); m.globals.push_back(g); } break;
      case 7: export_section(); break;
      case 8: {
        const uint32_t f = r.u32(); if (f >= m.funcs.size()) bad("unknown function %u", f);
        if (m.functypes[m.funcs[f]].np || m.functypes[m.funcs[f]].nr) bad("start function must have type [] -> []");
        m.start = f; break;
      }
      case 9: element_section(); break;
      case 12: m.data_count = r.u32(); break;
      case 11: data_section(); break;
      default: break;
    }
  }

  void run() {
    static const uint8_t magic[8] = {0, 'a', 's', 'm', 1, 0, 0, 0};
    if (m.size < 4 || memcmp(m.bytes, magic, 4)) bad("magic header not detected (expected magic word 00 61 73 6d)");
    if (m.size < 8 || memcmp(m.bytes + 4, magic + 4, 4)) bad("unknown binary version (expected version 01 00 00 00)");
    const uint8_t *const file_end = m.bytes + m.size;
    // Code may come before or after what a section in between says, so all but the code is read here
    static const uint8_t rank[] = {0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 12, 13, 11, 6};
    int last = 0; bool code = false;
    r = {m.bytes, m.bytes + 8, file_end};
    while (r.p < file_end) {
      const uint8_t id = r.u8();
      const uint32_t n = r.u32();
      if (n > uint32_t(file_end - r.p)) bad("unexpected end: length out of bounds");
      const uint8_t *const section_end = r.p + n;
      r.end = section_end;
      if (id == 0) { name(); r.p = section_end; }
      else {
        if (id > 13) bad("malformed section id %u", id);
        if (rank[id] <= last) bad("unexpected section (out of order or twice)");
        last = rank[id];
        named.resize(m.funcs.size());
        if (id == 6 || id == 4 || id == 7 || id == 8 || id == 9) named.resize(m.funcs.size());
        if (id == 10) { code = true; m.code_at = r.pos(); m.code_n = n; Reader c = r; if (c.u32() != functions_with_code) bad("function and code section have inconsistent lengths"); r.p = section_end; }
        else section(id);
        if (r.p != section_end) bad("section size mismatch");
      }
      r.end = file_end;
    }
    if (!code && functions_with_code) bad("function and code section have inconsistent lengths");
    if (m.data_count > 0 && m.datas.size() != size_t(m.data_count)) bad("data count and data section have inconsistent lengths");
    if (m.memories.size() > 100) bad("too many memories");

    named.resize(m.funcs.size());
    m.declared = named; if (m.start >= 0) named[m.start] = true; m.slot.assign(m.funcs.size(), 0); m.tail_body.assign(m.funcs.size(), 0);
    std::vector<uint32_t> thunk(m.functypes.size(), 0);
    uint32_t next = kFirstSlot;
    for (uint32_t f = 0; f < m.nfi; f++) m.slot[f] = next++;
    for (uint32_t f = m.nfi; f < m.funcs.size(); f++) if (named[f]) { m.slot[f] = next++; m.slot_funcs.push_back(f); }
    for (uint32_t f = 0; f < m.funcs.size(); f++) {
      const uint32_t t = m.functypes[m.funcs[f]].canon;
      if (m.slot[f] && !thunk[t]) { thunk[t] = 1; m.thunks.push_back({t, 0, 0}); }
    }
    for (auto &t : m.thunks) t.enter = next++;
    layout();
  }

  void layout() {
    Layout &l = m.layout; uint32_t n = 0;
    const auto add = [&](uint32_t count, uint32_t bytes) { const uint32_t first = n; for (; count > 0; count--, n++) { l.at.push_back(l.bytes); l.bytes += bytes; } return first; };
    l.inst = add(1, 8); l.stack = add(1, 8);
    l.memories = add(uint32_t(m.memories.size()) * 4, 8); l.tables = add(uint32_t(m.tables.size()) * 2, 8);
    l.funcs = add(m.nfi, 8); l.tags = add(uint32_t(m.tags.size()), 8); l.ids = add(uint32_t(m.long_ids.size()), 8);
    l.globals = n;
    for (const Global &g : m.globals) add(1, !g.cell && g.type == kV128 ? 16 : 8);
    l.count = n;
  }
};
} // namespace

void parse(Module &m, const uint8_t *bytes, uint32_t size) { m.bytes = bytes; m.size = size; Parser{m, {}, {}, {}, 0}.run(); }
bool subtype(const Module &m, Type a, Type b) { return Parser::subtype(m, a, b); }
Type read_type(Module &m, Reader &r) { Parser p{m, r, {}, {}, 0}; const Type t = p.valtype(); r = p.r; return t; }
Type read_heap(Module &m, Reader &r) { Parser p{m, r, {}, {}, 0}; const Type t = p.heap(p.r.s33()); r = p.r; return t; }
} // namespace cwasm
