# QuickJS's compiler looked names up by walking lists: of all variables of the scopes around, of what a function closes over, of a module's variables.
# A bundle has tens of thousands in its outermost scope and as many functions that use them. Long lists get an index; what is found stays the same.
Q='napi/quickjs/deps/quickjs/quickjs.c'
sub(Q,('''    uint32_t *vars_htab; // indexes into vars[]
''','''    uint32_t *vars_htab; // indexes into vars[]
    int chained_vars; /* so many of vars[] are in the lists of the scopes, once js_create_function has made them */
    struct DefIndex { uint32_t *tab, mask; int count; } closure_names, closure_places, global_names;
'''),
('''/* find a variable declaration in a given scope */
static int find_var_in_scope(''','''/* The first of `count` items with this key, or -1. Items are only ever added; a table has those of a long list */
static int def_index_find(JSContext *ctx, struct DefIndex *x, const void *items, size_t size, int count,
                          uint32_t key, uint32_t (*key_of)(const void *item))
{
    const uint8_t *at = items;
    uint32_t h;
    int i;

    if (count < 24)
        goto linear;
    if (!x->tab || (uint32_t)count * 2 > x->mask) {
        uint32_t n = 64;
        while (n < (uint32_t)count * 4)
            n *= 2;
        js_free(ctx, x->tab);
        x->tab = js_mallocz_rt(ctx->rt, n * sizeof(*x->tab));
        if (!x->tab)
            goto linear;
        x->mask = n - 1;
        x->count = 0;
    }
    for (; x->count < count; x->count++) {
        uint32_t k = key_of(at + x->count * size);
        for (h = hash32(k); x->tab[h & x->mask]; h++) {
            if (key_of(at + (x->tab[h & x->mask] - 1) * size) == k)
                goto next;
        }
        x->tab[h & x->mask] = x->count + 1;
    next:;
    }
    for (h = hash32(key); x->tab[h & x->mask]; h++) {
        i = x->tab[h & x->mask] - 1;
        if (key_of(at + i * size) == key)
            return i;
    }
    return -1;
linear:
    for (i = 0; i < count; i++) {
        if (key_of(at + i * size) == key)
            return i;
    }
    return -1;
}

static uint32_t closure_name(const void *item) { return ((const JSClosureVar *)item)->var_name; }
static uint32_t closure_place(const void *item) { return (uint32_t)((const JSClosureVar *)item)->var_idx << 4 | ((const JSClosureVar *)item)->closure_type; }
static uint32_t global_name(const void *item) { return ((const JSGlobalVar *)item)->var_name; }

static int find_closure_name(JSContext *ctx, JSFunctionDef *fd, JSAtom name)
{
    return def_index_find(ctx, &fd->closure_names, fd->closure_var, sizeof(fd->closure_var[0]), fd->closure_var_count, name, closure_name);
}

/* The first a function closes over that a global variable of this name is, or the variables of a direct eval around it; or -1 */
static int find_global_closure(JSContext *ctx, JSFunctionDef *fd, JSAtom name)
{
    JSAtom names[3] = { name, JS_ATOM__var_, JS_ATOM__arg_var_ };
    int i, idx, best = -1;
    for (i = 0; i < 3; i++) {
        idx = find_closure_name(ctx, fd, names[i]);
        if (idx >= 0 && (best < 0 || idx < best))
            best = idx;
    }
    return best;
}

/* fd has no variable of this name, in whatever scope. Of a small function it is not known */
static inline bool has_no_var(JSFunctionDef *fd, JSAtom name)
{
    return fd->vars_htab && find_var_htab(fd, name) < 0;
}

/* Where to begin in the list of a scope's variables and of those around it to find `name`: at the variable itself or, without one, at the
   list's end. At the beginning if the list is short, or if one of a `with` has to be seen on the way */
static int scope_vars_from(JSFunctionDef *fd, int scope_level, JSAtom name)
{
    int first = fd->scopes[scope_level].first, idx = first, best = -1, best_steps = 0, n, level, steps;
    uint32_t i, j, m;

    for (n = 0; n < 32; n++) {
        if (idx < 0 || fd->vars[idx].var_name == name)
            return first;
        idx = fd->vars[idx].scope_next;
    }
    if (!fd->vars_htab || fd->has_eval_call || find_var_htab(fd, JS_ATOM__with_) >= 0)
        return first;
    m = fd->var_count + fd->var_count/5;
    m = UINT32_MAX >> clz32(m);
    /* all variables of the name, and at the same time further along the list: whichever comes to an end first */
    for (i = hash32(name), j = 1;; i += j, j++) {
        uint32_t k = fd->vars_htab[i & m];
        if (k == UINT32_MAX)
            break;
        if (fd->vars[k].var_name == name && (int)k < fd->chained_vars) {
            for (level = scope_level, steps = 0; level != fd->vars[k].scope_level && level > 1; steps++)
                level = fd->scopes[level].parent;
            if (level == fd->vars[k].scope_level &&
                (best < 0 || steps < best_steps || (steps == best_steps && (int)k > best))) {
                best = k;
                best_steps = steps;
            }
        }
        if (idx < 0 || fd->vars[idx].var_name == name)
            return idx;
        idx = fd->vars[idx].scope_next;
    }
    if (best >= 0)
        return best;
    for (level = scope_level; level > 1;)
        level = fd->scopes[level].parent;
    return level == ARG_SCOPE_INDEX && fd->has_parameter_expressions ? ARG_SCOPE_END : -1;
}

/* find a variable declaration in a given scope */
static int find_var_in_scope('''),
('''    int i;
    for(i = 0; i < fd->var_count; i++) {
        JSVarDef *vd = &fd->vars[i];
        if (vd->var_name == name && vd->scope_level == 0) {''','''    int i;
    if (has_no_var(fd, name))
        return -1;
    for(i = 0; i < fd->var_count; i++) {
        JSVarDef *vd = &fd->vars[i];
        if (vd->var_name == name && vd->scope_level == 0) {'''),
('''static JSGlobalVar *find_global_var(JSFunctionDef *fd, JSAtom name)
{
    int i;
    for(i = 0; i < fd->global_var_count; i++) {
        JSGlobalVar *hf = &fd->global_vars[i];
        if (hf->var_name == name)
            return hf;
    }
    return NULL;
''','''static JSGlobalVar *find_global_var(JSContext *ctx, JSFunctionDef *fd, JSAtom name)
{
    int i = def_index_find(ctx, &fd->global_names, fd->global_vars, sizeof(fd->global_vars[0]), fd->global_var_count, name, global_name);
    return i < 0 ? NULL : &fd->global_vars[i];
'''),
('static JSGlobalVar *find_lexical_global_var(JSFunctionDef *fd,','static JSGlobalVar *find_lexical_global_var(JSContext *ctx, JSFunctionDef *fd,'),
('find_global_var(fd,','find_global_var(ctx, fd,'),('find_lexical_global_var(fd,','find_lexical_global_var(ctx, fd,'),
('''{
    while (scope_idx >= 0) {
        JSVarDef *vd = &fd->vars[scope_idx];''','''{
    if (scope_idx >= 0 && has_no_var(fd, name))
        scope_idx = -1;
    while (scope_idx >= 0) {
        JSVarDef *vd = &fd->vars[scope_idx];'''),
('''        for (i = 0; i < s->cur_func->closure_var_count; i++) {
            if (s->cur_func->closure_var[i].var_name == local_name)
                return js_parse_error(s, "duplicate import binding");
        }
''','''        if (find_closure_name(ctx, s->cur_func, local_name) >= 0)
            return js_parse_error(s, "duplicate import binding");
'''),
('''    int i;
    for(i = 0; i < s->closure_var_count; i++) {
        JSClosureVar *cv = &s->closure_var[i];
        if (cv->var_name == var_name)
            return i;
    }
    return -1;
''','''    return find_closure_name(ctx, s, var_name);
'''),
('''    for(i = 0; i < s->closure_var_count; i++) {
        JSClosureVar *cv = &s->closure_var[i];
        if (cv->var_idx == var_idx && cv->closure_type == closure_type)
            return i;
    }
''','''    i = def_index_find(ctx, &s->closure_places, s->closure_var, sizeof(s->closure_var[0]), s->closure_var_count,
                       (uint32_t)var_idx << 4 | closure_type, closure_place);
    if (i >= 0)
        return i;
'''),
('''    for (idx = s->scopes[scope_level].first; idx >= 0;) {
        vd = &s->vars[idx];
        if (vd->var_name == var_name) {''','''    for (idx = scope_vars_from(s, scope_level, var_name); idx >= 0;) {
        vd = &s->vars[idx];
        if (vd->var_name == var_name) {'''),
('''        for (idx = fd->scopes[scope_level].first; idx >= 0;) {
            vd = &fd->vars[idx];
            if (vd->var_name == var_name) {
                if (op == OP_scope_put_var''','''        for (idx = scope_vars_from(fd, scope_level, var_name); idx >= 0;) {
            vd = &fd->vars[idx];
            if (vd->var_name == var_name) {
                if (op == OP_scope_put_var'''),
('''        int idx1;
        for (idx1 = 0; idx1 < fd->closure_var_count; idx1++) {
            JSClosureVar *cv = &fd->closure_var[idx1];
            if (var_name == cv->var_name) {
                if (fd != s) {''','''        int idx1 = 0;
        /* straight to it, unless one of a `with` or an eval has to be seen on the way */
        if (find_closure_name(ctx, fd, JS_ATOM__var_) < 0 && find_closure_name(ctx, fd, JS_ATOM__arg_var_) < 0 &&
            find_closure_name(ctx, fd, JS_ATOM__with_) < 0) {
            idx1 = find_closure_name(ctx, fd, var_name);
            if (idx1 < 0)
                idx1 = fd->closure_var_count;
        }
        for (; idx1 < fd->closure_var_count; idx1++) {
            JSClosureVar *cv = &fd->closure_var[idx1];
            if (var_name == cv->var_name) {
                if (fd != s) {'''),
('''            vd->scope_next = fd->scopes[scope].first;
        }
    }
''','''            vd->scope_next = fd->scopes[scope].first;
        }
    }
    fd->chained_vars = fd->var_count;
'''),
('''    js_free(ctx, fd->closure_var);
    fd->closure_var = NULL;
''','''    js_free(ctx, fd->closure_var);
    fd->closure_var = NULL;
    js_free(ctx, fd->closure_names.tab);
    js_free(ctx, fd->closure_places.tab);
    js_free(ctx, fd->global_names.tab);
'''),
('''    js_free(ctx, fd->closure_var);

    if (fd->scopes''','''    js_free(ctx, fd->closure_var);
    js_free(ctx, fd->closure_names.tab);
    js_free(ctx, fd->closure_places.tab);
    js_free(ctx, fd->global_names.tab);

    if (fd->scopes'''),
('''           create a property for the variable there */
        for(idx = 0; idx < s->closure_var_count; idx++) {''','''           create a property for the variable there */
        for(idx = find_global_closure(ctx, s, hf->var_name); idx >= 0; idx = -1) {'''),
('''        /* check if global variable (XXX: simplify) */
        for(idx = 0; idx < s->closure_var_count; idx++) {''','''        /* check if global variable (XXX: simplify) */
        for(idx = find_global_closure(ctx, s, hf->var_name); idx >= 0; idx = -1) {'''))
