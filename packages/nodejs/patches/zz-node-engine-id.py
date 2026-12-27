# --- compiled code names the engine it is for. It holds numbers of built-in names and instructions, which move when either table
# changes: code kept from before (the library's compiled form, a compile cache on somebody's drive) then ran with other names
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,('    bc_put_u32(s, 0); // checksum, filled in after serialization\n','    bc_put_u32(s, 0); // checksum, filled in after serialization\n    bc_put_u32(s, js_engine_id());\n'),
('''        JS_ThrowSyntaxError(s->ctx, "checksum error");
        return -1;
    }
''','''        JS_ThrowSyntaxError(s->ctx, "checksum error");
        return -1;
    }
    if (bc_get_u32(s, &h))
        return -1;
    if (h != js_engine_id()) {
        JS_ThrowSyntaxError(s->ctx, "compiled for another engine");
        return -1;
    }
'''),
('static int bc_atom_to_idx(BCWriterState *s, uint32_t *pres, JSAtom atom)\n','''static uint32_t js_engine_id(void)
{
    static const char ops[] =
#define FMT(f)
#define DEF(id, size, n_pop, n_push, f) #id #size #n_pop #n_push #f ","
#define def(id, size, n_pop, n_push, f)
#include "quickjs-opcode.h"
#undef def
#undef DEF
#undef FMT
        ;
    static uint32_t id;
    uint32_t h = 2166136261u ^ BC_VERSION;
    size_t i;
    if (id)
        return id;
    for (i = 0; i < sizeof(ops); i++)
        h = (h ^ (uint8_t)ops[i]) * 16777619u;
    for (i = 0; i < sizeof(js_atom_init); i++)
        h = (h ^ (uint8_t)js_atom_init[i]) * 16777619u;
    return id = h ? h : 1;
}

static int bc_atom_to_idx(BCWriterState *s, uint32_t *pres, JSAtom atom)
'''))
