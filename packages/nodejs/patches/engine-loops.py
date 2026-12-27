# `for (let i = …; …; …)`: every turn has variables of its own, also one that `continue` ends. QuickJS gave the next turn new ones only behind
# the body, which `continue` jumps over, so that all functions made in such turns saw the last value. Now it does where `continue` arrives.
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,
('''                /* no end expression */
                break_entry.label_cont = label_cont = label_test;
                pos_cont = 0; /* avoid warning */
''','''                /* no end expression */
                pos_cont = -1;
'''),
('''                emit_label(s, label_cont);
                if (js_parse_expr(s))
                    goto fail;
                emit_op(s, OP_drop);
                if (label_test != label_body)
''','''                emit_label(s, label_cont);
                close_scopes(s, s->cur_func->scope_level, block_scope_level);
                if (js_parse_expr(s))
                    goto fail;
                emit_op(s, OP_drop);
                if (label_test != label_body)
'''),
('''            /* close the closures before the next iteration */
            /* XXX: check continue case */
            close_scopes(s, s->cur_func->scope_level, block_scope_level);

            if (label_test != label_body && label_cont != label_test) {
''','''            if (pos_cont < 0) {
                emit_label(s, label_cont);
                close_scopes(s, s->cur_func->scope_level, block_scope_level);
                emit_goto(s, OP_goto, label_test);
            } else if (label_test != label_body) {
'''))
