# --- QuickJS: speed
Q='napi/quickjs/deps/quickjs/quickjs.c'
# `s += x` on a local variable that is not an integer went through conversions of both to objects' primitive values
sub(Q,('''                } else if (JS_VALUE_GET_TAG(*pv) == JS_TAG_STRING) {
                    JSValue op1;
                    op1 = sp[-1];
                    sp--;
                    sf->cur_pc = pc;
''','''                } else if ((JS_TAG_IS_FLOAT64(JS_VALUE_GET_TAG(*pv)) || JS_VALUE_GET_TAG(*pv) == JS_TAG_INT) &&
                           (JS_TAG_IS_FLOAT64(JS_VALUE_GET_TAG(sp[-1])) || JS_VALUE_GET_TAG(sp[-1]) == JS_TAG_INT)) {
                    double d1 = JS_VALUE_GET_TAG(*pv) == JS_TAG_INT ? JS_VALUE_GET_INT(*pv) : JS_VALUE_GET_FLOAT64(*pv);
                    double d2 = JS_VALUE_GET_TAG(sp[-1]) == JS_TAG_INT ? JS_VALUE_GET_INT(sp[-1]) : JS_VALUE_GET_FLOAT64(sp[-1]);
                    *pv = js_float64(d1 + d2);
                    sp--;
                } else if (JS_VALUE_GET_TAG(*pv) == JS_TAG_STRING) {
                    JSValue op1;
                    op1 = sp[-1];
                    sp--;
                    sf->cur_pc = pc;
'''),
# Node's library alone is 20 MB of objects: the collector went over it a dozen times while it started
('    rt->malloc_gc_threshold = 256 * 1024;\n','    rt->malloc_gc_threshold = 48 << 20;\n'))
# Shortening the jumps of a function moved all code behind each and visited every label, jump and line for it: minutes for a bundle of 17 MB.
# The same decisions, in the same order, with the code moved once
s=open(Q).read()
a=s.index('    /* more jump optimizations */\n    patch_offsets = 0;\n'); b=s.index('    js_free(ctx, s->jump_slots);\n    s->jump_slots = NULL;\n',a)
s=s[:a]+'''    /* more jump optimizations: a jump whose target is near takes 1 or 2 bytes. `cuts` has where bytes were left out, and how many up to there */
    if (s->jump_count > 0) {
        JumpCut *cuts = js_malloc(ctx, sizeof(*cuts) * s->jump_count);
        int count = 0, total = 0, from = 0, to = 0;
        if (!cuts)
            goto fail;
        for (i = 0, jp = s->jump_slots; i < s->jump_count; i++, jp++) {
            int target, diff, delta = 3;
            op = jp->op;
            if (op != OP_goto16 && op != OP_goto && op != OP_if_false && op != OP_if_true)
                continue;
            if (op == OP_goto16)
                delta = 1;
            target = s->label_slots[jp->label].addr;
            /* all cuts so far are before this jump */
            diff = (target > jp->pos ? target - total : target - jump_cut(cuts, count, target)) - (jp->pos - total);
            if (diff >= -128 && diff <= 127 + delta) {
                jp->size = 1;
                bc_out.buf[jp->pos - 1] = jp->op = op == OP_goto16 ? OP_goto8 : OP_if_false8 + (op - OP_if_false);
            } else if (diff == (int16_t)diff && op == OP_goto) {
                jp->size = 2;
                delta = 2;
                bc_out.buf[jp->pos - 1] = jp->op = OP_goto16;
            } else {
                continue;
            }
            total += delta;
            cuts[count].pos = jp->pos;
            cuts[count++].total = total;
        }
        if (count > 0) {
            for (i = 0; i < count; i++) {
                int delta = cuts[i].total - (i ? cuts[i - 1].total : 0);
                int size = delta == 2 ? 2 : 1; /* what is left of the operand */
                int next = cuts[i].pos + size;
                if (to != from)
                    memmove(bc_out.buf + to, bc_out.buf + from, next - from);
                to += next - from;
                from = next + delta;
            }
            memmove(bc_out.buf + to, bc_out.buf + from, bc_out.size - from);
            bc_out.size -= total;
            for (i = 0; i < s->label_count; i++)
                s->label_slots[i].addr -= jump_cut(cuts, count, s->label_slots[i].addr);
            for (i = 0; i < s->source_loc_count; i++)
                s->source_loc_slots[i].pc -= jump_cut(cuts, count, s->source_loc_slots[i].pc);
            for (i = 0, jp = s->jump_slots; i < s->jump_count; i++, jp++) {
                int diff;
                jp->pos -= jump_cut(cuts, count, jp->pos);
                diff = s->label_slots[jp->label].addr - jp->pos;
                switch (jp->size) {
                case 1:
                    put_u8(bc_out.buf + jp->pos, diff);
                    break;
                case 2:
                    put_u16(bc_out.buf + jp->pos, diff);
                    break;
                case 4:
                    put_u32(bc_out.buf + jp->pos, diff);
                    break;
                }
            }
        }
        js_free(ctx, cuts);
    }

'''+s[b:]
head='static __exception int resolve_labels(JSContext *ctx, JSFunctionDef *s)\n{'
assert s.count(head)==1
s=s.replace(head,'''typedef struct JumpCut { int pos, total; } JumpCut;

/* the bytes that were left out before `addr` */
static int jump_cut(const JumpCut *cuts, int count, int addr)
{
    int low = 0;
    while (count > 0) {
        int half = count >> 1;
        if (cuts[low + half].pos < addr) {
            low += half + 1;
            count -= half + 1;
        } else {
            count = half;
        }
    }
    return low ? cuts[low - 1].total : 0;
}

'''+head)
s=s.replace('line_num, col_num, patch_offsets;','line_num, col_num;')
open(Q,'w').write(s)
# A handler runs where a program calls the system: in a loop that only computes, SIGINT did not end a program, nor what is typed at the prompt
sub('napi/quickjs/src/internal/napi_env.cc',('''namespace
{
// quickjs-ng exposes a runtime's current interrupt handler only through
''','''extern "C" void __chronolog_signals_poll(void);

namespace
{
// quickjs-ng exposes a runtime's current interrupt handler only through
'''),('''  auto *interrupts = static_cast<napi_runtime_interrupts__ *>(opaque);
  for (napi_env env''','''  auto *interrupts = static_cast<napi_runtime_interrupts__ *>(opaque);
  __chronolog_signals_poll();
  for (napi_env env'''),
# QuickJS 0.19 hands the handler the context that is running
('int runtime_interrupt_handler(JSRuntime *rt, void *opaque)','int runtime_interrupt_handler(JSContext *ctx, void *opaque)'),('previous_handler(rt, interrupts->previous_opaque)','previous_handler(ctx, interrupts->previous_opaque)'))
