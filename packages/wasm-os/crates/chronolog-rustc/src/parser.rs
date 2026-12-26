//! Recursive-descent + Pratt parser for Rust 2021 with module file resolution.

use crate::ast::*;
use crate::lexer::{lex, Span, TokKind, Token};
use crate::macros;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub struct Parser {
    tokens: Vec<Token>,
    pos: usize,
    filename: String,
    base_dir: PathBuf,
    allow_struct_lit: bool,
    cfgs: BTreeMap<String, Option<String>>,
}

pub fn default_cfgs(test_mode: bool) -> BTreeMap<String, Option<String>> {
    let mut cfgs = BTreeMap::new();
    cfgs.insert("target_arch".into(), Some("wasm32".into()));
    cfgs.insert("target_os".into(), Some("wasi".into()));
    cfgs.insert("target_env".into(), Some("p1".into()));
    cfgs.insert("target_pointer_width".into(), Some("32".into()));
    cfgs.insert("target_endian".into(), Some("little".into()));
    cfgs.insert("unix".into(), None);
    if test_mode {
        cfgs.insert("test".into(), None);
    }
    cfgs
}

#[allow(dead_code)]
pub fn parse_file(path: &Path) -> Result<Crate, String> {
    parse_file_with_cfgs(path, &default_cfgs(false))
}

pub fn parse_file_with_cfgs(path: &Path, cfgs: &BTreeMap<String, Option<String>>) -> Result<Crate, String> {
    let src = std::fs::read_to_string(path)
        .map_err(|e| format!("{}: error: cannot read file: {e}", path.display()))?;
    let dir = path.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
    parse_str_with_cfgs(&src, &path.to_string_lossy(), dir, cfgs)
}

#[allow(dead_code)]
pub fn parse_str(src: &str, filename: &str, base_dir: PathBuf) -> Result<Crate, String> {
    parse_str_with_cfgs(src, filename, base_dir, &default_cfgs(false))
}

pub fn parse_str_with_cfgs(
    src: &str,
    filename: &str,
    base_dir: PathBuf,
    cfgs: &BTreeMap<String, Option<String>>,
) -> Result<Crate, String> {
    let raw_tokens = lex(src, filename)?;
    let tokens = macros::expand_macros(raw_tokens, filename, cfgs)?;
    let mut p = Parser {
        tokens,
        pos: 0,
        filename: filename.to_string(),
        base_dir,
        allow_struct_lit: true,
        cfgs: cfgs.clone(),
    };
    let mut items = Vec::new();
    while !p.at(&TokKind::Eof) {
        if p.eat(&TokKind::Semi) {
            continue;
        }
        if let Some(it) = p.parse_item_checked()? {
            items.push(it);
        }
    }
    Ok(Crate { items })
}

impl Parser {
    fn peek(&self) -> &TokKind {
        self.tokens.get(self.pos).map(|t| &t.kind).unwrap_or(&TokKind::Eof)
    }

    fn peek2(&self) -> &TokKind {
        self.tokens.get(self.pos + 1).map(|t| &t.kind).unwrap_or(&TokKind::Eof)
    }

    fn span(&self) -> Span {
        self.tokens.get(self.pos).map(|t| t.span.clone()).unwrap_or(Span { line: 0, col: 0 })
    }

    fn at(&self, k: &TokKind) -> bool {
        self.peek() == k
    }

    fn bump(&mut self) -> Token {
        let tok = self.tokens[self.pos].clone();
        if self.pos + 1 < self.tokens.len() {
            self.pos += 1;
        }
        tok
    }

    fn eat(&mut self, k: &TokKind) -> bool {
        if self.at(k) {
            self.bump();
            true
        } else {
            false
        }
    }

    fn err(&self, msg: &str) -> String {
        let s = self.span();
        format!("{}:{}:{}: error: {msg}", self.filename, s.line, s.col)
    }

    fn expect(&mut self, k: &TokKind) -> Result<(), String> {
        if self.eat(k) {
            Ok(())
        } else {
            Err(self.err(&format!("expected `{k:?}`, found `{:?}`", self.peek())))
        }
    }

    fn expect_ident(&mut self) -> Result<String, String> {
        match self.bump().kind {
            TokKind::Ident(s) => Ok(s),
            TokKind::KwSelfLower => Ok("self".into()),
            TokKind::KwSelfUpper => Ok("Self".into()),
            TokKind::KwCrate => Ok("crate".into()),
            TokKind::KwSuper => Ok("super".into()),
            other => Err(self.err(&format!("expected identifier, found `{other:?}`"))),
        }
    }

    fn parse_attrs(&mut self) -> Result<(Vec<Attr>, bool), String> {
        let mut attrs = Vec::new();
        let mut cfg_active = true;
        while self.at(&TokKind::Hash) {
            self.bump();
            let _inner = self.eat(&TokKind::Bang);
            self.expect(&TokKind::LBracket)?;
            let name = self.expect_ident()?;
            let mut args = Vec::new();
            let mut raw_tokens = Vec::new();
            if self.eat(&TokKind::LParen) {
                let mut depth = 1;
                while depth > 0 && !self.at(&TokKind::Eof) {
                    let tok = self.bump();
                    match &tok.kind {
                        TokKind::LParen => { depth += 1; raw_tokens.push(tok); }
                        TokKind::RParen => {
                            depth -= 1;
                            if depth > 0 { raw_tokens.push(tok); }
                        }
                        TokKind::Ident(s) => { args.push(s.clone()); raw_tokens.push(tok); }
                        TokKind::Str(s) => { args.push(s.clone()); raw_tokens.push(tok); }
                        _ => raw_tokens.push(tok),
                    }
                }
            } else if self.eat(&TokKind::Eq) {
                if let TokKind::Str(s) = self.bump().kind {
                    args.push(s);
                }
            }
            while !self.at(&TokKind::RBracket) && !self.at(&TokKind::Eof) {
                self.bump();
            }
            self.expect(&TokKind::RBracket)?;
            if name == "cfg" && !macros::eval_cfg_tokens(&raw_tokens, &self.cfgs) {
                cfg_active = false;
            }
            attrs.push(Attr { name, args });
        }
        Ok((attrs, cfg_active))
    }

    fn skip_vis(&mut self) {
        if self.eat(&TokKind::KwPub) && self.eat(&TokKind::LParen) {
            let mut d = 1;
            while d > 0 && !self.at(&TokKind::Eof) {
                match self.bump().kind {
                    TokKind::LParen => d += 1,
                    TokKind::RParen => d -= 1,
                    _ => {}
                }
            }
        }
    }

    fn parse_generics(&mut self) -> Result<Vec<String>, String> {
        let mut params = Vec::new();
        if !self.eat(&TokKind::Lt) {
            return Ok(params);
        }
        while !self.at(&TokKind::Gt) && !self.at(&TokKind::Eof) {
            let name = self.expect_ident()?;
            params.push(name);
            if self.eat(&TokKind::Colon) {
                // Skip trait bounds until `,` or `>`
                let mut depth = 0;
                while !self.at(&TokKind::Eof) {
                    if depth == 0 && (self.at(&TokKind::Comma) || self.at(&TokKind::Gt)) {
                        break;
                    }
                    match self.bump().kind {
                        TokKind::Lt => depth += 1,
                        TokKind::Gt => depth -= 1,
                        _ => {}
                    }
                }
            }
            if !self.eat(&TokKind::Comma) {
                break;
            }
        }
        self.expect(&TokKind::Gt)?;
        Ok(params)
    }

    fn skip_where_clause(&mut self) {
        if !self.eat(&TokKind::KwWhere) {
            return;
        }
        while !self.at(&TokKind::LBrace) && !self.at(&TokKind::Semi) && !self.at(&TokKind::Eof) {
            self.bump();
        }
    }

    fn parse_item_checked(&mut self) -> Result<Option<Item>, String> {
        let (attrs, active) = self.parse_attrs()?;
        let item = self.parse_item_body(attrs)?;
        Ok(if active { Some(item) } else { None })
    }

    fn parse_item(&mut self) -> Result<Item, String> {
        let (attrs, _) = self.parse_attrs()?;
        self.parse_item_body(attrs)
    }

    fn parse_item_body(&mut self, attrs: Vec<Attr>) -> Result<Item, String> {
        self.skip_vis();
        let _is_const = self.at(&TokKind::KwConst) && matches!(self.peek2(), TokKind::KwFn);
        if _is_const {
            self.bump();
        }
        let is_async = self.eat(&TokKind::KwAsync);
        let _is_unsafe = self.eat(&TokKind::KwUnsafe);
        if self.at(&TokKind::KwExtern) {
            self.bump();
            if matches!(self.peek(), TokKind::Str(_)) {
                self.bump();
            }
        }
        match self.peek() {
            TokKind::KwFn => Ok(Item::Fn(self.parse_fn(attrs, is_async)?)),
            TokKind::KwStruct => Ok(Item::Struct(self.parse_struct(attrs)?)),
            TokKind::KwEnum => Ok(Item::Enum(self.parse_enum(attrs)?)),
            TokKind::KwImpl => Ok(Item::Impl(self.parse_impl()?)),
            TokKind::KwTrait => Ok(Item::Trait(self.parse_trait()?)),
            TokKind::KwConst | TokKind::KwStatic => {
                self.bump();
                let _ = self.eat(&TokKind::KwMut);
                let name = self.expect_ident()?;
                self.expect(&TokKind::Colon)?;
                let ty = self.parse_type()?;
                self.expect(&TokKind::Eq)?;
                let value = self.parse_expr()?;
                self.expect(&TokKind::Semi)?;
                Ok(Item::Const { name, ty, value })
            }
            TokKind::KwType => {
                self.bump();
                let name = self.expect_ident()?;
                let _ = self.parse_generics()?;
                self.expect(&TokKind::Eq)?;
                let ty = self.parse_type()?;
                self.expect(&TokKind::Semi)?;
                Ok(Item::TypeAlias { name, ty })
            }
            TokKind::KwMod => self.parse_mod(),
            TokKind::KwUse => self.parse_use(),
            other => Err(self.err(&format!("expected item, found `{other:?}`"))),
        }
    }

    fn parse_mod(&mut self) -> Result<Item, String> {
        self.expect(&TokKind::KwMod)?;
        let name = self.expect_ident()?;
        if self.eat(&TokKind::Semi) {
            // Load external module file: <base_dir>/<name>.rs or <base_dir>/<name>/mod.rs
            let direct = self.base_dir.join(format!("{name}.rs"));
            let nested = self.base_dir.join(&name).join("mod.rs");
            let target = if direct.exists() {
                direct
            } else if nested.exists() {
                nested
            } else {
                return Err(self.err(&format!("module file not found for `mod {name};`")));
            };
            let sub = parse_file_with_cfgs(&target, &self.cfgs)?;
            Ok(Item::Mod { name, items: sub.items })
        } else {
            self.expect(&TokKind::LBrace)?;
            let mut items = Vec::new();
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                if self.eat(&TokKind::Semi) {
                    continue;
                }
                if let Some(it) = self.parse_item_checked()? {
                    items.push(it);
                }
            }
            self.expect(&TokKind::RBrace)?;
            Ok(Item::Mod { name, items })
        }
    }

    fn parse_use(&mut self) -> Result<Item, String> {
        self.expect(&TokKind::KwUse)?;
        let mut path = Vec::new();
        loop {
            if self.eat(&TokKind::LBrace) {
                let mut d = 1;
                while d > 0 && !self.at(&TokKind::Eof) {
                    match self.bump().kind {
                        TokKind::LBrace => d += 1,
                        TokKind::RBrace => d -= 1,
                        _ => {}
                    }
                }
                break;
            }
            if self.eat(&TokKind::Star) {
                path.push("*".into());
                break;
            }
            path.push(self.expect_ident()?);
            if self.eat(&TokKind::KwAs) {
                let _alias = self.expect_ident()?;
                break;
            }
            if !self.eat(&TokKind::ColonColon) {
                break;
            }
        }
        self.expect(&TokKind::Semi)?;
        Ok(Item::Use { path })
    }

    fn parse_fn(&mut self, attrs: Vec<Attr>, is_async: bool) -> Result<FnItem, String> {
        self.expect(&TokKind::KwFn)?;
        let name = self.expect_ident()?;
        let type_params = self.parse_generics()?;
        self.expect(&TokKind::LParen)?;
        let mut params = Vec::new();
        while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
            if self.at(&TokKind::And) && matches!(self.peek2(), TokKind::KwSelfLower | TokKind::KwMut) {
                self.bump();
                let is_mut = self.eat(&TokKind::KwMut);
                self.expect(&TokKind::KwSelfLower)?;
                params.push(Param {
                    name: "self".into(),
                    ty: Type::Ref(Box::new(Type::Named("Self".into(), vec![])), is_mut),
                    is_mut,
                    is_self: true,
                });
            } else if self.at(&TokKind::KwSelfLower)
                || (self.at(&TokKind::KwMut) && self.peek2() == &TokKind::KwSelfLower)
            {
                let is_mut = self.eat(&TokKind::KwMut);
                self.bump();
                params.push(Param {
                    name: "self".into(),
                    ty: Type::Named("Self".into(), vec![]),
                    is_mut,
                    is_self: true,
                });
            } else {
                let is_mut = self.eat(&TokKind::KwMut);
                let pname = self.expect_ident()?;
                self.expect(&TokKind::Colon)?;
                let ty = self.parse_type()?;
                params.push(Param { name: pname, ty, is_mut, is_self: false });
            }
            if !self.eat(&TokKind::Comma) {
                break;
            }
        }
        self.expect(&TokKind::RParen)?;
        let ret_ty = if self.eat(&TokKind::Arrow) {
            self.parse_type()?
        } else {
            Type::Unit
        };
        self.skip_where_clause();
        let body = if self.eat(&TokKind::Semi) {
            Block { stmts: vec![], tail: None }
        } else {
            self.parse_block()?
        };
        Ok(FnItem { attrs, name, is_async, type_params, params, ret_ty, body })
    }

    fn parse_struct(&mut self, attrs: Vec<Attr>) -> Result<StructItem, String> {
        self.expect(&TokKind::KwStruct)?;
        let name = self.expect_ident()?;
        let type_params = self.parse_generics()?;
        self.skip_where_clause();
        if self.eat(&TokKind::Semi) {
            return Ok(StructItem { attrs, name, type_params, fields: vec![], is_tuple: false });
        }
        if self.eat(&TokKind::LParen) {
            let mut fields = Vec::new();
            let mut idx = 0;
            while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                self.skip_vis();
                let ty = self.parse_type()?;
                fields.push((format!("_{idx}"), ty));
                idx += 1;
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RParen)?;
            self.expect(&TokKind::Semi)?;
            return Ok(StructItem { attrs, name, type_params, fields, is_tuple: true });
        }
        self.expect(&TokKind::LBrace)?;
        let mut fields = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let _ = self.parse_attrs()?;
            self.skip_vis();
            let fname = self.expect_ident()?;
            self.expect(&TokKind::Colon)?;
            let ty = self.parse_type()?;
            fields.push((fname, ty));
            if !self.eat(&TokKind::Comma) {
                break;
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(StructItem { attrs, name, type_params, fields, is_tuple: false })
    }

    fn parse_enum(&mut self, attrs: Vec<Attr>) -> Result<EnumItem, String> {
        self.expect(&TokKind::KwEnum)?;
        let name = self.expect_ident()?;
        let type_params = self.parse_generics()?;
        self.skip_where_clause();
        self.expect(&TokKind::LBrace)?;
        let mut variants = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let _ = self.parse_attrs()?;
            let vname = self.expect_ident()?;
            let mut fields = Vec::new();
            if self.eat(&TokKind::LParen) {
                while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                    fields.push((None, self.parse_type()?));
                    if !self.eat(&TokKind::Comma) {
                        break;
                    }
                }
                self.expect(&TokKind::RParen)?;
            } else if self.eat(&TokKind::LBrace) {
                while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                    let fnm = self.expect_ident()?;
                    self.expect(&TokKind::Colon)?;
                    fields.push((Some(fnm), self.parse_type()?));
                    if !self.eat(&TokKind::Comma) {
                        break;
                    }
                }
                self.expect(&TokKind::RBrace)?;
            } else if self.eat(&TokKind::Eq) {
                let _ = self.parse_expr()?;
            }
            variants.push(Variant { name: vname, fields });
            if !self.eat(&TokKind::Comma) {
                break;
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(EnumItem { attrs, name, type_params, variants })
    }

    fn parse_impl(&mut self) -> Result<ImplItem, String> {
        self.expect(&TokKind::KwImpl)?;
        let type_params = self.parse_generics()?;
        let first_ty = self.parse_type()?;
        let (trait_name, target_ty) = if self.eat(&TokKind::KwFor) {
            let tname = match first_ty {
                Type::Named(n, _) => Some(n),
                _ => None,
            };
            (tname, self.parse_type()?)
        } else {
            (None, first_ty)
        };
        self.skip_where_clause();
        self.expect(&TokKind::LBrace)?;
        let mut methods = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let (attrs, active) = self.parse_attrs()?;
            self.skip_vis();
            if self.at(&TokKind::KwConst) && matches!(self.peek2(), TokKind::KwFn) {
                self.bump();
            }
            let is_async = self.eat(&TokKind::KwAsync);
            if self.at(&TokKind::KwFn) {
                let m = self.parse_fn(attrs, is_async)?;
                if active { methods.push(m); }
            } else if self.at(&TokKind::KwType) {
                while !self.eat(&TokKind::Semi) && !self.at(&TokKind::Eof) {
                    self.bump();
                }
            } else {
                return Err(self.err("expected method in `impl` block"));
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(ImplItem { type_params, trait_name, target_ty, methods })
    }

    fn parse_trait(&mut self) -> Result<TraitItem, String> {
        self.expect(&TokKind::KwTrait)?;
        let name = self.expect_ident()?;
        let _ = self.parse_generics()?;
        self.skip_where_clause();
        self.expect(&TokKind::LBrace)?;
        let mut methods = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let (attrs, active) = self.parse_attrs()?;
            self.skip_vis();
            let is_async = self.eat(&TokKind::KwAsync);
            if self.at(&TokKind::KwFn) {
                let m = self.parse_fn(attrs, is_async)?;
                if active { methods.push(m); }
            } else {
                while !self.eat(&TokKind::Semi) && !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                    self.bump();
                }
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(TraitItem { name, methods })
    }

    fn parse_type(&mut self) -> Result<Type, String> {
        if self.eat(&TokKind::And) {
            let is_mut = self.eat(&TokKind::KwMut);
            let inner = self.parse_type()?;
            return Ok(Type::Ref(Box::new(inner), is_mut));
        }
        if self.eat(&TokKind::Star) {
            let _ = self.eat(&TokKind::KwConst) || self.eat(&TokKind::KwMut);
            let inner = self.parse_type()?;
            return Ok(Type::Ref(Box::new(inner), true));
        }
        if self.eat(&TokKind::LParen) {
            if self.eat(&TokKind::RParen) {
                return Ok(Type::Unit);
            }
            let mut elems = vec![self.parse_type()?];
            while self.eat(&TokKind::Comma) {
                if self.at(&TokKind::RParen) {
                    break;
                }
                elems.push(self.parse_type()?);
            }
            self.expect(&TokKind::RParen)?;
            return Ok(if elems.len() == 1 { elems.pop().unwrap() } else { Type::Tuple(elems) });
        }
        if self.eat(&TokKind::LBracket) {
            let elem = self.parse_type()?;
            if self.eat(&TokKind::Semi) {
                let len = match self.bump().kind {
                    TokKind::Int(v, _) => v as usize,
                    _ => return Err(self.err("expected array length literal")),
                };
                self.expect(&TokKind::RBracket)?;
                return Ok(Type::Array(Box::new(elem), len));
            }
            self.expect(&TokKind::RBracket)?;
            return Ok(Type::Slice(Box::new(elem)));
        }
        if self.eat(&TokKind::KwDyn) {
            let mut tname = self.expect_ident()?;
            while self.eat(&TokKind::ColonColon) {
                tname = self.expect_ident()?;
            }
            return Ok(Type::DynTrait(tname));
        }
        if self.eat(&TokKind::Bang) {
            return Ok(Type::Unit);
        }
        let mut name = self.expect_ident()?;
        while self.eat(&TokKind::ColonColon) {
            name = self.expect_ident()?;
        }
        if name == "_" {
            return Ok(Type::Infer);
        }
        let mut args = Vec::new();
        if self.eat(&TokKind::Lt) {
            while !self.at(&TokKind::Gt) && !self.at(&TokKind::Shr) && !self.at(&TokKind::Eof) {
                args.push(self.parse_type()?);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            if self.at(&TokKind::Shr) {
                // Split `>>` into two `>` tokens for nested generics like `Vec<Option<i64>>`
                let sp = self.span();
                self.tokens[self.pos] = Token { kind: TokKind::Gt, span: sp };
            } else {
                self.expect(&TokKind::Gt)?;
            }
        }
        Ok(match name.as_str() {
            "bool" => Type::Bool,
            "char" => Type::Char,
            "i8" => Type::I8,
            "i16" => Type::I16,
            "i32" => Type::I32,
            "i64" => Type::I64,
            "isize" => Type::Isize,
            "u8" => Type::U8,
            "u16" => Type::U16,
            "u32" => Type::U32,
            "u64" => Type::U64,
            "usize" => Type::Usize,
            "f32" => Type::F32,
            "f64" => Type::F64,
            "str" => Type::Str,
            "String" => Type::String,
            _ => Type::Named(name, args),
        })
    }

    fn parse_block(&mut self) -> Result<Block, String> {
        self.expect(&TokKind::LBrace)?;
        let mut stmts = Vec::new();
        let mut tail = None;
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            if self.eat(&TokKind::Semi) {
                continue;
            }
            if self.at(&TokKind::KwLet) {
                self.bump();
                let pat = self.parse_pat()?;
                let ty = if self.eat(&TokKind::Colon) { Some(self.parse_type()?) } else { None };
                let init = if self.eat(&TokKind::Eq) { Some(self.parse_expr()?) } else { None };
                self.expect(&TokKind::Semi)?;
                stmts.push(Stmt::Let { pat, ty, init });
                continue;
            }
            if matches!(self.peek(), TokKind::KwFn | TokKind::KwStruct | TokKind::KwEnum | TokKind::KwImpl | TokKind::KwTrait | TokKind::KwConst | TokKind::KwUse | TokKind::KwMod | TokKind::KwType)
                || (self.at(&TokKind::Hash) && self.peek2() == &TokKind::LBracket)
                || self.at(&TokKind::KwPub)
            {
                stmts.push(Stmt::Item(self.parse_item()?));
                continue;
            }
            let expr = self.parse_expr()?;
            let block_like = matches!(
                expr,
                Expr::If { .. } | Expr::IfLet { .. } | Expr::While { .. } | Expr::WhileLet { .. } | Expr::Loop { .. } | Expr::For { .. } | Expr::Match { .. } | Expr::Block(_)
            );
            if self.eat(&TokKind::Semi) {
                stmts.push(Stmt::Expr(expr));
            } else if self.at(&TokKind::RBrace) {
                tail = Some(Box::new(expr));
                break;
            } else if block_like {
                stmts.push(Stmt::Expr(expr));
            } else {
                return Err(self.err("expected `;` or `}` after expression"));
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(Block { stmts, tail })
    }

    fn parse_pat(&mut self) -> Result<Pat, String> {
        let mut pats = vec![self.parse_pat_single()?];
        while self.eat(&TokKind::Or) {
            pats.push(self.parse_pat_single()?);
        }
        Ok(if pats.len() == 1 { pats.pop().unwrap() } else { Pat::Or(pats) })
    }

    fn parse_pat_single(&mut self) -> Result<Pat, String> {
        let _ = self.eat(&TokKind::And);
        if self.eat(&TokKind::LParen) {
            let mut items = Vec::new();
            while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                items.push(self.parse_pat()?);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RParen)?;
            return Ok(Pat::Tuple(items));
        }
        if let Some(lit) = self.try_parse_lit() {
            if self.eat(&TokKind::DotDotEq) {
                let end = self.try_parse_lit().ok_or_else(|| self.err("expected range end literal"))?;
                return Ok(Pat::Range(lit, end, true));
            }
            if self.eat(&TokKind::DotDot) {
                let end = self.try_parse_lit().ok_or_else(|| self.err("expected range end literal"))?;
                return Ok(Pat::Range(lit, end, false));
            }
            return Ok(Pat::Lit(lit));
        }
        let is_mut = self.eat(&TokKind::KwMut);
        let _ = self.eat(&TokKind::KwRef);
        let first = self.expect_ident()?;
        if first == "_" {
            return Ok(Pat::Wild);
        }
        let mut path = vec![first];
        while self.eat(&TokKind::ColonColon) {
            path.push(self.expect_ident()?);
        }
        if self.eat(&TokKind::LParen) {
            let mut fields = Vec::new();
            while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                fields.push((None, self.parse_pat()?));
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RParen)?;
            return Ok(Pat::Variant { path, fields });
        }
        if self.eat(&TokKind::LBrace) {
            let mut fields = Vec::new();
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                if self.eat(&TokKind::DotDot) {
                    break;
                }
                let fname = self.expect_ident()?;
                let fpat = if self.eat(&TokKind::Colon) {
                    self.parse_pat()?
                } else {
                    Pat::Ident { name: fname.clone(), is_mut: false }
                };
                fields.push((Some(fname), fpat));
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBrace)?;
            return Ok(Pat::Variant { path, fields });
        }
        if path.len() > 1 || matches!(path[0].as_str(), "None" | "Some" | "Ok" | "Err") {
            return Ok(Pat::Variant { path, fields: vec![] });
        }
        Ok(Pat::Ident { name: path.pop().unwrap(), is_mut })
    }

    fn try_parse_lit(&mut self) -> Option<Lit> {
        let neg = if self.at(&TokKind::Minus) && matches!(self.peek2(), TokKind::Int(..) | TokKind::Float(..)) {
            self.bump();
            true
        } else {
            false
        };
        match self.peek().clone() {
            TokKind::Int(v, s) => {
                self.bump();
                Some(Lit::Int(if neg { -v } else { v }, s))
            }
            TokKind::Float(v, s) => {
                self.bump();
                Some(Lit::Float(if neg { -v } else { v }, s))
            }
            TokKind::KwTrue if !neg => { self.bump(); Some(Lit::Bool(true)) }
            TokKind::KwFalse if !neg => { self.bump(); Some(Lit::Bool(false)) }
            TokKind::Char(c) if !neg => { self.bump(); Some(Lit::Char(c)) }
            TokKind::Str(s) if !neg => { self.bump(); Some(Lit::Str(s)) }
            _ => None,
        }
    }

    fn parse_expr(&mut self) -> Result<Expr, String> {
        self.parse_expr_bp(0)
    }

    fn parse_expr_no_struct(&mut self) -> Result<Expr, String> {
        let prev = self.allow_struct_lit;
        self.allow_struct_lit = false;
        let res = self.parse_expr_bp(0);
        self.allow_struct_lit = prev;
        res
    }

    fn parse_expr_bp(&mut self, min_bp: u8) -> Result<Expr, String> {
        let mut lhs = self.parse_prefix()?;
        loop {
            // Range operator `..` / `..=`
            if (self.at(&TokKind::DotDot) || self.at(&TokKind::DotDotEq)) && min_bp <= 3 {
                let inclusive = self.at(&TokKind::DotDotEq);
                self.bump();
                let end = if matches!(self.peek(), TokKind::Semi | TokKind::RParen | TokKind::RBracket | TokKind::RBrace | TokKind::Comma | TokKind::LBrace) {
                    None
                } else {
                    Some(Box::new(self.parse_expr_bp(4)?))
                };
                lhs = Expr::Range { start: Some(Box::new(lhs)), end, inclusive };
                continue;
            }
            // Cast `as Type`
            if self.at(&TokKind::KwAs) && min_bp <= 13 {
                self.bump();
                let ty = self.parse_type()?;
                lhs = Expr::Cast { expr: Box::new(lhs), ty };
                continue;
            }
            let Some((op, l_bp, r_bp)) = self.infix_op() else {
                break;
            };
            if l_bp < min_bp {
                break;
            }
            self.bump();
            let rhs = self.parse_expr_bp(r_bp)?;
            lhs = Expr::Bin { op, left: Box::new(lhs), right: Box::new(rhs) };
        }
        Ok(lhs)
    }

    fn infix_op(&self) -> Option<(BinOp, u8, u8)> {
        Some(match self.peek() {
            TokKind::Eq => (BinOp::Assign, 2, 1),
            TokKind::PlusEq => (BinOp::AddAssign, 2, 1),
            TokKind::MinusEq => (BinOp::SubAssign, 2, 1),
            TokKind::StarEq => (BinOp::MulAssign, 2, 1),
            TokKind::SlashEq => (BinOp::DivAssign, 2, 1),
            TokKind::PercentEq => (BinOp::RemAssign, 2, 1),
            TokKind::AndEq => (BinOp::BitAndAssign, 2, 1),
            TokKind::OrEq => (BinOp::BitOrAssign, 2, 1),
            TokKind::CaretEq => (BinOp::BitXorAssign, 2, 1),
            TokKind::ShlEq => (BinOp::ShlAssign, 2, 1),
            TokKind::ShrEq => (BinOp::ShrAssign, 2, 1),
            TokKind::OrOr => (BinOp::Or, 4, 5),
            TokKind::AndAnd => (BinOp::And, 5, 6),
            TokKind::EqEq => (BinOp::Eq, 6, 7),
            TokKind::Ne => (BinOp::Ne, 6, 7),
            TokKind::Lt => (BinOp::Lt, 6, 7),
            TokKind::Le => (BinOp::Le, 6, 7),
            TokKind::Gt => (BinOp::Gt, 6, 7),
            TokKind::Ge => (BinOp::Ge, 6, 7),
            TokKind::Or => (BinOp::BitOr, 7, 8),
            TokKind::Caret => (BinOp::BitXor, 8, 9),
            TokKind::And => (BinOp::BitAnd, 9, 10),
            TokKind::Shl => (BinOp::Shl, 10, 11),
            TokKind::Shr => (BinOp::Shr, 10, 11),
            TokKind::Plus => (BinOp::Add, 11, 12),
            TokKind::Minus => (BinOp::Sub, 11, 12),
            TokKind::Star => (BinOp::Mul, 12, 13),
            TokKind::Slash => (BinOp::Div, 12, 13),
            TokKind::Percent => (BinOp::Rem, 12, 13),
            _ => return None,
        })
    }

    fn parse_prefix(&mut self) -> Result<Expr, String> {
        let base = match self.peek().clone() {
            TokKind::Minus => {
                self.bump();
                return Ok(Expr::Un { op: UnOp::Neg, expr: Box::new(self.parse_expr_bp(14)?) });
            }
            TokKind::Bang => {
                self.bump();
                return Ok(Expr::Un { op: UnOp::Not, expr: Box::new(self.parse_expr_bp(14)?) });
            }
            TokKind::Star => {
                self.bump();
                return Ok(Expr::Un { op: UnOp::Deref, expr: Box::new(self.parse_expr_bp(14)?) });
            }
            TokKind::And => {
                self.bump();
                let op = if self.eat(&TokKind::KwMut) { UnOp::RefMut } else { UnOp::Ref };
                return Ok(Expr::Un { op, expr: Box::new(self.parse_expr_bp(14)?) });
            }
            TokKind::AndAnd => {
                // `&&x` parsed as `&(&x)`
                self.bump();
                let inner = Expr::Un { op: UnOp::Ref, expr: Box::new(self.parse_expr_bp(14)?) };
                return Ok(Expr::Un { op: UnOp::Ref, expr: Box::new(inner) });
            }
            TokKind::KwReturn => {
                self.bump();
                let v = if matches!(self.peek(), TokKind::Semi | TokKind::RBrace | TokKind::Comma | TokKind::Eof) {
                    None
                } else {
                    Some(Box::new(self.parse_expr()?))
                };
                return Ok(Expr::Return(v));
            }
            TokKind::KwBreak => {
                self.bump();
                let v = if matches!(self.peek(), TokKind::Semi | TokKind::RBrace | TokKind::Comma | TokKind::Eof) {
                    None
                } else {
                    Some(Box::new(self.parse_expr()?))
                };
                return Ok(Expr::Break(v));
            }
            TokKind::KwContinue => { self.bump(); return Ok(Expr::Continue); }
            TokKind::KwIf => return self.parse_if(),
            TokKind::KwWhile => return self.parse_while(),
            TokKind::KwLoop => { self.bump(); return Ok(Expr::Loop { body: self.parse_block()? }); }
            TokKind::KwFor => return self.parse_for(),
            TokKind::KwMatch => return self.parse_match(),
            TokKind::KwAsync => {
                self.bump();
                let _ = self.eat(&TokKind::KwMove);
                Expr::AsyncBlock(self.parse_block()?)
            }
            TokKind::LBrace => return Ok(Expr::Block(self.parse_block()?)),
            TokKind::KwMove | TokKind::Or | TokKind::OrOr => return self.parse_closure(),
            TokKind::Int(v, s) => { self.bump(); Expr::Lit(Lit::Int(v, s)) }
            TokKind::Float(v, s) => { self.bump(); Expr::Lit(Lit::Float(v, s)) }
            TokKind::KwTrue => { self.bump(); Expr::Lit(Lit::Bool(true)) }
            TokKind::KwFalse => { self.bump(); Expr::Lit(Lit::Bool(false)) }
            TokKind::Char(c) => { self.bump(); Expr::Lit(Lit::Char(c)) }
            TokKind::Str(s) => { self.bump(); Expr::Lit(Lit::Str(s)) }
            TokKind::LParen => {
                self.bump();
                if self.eat(&TokKind::RParen) {
                    Expr::Tuple(vec![])
                } else {
                    let first = self.parse_expr()?;
                    if self.eat(&TokKind::Comma) {
                        let mut items = vec![first];
                        while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                            items.push(self.parse_expr()?);
                            if !self.eat(&TokKind::Comma) {
                                break;
                            }
                        }
                        self.expect(&TokKind::RParen)?;
                        Expr::Tuple(items)
                    } else {
                        self.expect(&TokKind::RParen)?;
                        first
                    }
                }
            }
            TokKind::LBracket => {
                self.bump();
                if self.eat(&TokKind::RBracket) {
                    Expr::Array(vec![])
                } else {
                    let first = self.parse_expr()?;
                    if self.eat(&TokKind::Semi) {
                        let count = self.parse_expr()?;
                        self.expect(&TokKind::RBracket)?;
                        Expr::ArrayRepeat(Box::new(first), Box::new(count))
                    } else {
                        let mut elems = vec![first];
                        while self.eat(&TokKind::Comma) {
                            if self.at(&TokKind::RBracket) {
                                break;
                            }
                            elems.push(self.parse_expr()?);
                        }
                        self.expect(&TokKind::RBracket)?;
                        Expr::Array(elems)
                    }
                }
            }
            TokKind::Ident(_) | TokKind::KwSelfLower | TokKind::KwSelfUpper | TokKind::KwCrate | TokKind::KwSuper => {
                self.parse_path_expr()?
            }
            other => return Err(self.err(&format!("expected expression, found `{other:?}`"))),
        };
        self.parse_postfix(base)
    }

    fn parse_path_expr(&mut self) -> Result<Expr, String> {
        let mut path = vec![self.expect_ident()?];
        let mut turbo = Vec::new();
        while self.eat(&TokKind::ColonColon) {
            if self.eat(&TokKind::Lt) {
                while !self.at(&TokKind::Gt) && !self.at(&TokKind::Eof) {
                    turbo.push(self.parse_type()?);
                    if !self.eat(&TokKind::Comma) {
                        break;
                    }
                }
                self.expect(&TokKind::Gt)?;
            } else {
                path.push(self.expect_ident()?);
            }
        }
        // Macro invocation: `println!(...)`, `vec![...]`, `format!(...)`
        if self.eat(&TokKind::Bang) {
            let name = path.last().cloned().unwrap_or_default();
            let close = if self.eat(&TokKind::LParen) {
                TokKind::RParen
            } else if self.eat(&TokKind::LBracket) {
                TokKind::RBracket
            } else {
                self.expect(&TokKind::LBrace)?;
                TokKind::RBrace
            };
            let mut args = Vec::new();
            // Special case for `vec![val; count]`
            if name == "vec" && !self.at(&close) {
                let first = self.parse_expr()?;
                if self.eat(&TokKind::Semi) {
                    let count = self.parse_expr()?;
                    self.expect(&close)?;
                    return Ok(Expr::MacroCall { name: "vec_repeat".into(), args: vec![first, count] });
                }
                args.push(first);
                while self.eat(&TokKind::Comma) {
                    if self.at(&close) {
                        break;
                    }
                    args.push(self.parse_expr()?);
                }
                self.expect(&close)?;
                return Ok(Expr::MacroCall { name, args });
            }
            while !self.at(&close) && !self.at(&TokKind::Eof) {
                args.push(self.parse_expr()?);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&close)?;
            return Ok(Expr::MacroCall { name, args });
        }
        // Struct literal: `Point { x: 1, y }`
        if self.allow_struct_lit
            && self.at(&TokKind::LBrace)
            && path.last().is_some_and(|s| s.starts_with(|c: char| c.is_ascii_uppercase()) || s == "Self")
        {
            self.bump();
            let mut fields = Vec::new();
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                let fname = self.expect_ident()?;
                let val = if self.eat(&TokKind::Colon) {
                    self.parse_expr()?
                } else {
                    Expr::Path(vec![fname.clone()], vec![])
                };
                fields.push((fname, val));
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBrace)?;
            return Ok(Expr::StructLit { path, fields });
        }
        Ok(Expr::Path(path, turbo))
    }

    fn parse_postfix(&mut self, mut expr: Expr) -> Result<Expr, String> {
        loop {
            if self.eat(&TokKind::LParen) {
                let mut args = Vec::new();
                while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                    args.push(self.parse_expr()?);
                    if !self.eat(&TokKind::Comma) {
                        break;
                    }
                }
                self.expect(&TokKind::RParen)?;
                expr = Expr::Call { callee: Box::new(expr), args };
            } else if self.eat(&TokKind::LBracket) {
                let index = self.parse_expr()?;
                self.expect(&TokKind::RBracket)?;
                expr = Expr::Index { base: Box::new(expr), index: Box::new(index) };
            } else if self.eat(&TokKind::Dot) {
                if self.eat(&TokKind::KwAwait) {
                    expr = Expr::Await(Box::new(expr));
                    continue;
                }
                let field = match self.peek().clone() {
                    TokKind::Int(v, _) => { self.bump(); format!("_{v}") }
                    _ => self.expect_ident()?,
                };
                let mut turbofish = Vec::new();
                if self.eat(&TokKind::ColonColon) && self.eat(&TokKind::Lt) {
                    while !self.at(&TokKind::Gt) && !self.at(&TokKind::Eof) {
                        turbofish.push(self.parse_type()?);
                        if !self.eat(&TokKind::Comma) {
                            break;
                        }
                    }
                    self.expect(&TokKind::Gt)?;
                }
                if self.eat(&TokKind::LParen) {
                    let mut args = Vec::new();
                    while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                        args.push(self.parse_expr()?);
                        if !self.eat(&TokKind::Comma) {
                            break;
                        }
                    }
                    self.expect(&TokKind::RParen)?;
                    expr = Expr::MethodCall { receiver: Box::new(expr), method: field, turbofish, args };
                } else {
                    expr = Expr::Field { base: Box::new(expr), field };
                }
            } else if self.eat(&TokKind::Question) {
                expr = Expr::Try(Box::new(expr));
            } else {
                break;
            }
        }
        Ok(expr)
    }

    fn parse_if(&mut self) -> Result<Expr, String> {
        self.expect(&TokKind::KwIf)?;
        if self.eat(&TokKind::KwLet) {
            let pat = self.parse_pat()?;
            self.expect(&TokKind::Eq)?;
            let expr = self.parse_expr_no_struct()?;
            let then_b = self.parse_block()?;
            let else_b = if self.eat(&TokKind::KwElse) {
                Some(Box::new(if self.at(&TokKind::KwIf) { self.parse_if()? } else { Expr::Block(self.parse_block()?) }))
            } else {
                None
            };
            return Ok(Expr::IfLet { pat, expr: Box::new(expr), then_b, else_b });
        }
        let cond = self.parse_expr_no_struct()?;
        let then_b = self.parse_block()?;
        let else_b = if self.eat(&TokKind::KwElse) {
            Some(Box::new(if self.at(&TokKind::KwIf) { self.parse_if()? } else { Expr::Block(self.parse_block()?) }))
        } else {
            None
        };
        Ok(Expr::If { cond: Box::new(cond), then_b, else_b })
    }

    fn parse_while(&mut self) -> Result<Expr, String> {
        self.expect(&TokKind::KwWhile)?;
        if self.eat(&TokKind::KwLet) {
            let pat = self.parse_pat()?;
            self.expect(&TokKind::Eq)?;
            let expr = self.parse_expr_no_struct()?;
            let body = self.parse_block()?;
            return Ok(Expr::WhileLet { pat, expr: Box::new(expr), body });
        }
        let cond = self.parse_expr_no_struct()?;
        let body = self.parse_block()?;
        Ok(Expr::While { cond: Box::new(cond), body })
    }

    fn parse_for(&mut self) -> Result<Expr, String> {
        self.expect(&TokKind::KwFor)?;
        let pat = self.parse_pat()?;
        self.expect(&TokKind::KwIn)?;
        let iter = self.parse_expr_no_struct()?;
        let body = self.parse_block()?;
        Ok(Expr::For { pat, iter: Box::new(iter), body })
    }

    fn parse_match(&mut self) -> Result<Expr, String> {
        self.expect(&TokKind::KwMatch)?;
        let expr = self.parse_expr_no_struct()?;
        self.expect(&TokKind::LBrace)?;
        let mut arms = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let pat = self.parse_pat()?;
            let guard = if self.eat(&TokKind::KwIf) { Some(self.parse_expr()?) } else { None };
            self.expect(&TokKind::FatArrow)?;
            let body = self.parse_expr()?;
            let _ = self.eat(&TokKind::Comma);
            arms.push(MatchArm { pat, guard, body });
        }
        self.expect(&TokKind::RBrace)?;
        Ok(Expr::Match { expr: Box::new(expr), arms })
    }

    fn parse_closure(&mut self) -> Result<Expr, String> {
        let _ = self.eat(&TokKind::KwMove);
        let mut params = Vec::new();
        if !self.eat(&TokKind::OrOr) {
            self.expect(&TokKind::Or)?;
            while !self.at(&TokKind::Or) && !self.at(&TokKind::Eof) {
                let _ = self.eat(&TokKind::And);
                let _ = self.eat(&TokKind::KwMut);
                let pname = self.expect_ident()?;
                let pty = if self.eat(&TokKind::Colon) { Some(self.parse_type()?) } else { None };
                params.push((pname, pty));
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::Or)?;
        }
        if self.eat(&TokKind::Arrow) {
            let _ = self.parse_type()?;
        }
        let body = self.parse_expr()?;
        Ok(Expr::Closure { params, body: Box::new(body) })
    }
}
