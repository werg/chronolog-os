//! Rust AST -> C11 code generator with type inference, generics monomorphization,
//! enums/pattern matching, methods/traits, macros, and `#[test]` harness generation.

use crate::ast::*;
use crate::runtime_c::RUST_RUNTIME_H;
use std::collections::{BTreeMap, BTreeSet};

pub struct Codegen {
    out: String,
    decls: String,
    structs: BTreeMap<String, StructItem>,
    enums: BTreeMap<String, EnumItem>,
    traits: BTreeMap<String, TraitItem>,
    trait_impls: Vec<(String, String)>,
    type_aliases: BTreeMap<String, Type>,
    fns: BTreeMap<String, FnItem>,
    methods: BTreeMap<(String, String), FnItem>,
    consts: BTreeMap<String, (Type, Expr)>,
    emitted_vecs: BTreeSet<String>,
    emitted_opts: BTreeSet<String>,
    emitted_res: BTreeSet<String>,
    emitted_tuples: BTreeSet<String>,
    emitted_futures: BTreeSet<String>,
    emitted_monos: BTreeSet<String>,
    mono_queue: Vec<(String, Vec<Type>)>,
    tmp_id: usize,
    cur_ret_ty: Type,
    cur_self_ty: Option<String>,
    scopes: Vec<BTreeMap<String, Type>>,
    loop_res_stack: Vec<Option<String>>,
    test_fns: Vec<(String, bool)>,
    test_mode: bool,
}

impl Codegen {
    pub fn generate(crates: &[(&str, Crate)], test_mode: bool) -> Result<String, String> {
        let mut cg = Codegen {
            out: String::new(),
            decls: String::new(),
            structs: BTreeMap::new(),
            enums: BTreeMap::new(),
            traits: BTreeMap::new(),
            trait_impls: Vec::new(),
            type_aliases: BTreeMap::new(),
            fns: BTreeMap::new(),
            methods: BTreeMap::new(),
            consts: BTreeMap::new(),
            emitted_vecs: ["int64_t", "int32_t", "uint8_t", "uint64_t", "double", "bool", "RsStr"]
                .into_iter()
                .map(String::from)
                .collect(),
            emitted_opts: ["int64_t", "int32_t", "uint64_t", "double", "bool", "RsStr"]
                .into_iter()
                .map(String::from)
                .collect(),
            emitted_res: ["int64_t", "double", "RsStr", "int32_t"]
                .into_iter()
                .map(String::from)
                .collect(),
            emitted_tuples: BTreeSet::new(),
            emitted_futures: BTreeSet::new(),
            emitted_monos: BTreeSet::new(),
            mono_queue: Vec::new(),
            tmp_id: 0,
            cur_ret_ty: Type::Unit,
            cur_self_ty: None,
            scopes: Vec::new(),
            loop_res_stack: Vec::new(),
            test_fns: Vec::new(),
            test_mode,
        };

        for (prefix, cr) in crates {
            cg.collect_items(prefix, &cr.items);
        }

        // Emit struct and enum definitions
        let struct_list: Vec<StructItem> = cg.structs.values().cloned().collect();
        for s in &struct_list {
            if s.type_params.is_empty() {
                cg.emit_struct_def(s);
            }
        }
        let enum_list: Vec<EnumItem> = cg.enums.values().cloned().collect();
        for e in &enum_list {
            if e.type_params.is_empty() {
                cg.emit_enum_def(e);
            }
        }
        // Emit trait vtable + fat-pointer structs (`&dyn Trait` / `Box<dyn Trait>`)
        let trait_list: Vec<TraitItem> = cg.traits.values().cloned().collect();
        for tr in &trait_list {
            cg.emit_trait_def(tr);
        }

        // Emit constants
        let const_list: Vec<(String, Type, Expr)> = cg
            .consts
            .iter()
            .map(|(k, (t, v))| (k.clone(), t.clone(), v.clone()))
            .collect();
        for (name, ty, val) in const_list {
            let cty = cg.c_type(&ty);
            let mut body = String::new();
            let (cexpr, _) = cg.emit_expr(&val, Some(&ty), &mut body)?;
            if body.is_empty() {
                cg.decls.push_str(&format!("static const {cty} rs_const_{name} = {cexpr};\n"));
            } else {
                cg.decls.push_str(&format!("static {cty} rs_const_{name}_fn(void) {{\n{body}return {cexpr};\n}}\n"));
                cg.decls.push_str(&format!("#define rs_const_{name} (rs_const_{name}_fn())\n"));
            }
        }

        // Forward-declare all non-generic functions and methods
        let fn_list: Vec<(String, FnItem)> = cg.fns.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (name, f) in &fn_list {
            if f.type_params.is_empty() {
                let sig = cg.fn_signature(&format!("rs_fn_{name}"), f, None);
                cg.decls.push_str(&format!("{sig};\n"));
            }
        }
        let method_list: Vec<((String, String), FnItem)> =
            cg.methods.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for ((ty_name, mname), f) in &method_list {
            if f.type_params.is_empty() {
                let sig = cg.fn_signature(&format!("rs_m_{ty_name}_{mname}"), f, Some(ty_name));
                cg.decls.push_str(&format!("{sig};\n"));
            }
        }

        // Emit function & method bodies
        for (name, f) in &fn_list {
            if f.type_params.is_empty() {
                cg.emit_fn_body(&format!("rs_fn_{name}"), f, None)?;
            }
        }
        for ((ty_name, mname), f) in &method_list {
            if f.type_params.is_empty() {
                cg.emit_fn_body(&format!("rs_m_{ty_name}_{mname}"), f, Some(ty_name))?;
            }
        }
        // Emit `#[derive]` helpers (`Debug`, `PartialEq`, `Default`) & trait impl vtables
        for s in &struct_list {
            if s.type_params.is_empty() {
                cg.emit_struct_derives(s);
            }
        }
        for e in &enum_list {
            if e.type_params.is_empty() {
                cg.emit_enum_derives(e);
            }
        }
        let timpls = cg.trait_impls.clone();
        for (tname, concrete) in timpls {
            cg.emit_trait_impl_vtable(&tname, &concrete);
        }

        // Drain monomorphized generic functions
        while let Some((base_name, type_args)) = cg.mono_queue.pop() {
            let mangled = cg.mono_name(&base_name, &type_args);
            if !cg.emitted_monos.insert(mangled.clone()) {
                continue;
            }
            if let Some(f) = cg.fns.get(&base_name).cloned() {
                let subst: BTreeMap<String, Type> = f
                    .type_params
                    .iter()
                    .cloned()
                    .zip(type_args.iter().cloned())
                    .collect();
                let inst = subst_fn(&f, &subst);
                let sig = cg.fn_signature(&mangled, &inst, None);
                cg.decls.push_str(&format!("{sig};\n"));
                cg.emit_fn_body(&mangled, &inst, None)?;
            }
        }

        // Emit C `main()` entry point (normal or `#[test]` harness)
        if test_mode {
            cg.emit_test_main();
        } else {
            if !cg.fns.contains_key("main") {
                return Err("error: `main` function not found in crate".into());
            }
            cg.out.push_str(
                "\nint main(int argc, char **argv) {\n  rs_argc = argc; rs_argv = argv;\n  rs_fn_main();\n  return 0;\n}\n",
            );
        }

        Ok(format!("{RUST_RUNTIME_H}\n{}\n{}", cg.decls, cg.out))
    }

    fn collect_items(&mut self, prefix: &str, items: &[Item]) {
        for item in items {
            match item {
                Item::Struct(s) => {
                    self.structs.insert(s.name.clone(), s.clone());
                }
                Item::Enum(e) => {
                    self.enums.insert(e.name.clone(), e.clone());
                }
                Item::TypeAlias { name, ty } => {
                    self.type_aliases.insert(name.clone(), ty.clone());
                }
                Item::Const { name, ty, value } => {
                    let qname = if prefix.is_empty() { name.clone() } else { format!("{prefix}__{name}") };
                    self.consts.insert(qname.clone(), (ty.clone(), value.clone()));
                    if !prefix.is_empty() {
                        self.consts.entry(name.clone()).or_insert_with(|| (ty.clone(), value.clone()));
                    }
                }
                Item::Fn(f) => {
                    let is_test = f.attrs.iter().any(|a| a.name == "test");
                    let should_panic = f.attrs.iter().any(|a| a.name == "should_panic");
                    let qname = if prefix.is_empty() { f.name.clone() } else { format!("{prefix}__{}", f.name) };
                    if is_test && self.test_mode {
                        self.test_fns.push((qname.clone(), should_panic));
                    }
                    self.fns.insert(qname.clone(), f.clone());
                    if !prefix.is_empty() && f.name != "main" {
                        self.fns.entry(f.name.clone()).or_insert_with(|| f.clone());
                    }
                }
                Item::Impl(imp) => {
                    if let Type::Named(tname, _) = &imp.target_ty {
                        for m in &imp.methods {
                            self.methods.insert((tname.clone(), m.name.clone()), m.clone());
                        }
                        if let Some(tr) = &imp.trait_name {
                            self.trait_impls.push((tr.clone(), tname.clone()));
                        }
                    }
                }
                Item::Mod { name, items } => {
                    let next = if prefix.is_empty() { name.clone() } else { format!("{prefix}__{name}") };
                    self.collect_items(&next, items);
                }
                Item::Trait(tr) => {
                    self.traits.insert(tr.name.clone(), tr.clone());
                }
                Item::Use { .. } => {}
            }
        }
    }

    fn fresh(&mut self, p: &str) -> String {
        self.tmp_id += 1;
        format!("_rs_{p}_{}", self.tmp_id)
    }

    fn resolve_ty(&self, ty: &Type) -> Type {
        match ty {
            Type::Named(n, args) if n == "Self" => {
                if let Some(s) = &self.cur_self_ty {
                    Type::Named(s.clone(), vec![])
                } else {
                    Type::Named(n.clone(), args.clone())
                }
            }
            Type::Named(n, args) if args.is_empty() => {
                self.type_aliases.get(n).cloned().unwrap_or_else(|| ty.clone())
            }
            Type::Ref(inner, m) => Type::Ref(Box::new(self.resolve_ty(inner)), *m),
            Type::Slice(inner) => Type::Slice(Box::new(self.resolve_ty(inner))),
            Type::Array(inner, len) => Type::Array(Box::new(self.resolve_ty(inner)), *len),
            Type::Tuple(ts) => Type::Tuple(ts.iter().map(|t| self.resolve_ty(t)).collect()),
            Type::Named(n, args) => Type::Named(n.clone(), args.iter().map(|t| self.resolve_ty(t)).collect()),
            other => other.clone(),
        }
    }

    fn mangle_ty(&self, ty: &Type) -> String {
        let ty = self.resolve_ty(ty);
        match ty {
            Type::Unit => "unit".into(),
            Type::Bool => "bool".into(),
            Type::Char => "char".into(),
            Type::I8 => "i8".into(),
            Type::I16 => "i16".into(),
            Type::I32 => "i32".into(),
            Type::I64 | Type::Isize => "i64".into(),
            Type::U8 => "u8".into(),
            Type::U16 => "u16".into(),
            Type::U32 => "u32".into(),
            Type::U64 | Type::Usize => "usize".into(),
            Type::F32 => "f32".into(),
            Type::F64 => "f64".into(),
            Type::Str | Type::String => "RsStr".into(),
            Type::Ref(inner, _) => self.mangle_ty(&inner),
            Type::Slice(inner) => format!("Vec_{}", self.mangle_ty(&inner)),
            Type::Array(inner, _) => format!("Vec_{}", self.mangle_ty(&inner)),
            Type::Tuple(ts) => format!("Tup_{}", ts.iter().map(|t| self.mangle_ty(t)).collect::<Vec<_>>().join("_")),
            Type::Named(n, args) => {
                if args.is_empty() {
                    n
                } else {
                    format!("{n}_{}", args.iter().map(|t| self.mangle_ty(t)).collect::<Vec<_>>().join("_"))
                }
            }
            Type::DynTrait(t) => format!("Dyn_{t}"),
            Type::Infer => "i64".into(),
        }
    }

    fn ensure_vec(&mut self, elem_ty: &Type) -> String {
        let c_elem = self.c_type(elem_ty);
        let suffix = match c_elem.as_str() {
            "int64_t" => "i64".to_string(),
            "int32_t" => "i32".to_string(),
            "uint8_t" => "u8".to_string(),
            "uint64_t" => "usize".to_string(),
            "double" => "f64".to_string(),
            "bool" => "bool".to_string(),
            "RsStr" => "RsStr".to_string(),
            other => other.replace([' ', '*'], "_"),
        };
        let vname = format!("RsVec_{suffix}");
        if self.emitted_vecs.insert(c_elem.clone()) {
            self.decls.push_str(&format!("RS_DEFINE_VEC({vname}, {c_elem})\n"));
        }
        vname
    }

    fn ensure_opt(&mut self, elem_ty: &Type) -> String {
        let c_elem = self.c_type(elem_ty);
        let suffix = match c_elem.as_str() {
            "int64_t" => "i64".to_string(),
            "int32_t" => "i32".to_string(),
            "uint64_t" => "usize".to_string(),
            "double" => "f64".to_string(),
            "bool" => "bool".to_string(),
            "RsStr" => "RsStr".to_string(),
            other => other.replace([' ', '*'], "_"),
        };
        let oname = format!("RsOpt_{suffix}");
        if self.emitted_opts.insert(c_elem.clone()) {
            self.decls.push_str(&format!("RS_DEFINE_OPTION({oname}, {c_elem})\n"));
        }
        oname
    }

    fn ensure_res(&mut self, ok_ty: &Type) -> String {
        let c_ok = if *ok_ty == Type::Unit { "int32_t".to_string() } else { self.c_type(ok_ty) };
        let suffix = match c_ok.as_str() {
            "int64_t" => "i64".to_string(),
            "double" => "f64".to_string(),
            "RsStr" => "RsStr".to_string(),
            "int32_t" => "unit".to_string(),
            other => other.replace([' ', '*'], "_"),
        };
        let rname = format!("RsRes_{suffix}");
        if self.emitted_res.insert(c_ok.clone()) {
            self.decls.push_str(&format!("RS_DEFINE_RESULT({rname}, {c_ok}, RsStr)\n"));
        }
        rname
    }

    fn ensure_tuple(&mut self, elems: &[Type]) -> String {
        let name = format!("RsTup_{}", elems.iter().map(|t| self.mangle_ty(t)).collect::<Vec<_>>().join("_"));
        if self.emitted_tuples.insert(name.clone()) {
            let mut def = String::from("typedef struct { ");
            for (i, t) in elems.iter().enumerate() {
                let ct = self.c_type(t);
                def.push_str(&format!("{ct} _{i}; "));
            }
            def.push_str(&format!("}} {name};\n"));
            self.decls.push_str(&def);
        }
        name
    }

    fn ensure_future(&mut self, out_ty: &Type) -> String {
        let resolved = self.resolve_ty(out_ty);
        let c_out = if resolved == Type::Unit { "int32_t".to_string() } else { self.c_type(&resolved) };
        let suffix = match c_out.as_str() {
            "int64_t" => "i64".to_string(),
            "double" => "f64".to_string(),
            "bool" => "bool".to_string(),
            "RsStr" => "RsStr".to_string(),
            "int32_t" => "unit".to_string(),
            other => other.replace([' ', '*'], "_"),
        };
        let fname = format!("RsFut_{suffix}");
        if self.emitted_futures.insert(fname.clone()) {
            self.decls.push_str(&format!(
                "typedef struct {{ void *state; {c_out} (*poll)(void *); }} {fname};\n"
            ));
        }
        fname
    }

    fn c_type(&mut self, ty: &Type) -> String {
        let ty = self.resolve_ty(ty);
        match ty {
            Type::Unit => "void".into(),
            Type::Bool => "bool".into(),
            Type::Char => "int32_t".into(),
            Type::I8 => "int8_t".into(),
            Type::I16 => "int16_t".into(),
            Type::I32 => "int32_t".into(),
            Type::I64 | Type::Isize => "int64_t".into(),
            Type::U8 => "uint8_t".into(),
            Type::U16 => "uint16_t".into(),
            Type::U32 => "uint32_t".into(),
            Type::U64 | Type::Usize => "uint64_t".into(),
            Type::F32 => "float".into(),
            Type::F64 => "double".into(),
            Type::Str | Type::String => "RsStr".into(),
            Type::Ref(inner, is_mut) => match *inner {
                Type::Str | Type::String => "RsStr".into(),
                Type::Slice(elem) => self.ensure_vec(&elem),
                Type::DynTrait(ref tname) => format!("RsDyn_{tname}"),
                _ => {
                    let base = self.c_type(&inner);
                    if is_mut { format!("{base} *") } else { base }
                }
            },
            Type::DynTrait(tname) => format!("RsDyn_{tname}"),
            Type::Slice(elem) | Type::Array(elem, _) => self.ensure_vec(&elem),
            Type::Tuple(ts) => {
                if ts.is_empty() { "void".into() } else { self.ensure_tuple(&ts) }
            }
            Type::Named(n, args) => match n.as_str() {
                "Vec" => {
                    let elem = args.first().cloned().unwrap_or(Type::I64);
                    self.ensure_vec(&elem)
                }
                "Option" => {
                    let elem = args.first().cloned().unwrap_or(Type::I64);
                    self.ensure_opt(&elem)
                }
                "Result" => {
                    let ok = args.first().cloned().unwrap_or(Type::Unit);
                    self.ensure_res(&ok)
                }
                "Future" => {
                    let out = args.first().cloned().unwrap_or(Type::Unit);
                    self.ensure_future(&out)
                }
                "Box" => {
                    let inner = args.first().cloned().unwrap_or(Type::I64);
                    if let Type::DynTrait(tname) = inner {
                        format!("RsDyn_{tname}")
                    } else {
                        format!("{} *", self.c_type(&inner))
                    }
                }
                "HashMap" => {
                    let vty = args.get(1).cloned().unwrap_or(Type::I64);
                    if matches!(vty, Type::String | Type::Str) {
                        "RsMap_str_str".into()
                    } else {
                        "RsMap_str_i64".into()
                    }
                }
                _ => format!("RsType_{n}"),
            },
            Type::Infer => "int64_t".into(),
        }
    }

    fn emit_struct_def(&mut self, s: &StructItem) {
        let mut def = format!("typedef struct RsType_{} {{\n", s.name);
        if s.fields.is_empty() {
            def.push_str("  int _dummy;\n");
        } else {
            for (fname, fty) in &s.fields {
                let ct = self.c_type(fty);
                def.push_str(&format!("  {ct} {fname};\n"));
            }
        }
        def.push_str(&format!("}} RsType_{};\n", s.name));
        def.push_str(&format!("static bool rs_eq_{0}(RsType_{0} a, RsType_{0} b);\n", s.name));
        def.push_str(&format!("static RsStr rs_dbg_{0}(RsType_{0} v);\n", s.name));
        def.push_str(&format!("static RsType_{0} rs_m_{0}_default(void);\n", s.name));
        self.decls.push_str(&def);
    }

    fn emit_struct_derives(&mut self, s: &StructItem) {
        let n = &s.name;
        // Structural equality (`PartialEq`)
        let mut eq_fn = format!("static bool rs_eq_{n}(RsType_{n} a, RsType_{n} b) {{\n  (void)a; (void)b;\n  return true");
        for (fname, fty) in &s.fields {
            let cond = self.emit_eq_expr(&format!("a.{fname}"), &format!("b.{fname}"), fty);
            eq_fn.push_str(&format!(" && ({cond})"));
        }
        eq_fn.push_str(";\n}\n");
        // Debug formatting (`#[derive(Debug)]`)
        let mut dbg_fn = format!("static RsStr rs_dbg_{n}(RsType_{n} v) {{\n  (void)v;\n  RsStr s = rs_str_from_lit(\"{n} {{ \");\n");
        for (i, (fname, fty)) in s.fields.iter().enumerate() {
            if i > 0 {
                dbg_fn.push_str("  rs_str_push_cstr(&s, \", \", 2);\n");
            }
            let fv = self.fmt_value(&format!("v.{fname}"), fty, "?");
            dbg_fn.push_str(&format!("  rs_str_push_cstr(&s, \"{fname}: \", {});\n  rs_str_push_str(&s, {fv});\n", fname.len() + 2));
        }
        dbg_fn.push_str("  rs_str_push_cstr(&s, \" }\", 2);\n  return s;\n}\n");
        // Default constructor (`#[derive(Default)]`)
        let mut def_fn = format!("static RsType_{n} rs_m_{n}_default(void) {{\n  RsType_{n} v; memset(&v, 0, sizeof(v));\n");
        for (fname, fty) in &s.fields {
            match self.resolve_ty(fty) {
                Type::String | Type::Str => def_fn.push_str(&format!("  v.{fname} = rs_str_new();\n")),
                Type::Named(tn, args) if tn == "Vec" => {
                    let vn = self.ensure_vec(args.first().unwrap_or(&Type::I64));
                    def_fn.push_str(&format!("  v.{fname} = {vn}_new();\n"));
                }
                _ => {}
            }
        }
        def_fn.push_str("  return v;\n}\n\n");
        self.out.push_str(&eq_fn);
        self.out.push_str(&dbg_fn);
        self.out.push_str(&def_fn);
    }

    fn emit_enum_def(&mut self, e: &EnumItem) {
        let mut def = format!("typedef struct RsType_{} RsType_{};\n", e.name, e.name);
        def.push_str(&format!("struct RsType_{} {{\n  int32_t _tag;\n", e.name));
        let has_payload = e.variants.iter().any(|v| !v.fields.is_empty());
        if has_payload {
            def.push_str("  union {\n");
            for v in &e.variants {
                if !v.fields.is_empty() {
                    def.push_str("    struct { ");
                    for (i, (fname, fty)) in v.fields.iter().enumerate() {
                        let ct = self.c_type(fty);
                        let field_id = fname.clone().unwrap_or_else(|| format!("_{i}"));
                        def.push_str(&format!("{ct} {field_id}; "));
                    }
                    def.push_str(&format!("}} v_{};\n", v.name));
                }
            }
            def.push_str("  } _u;\n");
        }
        def.push_str("};\n");
        def.push_str(&format!("static bool rs_eq_{0}(RsType_{0} a, RsType_{0} b);\n", e.name));
        def.push_str(&format!("static RsStr rs_dbg_{0}(RsType_{0} v);\n", e.name));
        self.decls.push_str(&def);
    }

    fn emit_enum_derives(&mut self, e: &EnumItem) {
        let n = &e.name;
        let mut eq_fn = format!("static bool rs_eq_{n}(RsType_{n} a, RsType_{n} b) {{\n  if (a._tag != b._tag) return false;\n  switch (a._tag) {{\n");
        for (idx, v) in e.variants.iter().enumerate() {
            eq_fn.push_str(&format!("    case {idx}: return true"));
            for (fi, (fname, fty)) in v.fields.iter().enumerate() {
                let fid = fname.clone().unwrap_or_else(|| format!("_{fi}"));
                let cond = self.emit_eq_expr(&format!("a._u.v_{}.{fid}", v.name), &format!("b._u.v_{}.{fid}", v.name), fty);
                eq_fn.push_str(&format!(" && ({cond})"));
            }
            eq_fn.push_str(";\n");
        }
        eq_fn.push_str("    default: return true;\n  }\n}\n");
        let mut dbg_fn = format!("static RsStr rs_dbg_{n}(RsType_{n} v) {{\n  switch (v._tag) {{\n");
        for (idx, v) in e.variants.iter().enumerate() {
            dbg_fn.push_str(&format!("    case {idx}: return rs_str_from_lit(\"{}\");\n", v.name));
        }
        dbg_fn.push_str(&format!("    default: return rs_str_from_lit(\"{n}\");\n  }}\n}}\n\n"));
        self.out.push_str(&eq_fn);
        self.out.push_str(&dbg_fn);
    }

    fn emit_trait_def(&mut self, tr: &TraitItem) {
        let tname = &tr.name;
        let mut def = format!("typedef struct RsVtable_{tname} {{\n");
        for m in &tr.methods {
            let ret = self.c_type(&m.ret_ty);
            let mut params = vec!["void *_self".to_string()];
            for p in m.params.iter().skip(usize::from(m.params.first().is_some_and(|x| x.is_self))) {
                params.push(self.c_type(&p.ty));
            }
            def.push_str(&format!("  {ret} (*{})({});\n", m.name, params.join(", ")));
        }
        if tr.methods.is_empty() {
            def.push_str("  int _dummy;\n");
        }
        def.push_str(&format!("}} RsVtable_{tname};\n"));
        def.push_str(&format!("typedef struct RsDyn_{tname} {{ void *data; const RsVtable_{tname} *vtable; }} RsDyn_{tname};\n"));
        // Forward-declare vtables for every `impl Trait for Concrete`
        for (tn, concrete) in &self.trait_impls {
            if tn == tname {
                def.push_str(&format!("static const RsVtable_{tname} rs_vt_{tname}_{concrete};\n"));
            }
        }
        self.decls.push_str(&def);
    }

    fn emit_trait_impl_vtable(&mut self, tname: &str, concrete: &str) {
        let Some(tr) = self.traits.get(tname).cloned() else { return };
        let mut wraps = String::new();
        let mut entries = Vec::new();
        for m in &tr.methods {
            let impl_m = self.methods.get(&(concrete.to_string(), m.name.clone())).cloned();
            let wants_mut_ptr = impl_m
                .as_ref()
                .and_then(|im| im.params.first())
                .is_some_and(|p| p.is_self && matches!(p.ty, Type::Ref(_, true)));
            let ret = self.c_type(&m.ret_ty);
            let mut params = vec!["void *_self".to_string()];
            let mut call_args = vec![if wants_mut_ptr {
                format!("(RsType_{concrete} *)_self")
            } else {
                format!("(*(RsType_{concrete} *)_self)")
            }];
            for (i, p) in m.params.iter().skip(usize::from(m.params.first().is_some_and(|x| x.is_self))).enumerate() {
                let ct = self.c_type(&p.ty);
                params.push(format!("{ct} _a{i}"));
                call_args.push(format!("_a{i}"));
            }
            let wname = format!("rs_vt_wrap_{tname}_{concrete}_{}", m.name);
            let ret_kw = if ret == "void" { "" } else { "return " };
            wraps.push_str(&format!(
                "static {ret} {wname}({}) {{ {ret_kw}rs_m_{concrete}_{}({}); }}\n",
                params.join(", "),
                m.name,
                call_args.join(", ")
            ));
            entries.push(wname);
        }
        let init = if entries.is_empty() { "0".to_string() } else { entries.join(", ") };
        wraps.push_str(&format!("static const RsVtable_{tname} rs_vt_{tname}_{concrete} = {{ {init} }};\n\n"));
        self.out.push_str(&wraps);
    }

    fn fn_signature(&mut self, cname: &str, f: &FnItem, self_ty: Option<&str>) -> String {
        let prev_self = self.cur_self_ty.replace(self_ty.unwrap_or("").to_string());
        if self_ty.is_none() {
            self.cur_self_ty = None;
        }
        let ret = if f.is_async {
            let out = self.resolve_ty(&f.ret_ty);
            self.ensure_future(&out)
        } else {
            self.c_type(&f.ret_ty)
        };
        let mut params = Vec::new();
        for p in &f.params {
            let ct = self.c_type(&p.ty);
            params.push(format!("{ct} rs_v_{}", p.name));
        }
        self.cur_self_ty = prev_self;
        let plist = if params.is_empty() { "void".into() } else { params.join(", ") };
        format!("static {ret} {cname}({plist})")
    }

    fn emit_fn_body(&mut self, cname: &str, f: &FnItem, self_ty: Option<&str>) -> Result<(), String> {
        let prev_self = self.cur_self_ty.clone();
        self.cur_self_ty = self_ty.map(String::from);
        self.cur_ret_ty = self.resolve_ty(&f.ret_ty);
        let sig = self.fn_signature(cname, f, self_ty);
        self.scopes.push(BTreeMap::new());
        for p in &f.params {
            let rty = self.resolve_ty(&p.ty);
            self.scopes.last_mut().unwrap().insert(p.name.clone(), rty);
        }
        let mut body = String::new();
        let (tail_expr, _) = self.emit_block(&f.body, Some(&self.cur_ret_ty.clone()), &mut body)?;
        if self.cur_ret_ty != Type::Unit && !tail_expr.is_empty() {
            body.push_str(&format!("  return {tail_expr};\n"));
        }
        self.scopes.pop();
        self.cur_self_ty = prev_self;
        if f.is_async {
            let out_ty = self.resolve_ty(&f.ret_ty);
            let fut_c = self.ensure_future(&out_ty);
            let poll_ret = if out_ty == Type::Unit { "int32_t".to_string() } else { self.c_type(&out_ty) };
            let st_name = format!("RsAsyncSt_{cname}");
            let poll_name = format!("rs_async_poll_{cname}");
            let mut st_def = format!("typedef struct {{\n");
            if f.params.is_empty() {
                st_def.push_str("  int _dummy;\n");
            } else {
                for p in &f.params {
                    let ct = self.c_type(&p.ty);
                    st_def.push_str(&format!("  {ct} rs_v_{};\n", p.name));
                }
            }
            st_def.push_str(&format!("}} {st_name};\n"));
            self.out.push_str(&st_def);
            let mut unpack = String::new();
            for p in &f.params {
                let ct = self.c_type(&p.ty);
                unpack.push_str(&format!("  {ct} rs_v_{0} = _st->rs_v_{0};\n", p.name));
            }
            let unit_ret = if out_ty == Type::Unit { "  return 0;\n" } else { "" };
            self.out.push_str(&format!(
                "static {poll_ret} {poll_name}(void *_raw) {{\n  {st_name} *_st = ({st_name} *)_raw;\n{unpack}  free(_st);\n{body}{unit_ret}}}\n"
            ));
            let mut pack = format!("  {st_name} *_st = ({st_name} *)rs_alloc(sizeof({st_name}));\n");
            for p in &f.params {
                pack.push_str(&format!("  _st->rs_v_{0} = rs_v_{0};\n", p.name));
            }
            self.out.push_str(&format!(
                "{sig} {{\n{pack}  {fut_c} _f = {{ _st, {poll_name} }};\n  return _f;\n}}\n\n"
            ));
            return Ok(());
        }
        self.out.push_str(&format!("{sig} {{\n{body}}}\n\n"));
        Ok(())
    }

    fn lookup_var(&self, name: &str) -> Option<Type> {
        for sc in self.scopes.iter().rev() {
            if let Some(t) = sc.get(name) {
                return Some(t.clone());
            }
        }
        None
    }

    fn bind_var(&mut self, name: &str, ty: Type) {
        if let Some(sc) = self.scopes.last_mut() {
            sc.insert(name.to_string(), ty);
        }
    }

    fn mono_name(&self, base: &str, args: &[Type]) -> String {
        format!(
            "rs_mono_{base}_{}",
            args.iter().map(|t| self.mangle_ty(t)).collect::<Vec<_>>().join("_")
        )
    }

    fn emit_block(&mut self, blk: &Block, expected: Option<&Type>, out: &mut String) -> Result<(String, Type), String> {
        self.scopes.push(BTreeMap::new());
        for st in &blk.stmts {
            self.emit_stmt(st, out)?;
        }
        let res = if let Some(tail) = &blk.tail {
            self.emit_expr(tail, expected, out)?
        } else {
            (String::new(), Type::Unit)
        };
        self.scopes.pop();
        Ok(res)
    }

    fn emit_stmt(&mut self, stmt: &Stmt, out: &mut String) -> Result<(), String> {
        match stmt {
            Stmt::Item(item) => {
                // Local items already collected or ignored
                if let Item::Const { name, ty, value } = item {
                    let rty = self.resolve_ty(ty);
                    let ct = self.c_type(&rty);
                    let (cexpr, _) = self.emit_expr(value, Some(&rty), out)?;
                    out.push_str(&format!("  {ct} rs_v_{name} = {cexpr};\n"));
                    self.bind_var(name, rty);
                }
                Ok(())
            }
            Stmt::Let { pat, ty, init } => {
                let hint = ty.as_ref().map(|t| self.resolve_ty(t));
                let (mut val_c, val_ty) = if let Some(init_e) = init {
                    self.emit_expr(init_e, hint.as_ref(), out)?
                } else {
                    let t = hint.clone().unwrap_or(Type::I64);
                    let ct = self.c_type(&t);
                    (format!("({ct}){{0}}"), t)
                };
                let final_ty = hint.filter(|t| *t != Type::Infer).unwrap_or_else(|| val_ty.clone());
                val_c = self.coerce_dyn(val_c, &val_ty, &final_ty, out);
                self.emit_pat_bind(pat, &val_c, &final_ty, out)?;
                Ok(())
            }
            Stmt::Expr(e) => {
                let (c, _) = self.emit_expr(e, None, out)?;
                if !c.is_empty() {
                    out.push_str(&format!("  (void)({c});\n"));
                }
                Ok(())
            }
        }
    }

    fn emit_pat_bind(&mut self, pat: &Pat, val_c: &str, ty: &Type, out: &mut String) -> Result<(), String> {
        match pat {
            Pat::Wild => {
                if !val_c.is_empty() {
                    out.push_str(&format!("  (void)({val_c});\n"));
                }
                Ok(())
            }
            Pat::Ident { name, .. } => {
                let ct = self.c_type(ty);
                out.push_str(&format!("  {ct} rs_v_{name} = {val_c};\n"));
                self.bind_var(name, ty.clone());
                Ok(())
            }
            Pat::Tuple(pats) => {
                let tmp = self.fresh("tup");
                let ct = self.c_type(ty);
                out.push_str(&format!("  {ct} {tmp} = {val_c};\n"));
                let elem_tys = match ty {
                    Type::Tuple(ts) => ts.clone(),
                    _ => vec![Type::I64; pats.len()],
                };
                for (i, p) in pats.iter().enumerate() {
                    let et = elem_tys.get(i).cloned().unwrap_or(Type::I64);
                    self.emit_pat_bind(p, &format!("{tmp}._{i}"), &et, out)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn emit_expr(&mut self, expr: &Expr, expected: Option<&Type>, out: &mut String) -> Result<(String, Type), String> {
        match expr {
            Expr::Lit(lit) => Ok(self.emit_lit(lit, expected)),
            Expr::Path(segs, _turbo) => {
                if segs.len() == 1 {
                    let name = &segs[0];
                    if name == "None" {
                        let inner = match expected {
                            Some(Type::Named(n, args)) if n == "Option" && !args.is_empty() => args[0].clone(),
                            _ => Type::I64,
                        };
                        let oname = self.ensure_opt(&inner);
                        return Ok((format!("{oname}_none()"), Type::Named("Option".into(), vec![inner])));
                    }
                    if let Some(ty) = self.lookup_var(name) {
                        return Ok((format!("rs_v_{name}"), ty));
                    }
                    if let Some((ty, _)) = self.consts.get(name).cloned() {
                        return Ok((format!("rs_const_{name}"), ty));
                    }
                    if self.fns.contains_key(name) {
                        return Ok((format!("rs_fn_{name}"), Type::Unit));
                    }
                    return Ok((format!("rs_v_{name}"), Type::I64));
                }
                // Enum unit variant: `Color::Red` or `MyMod::CONST`
                let head = &segs[segs.len() - 2];
                let tail = &segs[segs.len() - 1];
                if let Some(en) = self.enums.get(head).cloned() {
                    if let Some(idx) = en.variants.iter().position(|v| v.name == *tail) {
                        let tmp = self.fresh("ev");
                        out.push_str(&format!("  RsType_{head} {tmp}; memset(&{tmp}, 0, sizeof({tmp})); {tmp}._tag = {idx};\n"));
                        return Ok((tmp, Type::Named(head.clone(), vec![])));
                    }
                }
                let joined = segs.join("__");
                if let Some((ty, _)) = self.consts.get(&joined).cloned() {
                    return Ok((format!("rs_const_{joined}"), ty));
                }
                Ok((format!("rs_fn_{joined}"), Type::Unit))
            }
            Expr::Block(blk) => {
                let res_var = self.fresh("blk");
                let mut inner = String::new();
                let (tail, ty) = self.emit_block(blk, expected, &mut inner)?;
                if ty == Type::Unit || tail.is_empty() {
                    out.push_str(&format!("  {{\n{inner}  }}\n"));
                    Ok((String::new(), Type::Unit))
                } else {
                    let ct = self.c_type(&ty);
                    out.push_str(&format!("  {ct} {res_var};\n  {{\n{inner}    {res_var} = {tail};\n  }}\n"));
                    Ok((res_var, ty))
                }
            }
            Expr::Un { op, expr } => {
                let (inner, ty) = self.emit_expr(expr, expected, out)?;
                match op {
                    UnOp::Neg => Ok((format!("(-({inner}))"), ty)),
                    UnOp::Not => {
                        if ty == Type::Bool {
                            Ok((format!("(!({inner}))"), Type::Bool))
                        } else {
                            Ok((format!("(~({inner}))"), ty))
                        }
                    }
                    UnOp::Deref => {
                        match ty {
                            Type::Ref(t, true) => Ok((format!("(*({inner}))"), *t)),
                            Type::Named(n, args) if n == "Box" => {
                                let t = args.first().cloned().unwrap_or(Type::I64);
                                Ok((format!("(*({inner}))"), t))
                            }
                            _ => Ok((inner, ty)),
                        }
                    }
                    UnOp::Ref => Ok((inner, ty)),
                    UnOp::RefMut => {
                        if matches!(ty, Type::Ref(_, true)) {
                            Ok((inner, ty))
                        } else {
                            Ok((format!("(&({inner}))"), Type::Ref(Box::new(ty), true)))
                        }
                    }
                }
            }
            Expr::Cast { expr, ty } => {
                let rty = self.resolve_ty(ty);
                let (inner, _) = self.emit_expr(expr, None, out)?;
                let ct = self.c_type(&rty);
                Ok((format!("(({ct})({inner}))"), rty))
            }
            Expr::Bin { op, left, right } => {
                let (lc, lty) = self.emit_expr(left, None, out)?;
                let (rc, rty) = self.emit_expr(right, Some(&lty), out)?;
                // String + &str concatenation or == / !=
                if matches!(lty.strip_ref(), Type::Str | Type::String) {
                    if *op == BinOp::Eq {
                        return Ok((format!("rs_str_eq({lc}, {rc})"), Type::Bool));
                    }
                    if *op == BinOp::Ne {
                        return Ok((format!("(!rs_str_eq({lc}, {rc}))"), Type::Bool));
                    }
                    if *op == BinOp::Add {
                        return Ok((format!("rs_str_concat({lc}, {rc})"), Type::String));
                    }
                }
                // Structural equality for structs, enums, Option, Vec
                if matches!(op, BinOp::Eq | BinOp::Ne) {
                    if let Type::Named(tn, _) = lty.strip_ref() {
                        if self.structs.contains_key(tn) || self.enums.contains_key(tn) || tn == "Option" || tn == "Vec" {
                            let eq = self.emit_eq_expr(&lc, &rc, &lty);
                            return Ok((if *op == BinOp::Eq { eq } else { format!("(!({eq}))") }, Type::Bool));
                        }
                    }
                }
                let cop = match op {
                    BinOp::Add => "+", BinOp::Sub => "-", BinOp::Mul => "*", BinOp::Div => "/", BinOp::Rem => "%",
                    BinOp::BitAnd => "&", BinOp::BitOr => "|", BinOp::BitXor => "^", BinOp::Shl => "<<", BinOp::Shr => ">>",
                    BinOp::And => "&&", BinOp::Or => "||",
                    BinOp::Eq => "==", BinOp::Ne => "!=", BinOp::Lt => "<", BinOp::Le => "<=", BinOp::Gt => ">", BinOp::Ge => ">=",
                    BinOp::Assign => "=", BinOp::AddAssign => "+=", BinOp::SubAssign => "-=", BinOp::MulAssign => "*=",
                    BinOp::DivAssign => "/=", BinOp::RemAssign => "%=", BinOp::BitAndAssign => "&=",
                    BinOp::BitOrAssign => "|=", BinOp::BitXorAssign => "^=", BinOp::ShlAssign => "<<=", BinOp::ShrAssign => ">>=",
                };
                let is_cmp = matches!(op, BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge | BinOp::And | BinOp::Or);
                let is_assign = matches!(op, BinOp::Assign | BinOp::AddAssign | BinOp::SubAssign | BinOp::MulAssign | BinOp::DivAssign | BinOp::RemAssign | BinOp::BitAndAssign | BinOp::BitOrAssign | BinOp::BitXorAssign | BinOp::ShlAssign | BinOp::ShrAssign);
                let res_ty = if is_cmp {
                    Type::Bool
                } else if is_assign {
                    Type::Unit
                } else if lty.is_float() || rty.is_float() {
                    Type::F64
                } else {
                    lty
                };
                if is_assign {
                    out.push_str(&format!("  {lc} {cop} {rc};\n"));
                    Ok((String::new(), Type::Unit))
                } else {
                    Ok((format!("(({lc}) {cop} ({rc}))"), res_ty))
                }
            }
            Expr::Field { base, field } => {
                let (bc, bty) = self.emit_expr(base, None, out)?;
                let is_ptr = matches!(bty, Type::Ref(_, true))
                    || matches!(&bty, Type::Named(n, _) if n == "Box");
                let access = if is_ptr { "->" } else { "." };
                let inner_ty = match bty {
                    Type::Ref(t, _) => *t,
                    Type::Named(n, args) if n == "Box" => args.first().cloned().unwrap_or(Type::I64),
                    other => other,
                };
                let fty = match &inner_ty {
                    Type::Tuple(ts) => {
                        let idx: usize = field.trim_start_matches('_').parse().unwrap_or(0);
                        ts.get(idx).cloned().unwrap_or(Type::I64)
                    }
                    Type::Named(sname, _) => self
                        .structs
                        .get(sname)
                        .and_then(|s| s.fields.iter().find(|(n, _)| n == field).map(|(_, t)| t.clone()))
                        .unwrap_or(Type::I64),
                    _ => Type::I64,
                };
                Ok((format!("({bc}{access}{field})"), fty))
            }
            Expr::Index { base, index } => {
                let (bc, bty) = self.emit_expr(base, None, out)?;
                let (ic, _) = self.emit_expr(index, Some(&Type::I64), out)?;
                let stripped = bty.strip_ref().clone();
                let elem_ty = match &stripped {
                    Type::Named(n, args) if n == "Vec" => args.first().cloned().unwrap_or(Type::I64),
                    Type::Slice(e) | Type::Array(e, _) => (**e).clone(),
                    _ => Type::I64,
                };
                let vname = self.ensure_vec(&elem_ty);
                let is_ptr = matches!(bty, Type::Ref(_, true));
                let addr = if is_ptr { bc } else { format!("&({bc})") };
                Ok((format!("(*{vname}_at({addr}, (int64_t)({ic})))"), elem_ty))
            }
            Expr::Tuple(elems) => {
                if elems.is_empty() {
                    return Ok((String::new(), Type::Unit));
                }
                let mut vals = Vec::new();
                let mut tys = Vec::new();
                for e in elems {
                    let (vc, vt) = self.emit_expr(e, None, out)?;
                    vals.push(vc);
                    tys.push(vt);
                }
                let tname = self.ensure_tuple(&tys);
                let tmp = self.fresh("t");
                out.push_str(&format!("  {tname} {tmp} = {{ {} }};\n", vals.join(", ")));
                Ok((tmp, Type::Tuple(tys)))
            }
            Expr::Array(elems) => {
                let elem_hint = match expected {
                    Some(Type::Array(e, _)) | Some(Type::Slice(e)) => Some((**e).clone()),
                    Some(Type::Named(n, a)) if n == "Vec" && !a.is_empty() => Some(a[0].clone()),
                    _ => None,
                };
                let mut vals = Vec::new();
                let mut ety = elem_hint.clone().unwrap_or(Type::I64);
                for (i, e) in elems.iter().enumerate() {
                    let (vc, vt) = self.emit_expr(e, elem_hint.as_ref(), out)?;
                    if i == 0 && elem_hint.is_none() {
                        ety = vt;
                    }
                    vals.push(vc);
                }
                let vname = self.ensure_vec(&ety);
                let tmp = self.fresh("arr");
                out.push_str(&format!("  {vname} {tmp} = {vname}_new();\n"));
                for v in vals {
                    out.push_str(&format!("  {vname}_push(&{tmp}, {v});\n"));
                }
                Ok((tmp, Type::Named("Vec".into(), vec![ety])))
            }
            Expr::ArrayRepeat(val_e, cnt_e) => {
                let (vc, vt) = self.emit_expr(val_e, None, out)?;
                let (cc, _) = self.emit_expr(cnt_e, Some(&Type::I64), out)?;
                let vname = self.ensure_vec(&vt);
                let tmp = self.fresh("rep");
                let idx = self.fresh("i");
                out.push_str(&format!(
                    "  {vname} {tmp} = {vname}_new();\n  for (int64_t {idx} = 0; {idx} < (int64_t)({cc}); {idx}++) {vname}_push(&{tmp}, {vc});\n"
                ));
                Ok((tmp, Type::Named("Vec".into(), vec![vt])))
            }
            Expr::StructLit { path, fields } => {
                let raw_name = path.last().cloned().unwrap_or_default();
                let sname = if raw_name == "Self" {
                    self.cur_self_ty.clone().unwrap_or(raw_name)
                } else {
                    raw_name
                };
                // Enum struct variant: `Shape::Rect { w, h }`
                if path.len() >= 2 {
                    let ename = &path[path.len() - 2];
                    if let Some(en) = self.enums.get(ename).cloned() {
                        if let Some(vidx) = en.variants.iter().position(|v| v.name == sname) {
                            let tmp = self.fresh("ev");
                            out.push_str(&format!("  RsType_{ename} {tmp}; memset(&{tmp}, 0, sizeof({tmp})); {tmp}._tag = {vidx};\n"));
                            for (fnm, fval) in fields {
                                let (vc, _) = self.emit_expr(fval, None, out)?;
                                out.push_str(&format!("  {tmp}._u.v_{sname}.{fnm} = {vc};\n"));
                            }
                            return Ok((tmp, Type::Named(ename.clone(), vec![])));
                        }
                    }
                }
                let sdef = self.structs.get(&sname).cloned();
                let tmp = self.fresh("st");
                out.push_str(&format!("  RsType_{sname} {tmp}; memset(&{tmp}, 0, sizeof({tmp}));\n"));
                for (fnm, fval) in fields {
                    let fhint = sdef.as_ref().and_then(|s| s.fields.iter().find(|(n, _)| n == fnm).map(|(_, t)| t.clone()));
                    let (vc, _) = self.emit_expr(fval, fhint.as_ref(), out)?;
                    out.push_str(&format!("  {tmp}.{fnm} = {vc};\n"));
                }
                Ok((tmp, Type::Named(sname, vec![])))
            }
            Expr::Call { callee, args } => self.emit_call(callee, args, expected, out),
            Expr::MethodCall { receiver, method, turbofish, args } => {
                self.emit_method_call(receiver, method, turbofish, args, expected, out)
            }
            Expr::MacroCall { name, args } => self.emit_macro(name, args, expected, out),
            Expr::If { cond, then_b, else_b } => {
                let (cc, _) = self.emit_expr(cond, Some(&Type::Bool), out)?;
                let mut then_code = String::new();
                let (tval, tty) = self.emit_block(then_b, expected, &mut then_code)?;
                let mut else_code = String::new();
                let (eval, ety) = if let Some(eb) = else_b {
                    self.emit_expr(eb, expected.or(Some(&tty)), &mut else_code)?
                } else {
                    (String::new(), Type::Unit)
                };
                let rty = if tty != Type::Unit { tty } else { ety };
                if rty == Type::Unit || (tval.is_empty() && eval.is_empty()) {
                    out.push_str(&format!("  if ({cc}) {{\n{then_code}  }}"));
                    if else_b.is_some() {
                        out.push_str(&format!(" else {{\n{else_code}  }}"));
                    }
                    out.push('\n');
                    Ok((String::new(), Type::Unit))
                } else {
                    let res = self.fresh("if");
                    let ct = self.c_type(&rty);
                    out.push_str(&format!("  {ct} {res};\n  if ({cc}) {{\n{then_code}"));
                    if !tval.is_empty() {
                        out.push_str(&format!("    {res} = {tval};\n"));
                    }
                    out.push_str(&format!("  }} else {{\n{else_code}"));
                    if !eval.is_empty() {
                        out.push_str(&format!("    {res} = {eval};\n"));
                    }
                    out.push_str("  }\n");
                    Ok((res, rty))
                }
            }
            Expr::IfLet { pat, expr, then_b, else_b } => {
                let (sc, sty) = self.emit_expr(expr, None, out)?;
                let sv = self.fresh("ifl");
                let ct = self.c_type(&sty);
                out.push_str(&format!("  {ct} {sv} = {sc};\n"));
                let mut bind_code = String::new();
                let cond_c = self.emit_pat_check(pat, &sv, &sty, &mut bind_code)?;
                let mut then_code = bind_code;
                let (tval, tty) = self.emit_block(then_b, expected, &mut then_code)?;
                let mut else_code = String::new();
                let (eval, _) = if let Some(eb) = else_b {
                    self.emit_expr(eb, expected, &mut else_code)?
                } else {
                    (String::new(), Type::Unit)
                };
                if tty == Type::Unit || tval.is_empty() {
                    out.push_str(&format!("  if ({cond_c}) {{\n{then_code}  }}"));
                    if else_b.is_some() {
                        out.push_str(&format!(" else {{\n{else_code}  }}"));
                    }
                    out.push('\n');
                    Ok((String::new(), Type::Unit))
                } else {
                    let res = self.fresh("iflr");
                    let rct = self.c_type(&tty);
                    out.push_str(&format!("  {rct} {res};\n  if ({cond_c}) {{\n{then_code}    {res} = {tval};\n  }} else {{\n{else_code}    {res} = {eval};\n  }}\n"));
                    Ok((res, tty))
                }
            }
            Expr::While { cond, body } => {
                let mut ccode = String::new();
                let (cc, _) = self.emit_expr(cond, Some(&Type::Bool), &mut ccode)?;
                let mut bcode = String::new();
                self.loop_res_stack.push(None);
                let _ = self.emit_block(body, None, &mut bcode)?;
                self.loop_res_stack.pop();
                if ccode.is_empty() {
                    out.push_str(&format!("  while ({cc}) {{\n{bcode}  }}\n"));
                } else {
                    out.push_str(&format!("  for (;;) {{\n{ccode}    if (!({cc})) break;\n{bcode}  }}\n"));
                }
                Ok((String::new(), Type::Unit))
            }
            Expr::WhileLet { pat, expr, body } => {
                let mut ecode = String::new();
                let (sc, sty) = self.emit_expr(expr, None, &mut ecode)?;
                let sv = self.fresh("wl");
                let ct = self.c_type(&sty);
                let mut bind_code = String::new();
                self.scopes.push(BTreeMap::new());
                let cond_c = self.emit_pat_check(pat, &sv, &sty, &mut bind_code)?;
                let mut bcode = String::new();
                self.loop_res_stack.push(None);
                let _ = self.emit_block(body, None, &mut bcode)?;
                self.loop_res_stack.pop();
                self.scopes.pop();
                out.push_str(&format!("  for (;;) {{\n{ecode}    {ct} {sv} = {sc};\n    if (!({cond_c})) break;\n{bind_code}{bcode}  }}\n"));
                Ok((String::new(), Type::Unit))
            }
            Expr::Loop { body } => {
                let want_val = expected.is_some_and(|t| *t != Type::Unit);
                let res_var = want_val.then(|| self.fresh("loop"));
                if let (Some(rv), Some(et)) = (&res_var, expected) {
                    let ct = self.c_type(et);
                    out.push_str(&format!("  {ct} {rv} = ({ct}){{0}};\n"));
                }
                self.loop_res_stack.push(res_var.clone());
                let mut bcode = String::new();
                let _ = self.emit_block(body, None, &mut bcode)?;
                self.loop_res_stack.pop();
                out.push_str(&format!("  for (;;) {{\n{bcode}  }}\n"));
                match (res_var, expected) {
                    (Some(rv), Some(et)) => Ok((rv, et.clone())),
                    _ => Ok((String::new(), Type::Unit)),
                }
            }
            Expr::For { pat, iter, body } => {
                if let Expr::Range { start, end, inclusive } = iter.as_ref() {
                    let (sc, _) = match start {
                        Some(s) => self.emit_expr(s, Some(&Type::I64), out)?,
                        None => ("0".into(), Type::I64),
                    };
                    let (ec, _) = match end {
                        Some(e) => self.emit_expr(e, Some(&Type::I64), out)?,
                        None => ("0".into(), Type::I64),
                    };
                    let idx = self.fresh("ri");
                    let end_v = self.fresh("re");
                    let cmp = if *inclusive { "<=" } else { "<" };
                    self.scopes.push(BTreeMap::new());
                    let mut bcode = String::new();
                    self.emit_pat_bind(pat, &idx, &Type::I64, &mut bcode)?;
                    self.loop_res_stack.push(None);
                    let _ = self.emit_block(body, None, &mut bcode)?;
                    self.loop_res_stack.pop();
                    self.scopes.pop();
                    out.push_str(&format!(
                        "  int64_t {end_v} = (int64_t)({ec});\n  for (int64_t {idx} = (int64_t)({sc}); {idx} {cmp} {end_v}; {idx}++) {{\n{bcode}  }}\n"
                    ));
                    return Ok((String::new(), Type::Unit));
                }
                // Iterate over Vec / slice / `.iter()` / `.enumerate()`
                let (is_enum, real_iter) = match iter.as_ref() {
                    Expr::MethodCall { receiver, method, .. } if method == "enumerate" => (true, receiver.as_ref()),
                    _ => (false, iter.as_ref()),
                };
                let real_iter = match real_iter {
                    Expr::MethodCall { receiver, method, .. } if method == "iter" || method == "into_iter" || method == "iter_mut" => receiver.as_ref(),
                    other => other,
                };
                let (vc, vty) = self.emit_expr(real_iter, None, out)?;
                let stripped = vty.strip_ref().clone();
                let ety = match &stripped {
                    Type::Named(n, a) if n == "Vec" => a.first().cloned().unwrap_or(Type::I64),
                    Type::Slice(e) | Type::Array(e, _) => (**e).clone(),
                    _ => Type::I64,
                };
                let vtmp = self.fresh("fv");
                let vct = self.c_type(&stripped);
                let idx = self.fresh("fi");
                let v_expr = if matches!(vty, Type::Ref(_, true)) { format!("(*({vc}))") } else { vc };
                self.scopes.push(BTreeMap::new());
                let mut bcode = String::new();
                if is_enum {
                    let tup_ty = Type::Tuple(vec![Type::Usize, ety.clone()]);
                    let tname = self.ensure_tuple(&[Type::Usize, ety.clone()]);
                    let tv = self.fresh("et");
                    bcode.push_str(&format!("  {tname} {tv} = {{ (uint64_t){idx}, {vtmp}.ptr[{idx}] }};\n"));
                    self.emit_pat_bind(pat, &tv, &tup_ty, &mut bcode)?;
                } else {
                    self.emit_pat_bind(pat, &format!("{vtmp}.ptr[{idx}]"), &ety, &mut bcode)?;
                }
                self.loop_res_stack.push(None);
                let _ = self.emit_block(body, None, &mut bcode)?;
                self.loop_res_stack.pop();
                self.scopes.pop();
                out.push_str(&format!(
                    "  {vct} {vtmp} = {v_expr};\n  for (size_t {idx} = 0; {idx} < {vtmp}.len; {idx}++) {{\n{bcode}  }}\n"
                ));
                Ok((String::new(), Type::Unit))
            }
            Expr::Match { expr, arms } => {
                let (sc, sty) = self.emit_expr(expr, None, out)?;
                let sv = self.fresh("m");
                let ct = self.c_type(&sty);
                out.push_str(&format!("  {ct} {sv} = {sc};\n"));
                let mut arm_codes = Vec::new();
                let mut res_ty = expected.cloned().unwrap_or(Type::Unit);
                for arm in arms {
                    self.scopes.push(BTreeMap::new());
                    let mut bind_code = String::new();
                    let mut cond = self.emit_pat_check(&arm.pat, &sv, &sty, &mut bind_code)?;
                    if let Some(g) = &arm.guard {
                        let mut gcode = String::new();
                        let (gc, _) = self.emit_expr(g, Some(&Type::Bool), &mut gcode)?;
                        if gcode.is_empty() {
                            cond = format!("(({cond}) && ({gc}))");
                        } else {
                            bind_code.push_str(&gcode);
                            cond = format!("(({cond}) && ({gc}))");
                        }
                    }
                    let mut bcode = bind_code;
                    let (bval, bty) = self.emit_expr(&arm.body, expected, &mut bcode)?;
                    if res_ty == Type::Unit && bty != Type::Unit {
                        res_ty = bty;
                    }
                    self.scopes.pop();
                    arm_codes.push((cond, bcode, bval));
                }
                if res_ty == Type::Unit {
                    for (i, (cond, bcode, bval)) in arm_codes.into_iter().enumerate() {
                        let kw = if i == 0 { "if" } else { "else if" };
                        out.push_str(&format!("  {kw} ({cond}) {{\n{bcode}"));
                        if !bval.is_empty() {
                            out.push_str(&format!("    (void)({bval});\n"));
                        }
                        out.push_str("  }\n");
                    }
                    Ok((String::new(), Type::Unit))
                } else {
                    let res = self.fresh("mr");
                    let rct = self.c_type(&res_ty);
                    out.push_str(&format!("  {rct} {res} = ({rct}){{0}};\n"));
                    for (i, (cond, bcode, bval)) in arm_codes.into_iter().enumerate() {
                        let kw = if i == 0 { "if" } else { "else if" };
                        out.push_str(&format!("  {kw} ({cond}) {{\n{bcode}"));
                        if !bval.is_empty() {
                            out.push_str(&format!("    {res} = {bval};\n"));
                        }
                        out.push_str("  }\n");
                    }
                    Ok((res, res_ty))
                }
            }
            Expr::Return(val) => {
                if let Some(v) = val {
                    let rty = self.cur_ret_ty.clone();
                    let (vc, _) = self.emit_expr(v, Some(&rty), out)?;
                    out.push_str(&format!("  return {vc};\n"));
                } else {
                    out.push_str("  return;\n");
                }
                Ok((String::new(), Type::Unit))
            }
            Expr::Break(val) => {
                if let (Some(v), Some(Some(rv))) = (val, self.loop_res_stack.last().cloned()) {
                    let (vc, _) = self.emit_expr(v, None, out)?;
                    out.push_str(&format!("  {rv} = {vc};\n"));
                }
                out.push_str("  break;\n");
                Ok((String::new(), Type::Unit))
            }
            Expr::Continue => {
                out.push_str("  continue;\n");
                Ok((String::new(), Type::Unit))
            }
            Expr::Try(inner) => {
                let (vc, vty) = self.emit_expr(inner, None, out)?;
                let tmp = self.fresh("try");
                let ct = self.c_type(&vty);
                out.push_str(&format!("  {ct} {tmp} = {vc};\n"));
                match vty {
                    Type::Named(n, args) if n == "Result" => {
                        let ok_ty = args.first().cloned().unwrap_or(Type::Unit);
                        let ret_rname = match &self.cur_ret_ty {
                            Type::Named(rn, ra) if rn == "Result" => {
                                let rok = ra.first().cloned().unwrap_or(Type::Unit);
                                self.ensure_res(&rok)
                            }
                            _ => self.ensure_res(&ok_ty),
                        };
                        out.push_str(&format!("  if (!{tmp}.is_ok) return {ret_rname}_err({tmp}.err);\n"));
                        Ok((format!("{tmp}.ok"), ok_ty))
                    }
                    Type::Named(n, args) if n == "Option" => {
                        let some_ty = args.first().cloned().unwrap_or(Type::I64);
                        let ret_oname = match &self.cur_ret_ty {
                            Type::Named(on, oa) if on == "Option" => {
                                let rs = oa.first().cloned().unwrap_or(Type::I64);
                                self.ensure_opt(&rs)
                            }
                            _ => self.ensure_opt(&some_ty),
                        };
                        out.push_str(&format!("  if (!{tmp}.is_some) return {ret_oname}_none();\n"));
                        Ok((format!("{tmp}.val"), some_ty))
                    }
                    other => Ok((tmp, other)),
                }
            }
            Expr::Await(inner) => {
                let (fc, fty) = self.emit_expr(inner, None, out)?;
                let out_ty = match fty {
                    Type::Named(n, a) if n == "Future" => a.first().cloned().unwrap_or(Type::Unit),
                    other => other,
                };
                let tmp = self.fresh("fut");
                let fut_c = self.ensure_future(&out_ty);
                out.push_str(&format!("  {fut_c} {tmp} = {fc};\n"));
                if out_ty == Type::Unit {
                    out.push_str(&format!("  (void){tmp}.poll({tmp}.state);\n"));
                    Ok((String::new(), Type::Unit))
                } else {
                    let res = self.fresh("aw");
                    let ct = self.c_type(&out_ty);
                    out.push_str(&format!("  {ct} {res} = {tmp}.poll({tmp}.state);\n"));
                    Ok((res, out_ty))
                }
            }
            Expr::AsyncBlock(blk) => {
                // Evaluate block inside an eager boxed value-future so `.await` and `block_on` work identically
                let mut inner = String::new();
                let (tail, ty) = self.emit_block(blk, None, &mut inner)?;
                let out_ty = self.resolve_ty(&ty);
                let fut_c = self.ensure_future(&out_ty);
                let poll_ret = if out_ty == Type::Unit { "int32_t".to_string() } else { self.c_type(&out_ty) };
                let id = self.fresh("ab");
                let poll_fn = format!("rs_ab_poll_{id}");
                self.decls.push_str(&format!(
                    "static {poll_ret} {poll_fn}(void *_p) {{ {poll_ret} _v = *({poll_ret} *)_p; free(_p); return _v; }}\n"
                ));
                out.push_str(&format!("  {poll_ret} *{id}_box = ({poll_ret} *)rs_alloc(sizeof({poll_ret}));\n  {{\n{inner}"));
                if out_ty == Type::Unit || tail.is_empty() {
                    out.push_str(&format!("    *{id}_box = 0;\n  }}\n"));
                } else {
                    out.push_str(&format!("    *{id}_box = {tail};\n  }}\n"));
                }
                Ok((format!("(({fut_c}){{ {id}_box, {poll_fn} }})"), Type::Named("Future".into(), vec![out_ty])))
            }
            Expr::Range { .. } | Expr::Closure { .. } => Ok((String::new(), Type::Unit)),
        }
    }

    fn emit_lit(&mut self, lit: &Lit, expected: Option<&Type>) -> (String, Type) {
        match lit {
            Lit::Int(v, suf) => {
                let ty = match suf.as_deref() {
                    Some("i8") => Type::I8,
                    Some("i16") => Type::I16,
                    Some("i32") => Type::I32,
                    Some("i64" | "isize") => Type::I64,
                    Some("u8") => Type::U8,
                    Some("u16") => Type::U16,
                    Some("u32") => Type::U32,
                    Some("u64" | "usize") => Type::Usize,
                    _ => expected.filter(|t| t.is_int()).cloned().unwrap_or(Type::I64),
                };
                if matches!(ty, Type::U64 | Type::Usize) {
                    (format!("((uint64_t){v}ULL)"), ty)
                } else {
                    (format!("((int64_t){v}LL)"), ty)
                }
            }
            Lit::Float(v, suf) => {
                let ty = if suf.as_deref() == Some("f32") { Type::F32 } else { Type::F64 };
                let s = if v.fract() == 0.0 && v.is_finite() { format!("{v:.1}") } else { format!("{v}") };
                (s, ty)
            }
            Lit::Bool(b) => (if *b { "true" } else { "false" }.into(), Type::Bool),
            Lit::Char(c) => (format!("((int32_t){})", *c as u32), Type::Char),
            Lit::Str(s) => (format!("rs_str_from_lit(\"{}\")", escape_c_str(s)), Type::Str),
        }
    }

    fn emit_pat_check(&mut self, pat: &Pat, scrut: &str, ty: &Type, bind_out: &mut String) -> Result<String, String> {
        match pat {
            Pat::Wild => Ok("true".into()),
            Pat::Ident { name, .. } => {
                let ct = self.c_type(ty);
                bind_out.push_str(&format!("    {ct} rs_v_{name} = {scrut};\n"));
                self.bind_var(name, ty.clone());
                Ok("true".into())
            }
            Pat::Lit(lit) => {
                let (lc, lty) = self.emit_lit(lit, Some(ty));
                if matches!(lty, Type::Str) {
                    Ok(format!("rs_str_eq({scrut}, {lc})"))
                } else {
                    Ok(format!("({scrut} == {lc})"))
                }
            }
            Pat::Range(a, b, inc) => {
                let (ac, _) = self.emit_lit(a, Some(ty));
                let (bc, _) = self.emit_lit(b, Some(ty));
                let op = if *inc { "<=" } else { "<" };
                Ok(format!("({scrut} >= {ac} && {scrut} {op} {bc})"))
            }
            Pat::Or(pats) => {
                let mut parts = Vec::new();
                for p in pats {
                    parts.push(self.emit_pat_check(p, scrut, ty, bind_out)?);
                }
                Ok(format!("({})", parts.join(" || ")))
            }
            Pat::Variant { path, fields } => {
                let vname = path.last().cloned().unwrap_or_default();
                if vname == "Some" {
                    let inner_ty = match ty {
                        Type::Named(n, a) if n == "Option" && !a.is_empty() => a[0].clone(),
                        _ => Type::I64,
                    };
                    if let Some((_, p)) = fields.first() {
                        let _ = self.emit_pat_check(p, &format!("{scrut}.val"), &inner_ty, bind_out)?;
                    }
                    return Ok(format!("({scrut}.is_some)"));
                }
                if vname == "None" {
                    return Ok(format!("(!{scrut}.is_some)"));
                }
                if vname == "Ok" {
                    let inner_ty = match ty {
                        Type::Named(n, a) if n == "Result" && !a.is_empty() => a[0].clone(),
                        _ => Type::I64,
                    };
                    if let Some((_, p)) = fields.first() {
                        let _ = self.emit_pat_check(p, &format!("{scrut}.ok"), &inner_ty, bind_out)?;
                    }
                    return Ok(format!("({scrut}.is_ok)"));
                }
                if vname == "Err" {
                    if let Some((_, p)) = fields.first() {
                        let _ = self.emit_pat_check(p, &format!("{scrut}.err"), &Type::String, bind_out)?;
                    }
                    return Ok(format!("(!{scrut}.is_ok)"));
                }
                let ename = if path.len() >= 2 {
                    path[path.len() - 2].clone()
                } else if let Type::Named(n, _) = ty {
                    n.clone()
                } else {
                    String::new()
                };
                if let Some(en) = self.enums.get(&ename).cloned() {
                    if let Some((vidx, var)) = en.variants.iter().enumerate().find(|(_, v)| v.name == vname) {
                        for (i, (fname, fpat)) in fields.iter().enumerate() {
                            let (def_name, def_ty) = var
                                .fields
                                .get(i)
                                .cloned()
                                .unwrap_or((None, Type::I64));
                            let fid = fname.clone().or(def_name).unwrap_or_else(|| format!("_{i}"));
                            let _ = self.emit_pat_check(
                                fpat,
                                &format!("{scrut}._u.v_{vname}.{fid}"),
                                &def_ty,
                                bind_out,
                            )?;
                        }
                        return Ok(format!("({scrut}._tag == {vidx})"));
                    }
                }
                Ok("true".into())
            }
            Pat::Tuple(pats) => {
                let elem_tys = match ty {
                    Type::Tuple(ts) => ts.clone(),
                    _ => vec![Type::I64; pats.len()],
                };
                let mut conds = Vec::new();
                for (i, p) in pats.iter().enumerate() {
                    let et = elem_tys.get(i).cloned().unwrap_or(Type::I64);
                    conds.push(self.emit_pat_check(p, &format!("{scrut}._{i}"), &et, bind_out)?);
                }
                Ok(format!("({})", conds.join(" && ")))
            }
        }
    }

    fn emit_call(&mut self, callee: &Expr, args: &[Expr], expected: Option<&Type>, out: &mut String) -> Result<(String, Type), String> {
        let Expr::Path(segs, turbo) = callee else {
            return Err("unsupported indirect call expression".into());
        };
        let joined = segs.join("::");
        // Built-in constructors & stdlib functions
        match joined.as_str() {
            "Some" => {
                let (vc, vt) = self.emit_expr(&args[0], None, out)?;
                let oname = self.ensure_opt(&vt);
                return Ok((format!("{oname}_some({vc})"), Type::Named("Option".into(), vec![vt])));
            }
            "Ok" => {
                let (vc, vt) = if args.is_empty() {
                    ("0".into(), Type::Unit)
                } else {
                    self.emit_expr(&args[0], None, out)?
                };
                let rname = self.ensure_res(&vt);
                return Ok((format!("{rname}_ok({vc})"), Type::Named("Result".into(), vec![vt, Type::String])));
            }
            "Err" => {
                let (ec, _) = self.emit_expr(&args[0], Some(&Type::String), out)?;
                let ok_ty = match expected {
                    Some(Type::Named(n, a)) if n == "Result" && !a.is_empty() => a[0].clone(),
                    _ => match &self.cur_ret_ty {
                        Type::Named(n, a) if n == "Result" && !a.is_empty() => a[0].clone(),
                        _ => Type::I64,
                    },
                };
                let rname = self.ensure_res(&ok_ty);
                return Ok((format!("{rname}_err({ec})"), Type::Named("Result".into(), vec![ok_ty, Type::String])));
            }
            "block_on" | "std::future::block_on" | "futures::block_on" | "chronolog::block_on" => {
                let (fc, fty) = self.emit_expr(&args[0], None, out)?;
                let out_ty = match fty {
                    Type::Named(n, a) if n == "Future" => a.first().cloned().unwrap_or(Type::Unit),
                    other => other,
                };
                let tmp = self.fresh("bon");
                let fut_c = self.ensure_future(&out_ty);
                out.push_str(&format!("  {fut_c} {tmp} = {fc};\n"));
                if out_ty == Type::Unit {
                    out.push_str(&format!("  (void){tmp}.poll({tmp}.state);\n"));
                    return Ok((String::new(), Type::Unit));
                }
                let res = self.fresh("bonr");
                let ct = self.c_type(&out_ty);
                out.push_str(&format!("  {ct} {res} = {tmp}.poll({tmp}.state);\n"));
                return Ok((res, out_ty));
            }
            "Box::new" => {
                let (vc, vt) = self.emit_expr(&args[0], None, out)?;
                let ct = self.c_type(&vt);
                let tmp = self.fresh("box");
                out.push_str(&format!("  {ct} *{tmp} = ({ct} *)rs_alloc(sizeof({ct})); *{tmp} = {vc};\n"));
                return Ok((tmp, Type::Named("Box".into(), vec![vt])));
            }
            "String::new" => return Ok(("rs_str_new()".into(), Type::String)),
            "String::from" => {
                let (vc, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                return Ok((format!("rs_str_clone({vc})"), Type::String));
            }
            "Vec::new" | "Vec::with_capacity" => {
                let ety = if let Some(t) = turbo.first() {
                    self.resolve_ty(t)
                } else if let Some(Type::Named(n, a)) = expected {
                    if n == "Vec" && !a.is_empty() { a[0].clone() } else { Type::I64 }
                } else {
                    Type::I64
                };
                let vname = self.ensure_vec(&ety);
                return Ok((format!("{vname}_new()"), Type::Named("Vec".into(), vec![ety])));
            }
            "HashMap::new" | "std::collections::HashMap::new" => {
                let vty = match expected {
                    Some(Type::Named(n, a)) if n == "HashMap" && a.len() >= 2 => a[1].clone(),
                    _ => Type::I64,
                };
                if matches!(vty, Type::String | Type::Str) {
                    return Ok(("RsMap_str_str_new()".into(), Type::Named("HashMap".into(), vec![Type::String, Type::String])));
                }
                return Ok(("RsMap_str_i64_new()".into(), Type::Named("HashMap".into(), vec![Type::String, Type::I64])));
            }
            "std::fs::read_to_string" | "fs::read_to_string" | "read_to_string" => {
                let (p, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                return Ok((format!("rs_fs_read_to_string({p})"), Type::Named("Result".into(), vec![Type::String, Type::String])));
            }
            "std::fs::write" | "fs::write" => {
                let (p, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                let (c, _) = self.emit_expr(&args[1], Some(&Type::Str), out)?;
                return Ok((format!("rs_fs_write({p}, {c})"), Type::Named("Result".into(), vec![Type::Unit, Type::String])));
            }
            "std::fs::remove_file" | "fs::remove_file" => {
                let (p, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                return Ok((format!("rs_fs_remove_file({p})"), Type::Named("Result".into(), vec![Type::Unit, Type::String])));
            }
            "std::env::args" | "env::args" => {
                return Ok(("rs_env_args()".into(), Type::Named("Vec".into(), vec![Type::String])));
            }
            "std::env::var" | "env::var" => {
                let (k, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                return Ok((format!("rs_env_var({k})"), Type::Named("Result".into(), vec![Type::String, Type::String])));
            }
            "std::process::exit" | "process::exit" => {
                let (c, _) = self.emit_expr(&args[0], Some(&Type::I32), out)?;
                out.push_str(&format!("  exit((int)({c}));\n"));
                return Ok((String::new(), Type::Unit));
            }
            "std::cmp::min" | "min" => {
                let (a, at) = self.emit_expr(&args[0], None, out)?;
                let (b, _) = self.emit_expr(&args[1], Some(&at), out)?;
                return Ok((format!("(({a}) < ({b}) ? ({a}) : ({b}))"), at));
            }
            "std::cmp::max" | "max" => {
                let (a, at) = self.emit_expr(&args[0], None, out)?;
                let (b, _) = self.emit_expr(&args[1], Some(&at), out)?;
                return Ok((format!("(({a}) > ({b}) ? ({a}) : ({b}))"), at));
            }
            _ => {}
        }

        // Tuple struct constructor `Point(1, 2)`
        if segs.len() == 1 {
            if let Some(s) = self.structs.get(&segs[0]).cloned() {
                if s.is_tuple {
                    let tmp = self.fresh("ts");
                    out.push_str(&format!("  RsType_{} {tmp};\n", s.name));
                    for (i, a) in args.iter().enumerate() {
                        let fty = s.fields.get(i).map(|(_, t)| t.clone());
                        let (ac, _) = self.emit_expr(a, fty.as_ref(), out)?;
                        out.push_str(&format!("  {tmp}._{i} = {ac};\n"));
                    }
                    return Ok((tmp, Type::Named(s.name, vec![])));
                }
            }
        }

        // Enum tuple variant constructor: `Expr::Add(a, b)`
        if segs.len() >= 2 {
            let head = &segs[segs.len() - 2];
            let tail = &segs[segs.len() - 1];
            let resolved_head = if head == "Self" {
                self.cur_self_ty.clone().unwrap_or_else(|| head.clone())
            } else {
                head.clone()
            };
            if let Some(en) = self.enums.get(&resolved_head).cloned() {
                if let Some((vidx, var)) = en.variants.iter().enumerate().find(|(_, v)| v.name == *tail) {
                    let tmp = self.fresh("ev");
                    out.push_str(&format!("  RsType_{resolved_head} {tmp}; memset(&{tmp}, 0, sizeof({tmp})); {tmp}._tag = {vidx};\n"));
                    for (i, a) in args.iter().enumerate() {
                        let fty = var.fields.get(i).map(|(_, t)| t.clone());
                        let (ac, _) = self.emit_expr(a, fty.as_ref(), out)?;
                        out.push_str(&format!("  {tmp}._u.v_{tail}._{i} = {ac};\n"));
                    }
                    return Ok((tmp, Type::Named(resolved_head, vec![])));
                }
            }
            // Associated method: `Rect::new(...)`, `Rect::default()`
            if tail == "default" && self.structs.contains_key(&resolved_head) && !self.methods.contains_key(&(resolved_head.clone(), "default".into())) {
                return Ok((format!("rs_m_{resolved_head}_default()"), Type::Named(resolved_head, vec![])));
            }
            if let Some(m) = self.methods.get(&(resolved_head.clone(), tail.clone())).cloned() {
                let mut cargs = Vec::new();
                for (i, a) in args.iter().enumerate() {
                    let pty = m.params.get(i).map(|p| p.ty.clone());
                    let (ac, _) = self.emit_expr(a, pty.as_ref(), out)?;
                    cargs.push(ac);
                }
                let prev_self = self.cur_self_ty.replace(resolved_head.clone());
                let rty = self.resolve_ty(&m.ret_ty);
                self.cur_self_ty = prev_self;
                return Ok((format!("rs_m_{resolved_head}_{tail}({})", cargs.join(", ")), rty));
            }
        }

        // Plain or module-qualified function call (including generic monomorphization!)
        let fname = if segs.len() == 1 {
            segs[0].clone()
        } else {
            let q = segs.join("__");
            if self.fns.contains_key(&q) { q } else { segs.last().cloned().unwrap_or(q) }
        };
        if let Some(f) = self.fns.get(&fname).cloned() {
            let mut cargs = Vec::new();
            let mut arg_tys = Vec::new();
            for (i, a) in args.iter().enumerate() {
                let pty = f.params.get(i).map(|p| self.resolve_ty(&p.ty));
                let (mut ac, at) = self.emit_expr(a, pty.as_ref(), out)?;
                if let Some(ref target) = pty {
                    ac = self.coerce_dyn(ac, &at, target, out);
                }
                cargs.push(ac);
                arg_tys.push(at);
            }
            if !f.type_params.is_empty() {
                let mut subst = BTreeMap::new();
                for (i, tp) in f.type_params.iter().enumerate() {
                    if let Some(t) = turbo.get(i) {
                        subst.insert(tp.clone(), self.resolve_ty(t));
                    }
                }
                for (p, at) in f.params.iter().zip(arg_tys.iter()) {
                    if let Type::Named(n, a) = &p.ty {
                        if a.is_empty() && f.type_params.contains(n) && !subst.contains_key(n) {
                            subst.insert(n.clone(), at.clone());
                        }
                    }
                }
                let type_args: Vec<Type> = f
                    .type_params
                    .iter()
                    .map(|tp| subst.get(tp).cloned().unwrap_or(Type::I64))
                    .collect();
                let mangled = self.mono_name(&fname, &type_args);
                if !self.emitted_monos.contains(&mangled) {
                    self.mono_queue.push((fname.clone(), type_args));
                }
                let ret_ty = subst_type(&f.ret_ty, &subst);
                let out_ty = if f.is_async { Type::Named("Future".into(), vec![ret_ty]) } else { ret_ty };
                return Ok((format!("{mangled}({})", cargs.join(", ")), out_ty));
            }
            let rty = self.resolve_ty(&f.ret_ty);
            let out_ty = if f.is_async { Type::Named("Future".into(), vec![rty]) } else { rty };
            return Ok((format!("rs_fn_{fname}({})", cargs.join(", ")), out_ty));
        }

        // Fallback C-style call
        let mut cargs = Vec::new();
        for a in args {
            let (ac, _) = self.emit_expr(a, None, out)?;
            cargs.push(ac);
        }
        Ok((format!("rs_fn_{fname}({})", cargs.join(", ")), Type::I64))
    }

    fn emit_method_call(
        &mut self,
        receiver: &Expr,
        method: &str,
        turbofish: &[Type],
        args: &[Expr],
        expected: Option<&Type>,
        out: &mut String,
    ) -> Result<(String, Type), String> {
        // Special iterator chains: `v.iter().map(|x| ...).filter(|x| ...).sum()` / `.collect()` / `.fold(...)`
        if matches!(method, "sum" | "collect" | "fold" | "count" | "any" | "all") {
            if let Some(res) = self.try_emit_iter_chain(receiver, method, args, expected, out)? {
                return Ok(res);
            }
        }
        // `Path::new(p).exists()`
        if method == "exists" {
            if let Expr::Call { callee, args: cargs } = receiver {
                if let Expr::Path(segs, _) = callee.as_ref() {
                    if segs.last().map(String::as_str) == Some("new") && !cargs.is_empty() {
                        let (p, _) = self.emit_expr(&cargs[0], Some(&Type::Str), out)?;
                        return Ok((format!("rs_path_exists({p})"), Type::Bool));
                    }
                }
            }
        }

        let (rc, rty) = self.emit_expr(receiver, None, out)?;
        let is_ptr = matches!(rty, Type::Ref(_, true));
        let stripped = rty.strip_ref().clone();

        // String / &str methods
        if matches!(stripped, Type::Str | Type::String) {
            return match method {
                "len" => Ok((format!("((uint64_t)({rc}).len)"), Type::Usize)),
                "is_empty" => Ok((format!("(({rc}).len == 0)"), Type::Bool)),
                "to_string" | "to_owned" | "clone" => Ok((format!("rs_str_clone({rc})"), Type::String)),
                "as_str" => Ok((rc, Type::Str)),
                "trim" => Ok((format!("rs_str_trim({rc})"), Type::Str)),
                "to_uppercase" => Ok((format!("rs_str_to_upper({rc})"), Type::String)),
                "to_lowercase" => Ok((format!("rs_str_to_lower({rc})"), Type::String)),
                "push_str" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    let addr = if is_ptr { rc } else { format!("&({rc})") };
                    out.push_str(&format!("  rs_str_push_str({addr}, {a});\n"));
                    Ok((String::new(), Type::Unit))
                }
                "push" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Char), out)?;
                    let addr = if is_ptr { rc } else { format!("&({rc})") };
                    out.push_str(&format!("  rs_str_push_char({addr}, {a});\n"));
                    Ok((String::new(), Type::Unit))
                }
                "contains" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    Ok((format!("rs_str_contains({rc}, {a})"), Type::Bool))
                }
                "starts_with" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    Ok((format!("rs_str_starts_with({rc}, {a})"), Type::Bool))
                }
                "ends_with" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    Ok((format!("rs_str_ends_with({rc}, {a})"), Type::Bool))
                }
                "replace" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    let (b, _) = self.emit_expr(&args[1], Some(&Type::Str), out)?;
                    Ok((format!("rs_str_replace({rc}, {a}, {b})"), Type::String))
                }
                "repeat" => {
                    let (n, _) = self.emit_expr(&args[0], Some(&Type::I64), out)?;
                    Ok((format!("rs_str_repeat({rc}, (int64_t)({n}))"), Type::String))
                }
                "split" => {
                    let (sep, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    Ok((format!("rs_str_split({rc}, {sep})"), Type::Named("Vec".into(), vec![Type::String])))
                }
                "lines" => Ok((format!("rs_str_lines({rc})"), Type::Named("Vec".into(), vec![Type::String]))),
                "parse" => {
                    let target = turbofish
                        .first()
                        .cloned()
                        .or_else(|| match expected {
                            Some(Type::Named(n, a)) if n == "Result" && !a.is_empty() => Some(a[0].clone()),
                            _ => None,
                        })
                        .unwrap_or(Type::I64);
                    if target.is_float() {
                        Ok((format!("rs_parse_f64({rc})"), Type::Named("Result".into(), vec![Type::F64, Type::String])))
                    } else {
                        Ok((format!("rs_parse_i64({rc})"), Type::Named("Result".into(), vec![Type::I64, Type::String])))
                    }
                }
                _ => Err(format!("unsupported string method `{method}`")),
            };
        }

        // Vec<T> / Slice methods
        if matches!(&stripped, Type::Named(n, _) if n == "Vec") || matches!(&stripped, Type::Slice(_) | Type::Array(..)) {
            let elem_ty = match &stripped {
                Type::Named(_, a) => a.first().cloned().unwrap_or(Type::I64),
                Type::Slice(e) | Type::Array(e, _) => (**e).clone(),
                _ => Type::I64,
            };
            let vname = self.ensure_vec(&elem_ty);
            let addr = if is_ptr { rc.clone() } else { format!("&({rc})") };
            let val = if is_ptr { format!("(*({rc}))") } else { rc.clone() };
            return match method {
                "len" => Ok((format!("((uint64_t)({val}).len)"), Type::Usize)),
                "is_empty" => Ok((format!("(({val}).len == 0)"), Type::Bool)),
                "push" => {
                    let (a, _) = self.emit_expr(&args[0], Some(&elem_ty), out)?;
                    out.push_str(&format!("  {vname}_push({addr}, {a});\n"));
                    Ok((String::new(), Type::Unit))
                }
                "pop" => {
                    let oname = self.ensure_opt(&elem_ty);
                    let tmp = self.fresh("pop");
                    out.push_str(&format!(
                        "  {oname} {tmp} = ({addr})->len ? {oname}_some({vname}_pop_val({addr})) : {oname}_none();\n"
                    ));
                    Ok((tmp, Type::Named("Option".into(), vec![elem_ty])))
                }
                "clear" => {
                    out.push_str(&format!("  ({addr})->len = 0;\n"));
                    Ok((String::new(), Type::Unit))
                }
                "clone" | "to_vec" => Ok((format!("{vname}_clone({val})"), Type::Named("Vec".into(), vec![elem_ty]))),
                "reverse" => {
                    out.push_str(&format!("  {vname}_reverse({addr});\n"));
                    Ok((String::new(), Type::Unit))
                }
                "sort" => {
                    match elem_ty {
                        Type::I64 | Type::Isize => out.push_str(&format!("  rs_vec_i64_sort({addr});\n")),
                        Type::I32 => out.push_str(&format!("  rs_vec_i32_sort({addr});\n")),
                        Type::F64 => out.push_str(&format!("  rs_vec_f64_sort({addr});\n")),
                        _ => {}
                    }
                    Ok((String::new(), Type::Unit))
                }
                "join" => {
                    let (sep, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                    Ok((format!("rs_vec_str_join({val}, {sep})"), Type::String))
                }
                "get" => {
                    let (idx, _) = self.emit_expr(&args[0], Some(&Type::I64), out)?;
                    let oname = self.ensure_opt(&elem_ty);
                    let tmp = self.fresh("vg");
                    let iv = self.fresh("vi");
                    out.push_str(&format!(
                        "  int64_t {iv} = (int64_t)({idx});\n  {oname} {tmp} = ({iv} >= 0 && (size_t){iv} < ({val}).len) ? {oname}_some(({val}).ptr[{iv}]) : {oname}_none();\n"
                    ));
                    Ok((tmp, Type::Named("Option".into(), vec![elem_ty])))
                }
                "first" => {
                    let oname = self.ensure_opt(&elem_ty);
                    Ok((format!("(({val}).len ? {oname}_some(({val}).ptr[0]) : {oname}_none())"), Type::Named("Option".into(), vec![elem_ty])))
                }
                "last" => {
                    let oname = self.ensure_opt(&elem_ty);
                    Ok((format!("(({val}).len ? {oname}_some(({val}).ptr[({val}).len - 1]) : {oname}_none())"), Type::Named("Option".into(), vec![elem_ty])))
                }
                "contains" => {
                    let (needle, _) = self.emit_expr(&args[0], Some(&elem_ty), out)?;
                    let res = self.fresh("has");
                    let idx = self.fresh("hi");
                    let eq = if matches!(elem_ty, Type::Str | Type::String) {
                        format!("rs_str_eq(({val}).ptr[{idx}], {needle})")
                    } else {
                        format!("(({val}).ptr[{idx}] == ({needle}))")
                    };
                    out.push_str(&format!("  bool {res} = false;\n  for (size_t {idx} = 0; {idx} < ({val}).len; {idx}++) if ({eq}) {{ {res} = true; break; }}\n"));
                    Ok((res, Type::Bool))
                }
                "iter" | "into_iter" | "iter_mut" | "collect" => Ok((val, Type::Named("Vec".into(), vec![elem_ty]))),
                _ => Err(format!("unsupported Vec method `{method}`")),
            };
        }

        // Option<T> methods
        if let Type::Named(n, a) = &stripped {
            if n == "Option" {
                let inner = a.first().cloned().unwrap_or(Type::I64);
                let oname = self.ensure_opt(&inner);
                return match method {
                    "is_some" => Ok((format!("({rc}).is_some"), Type::Bool)),
                    "is_none" => Ok((format!("(!({rc}).is_some)"), Type::Bool)),
                    "unwrap" => Ok((format!("{oname}_unwrap({rc})"), inner)),
                    "expect" => Ok((format!("{oname}_unwrap({rc})"), inner)),
                    "unwrap_or" => {
                        let (d, _) = self.emit_expr(&args[0], Some(&inner), out)?;
                        Ok((format!("{oname}_unwrap_or({rc}, {d})"), inner))
                    }
                    "copied" | "cloned" => Ok((rc, stripped)),
                    _ => Err(format!("unsupported Option method `{method}`")),
                };
            }
            if n == "Result" {
                let ok_ty = a.first().cloned().unwrap_or(Type::Unit);
                let rname = self.ensure_res(&ok_ty);
                return match method {
                    "is_ok" => Ok((format!("({rc}).is_ok"), Type::Bool)),
                    "is_err" => Ok((format!("(!({rc}).is_ok)"), Type::Bool)),
                    "unwrap" => Ok((format!("{rname}_unwrap({rc})"), ok_ty)),
                    "expect" => {
                        let (m, _) = self.emit_expr(&args[0], Some(&Type::Str), out)?;
                        Ok((format!("{rname}_expect({rc}, {m})"), ok_ty))
                    }
                    "unwrap_or" => {
                        let (d, _) = self.emit_expr(&args[0], Some(&ok_ty), out)?;
                        Ok((format!("{rname}_unwrap_or({rc}, {d})"), ok_ty))
                    }
                    _ => Err(format!("unsupported Result method `{method}`")),
                };
            }
            if n == "HashMap" {
                let is_str_val = matches!(a.get(1), Some(Type::String | Type::Str));
                let mp = if is_str_val { "RsMap_str_str" } else { "RsMap_str_i64" };
                let vty = if is_str_val { Type::String } else { Type::I64 };
                let addr = if is_ptr { rc.clone() } else { format!("&({rc})") };
                return match method {
                    "insert" => {
                        let (k, _) = self.emit_expr(&args[0], Some(&Type::String), out)?;
                        let (v, _) = self.emit_expr(&args[1], Some(&vty), out)?;
                        out.push_str(&format!("  {mp}_insert({addr}, {k}, {v});\n"));
                        Ok((String::new(), Type::Unit))
                    }
                    "get" => {
                        let (k, _) = self.emit_expr(&args[0], Some(&Type::String), out)?;
                        Ok((format!("{mp}_get({addr}, {k})"), Type::Named("Option".into(), vec![vty])))
                    }
                    "contains_key" => {
                        let (k, _) = self.emit_expr(&args[0], Some(&Type::String), out)?;
                        Ok((format!("RsMap_str_i64_contains({addr}, {k})"), Type::Bool))
                    }
                    "remove" => {
                        let (k, _) = self.emit_expr(&args[0], Some(&Type::String), out)?;
                        Ok((format!("RsMap_str_i64_remove({addr}, {k})"), Type::Named("Option".into(), vec![vty])))
                    }
                    "len" => Ok((format!("((uint64_t)({addr})->len)"), Type::Usize)),
                    "is_empty" => Ok((format!("(({addr})->len == 0)"), Type::Bool)),
                    _ => Err(format!("unsupported HashMap method `{method}`")),
                };
            }
        }

        // Numeric methods
        if stripped.is_int() || stripped.is_float() {
            return match method {
                "abs" => {
                    if stripped.is_float() {
                        Ok((format!("fabs({rc})"), Type::F64))
                    } else {
                        Ok((format!("llabs((long long)({rc}))"), stripped))
                    }
                }
                "sqrt" => Ok((format!("sqrt((double)({rc}))"), Type::F64)),
                "floor" => Ok((format!("floor((double)({rc}))"), Type::F64)),
                "ceil" => Ok((format!("ceil((double)({rc}))"), Type::F64)),
                "round" => Ok((format!("round((double)({rc}))"), Type::F64)),
                "sin" => Ok((format!("sin((double)({rc}))"), Type::F64)),
                "cos" => Ok((format!("cos((double)({rc}))"), Type::F64)),
                "pow" | "powi" | "powf" => {
                    let (e, _) = self.emit_expr(&args[0], None, out)?;
                    if stripped.is_float() {
                        Ok((format!("pow((double)({rc}), (double)({e}))"), Type::F64))
                    } else {
                        Ok((format!("((int64_t)pow((double)({rc}), (double)({e})))"), stripped))
                    }
                }
                "min" => {
                    let (b, _) = self.emit_expr(&args[0], Some(&stripped), out)?;
                    Ok((format!("(({rc}) < ({b}) ? ({rc}) : ({b}))"), stripped))
                }
                "max" => {
                    let (b, _) = self.emit_expr(&args[0], Some(&stripped), out)?;
                    Ok((format!("(({rc}) > ({b}) ? ({rc}) : ({b}))"), stripped))
                }
                "to_string" => {
                    if stripped.is_float() {
                        Ok((format!("rs_fmt_f64((double)({rc}))"), Type::String))
                    } else {
                        Ok((format!("rs_fmt_i64((int64_t)({rc}))"), Type::String))
                    }
                }
                "clone" => Ok((rc, stripped)),
                _ => Err(format!("unsupported numeric method `{method}`")),
            };
        }

        // Dynamic trait object dispatch (`&dyn Trait` / `Box<dyn Trait>`)
        let dyn_trait = match &stripped {
            Type::DynTrait(tn) => Some(tn.clone()),
            Type::Named(n, a) if n == "Box" => match a.first() {
                Some(Type::DynTrait(tn)) => Some(tn.clone()),
                _ => None,
            },
            _ => None,
        };
        if let Some(tname) = dyn_trait {
            if let Some(tr) = self.traits.get(&tname).cloned() {
                if let Some(m) = tr.methods.iter().find(|m| m.name == method) {
                    let dv = self.fresh("dyn");
                    out.push_str(&format!("  RsDyn_{tname} {dv} = {rc};\n"));
                    let mut cargs = vec![format!("{dv}.data")];
                    let offset = usize::from(m.params.first().is_some_and(|p| p.is_self));
                    for (i, a) in args.iter().enumerate() {
                        let pty = m.params.get(i + offset).map(|p| p.ty.clone());
                        let (ac, _) = self.emit_expr(a, pty.as_ref(), out)?;
                        cargs.push(ac);
                    }
                    let rty = self.resolve_ty(&m.ret_ty);
                    return Ok((format!("{dv}.vtable->{method}({})", cargs.join(", ")), rty));
                }
            }
        }

        // User-defined `impl` / `trait` methods
        if let Type::Named(tname, _) = &stripped {
            if method == "clone" && !self.methods.contains_key(&(tname.clone(), "clone".into())) {
                return Ok((rc, stripped));
            }
            if let Some(m) = self.methods.get(&(tname.clone(), method.to_string())).cloned() {
                let mut cargs = Vec::new();
                if let Some(first) = m.params.first() {
                    if first.is_self {
                        let wants_mut_ptr = matches!(first.ty, Type::Ref(_, true));
                        if wants_mut_ptr && !is_ptr {
                            cargs.push(format!("&({rc})"));
                        } else if !wants_mut_ptr && is_ptr {
                            cargs.push(format!("(*({rc}))"));
                        } else {
                            cargs.push(rc.clone());
                        }
                    }
                }
                let offset = usize::from(m.params.first().is_some_and(|p| p.is_self));
                for (i, a) in args.iter().enumerate() {
                    let pty = m.params.get(i + offset).map(|p| p.ty.clone());
                    let (ac, _) = self.emit_expr(a, pty.as_ref(), out)?;
                    cargs.push(ac);
                }
                let prev_self = self.cur_self_ty.replace(tname.clone());
                let rty = self.resolve_ty(&m.ret_ty);
                self.cur_self_ty = prev_self;
                return Ok((format!("rs_m_{tname}_{method}({})", cargs.join(", ")), rty));
            }
        }

        Err(format!("unsupported method `{method}` on type `{stripped:?}`"))
    }

    fn try_emit_iter_chain(
        &mut self,
        mut cur: &Expr,
        term: &str,
        term_args: &[Expr],
        expected: Option<&Type>,
        out: &mut String,
    ) -> Result<Option<(String, Type)>, String> {
        enum Stage<'a> {
            Map(&'a str, &'a Expr),
            Filter(&'a str, &'a Expr),
        }
        let mut stages = Vec::new();
        loop {
            match cur {
                Expr::MethodCall { receiver, method, args, .. } if method == "map" => {
                    if let Some(Expr::Closure { params, body }) = args.first() {
                        stages.push(Stage::Map(params.first().map(|(n, _)| n.as_str()).unwrap_or("_"), body));
                        cur = receiver;
                        continue;
                    }
                    return Ok(None);
                }
                Expr::MethodCall { receiver, method, args, .. } if method == "filter" => {
                    if let Some(Expr::Closure { params, body }) = args.first() {
                        stages.push(Stage::Filter(params.first().map(|(n, _)| n.as_str()).unwrap_or("_"), body));
                        cur = receiver;
                        continue;
                    }
                    return Ok(None);
                }
                Expr::MethodCall { receiver, method, .. } if matches!(method.as_str(), "iter" | "into_iter" | "copied" | "cloned") => {
                    cur = receiver;
                    continue;
                }
                _ => break,
            }
        }
        stages.reverse();

        // Source is either a Range `a..b` or a Vec/slice
        let (is_range, r_start, r_end, r_inc, src_var, src_ty) = match cur {
            Expr::Range { start, end, inclusive } => {
                let (sc, _) = match start { Some(s) => self.emit_expr(s, Some(&Type::I64), out)?, None => ("0".into(), Type::I64) };
                let (ec, _) = match end { Some(e) => self.emit_expr(e, Some(&Type::I64), out)?, None => ("0".into(), Type::I64) };
                (true, sc, ec, *inclusive, String::new(), Type::I64)
            }
            _ => {
                let (vc, vt) = self.emit_expr(cur, None, out)?;
                let stripped = vt.strip_ref().clone();
                let et = match &stripped {
                    Type::Named(n, a) if n == "Vec" => a.first().cloned().unwrap_or(Type::I64),
                    Type::Slice(e) | Type::Array(e, _) => (**e).clone(),
                    _ => return Ok(None),
                };
                let vtmp = self.fresh("it");
                let ct = self.c_type(&stripped);
                let vex = if matches!(vt, Type::Ref(_, true)) { format!("(*({vc}))") } else { vc };
                out.push_str(&format!("  {ct} {vtmp} = {vex};\n"));
                (false, String::new(), String::new(), false, vtmp, et)
            }
        };

        let idx = self.fresh("ii");
        let mut item_expr = if is_range { idx.clone() } else { format!("{src_var}.ptr[{idx}]") };
        let mut item_ty = src_ty;
        let mut loop_body = String::new();
        self.scopes.push(BTreeMap::new());

        for st in stages {
            match st {
                Stage::Filter(pname, body) => {
                    let ct = self.c_type(&item_ty);
                    let fv = self.fresh("fv");
                    let ok = self.fresh("ok");
                    let mut inner = String::new();
                    self.scopes.push(BTreeMap::new());
                    self.bind_var(pname, item_ty.clone());
                    let (cond, _) = self.emit_expr(body, Some(&Type::Bool), &mut inner)?;
                    self.scopes.pop();
                    loop_body.push_str(&format!(
                        "    {ct} {fv} = {item_expr};\n    bool {ok};\n    {{\n      {ct} rs_v_{pname} = {fv};\n{inner}      {ok} = ({cond});\n    }}\n    if (!{ok}) continue;\n"
                    ));
                    item_expr = fv;
                }
                Stage::Map(pname, body) => {
                    let ct = self.c_type(&item_ty);
                    let mv = self.fresh("mv");
                    let mut inner = String::new();
                    self.scopes.push(BTreeMap::new());
                    self.bind_var(pname, item_ty.clone());
                    let (mc, mt) = self.emit_expr(body, None, &mut inner)?;
                    self.scopes.pop();
                    let mct = self.c_type(&mt);
                    loop_body.push_str(&format!(
                        "    {mct} {mv};\n    {{\n      {ct} rs_v_{pname} = {item_expr};\n{inner}      {mv} = {mc};\n    }}\n"
                    ));
                    item_expr = mv;
                    item_ty = mt;
                }
            }
        }

        let (res_var, res_ty, init_decl) = match term {
            "sum" => {
                let rv = self.fresh("sum");
                let sty = expected.filter(|t| t.is_int() || t.is_float()).cloned().unwrap_or(item_ty.clone());
                let ct = self.c_type(&sty);
                loop_body.push_str(&format!("    {rv} += ({ct})({item_expr});\n"));
                (rv.clone(), sty, format!("  {ct} {rv} = 0;\n"))
            }
            "count" => {
                let rv = self.fresh("cnt");
                loop_body.push_str(&format!("    {rv}++;\n"));
                (rv.clone(), Type::Usize, format!("  uint64_t {rv} = 0;\n"))
            }
            "collect" => {
                let rv = self.fresh("col");
                let vname = self.ensure_vec(&item_ty);
                loop_body.push_str(&format!("    {vname}_push(&{rv}, {item_expr});\n"));
                (rv.clone(), Type::Named("Vec".into(), vec![item_ty.clone()]), format!("  {vname} {rv} = {vname}_new();\n"))
            }
            "fold" => {
                let (init_c, init_ty) = self.emit_expr(&term_args[0], None, out)?;
                let rv = self.fresh("acc");
                let ct = self.c_type(&init_ty);
                if let Some(Expr::Closure { params, body }) = term_args.get(1) {
                    let ap = params.first().map(|(n, _)| n.as_str()).unwrap_or("_a");
                    let ip = params.get(1).map(|(n, _)| n.as_str()).unwrap_or("_x");
                    let ict = self.c_type(&item_ty);
                    loop_body.push_str(&format!("    {ct} rs_v_{ap} = {rv}; {ict} rs_v_{ip} = {item_expr};\n"));
                    self.bind_var(ap, init_ty.clone());
                    self.bind_var(ip, item_ty.clone());
                    let (next_c, _) = self.emit_expr(body, Some(&init_ty), &mut loop_body)?;
                    loop_body.push_str(&format!("    {rv} = {next_c};\n"));
                }
                (rv.clone(), init_ty, format!("  {ct} {rv} = {init_c};\n"))
            }
            "any" | "all" => {
                let rv = self.fresh("pred");
                let is_any = term == "any";
                if let Some(Expr::Closure { params, body }) = term_args.first() {
                    let ip = params.first().map(|(n, _)| n.as_str()).unwrap_or("_x");
                    let ict = self.c_type(&item_ty);
                    loop_body.push_str(&format!("    {ict} rs_v_{ip} = {item_expr};\n"));
                    self.bind_var(ip, item_ty.clone());
                    let (pc, _) = self.emit_expr(body, Some(&Type::Bool), &mut loop_body)?;
                    if is_any {
                        loop_body.push_str(&format!("    if ({pc}) {{ {rv} = true; break; }}\n"));
                    } else {
                        loop_body.push_str(&format!("    if (!({pc})) {{ {rv} = false; break; }}\n"));
                    }
                }
                (rv.clone(), Type::Bool, format!("  bool {rv} = {};\n", if is_any { "false" } else { "true" }))
            }
            _ => {
                self.scopes.pop();
                return Ok(None);
            }
        };
        self.scopes.pop();

        out.push_str(&init_decl);
        if is_range {
            let cmp = if r_inc { "<=" } else { "<" };
            let ev = self.fresh("iend");
            out.push_str(&format!(
                "  int64_t {ev} = (int64_t)({r_end});\n  for (int64_t {idx} = (int64_t)({r_start}); {idx} {cmp} {ev}; {idx}++) {{\n{loop_body}  }}\n"
            ));
        } else {
            out.push_str(&format!(
                "  for (size_t {idx} = 0; {idx} < {src_var}.len; {idx}++) {{\n{loop_body}  }}\n"
            ));
        }
        Ok(Some((res_var, res_ty)))
    }

    fn emit_macro(&mut self, name: &str, args: &[Expr], expected: Option<&Type>, out: &mut String) -> Result<(String, Type), String> {
        match name {
            "println" | "print" | "eprintln" | "eprint" | "format" => {
                let newline = name == "println" || name == "eprintln";
                let stream = if name.starts_with('e') { "stderr" } else { "stdout" };
                let s = self.emit_format_str(args, newline, out)?;
                if name == "format" {
                    Ok((s, Type::String))
                } else {
                    out.push_str(&format!("  fwrite({s}.ptr, 1, {s}.len, {stream});\n"));
                    Ok((String::new(), Type::Unit))
                }
            }
            "vec" => self.emit_expr(&Expr::Array(args.to_vec()), expected, out),
            "vec_repeat" => self.emit_expr(
                &Expr::ArrayRepeat(Box::new(args[0].clone()), Box::new(args[1].clone())),
                expected,
                out,
            ),
            "assert" => {
                let (c, _) = self.emit_expr(&args[0], Some(&Type::Bool), out)?;
                let msg = if args.len() > 1 {
                    let s = self.emit_format_str(&args[1..], false, out)?;
                    format!("{s}.ptr")
                } else {
                    "\"assertion failed\"".into()
                };
                out.push_str(&format!("  if (!({c})) rs_panic(\"%s\", {msg});\n"));
                Ok((String::new(), Type::Unit))
            }
            "assert_eq" | "assert_ne" => {
                let (a, at) = self.emit_expr(&args[0], None, out)?;
                let (b, _) = self.emit_expr(&args[1], Some(&at), out)?;
                let va = self.fresh("aeq");
                let vb = self.fresh("beq");
                let ct = self.c_type(&at);
                out.push_str(&format!("  {ct} {va} = {a}; {ct} {vb} = {b};\n"));
                let eq = self.emit_eq_expr(&va, &vb, &at);
                let cond = if name == "assert_eq" { format!("!({eq})") } else { eq };
                let fa = self.fmt_value(&va, &at, "");
                let fb = self.fmt_value(&vb, &at, "");
                out.push_str(&format!(
                    "  if ({cond}) rs_panic(\"assertion `{name}!` failed: left=%s, right=%s\", ({fa}).ptr, ({fb}).ptr);\n"
                ));
                Ok((String::new(), Type::Unit))
            }
            "panic" | "todo" | "unreachable" => {
                if args.is_empty() {
                    out.push_str(&format!("  rs_panic(\"explicit {name}!\");\n"));
                } else {
                    let s = self.emit_format_str(args, false, out)?;
                    out.push_str(&format!("  rs_panic(\"%s\", {s}.ptr);\n"));
                }
                Ok((String::new(), Type::Unit))
            }
            "dbg" => {
                let (vc, vt) = self.emit_expr(&args[0], expected, out)?;
                let tmp = self.fresh("dbg");
                let ct = self.c_type(&vt);
                let fv = self.fmt_value(&tmp, &vt, "");
                out.push_str(&format!("  {ct} {tmp} = {vc};\n  fprintf(stderr, \"[dbg] = %s\\n\", ({fv}).ptr);\n"));
                Ok((tmp, vt))
            }
            "join" => {
                // `join!(f1, f2, ...)` polls all futures and returns their tuple
                let mut fvars = Vec::new();
                let mut out_tys = Vec::new();
                for a in args {
                    let (fc, fty) = self.emit_expr(a, None, out)?;
                    let ot = match fty {
                        Type::Named(n, ta) if n == "Future" => ta.first().cloned().unwrap_or(Type::Unit),
                        other => other,
                    };
                    let fv = self.fresh("jf");
                    let fut_c = self.ensure_future(&ot);
                    out.push_str(&format!("  {fut_c} {fv} = {fc};\n"));
                    fvars.push(fv);
                    out_tys.push(ot);
                }
                let mut vals = Vec::new();
                for (fv, ot) in fvars.iter().zip(out_tys.iter()) {
                    let rv = self.fresh("jv");
                    let ct = self.c_type(ot);
                    out.push_str(&format!("  {ct} {rv} = {fv}.poll({fv}.state);\n"));
                    vals.push(rv);
                }
                let tname = self.ensure_tuple(&out_tys);
                let res = self.fresh("jt");
                out.push_str(&format!("  {tname} {res} = {{ {} }};\n", vals.join(", ")));
                Ok((res, Type::Tuple(out_tys)))
            }
            "matches" => {
                // `matches!(expr, pat)` parsed as 2 exprs; handle simple equality
                let (a, at) = self.emit_expr(&args[0], None, out)?;
                let (b, _) = self.emit_expr(&args[1], Some(&at), out)?;
                Ok((self.emit_eq_expr(&a, &b, &at), Type::Bool))
            }
            _ => Err(format!("unsupported macro `{name}!`")),
        }
    }

    fn emit_eq_expr(&self, a: &str, b: &str, ty: &Type) -> String {
        match ty.strip_ref() {
            Type::Str | Type::String => format!("rs_str_eq({a}, {b})"),
            Type::Named(n, args) if n == "Vec" => {
                let elem_ty = args.first().cloned().unwrap_or(Type::I64);
                let eq_fn = match elem_ty {
                    Type::Str | Type::String => "rs_str_eq",
                    _ => "",
                };
                if eq_fn.is_empty() {
                    format!("(({a}).len == ({b}).len && (({a}).len == 0 || memcmp(({a}).ptr, ({b}).ptr, ({a}).len * sizeof(*({a}).ptr)) == 0))")
                } else {
                    format!("(({a}).len == ({b}).len)")
                }
            }
            Type::Named(n, _) if n == "Option" => {
                format!("(({a}).is_some == ({b}).is_some && (!({a}).is_some || ({a}).val == ({b}).val))")
            }
            Type::Named(n, _) if self.enums.contains_key(n) || self.structs.contains_key(n) => {
                format!("rs_eq_{n}({a}, {b})")
            }
            _ => format!("(({a}) == ({b}))"),
        }
    }

    fn coerce_dyn(&mut self, expr_c: String, val_ty: &Type, target_ty: &Type, out: &mut String) -> String {
        let target_trait = match target_ty {
            Type::DynTrait(tn) => Some((tn.clone(), false)),
            Type::Ref(inner, _) => match inner.as_ref() {
                Type::DynTrait(tn) => Some((tn.clone(), false)),
                _ => None,
            },
            Type::Named(n, a) if n == "Box" => match a.first() {
                Some(Type::DynTrait(tn)) => Some((tn.clone(), true)),
                _ => None,
            },
            _ => None,
        };
        let Some((tname, _is_box)) = target_trait else { return expr_c };
        match val_ty {
            Type::Named(n, a) if n == "Box" => {
                if let Some(Type::Named(concrete, _)) = a.first() {
                    return format!("((RsDyn_{tname}){{ (void *)({expr_c}), &rs_vt_{tname}_{concrete} }})");
                }
            }
            Type::Ref(inner, true) => {
                if let Type::Named(concrete, _) = inner.as_ref() {
                    return format!("((RsDyn_{tname}){{ (void *)({expr_c}), &rs_vt_{tname}_{concrete} }})");
                }
            }
            Type::Named(concrete, _) if self.structs.contains_key(concrete) || self.enums.contains_key(concrete) => {
                let tmp = self.fresh("dobj");
                out.push_str(&format!("  RsType_{concrete} *{tmp} = (RsType_{concrete} *)rs_alloc(sizeof(RsType_{concrete})); *{tmp} = {expr_c};\n"));
                return format!("((RsDyn_{tname}){{ (void *){tmp}, &rs_vt_{tname}_{concrete} }})");
            }
            _ => {}
        }
        expr_c
    }

    fn fmt_value(&self, cexpr: &str, ty: &Type, spec: &str) -> String {
        match ty.strip_ref() {
            Type::Str | Type::String => cexpr.to_string(),
            Type::Named(n, _) if self.structs.contains_key(n) || self.enums.contains_key(n) => {
                format!("rs_dbg_{n}({cexpr})")
            }
            Type::Bool => format!("rs_fmt_bool({cexpr})"),
            Type::Char => format!("rs_fmt_char({cexpr})"),
            Type::F32 | Type::F64 => {
                if let Some(rest) = spec.strip_prefix('.') {
                    if let Ok(p) = rest.parse::<usize>() {
                        return format!("rs_fmt_f64_prec((double)({cexpr}), {p})");
                    }
                }
                format!("rs_fmt_f64((double)({cexpr}))")
            }
            Type::U8 | Type::U16 | Type::U32 | Type::U64 | Type::Usize => {
                if spec == "x" {
                    format!("rs_fmt_hex((uint64_t)({cexpr}), false)")
                } else if spec == "X" {
                    format!("rs_fmt_hex((uint64_t)({cexpr}), true)")
                } else {
                    format!("rs_fmt_u64((uint64_t)({cexpr}))")
                }
            }
            _ => {
                if spec == "x" {
                    format!("rs_fmt_hex((uint64_t)({cexpr}), false)")
                } else if spec == "X" {
                    format!("rs_fmt_hex((uint64_t)({cexpr}), true)")
                } else {
                    format!("rs_fmt_i64((int64_t)({cexpr}))")
                }
            }
        }
    }

    fn emit_format_str(&mut self, args: &[Expr], newline: bool, out: &mut String) -> Result<String, String> {
        let res = self.fresh("fmt");
        out.push_str(&format!("  RsStr {res} = rs_str_new();\n"));
        if args.is_empty() {
            if newline {
                out.push_str(&format!("  rs_str_push_cstr(&{res}, \"\\n\", 1);\n"));
            }
            return Ok(res);
        }
        let fmt_str = match &args[0] {
            Expr::Lit(Lit::Str(s)) => s.clone(),
            other => {
                let (vc, vt) = self.emit_expr(other, None, out)?;
                let fv = self.fmt_value(&vc, &vt, "");
                out.push_str(&format!("  rs_str_push_str(&{res}, {fv});\n"));
                if newline {
                    out.push_str(&format!("  rs_str_push_cstr(&{res}, \"\\n\", 1);\n"));
                }
                return Ok(res);
            }
        };
        let mut arg_idx = 1usize;
        let bytes = fmt_str.as_bytes();
        let mut i = 0;
        let mut lit_buf = String::new();
        while i < bytes.len() {
            if bytes[i] == b'{' && i + 1 < bytes.len() && bytes[i + 1] == b'{' {
                lit_buf.push('{');
                i += 2;
                continue;
            }
            if bytes[i] == b'}' && i + 1 < bytes.len() && bytes[i + 1] == b'}' {
                lit_buf.push('}');
                i += 2;
                continue;
            }
            if bytes[i] == b'{' {
                if !lit_buf.is_empty() {
                    let esc = escape_c_str(&lit_buf);
                    out.push_str(&format!("  rs_str_push_cstr(&{res}, \"{esc}\", {});\n", lit_buf.len()));
                    lit_buf.clear();
                }
                let start = i + 1;
                while i < bytes.len() && bytes[i] != b'}' {
                    i += 1;
                }
                let inside = &fmt_str[start..i];
                if i < bytes.len() {
                    i += 1;
                }
                let (named, spec) = match inside.split_once(':') {
                    Some((a, b)) => (a, b),
                    None => (inside, ""),
                };
                let (vc, vt) = if !named.is_empty() && named.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !named.chars().next().unwrap().is_ascii_digit() {
                    let ty = self.lookup_var(named).unwrap_or(Type::I64);
                    (format!("rs_v_{named}"), ty)
                } else if let Some(a) = args.get(arg_idx) {
                    arg_idx += 1;
                    self.emit_expr(a, None, out)?
                } else {
                    ("rs_str_new()".into(), Type::String)
                };
                let fv = self.fmt_value(&vc, &vt, spec);
                out.push_str(&format!("  rs_str_push_str(&{res}, {fv});\n"));
            } else {
                let c = fmt_str[i..].chars().next().unwrap();
                lit_buf.push(c);
                i += c.len_utf8();
            }
        }
        if newline {
            lit_buf.push('\n');
        }
        if !lit_buf.is_empty() {
            let esc = escape_c_str(&lit_buf);
            out.push_str(&format!("  rs_str_push_cstr(&{res}, \"{esc}\", {});\n", lit_buf.len()));
        }
        Ok(res)
    }

    fn emit_test_main(&mut self) {
        let mut s = String::from(
            "\nint main(int argc, char **argv) {\n  rs_argc = argc; rs_argv = argv;\n  const char *filter = argc > 1 ? argv[1] : NULL;\n  int passed = 0, failed = 0, total = 0;\n",
        );
        for (name, _) in &self.test_fns {
            let display = name.replace("__", "::");
            s.push_str(&format!("  if (!filter || strstr(\"{display}\", filter)) total++;\n"));
        }
        s.push_str("  printf(\"\\nrunning %d test%s\\n\", total, total == 1 ? \"\" : \"s\");\n");
        for (name, should_panic) in &self.test_fns {
            let display = name.replace("__", "::");
            s.push_str(&format!(
                "  if (!filter || strstr(\"{display}\", filter)) {{\n    printf(\"test {display} ... \"); fflush(stdout);\n    rs_catch_panic = 1;\n    int panicked = setjmp(rs_panic_jmp);\n    if (!panicked) rs_fn_{name}();\n    rs_catch_panic = 0;\n    int ok = {} ? (panicked != 0) : (panicked == 0);\n    if (ok) {{ printf(\"ok\\n\"); passed++; }} else {{ printf(\"FAILED (%s)\\n\", panicked ? rs_panic_msg : \"did not panic\"); failed++; }}\n  }}\n",
                if *should_panic { 1 } else { 0 }
            ));
        }
        s.push_str(
            "  printf(\"\\ntest result: %s. %d passed; %d failed; 0 ignored\\n\\n\", failed == 0 ? \"ok\" : \"FAILED\", passed, failed);\n  return failed == 0 ? 0 : 101;\n}\n",
        );
        self.out.push_str(&s);
    }
}

fn escape_c_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'\\' => out.push_str("\\\\"),
            b'"' => out.push_str("\\\""),
            b'\n' => out.push_str("\\n"),
            b'\r' => out.push_str("\\r"),
            b'\t' => out.push_str("\\t"),
            0 => out.push_str("\\0"),
            32..=126 => out.push(b as char),
            other => out.push_str(&format!("\\x{other:02x}")),
        }
    }
    out
}

fn subst_type(ty: &Type, map: &BTreeMap<String, Type>) -> Type {
    match ty {
        Type::Named(n, a) if a.is_empty() => map.get(n).cloned().unwrap_or_else(|| ty.clone()),
        Type::Named(n, a) => Type::Named(n.clone(), a.iter().map(|t| subst_type(t, map)).collect()),
        Type::Ref(inner, m) => Type::Ref(Box::new(subst_type(inner, map)), *m),
        Type::Slice(inner) => Type::Slice(Box::new(subst_type(inner, map))),
        Type::Array(inner, len) => Type::Array(Box::new(subst_type(inner, map)), *len),
        Type::Tuple(ts) => Type::Tuple(ts.iter().map(|t| subst_type(t, map)).collect()),
        other => other.clone(),
    }
}

fn subst_fn(f: &FnItem, map: &BTreeMap<String, Type>) -> FnItem {
    let mut out = f.clone();
    out.type_params.clear();
    for p in &mut out.params {
        p.ty = subst_type(&p.ty, map);
    }
    out.ret_ty = subst_type(&out.ret_ty, map);
    out
}
