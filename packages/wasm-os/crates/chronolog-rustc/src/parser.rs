//! Recursive-descent + Pratt parser for Rust 1.90 with per-item resilient recovery.
//!
//! Supports lifetimes (`'a`, `'static`, `'_`, `for<'a>`), `where` clauses, `async`/`await`,
//! `impl Trait`/`dyn Trait`, closures (`move |...|`), `if let`/`while let`/`let ... else`,
//! let-chains, `match` guards, turbofish `::<T>`, raw/byte/C strings, `unsafe`, `extern "C"`,
//! inner/outer attributes, nested `use` trees, qualified paths, and balanced-brace recovery
//! per item so exotic syntax in one item never disables borrow-checking on other functions.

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
    cfgs.insert("target_family".into(), Some("wasm".into()));
    if test_mode {
        cfgs.insert("test".into(), None);
    }
    cfgs
}

pub fn parse_file_with_cfgs(path: &Path, cfgs: &BTreeMap<String, Option<String>>) -> Result<Crate, String> {
    let src = std::fs::read_to_string(path)
        .map_err(|e| format!("{}: error: cannot read file: {e}", path.display()))?;
    let dir = path.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();
    parse_str_with_cfgs(&src, &path.to_string_lossy(), dir, cfgs)
}

pub fn parse_str_with_cfgs(
    src: &str,
    filename: &str,
    base_dir: PathBuf,
    cfgs: &BTreeMap<String, Option<String>>,
) -> Result<Crate, String> {
    let raw_tokens = lex(src, filename)?;
    let tokens = macros::expand_macros(raw_tokens, filename, cfgs).unwrap_or(Vec::new());
    let mut p = Parser {
        tokens,
        pos: 0,
        filename: filename.to_string(),
        base_dir,
        allow_struct_lit: true,
        cfgs: cfgs.clone(),
    };
    let items = p.parse_item_list(None);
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
        let tok = self.tokens.get(self.pos).cloned().unwrap_or(Token {
            kind: TokKind::Eof,
            span: Span { line: 0, col: 0 },
        });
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

    fn eat_lifetime(&mut self) -> bool {
        if matches!(self.peek(), TokKind::Lifetime(_)) {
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

    /// Skip a balanced `(...)`, `[...]`, or `{...}` group starting at the open delimiter.
    fn skip_balanced_delim(&mut self) -> bool {
        let (open, close) = match self.peek() {
            TokKind::LParen => (TokKind::LParen, TokKind::RParen),
            TokKind::LBracket => (TokKind::LBracket, TokKind::RBracket),
            TokKind::LBrace => (TokKind::LBrace, TokKind::RBrace),
            _ => return false,
        };
        self.bump();
        let mut depth = 1usize;
        while depth > 0 && !self.at(&TokKind::Eof) {
            let k = self.bump().kind;
            if k == open {
                depth += 1;
            } else if k == close {
                depth -= 1;
            }
        }
        true
    }

    /// Parse a list of items (at crate root or inside `mod { ... }`) resiliently per item.
    /// If one item uses exotic syntax we don't understand, recover cleanly past its balanced
    /// `{ ... }` or `;` so every remaining function/impl/mod in the file is still parsed.
    fn parse_item_list(&mut self, stop: Option<TokKind>) -> Vec<Item> {
        let mut items = Vec::new();
        while !self.at(&TokKind::Eof) {
            if let Some(ref s) = stop {
                if self.at(s) {
                    break;
                }
            }
            if self.eat(&TokKind::Semi) {
                continue;
            }
            // Inner attribute `#![...]` at crate/mod level
            if self.at(&TokKind::Hash) && self.peek2() == &TokKind::Bang {
                let _ = self.parse_single_attr();
                continue;
            }
            let start_pos = self.pos;
            match self.parse_item_checked() {
                Ok(Some(it)) => items.push(it),
                Ok(None) => {}
                Err(_) => {
                    self.recover_item(start_pos, stop.as_ref());
                }
            }
        }
        items
    }

    /// Skip forward past a failed item using balanced delimiter tracking.
    fn recover_item(&mut self, start_pos: usize, stop: Option<&TokKind>) {
        if self.pos == start_pos && !self.at(&TokKind::Eof) {
            if let Some(s) = stop {
                if self.at(s) {
                    return;
                }
            }
            self.bump();
        }
        let mut brace_depth = 0usize;
        let mut paren_depth = 0usize;
        let mut bracket_depth = 0usize;
        while !self.at(&TokKind::Eof) {
            if brace_depth == 0 && paren_depth == 0 && bracket_depth == 0 {
                if let Some(s) = stop {
                    if self.at(s) {
                        break;
                    }
                }
                if matches!(
                    self.peek(),
                    TokKind::KwFn | TokKind::KwStruct | TokKind::KwEnum | TokKind::KwImpl
                    | TokKind::KwTrait | TokKind::KwMod | TokKind::KwUse | TokKind::KwPub
                    | TokKind::KwAsync | TokKind::KwUnsafe | TokKind::KwExtern
                    | TokKind::KwConst | TokKind::KwStatic | TokKind::KwType
                ) || (self.at(&TokKind::Hash) && matches!(self.peek2(), TokKind::LBracket | TokKind::Bang))
                {
                    break;
                }
            }
            match self.bump().kind {
                TokKind::LBrace => brace_depth += 1,
                TokKind::RBrace => {
                    if brace_depth > 0 {
                        brace_depth -= 1;
                        if brace_depth == 0 && paren_depth == 0 && bracket_depth == 0 {
                            break;
                        }
                    } else {
                        break;
                    }
                }
                TokKind::LParen => paren_depth += 1,
                TokKind::RParen => paren_depth = paren_depth.saturating_sub(1),
                TokKind::LBracket => bracket_depth += 1,
                TokKind::RBracket => bracket_depth = bracket_depth.saturating_sub(1),
                TokKind::Semi if brace_depth == 0 && paren_depth == 0 && bracket_depth == 0 => {
                    break;
                }
                _ => {}
            }
        }
    }

    fn parse_single_attr(&mut self) -> Result<(Attr, bool), String> {
        self.expect(&TokKind::Hash)?;
        let _inner = self.eat(&TokKind::Bang);
        self.expect(&TokKind::LBracket)?;
        let mut name = self.expect_ident()?;
        while self.eat(&TokKind::ColonColon) {
            name = self.expect_ident()?;
        }
        let mut args = Vec::new();
        let mut raw_tokens = Vec::new();
        if self.eat(&TokKind::LParen) {
            let mut depth = 1usize;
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
            let mut depth = 0usize;
            while !self.at(&TokKind::Eof) {
                if depth == 0 && self.at(&TokKind::RBracket) {
                    break;
                }
                let tok = self.bump();
                match tok.kind {
                    TokKind::LParen | TokKind::LBracket | TokKind::LBrace => depth += 1,
                    TokKind::RParen | TokKind::RBracket | TokKind::RBrace => depth = depth.saturating_sub(1),
                    TokKind::Str(s) => args.push(s),
                    _ => {}
                }
            }
        }
        let mut bdepth = 0usize;
        while !self.at(&TokKind::Eof) {
            if bdepth == 0 && self.at(&TokKind::RBracket) {
                break;
            }
            match self.bump().kind {
                TokKind::LBracket => bdepth += 1,
                TokKind::RBracket => bdepth = bdepth.saturating_sub(1),
                _ => {}
            }
        }
        self.expect(&TokKind::RBracket)?;
        let cfg_active = !(name == "cfg" && !macros::eval_cfg_tokens(&raw_tokens, &self.cfgs));
        Ok((Attr { name, args }, cfg_active))
    }

    fn parse_attrs(&mut self) -> Result<(Vec<Attr>, bool), String> {
        let mut attrs = Vec::new();
        let mut cfg_active = true;
        while self.at(&TokKind::Hash) && matches!(self.peek2(), TokKind::LBracket | TokKind::Bang) {
            let (a, ok) = self.parse_single_attr()?;
            if !ok {
                cfg_active = false;
            }
            attrs.push(a);
        }
        Ok((attrs, cfg_active))
    }

    fn skip_inner_attrs(&mut self) {
        while self.at(&TokKind::Hash) && self.peek2() == &TokKind::Bang {
            let _ = self.parse_single_attr();
        }
    }

    fn skip_vis(&mut self) {
        if self.eat(&TokKind::KwPub) && self.at(&TokKind::LParen) {
            self.skip_balanced_delim();
        }
    }

    /// Skip generic parameter list `<'a, 'b: 'a, T: Trait + 'a = Default, const N: usize = 4>`.
    fn skip_generics(&mut self) -> Result<(), String> {
        if !self.eat(&TokKind::Lt) {
            return Ok(());
        }
        let mut angle = 1usize;
        let mut paren = 0usize;
        let mut brace = 0usize;
        let mut bracket = 0usize;
        while angle > 0 && !self.at(&TokKind::Eof) {
            match self.peek() {
                TokKind::LParen => { paren += 1; self.bump(); }
                TokKind::RParen => { paren = paren.saturating_sub(1); self.bump(); }
                TokKind::LBrace => { brace += 1; self.bump(); }
                TokKind::RBrace => { brace = brace.saturating_sub(1); self.bump(); }
                TokKind::LBracket => { bracket += 1; self.bump(); }
                TokKind::RBracket => { bracket = bracket.saturating_sub(1); self.bump(); }
                TokKind::Lt if paren == 0 && brace == 0 && bracket == 0 => { angle += 1; self.bump(); }
                TokKind::Gt if paren == 0 && brace == 0 && bracket == 0 => { angle -= 1; self.bump(); }
                TokKind::Shr if paren == 0 && brace == 0 && bracket == 0 => {
                    if angle >= 2 {
                        angle -= 2;
                        self.bump();
                    } else {
                        // Consume one `>`, leave one `>`
                        angle -= 1;
                        let sp = self.span();
                        self.tokens[self.pos] = Token { kind: TokKind::Gt, span: sp };
                    }
                }
                _ => { self.bump(); }
            }
        }
        Ok(())
    }

    fn skip_where_clause(&mut self) {
        if !self.eat(&TokKind::KwWhere) {
            return;
        }
        let mut paren = 0usize;
        let mut bracket = 0usize;
        let mut angle = 0usize;
        while !self.at(&TokKind::Eof) {
            if paren == 0 && bracket == 0 && angle == 0
                && matches!(self.peek(), TokKind::LBrace | TokKind::Semi)
            {
                break;
            }
            match self.bump().kind {
                TokKind::LParen => paren += 1,
                TokKind::RParen => paren = paren.saturating_sub(1),
                TokKind::LBracket => bracket += 1,
                TokKind::RBracket => bracket = bracket.saturating_sub(1),
                TokKind::Lt => angle += 1,
                TokKind::Gt => angle = angle.saturating_sub(1),
                TokKind::Shr => angle = angle.saturating_sub(2),
                _ => {}
            }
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
        // Optional `default` contextual keyword (specialization)
        if matches!(self.peek(), TokKind::Ident(s) if s == "default")
            && matches!(self.peek2(), TokKind::KwFn | TokKind::KwConst | TokKind::KwType | TokKind::KwImpl)
        {
            self.bump();
        }
        let is_const_fn = self.at(&TokKind::KwConst)
            && matches!(self.peek2(), TokKind::KwFn | TokKind::KwUnsafe | TokKind::KwExtern);
        if is_const_fn {
            self.bump();
        }
        let _is_async = self.eat(&TokKind::KwAsync);
        let _is_unsafe = self.eat(&TokKind::KwUnsafe);
        if self.at(&TokKind::KwExtern) {
            self.bump();
            if self.eat(&TokKind::KwCrate) {
                let _ = self.expect_ident();
                if self.eat(&TokKind::KwAs) {
                    let _ = self.expect_ident();
                }
                let _ = self.eat(&TokKind::Semi);
                return Ok(Item::Use);
            }
            if matches!(self.peek(), TokKind::Str(_)) {
                self.bump();
            }
            if self.at(&TokKind::LBrace) {
                self.skip_balanced_delim();
                return Ok(Item::ExternBlock);
            }
        }
        match self.peek() {
            TokKind::KwFn => Ok(Item::Fn(self.parse_fn()?)),
            TokKind::KwStruct => Ok(Item::Struct(self.parse_struct(attrs)?)),
            TokKind::KwEnum => Ok(Item::Enum(self.parse_enum(attrs)?)),
            TokKind::Ident(s) if s == "union" && matches!(self.peek2(), TokKind::Ident(_)) => {
                self.bump();
                let name = self.expect_ident()?;
                self.skip_generics()?;
                self.skip_where_clause();
                if self.at(&TokKind::LBrace) {
                    self.skip_balanced_delim();
                }
                Ok(Item::Struct(StructItem { attrs, name }))
            }
            TokKind::KwImpl => Ok(Item::Impl(self.parse_impl()?)),
            TokKind::KwTrait => Ok(Item::Trait(self.parse_trait()?)),
            TokKind::KwConst | TokKind::KwStatic => {
                self.bump();
                let _ = self.eat(&TokKind::KwMut);
                let _ = self.expect_ident()?;
                self.expect(&TokKind::Colon)?;
                let _ = self.parse_type()?;
                if self.eat(&TokKind::Eq) {
                    let _ = self.parse_expr()?;
                }
                self.expect(&TokKind::Semi)?;
                Ok(Item::Const)
            }
            TokKind::KwType => {
                self.bump();
                let _ = self.expect_ident()?;
                self.skip_generics()?;
                if self.eat(&TokKind::Colon) {
                    self.skip_type_bounds_until(&[TokKind::Eq, TokKind::Semi, TokKind::KwWhere]);
                }
                self.skip_where_clause();
                if self.eat(&TokKind::Eq) {
                    let _ = self.parse_type()?;
                }
                self.skip_where_clause();
                self.expect(&TokKind::Semi)?;
                Ok(Item::TypeAlias)
            }
            TokKind::KwMod => self.parse_mod(),
            TokKind::KwUse => self.parse_use(),
            // Item-level macro invocation: `foo!(...);` or `foo::bar! { ... }`
            TokKind::Ident(_) | TokKind::ColonColon | TokKind::KwCrate | TokKind::KwSelfLower | TokKind::KwSuper => {
                self.parse_item_macro()
            }
            other => Err(self.err(&format!("expected item, found `{other:?}`"))),
        }
    }

    fn parse_item_macro(&mut self) -> Result<Item, String> {
        let _ = self.eat(&TokKind::ColonColon);
        let _ = self.expect_ident()?;
        while self.eat(&TokKind::ColonColon) {
            let _ = self.expect_ident()?;
        }
        self.expect(&TokKind::Bang)?;
        // Optional macro_rules! name before `{ ... }`
        if matches!(self.peek(), TokKind::Ident(_)) {
            self.bump();
        }
        if !self.skip_balanced_delim() {
            return Err(self.err("expected delimited macro body"));
        }
        let _ = self.eat(&TokKind::Semi);
        Ok(Item::MacroItem)
    }

    fn parse_mod(&mut self) -> Result<Item, String> {
        self.expect(&TokKind::KwMod)?;
        let name = self.expect_ident()?;
        if self.eat(&TokKind::Semi) {
            let direct = self.base_dir.join(format!("{name}.rs"));
            let nested = self.base_dir.join(&name).join("mod.rs");
            let target = if direct.exists() {
                Some(direct)
            } else if nested.exists() {
                Some(nested)
            } else {
                None
            };
            let items = target
                .and_then(|t| parse_file_with_cfgs(&t, &self.cfgs).ok())
                .map(|c| c.items)
                .unwrap_or_default();
            Ok(Item::Mod { name, items })
        } else {
            self.expect(&TokKind::LBrace)?;
            let items = self.parse_item_list(Some(TokKind::RBrace));
            self.expect(&TokKind::RBrace)?;
            Ok(Item::Mod { name, items })
        }
    }

    fn parse_use(&mut self) -> Result<Item, String> {
        self.expect(&TokKind::KwUse)?;
        self.parse_use_tree()?;
        self.expect(&TokKind::Semi)?;
        Ok(Item::Use)
    }

    fn parse_use_tree(&mut self) -> Result<(), String> {
        let _ = self.eat(&TokKind::ColonColon);
        if self.eat(&TokKind::Star) {
            return Ok(());
        }
        if self.eat(&TokKind::LBrace) {
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                self.parse_use_tree()?;
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBrace)?;
            return Ok(());
        }
        let _ = self.expect_ident()?;
        while self.eat(&TokKind::ColonColon) {
            if self.eat(&TokKind::Star) {
                return Ok(());
            }
            if self.at(&TokKind::LBrace) {
                return self.parse_use_tree();
            }
            let _ = self.expect_ident()?;
        }
        if self.eat(&TokKind::KwAs) {
            let _ = self.expect_ident()?;
        }
        Ok(())
    }

    fn parse_fn(&mut self) -> Result<FnItem, String> {
        self.expect(&TokKind::KwFn)?;
        let name = self.expect_ident()?;
        self.skip_generics()?;
        self.expect(&TokKind::LParen)?;
        let mut params = Vec::new();
        while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
            let _ = self.parse_attrs()?;
            // Variadic `...` in extern fn
            if self.at(&TokKind::DotDot) {
                self.bump();
                let _ = self.eat(&TokKind::Dot);
                break;
            }
            // `&'a mut self`, `&'a self`, `&mut self`, `&self`
            if self.at(&TokKind::And) && self.is_ref_self_param() {
                self.bump();
                self.eat_lifetime();
                let is_mut = self.eat(&TokKind::KwMut);
                self.expect(&TokKind::KwSelfLower)?;
                let ty = Type::Ref(Box::new(Type::Named("Self".into(), vec![])), is_mut);
                params.push(Param {
                    pat: Pat::Ident { name: "self".into(), is_mut, by_ref: false },
                    name: "self".into(),
                    ty,
                    is_mut,
                    is_self: true,
                });
            } else if self.at(&TokKind::KwSelfLower)
                || (self.at(&TokKind::KwMut) && self.peek2() == &TokKind::KwSelfLower)
            {
                let is_mut = self.eat(&TokKind::KwMut);
                self.bump();
                let ty = if self.eat(&TokKind::Colon) {
                    self.parse_type()?
                } else {
                    Type::Named("Self".into(), vec![])
                };
                params.push(Param {
                    pat: Pat::Ident { name: "self".into(), is_mut, by_ref: false },
                    name: "self".into(),
                    ty,
                    is_mut,
                    is_self: true,
                });
            } else {
                let pat = self.parse_pat()?;
                let (pname, is_mut) = match &pat {
                    Pat::Ident { name, is_mut, .. } => (name.clone(), *is_mut),
                    _ => ("_".into(), false),
                };
                self.expect(&TokKind::Colon)?;
                let ty = self.parse_type()?;
                params.push(Param { pat, name: pname, ty, is_mut, is_self: false });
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
            None
        } else {
            Some(self.parse_block()?)
        };
        Ok(FnItem { name, params, ret_ty, body })
    }

    fn is_ref_self_param(&self) -> bool {
        let mut idx = self.pos + 1;
        if matches!(self.tokens.get(idx).map(|t| &t.kind), Some(TokKind::Lifetime(_))) {
            idx += 1;
        }
        if matches!(self.tokens.get(idx).map(|t| &t.kind), Some(TokKind::KwMut)) {
            idx += 1;
        }
        matches!(self.tokens.get(idx).map(|t| &t.kind), Some(TokKind::KwSelfLower))
    }

    fn parse_struct(&mut self, attrs: Vec<Attr>) -> Result<StructItem, String> {
        self.expect(&TokKind::KwStruct)?;
        let name = self.expect_ident()?;
        self.skip_generics()?;
        self.skip_where_clause();
        if self.eat(&TokKind::Semi) {
            return Ok(StructItem { attrs, name });
        }
        if self.at(&TokKind::LParen) {
            self.skip_balanced_delim();
            self.skip_where_clause();
            self.expect(&TokKind::Semi)?;
            return Ok(StructItem { attrs, name });
        }
        if self.at(&TokKind::LBrace) {
            self.skip_balanced_delim();
            return Ok(StructItem { attrs, name });
        }
        Err(self.err("expected struct body"))
    }

    fn parse_enum(&mut self, attrs: Vec<Attr>) -> Result<EnumItem, String> {
        self.expect(&TokKind::KwEnum)?;
        let name = self.expect_ident()?;
        self.skip_generics()?;
        self.skip_where_clause();
        if self.at(&TokKind::LBrace) {
            self.skip_balanced_delim();
            return Ok(EnumItem { attrs, name });
        }
        Err(self.err("expected enum body"))
    }

    fn parse_impl(&mut self) -> Result<ImplItem, String> {
        self.expect(&TokKind::KwImpl)?;
        self.skip_generics()?;
        let _ = self.eat(&TokKind::KwConst);
        let _ = self.eat(&TokKind::Bang); // negative impl `impl !Send for T`
        let first_ty = self.parse_type()?;
        let target_ty = if self.eat(&TokKind::KwFor) {
            self.parse_type()?
        } else {
            first_ty
        };
        self.skip_where_clause();
        self.expect(&TokKind::LBrace)?;
        self.skip_inner_attrs();
        let mut methods = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            if self.eat(&TokKind::Semi) {
                continue;
            }
            let start = self.pos;
            match self.parse_impl_member() {
                Ok(Some(m)) => methods.push(m),
                Ok(None) => {}
                Err(_) => self.recover_item(start, Some(&TokKind::RBrace)),
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(ImplItem { target_ty, methods })
    }

    fn parse_impl_member(&mut self) -> Result<Option<FnItem>, String> {
        let (_, active) = self.parse_attrs()?;
        self.skip_vis();
        if matches!(self.peek(), TokKind::Ident(s) if s == "default") {
            self.bump();
        }
        let is_const_fn = self.at(&TokKind::KwConst)
            && matches!(self.peek2(), TokKind::KwFn | TokKind::KwUnsafe | TokKind::KwExtern);
        if is_const_fn {
            self.bump();
        }
        let _ = self.eat(&TokKind::KwAsync);
        let _ = self.eat(&TokKind::KwUnsafe);
        if self.eat(&TokKind::KwExtern) {
            if matches!(self.peek(), TokKind::Str(_)) {
                self.bump();
            }
        }
        if self.at(&TokKind::KwFn) {
            let m = self.parse_fn()?;
            Ok(if active { Some(m) } else { None })
        } else if self.at(&TokKind::KwType) || self.at(&TokKind::KwConst) {
            // Skip associated type or associated const
            let mut brace = 0usize;
            while !self.at(&TokKind::Eof) {
                if brace == 0 && self.at(&TokKind::RBrace) {
                    break;
                }
                match self.bump().kind {
                    TokKind::LBrace => brace += 1,
                    TokKind::RBrace => brace = brace.saturating_sub(1),
                    TokKind::Semi if brace == 0 => break,
                    _ => {}
                }
            }
            Ok(None)
        } else {
            let _ = self.parse_item_macro()?;
            Ok(None)
        }
    }

    fn parse_trait(&mut self) -> Result<TraitItem, String> {
        self.expect(&TokKind::KwTrait)?;
        let _ = self.expect_ident()?;
        self.skip_generics()?;
        if self.eat(&TokKind::Colon) {
            self.skip_type_bounds_until(&[TokKind::LBrace, TokKind::KwWhere, TokKind::Semi]);
        }
        self.skip_where_clause();
        if self.eat(&TokKind::Semi) {
            return Ok(TraitItem { methods: vec![] });
        }
        self.expect(&TokKind::LBrace)?;
        self.skip_inner_attrs();
        let mut methods = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            if self.eat(&TokKind::Semi) {
                continue;
            }
            let start = self.pos;
            match self.parse_impl_member() {
                Ok(Some(m)) => methods.push(m),
                Ok(None) => {}
                Err(_) => self.recover_item(start, Some(&TokKind::RBrace)),
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(TraitItem { methods })
    }

    fn skip_type_bounds_until(&mut self, stops: &[TokKind]) {
        let mut paren = 0usize;
        let mut bracket = 0usize;
        let mut brace = 0usize;
        let mut angle = 0usize;
        while !self.at(&TokKind::Eof) {
            if paren == 0 && bracket == 0 && brace == 0 && angle == 0 && stops.contains(self.peek()) {
                break;
            }
            match self.bump().kind {
                TokKind::LParen => paren += 1,
                TokKind::RParen => paren = paren.saturating_sub(1),
                TokKind::LBracket => bracket += 1,
                TokKind::RBracket => bracket = bracket.saturating_sub(1),
                TokKind::LBrace => brace += 1,
                TokKind::RBrace => brace = brace.saturating_sub(1),
                TokKind::Lt => angle += 1,
                TokKind::Gt => angle = angle.saturating_sub(1),
                TokKind::Shr => angle = angle.saturating_sub(2),
                _ => {}
            }
        }
    }

    fn parse_type(&mut self) -> Result<Type, String> {
        // Higher-ranked trait bound `for<'a> ...`
        if self.at(&TokKind::KwFor) && self.peek2() == &TokKind::Lt {
            self.bump();
            self.skip_generics()?;
        }
        // Reference: `&'a mut T`, `&'a T`, `&mut T`, `&T`
        if self.eat(&TokKind::And) {
            self.eat_lifetime();
            let is_mut = self.eat(&TokKind::KwMut);
            let inner = self.parse_type()?;
            return Ok(Type::Ref(Box::new(inner), is_mut));
        }
        // `&&T` lexed as `AndAnd`
        if self.eat(&TokKind::AndAnd) {
            self.eat_lifetime();
            let is_mut = self.eat(&TokKind::KwMut);
            let inner = self.parse_type()?;
            return Ok(Type::Ref(Box::new(Type::Ref(Box::new(inner), is_mut)), false));
        }
        // Raw pointer: `*const T`, `*mut T`
        if self.eat(&TokKind::Star) {
            let is_mut = self.eat(&TokKind::KwMut);
            if !is_mut {
                let _ = self.eat(&TokKind::KwConst);
            }
            let inner = self.parse_type()?;
            return Ok(Type::RawPtr(Box::new(inner), is_mut));
        }
        // Function pointer: `[unsafe] [extern "C"] fn(...) [-> Ret]`
        if self.at(&TokKind::KwUnsafe) || self.at(&TokKind::KwExtern) || self.at(&TokKind::KwFn) {
            let _ = self.eat(&TokKind::KwUnsafe);
            if self.eat(&TokKind::KwExtern) && matches!(self.peek(), TokKind::Str(_)) {
                self.bump();
            }
            if self.eat(&TokKind::KwFn) {
                if self.at(&TokKind::LParen) {
                    self.skip_balanced_delim();
                }
                if self.eat(&TokKind::Arrow) {
                    let _ = self.parse_type()?;
                }
                return Ok(Type::FnPtr);
            }
        }
        // Tuple or parenthesized type
        if self.eat(&TokKind::LParen) {
            if self.eat(&TokKind::RParen) {
                return Ok(Type::Unit);
            }
            let mut elems = vec![self.parse_type()?];
            let mut had_comma = false;
            while self.eat(&TokKind::Comma) {
                had_comma = true;
                if self.at(&TokKind::RParen) {
                    break;
                }
                elems.push(self.parse_type()?);
            }
            self.expect(&TokKind::RParen)?;
            return Ok(if !had_comma && elems.len() == 1 {
                elems.pop().unwrap()
            } else {
                Type::Tuple(elems)
            });
        }
        // Slice `[T]` or Array `[T; expr]`
        if self.eat(&TokKind::LBracket) {
            let elem = self.parse_type()?;
            if self.eat(&TokKind::Semi) {
                // Const expression for array length (e.g. `16`, `N + 1`, `mem::size_of::<T>()`)
                let mut depth = 0usize;
                while !self.at(&TokKind::Eof) {
                    if depth == 0 && self.at(&TokKind::RBracket) {
                        break;
                    }
                    match self.bump().kind {
                        TokKind::LBracket | TokKind::LParen | TokKind::LBrace => depth += 1,
                        TokKind::RBracket | TokKind::RParen | TokKind::RBrace => depth = depth.saturating_sub(1),
                        _ => {}
                    }
                }
                self.expect(&TokKind::RBracket)?;
                return Ok(Type::Array(Box::new(elem)));
            }
            self.expect(&TokKind::RBracket)?;
            return Ok(Type::Slice(Box::new(elem)));
        }
        // `dyn Trait + Send + 'static`
        if self.eat(&TokKind::KwDyn) {
            let tname = self.parse_trait_bound_head()?;
            self.eat_plus_bounds();
            return Ok(Type::DynTrait(tname));
        }
        // `impl Trait + Send + 'a`
        if self.eat(&TokKind::KwImpl) {
            let tname = self.parse_trait_bound_head()?;
            self.eat_plus_bounds();
            return Ok(Type::ImplTrait(tname));
        }
        // Never type `!`
        if self.eat(&TokKind::Bang) {
            return Ok(Type::Never);
        }
        // Qualified path `<T as Trait>::Assoc`
        if self.eat(&TokKind::Lt) {
            let _ = self.parse_type()?;
            if self.eat(&TokKind::KwAs) {
                let _ = self.parse_type()?;
            }
            self.expect(&TokKind::Gt)?;
            let mut name = String::from("_");
            while self.eat(&TokKind::ColonColon) {
                name = self.expect_ident()?;
                self.skip_type_generic_args();
            }
            return Ok(Type::Named(name, vec![]));
        }
        // Leading `::`
        let _ = self.eat(&TokKind::ColonColon);
        let mut name = self.expect_ident()?;
        let mut args = self.parse_type_generic_args()?;
        while self.eat(&TokKind::ColonColon) {
            name = self.expect_ident()?;
            args = self.parse_type_generic_args()?;
        }
        // Fn-trait syntax `Fn(i32) -> bool`
        if self.at(&TokKind::LParen) {
            self.skip_balanced_delim();
            if self.eat(&TokKind::Arrow) {
                let _ = self.parse_type()?;
            }
        }
        // Macro in type position `my_ty!(...)`
        if self.eat(&TokKind::Bang) {
            self.skip_balanced_delim();
            return Ok(Type::Infer);
        }
        if name == "_" {
            return Ok(Type::Infer);
        }
        let ty = match name.as_str() {
            "bool" => Type::Bool,
            "char" => Type::Char,
            "i8" => Type::I8,
            "i16" => Type::I16,
            "i32" => Type::I32,
            "i64" => Type::I64,
            "i128" => Type::I128,
            "isize" => Type::Isize,
            "u8" => Type::U8,
            "u16" => Type::U16,
            "u32" => Type::U32,
            "u64" => Type::U64,
            "u128" => Type::U128,
            "usize" => Type::Usize,
            "f32" => Type::F32,
            "f64" => Type::F64,
            "str" => Type::Str,
            "String" => Type::String,
            _ => Type::Named(name, args),
        };
        Ok(ty)
    }

    fn parse_trait_bound_head(&mut self) -> Result<String, String> {
        let _ = self.eat(&TokKind::Question);
        if self.at(&TokKind::KwFor) && self.peek2() == &TokKind::Lt {
            self.bump();
            self.skip_generics()?;
        }
        let _ = self.eat(&TokKind::ColonColon);
        let mut tname = self.expect_ident()?;
        self.skip_type_generic_args();
        while self.eat(&TokKind::ColonColon) {
            tname = self.expect_ident()?;
            self.skip_type_generic_args();
        }
        if self.at(&TokKind::LParen) {
            self.skip_balanced_delim();
            if self.eat(&TokKind::Arrow) {
                let _ = self.parse_type()?;
            }
        }
        Ok(tname)
    }

    fn eat_plus_bounds(&mut self) {
        while self.eat(&TokKind::Plus) {
            if self.eat_lifetime() {
                continue;
            }
            if self.eat(&TokKind::KwUse) && self.at(&TokKind::Lt) {
                let _ = self.skip_generics();
                continue;
            }
            if self.parse_trait_bound_head().is_err() {
                break;
            }
        }
    }

    fn skip_type_generic_args(&mut self) {
        if self.at(&TokKind::Lt) {
            let _ = self.skip_generics();
        }
    }

    fn parse_type_generic_args(&mut self) -> Result<Vec<Type>, String> {
        let mut args = Vec::new();
        if !self.eat(&TokKind::Lt) {
            return Ok(args);
        }
        while !self.at(&TokKind::Gt) && !self.at(&TokKind::Shr) && !self.at(&TokKind::Eof) {
            if self.eat_lifetime() {
                // Lifetime arg `'a`, `'_`
            } else if matches!(self.peek(), TokKind::Ident(_)) && self.peek2() == &TokKind::Eq {
                // Associated type binding `Item = T`
                self.bump();
                self.bump();
                args.push(self.parse_type()?);
            } else if matches!(self.peek(), TokKind::Int(..) | TokKind::KwTrue | TokKind::KwFalse | TokKind::Minus | TokKind::LBrace) {
                // Const generic arg like `Array<T, 16>` or `{ N + 1 }`
                if self.at(&TokKind::LBrace) {
                    self.skip_balanced_delim();
                } else {
                    if self.eat(&TokKind::Minus) {}
                    self.bump();
                }
            } else {
                args.push(self.parse_type()?);
            }
            if !self.eat(&TokKind::Comma) {
                break;
            }
        }
        if self.at(&TokKind::Shr) {
            let sp = self.span();
            self.tokens[self.pos] = Token { kind: TokKind::Gt, span: sp };
        } else {
            self.expect(&TokKind::Gt)?;
        }
        Ok(args)
    }

    fn parse_block(&mut self) -> Result<Block, String> {
        self.expect(&TokKind::LBrace)?;
        self.skip_inner_attrs();
        let mut stmts = Vec::new();
        let mut tail = None;
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            if self.eat(&TokKind::Semi) {
                continue;
            }
            // Statement-level outer attributes (e.g. `#[allow(...)] let x = ...;`)
            if self.at(&TokKind::Hash) && self.peek2() == &TokKind::LBracket {
                let save = self.pos;
                let (attrs, active) = self.parse_attrs()?;
                if matches!(
                    self.peek(),
                    TokKind::KwFn | TokKind::KwStruct | TokKind::KwEnum | TokKind::KwImpl
                    | TokKind::KwTrait | TokKind::KwConst | TokKind::KwStatic | TokKind::KwUse
                    | TokKind::KwMod | TokKind::KwType | TokKind::KwPub | TokKind::KwExtern
                ) {
                    let item = self.parse_item_body(attrs)?;
                    if active {
                        stmts.push(Stmt::Item(item));
                    }
                    continue;
                }
                let _ = save;
                if !active {
                    // Skip disabled statement
                    let start = self.pos;
                    self.recover_stmt(start);
                    continue;
                }
            }
            if self.at(&TokKind::KwLet) {
                self.bump();
                let pat = self.parse_pat()?;
                let ty = if self.eat(&TokKind::Colon) { Some(self.parse_type()?) } else { None };
                let init = if self.eat(&TokKind::Eq) { Some(self.parse_expr()?) } else { None };
                if self.eat(&TokKind::KwElse) {
                    let else_b = self.parse_block()?;
                    self.expect(&TokKind::Semi)?;
                    if let Some(init_expr) = init {
                        stmts.push(Stmt::LetElse { pat, ty, init: init_expr, else_b });
                    }
                } else {
                    self.expect(&TokKind::Semi)?;
                    stmts.push(Stmt::Let { pat, ty, init });
                }
                continue;
            }
            if self.is_stmt_item_start() {
                stmts.push(Stmt::Item(self.parse_item()?));
                continue;
            }
            let expr = self.parse_expr()?;
            let block_like = matches!(
                expr,
                Expr::If { .. } | Expr::IfLet { .. } | Expr::While { .. } | Expr::WhileLet { .. }
                | Expr::Loop { .. } | Expr::For { .. } | Expr::Match { .. } | Expr::Block(_)
                | Expr::AsyncBlock(_)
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

    fn recover_stmt(&mut self, start_pos: usize) {
        if self.pos == start_pos && !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            self.bump();
        }
        let mut depth = 0usize;
        while !self.at(&TokKind::Eof) {
            if depth == 0 && self.at(&TokKind::RBrace) {
                break;
            }
            match self.bump().kind {
                TokKind::LBrace | TokKind::LParen | TokKind::LBracket => depth += 1,
                TokKind::RBrace | TokKind::RParen | TokKind::RBracket => {
                    if depth > 0 {
                        depth -= 1;
                    } else {
                        break;
                    }
                }
                TokKind::Semi if depth == 0 => break,
                _ => {}
            }
        }
    }

    fn is_stmt_item_start(&self) -> bool {
        match self.peek() {
            TokKind::KwFn | TokKind::KwStruct | TokKind::KwEnum | TokKind::KwImpl
            | TokKind::KwTrait | TokKind::KwStatic | TokKind::KwUse | TokKind::KwMod
            | TokKind::KwType | TokKind::KwPub | TokKind::KwExtern => true,
            // `const FOO: ...` or `const fn ...`, NOT `const { ... }` block expression!
            TokKind::KwConst => self.peek2() != &TokKind::LBrace,
            // `async fn ...`, NOT `async { ... }` or `async move { ... }`
            TokKind::KwAsync => self.peek2() == &TokKind::KwFn,
            // `unsafe fn/trait/impl/extern`, NOT `unsafe { ... }` block expression!
            TokKind::KwUnsafe => matches!(self.peek2(), TokKind::KwFn | TokKind::KwTrait | TokKind::KwImpl | TokKind::KwExtern),
            _ => false,
        }
    }

    fn parse_pat(&mut self) -> Result<Pat, String> {
        let _ = self.eat(&TokKind::Or); // optional leading `|` in Rust 2021+
        let mut pats = vec![self.parse_pat_single()?];
        while self.eat(&TokKind::Or) {
            pats.push(self.parse_pat_single()?);
        }
        Ok(if pats.len() == 1 { pats.pop().unwrap() } else { Pat::Or(pats) })
    }

    fn parse_pat_single(&mut self) -> Result<Pat, String> {
        while self.eat(&TokKind::And) || self.eat(&TokKind::AndAnd) {
            let _ = self.eat(&TokKind::KwMut);
        }
        if self.eat(&TokKind::DotDot) {
            return Ok(Pat::Wild);
        }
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
        if self.eat(&TokKind::LBracket) {
            let mut items = Vec::new();
            while !self.at(&TokKind::RBracket) && !self.at(&TokKind::Eof) {
                items.push(self.parse_pat()?);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBracket)?;
            return Ok(Pat::Slice(items));
        }
        if self.try_parse_lit().is_some() {
            if self.eat(&TokKind::DotDotEq) || self.eat(&TokKind::DotDot) {
                let _ = self.try_parse_lit();
            }
            return Ok(Pat::Lit);
        }
        let mut is_mut = false;
        let mut by_ref = false;
        loop {
            if self.eat(&TokKind::KwMut) {
                is_mut = true;
            } else if self.eat(&TokKind::KwRef) {
                by_ref = true;
            } else {
                break;
            }
        }
        let leading_cc = self.eat(&TokKind::ColonColon);
        let first = self.expect_ident()?;
        if first == "_" && !leading_cc && !self.at(&TokKind::ColonColon) {
            return Ok(Pat::Wild);
        }
        let mut path = vec![first];
        while self.eat(&TokKind::ColonColon) {
            path.push(self.expect_ident()?);
        }
        // `ident @ subpat`
        if path.len() == 1 && self.eat(&TokKind::At) {
            let sub = self.parse_pat_single()?;
            return Ok(Pat::Bind { name: path.pop().unwrap(), is_mut, sub: Box::new(sub) });
        }
        // Range pattern starting with a const path: `MIN..=MAX`
        if self.eat(&TokKind::DotDotEq) || self.eat(&TokKind::DotDot) {
            let _ = self.parse_pat_single();
            return Ok(Pat::Lit);
        }
        if self.eat(&TokKind::LParen) {
            let mut fields = Vec::new();
            while !self.at(&TokKind::RParen) && !self.at(&TokKind::Eof) {
                fields.push(self.parse_pat()?);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RParen)?;
            return Ok(Pat::Variant { fields });
        }
        if self.eat(&TokKind::LBrace) {
            let mut fields = Vec::new();
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                if self.eat(&TokKind::DotDot) {
                    let _ = self.eat(&TokKind::Comma);
                    break;
                }
                let f_ref = self.eat(&TokKind::KwRef);
                let f_mut = self.eat(&TokKind::KwMut);
                let fname = self.expect_ident()?;
                let fpat = if self.eat(&TokKind::Colon) {
                    self.parse_pat()?
                } else {
                    Pat::Ident { name: fname, is_mut: f_mut, by_ref: f_ref }
                };
                fields.push(fpat);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBrace)?;
            return Ok(Pat::Variant { fields });
        }
        if leading_cc || path.len() > 1 || matches!(path[0].as_str(), "None" | "Some" | "Ok" | "Err") {
            return Ok(Pat::Variant { fields: vec![] });
        }
        Ok(Pat::Ident { name: path.pop().unwrap(), is_mut, by_ref })
    }

    fn try_parse_lit(&mut self) -> Option<Lit> {
        let neg = if self.at(&TokKind::Minus) && matches!(self.peek2(), TokKind::Int(..) | TokKind::Float(..)) {
            self.bump();
            true
        } else {
            false
        };
        match self.peek() {
            TokKind::Int(..) => { self.bump(); Some(Lit::Int) }
            TokKind::Float(..) => { self.bump(); Some(Lit::Float) }
            TokKind::KwTrue | TokKind::KwFalse if !neg => { self.bump(); Some(Lit::Bool) }
            TokKind::Char(_) if !neg => { self.bump(); Some(Lit::Char) }
            TokKind::Str(_) if !neg => { self.bump(); Some(Lit::Str) }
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
                self.bump();
                let end = if matches!(
                    self.peek(),
                    TokKind::Semi | TokKind::RParen | TokKind::RBracket | TokKind::RBrace
                    | TokKind::Comma | TokKind::LBrace | TokKind::FatArrow | TokKind::Eof
                ) {
                    None
                } else {
                    Some(Box::new(self.parse_expr_bp(4)?))
                };
                lhs = Expr::Range { start: Some(Box::new(lhs)), end };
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
        // Labelled loop or block: `'label: loop { ... }`, `'label: while ...`, `'label: { ... }`
        if matches!(self.peek(), TokKind::Lifetime(_)) && self.peek2() == &TokKind::Colon {
            self.bump();
            self.bump();
        }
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
                // `&raw const x` / `&raw mut x` (Rust 1.82+)
                if matches!(self.peek(), TokKind::Ident(s) if s == "raw")
                    && matches!(self.peek2(), TokKind::KwConst | TokKind::KwMut)
                {
                    self.bump();
                    let is_mut = self.eat(&TokKind::KwMut);
                    if !is_mut {
                        let _ = self.eat(&TokKind::KwConst);
                    }
                    let op = if is_mut { UnOp::RefMut } else { UnOp::Ref };
                    return Ok(Expr::Un { op, expr: Box::new(self.parse_expr_bp(14)?) });
                }
                let op = if self.eat(&TokKind::KwMut) { UnOp::RefMut } else { UnOp::Ref };
                return Ok(Expr::Un { op, expr: Box::new(self.parse_expr_bp(14)?) });
            }
            TokKind::AndAnd => {
                self.bump();
                let op = if self.eat(&TokKind::KwMut) { UnOp::RefMut } else { UnOp::Ref };
                let inner = Expr::Un { op, expr: Box::new(self.parse_expr_bp(14)?) };
                return Ok(Expr::Un { op: UnOp::Ref, expr: Box::new(inner) });
            }
            TokKind::DotDot | TokKind::DotDotEq => {
                self.bump();
                let end = if matches!(
                    self.peek(),
                    TokKind::Semi | TokKind::RParen | TokKind::RBracket | TokKind::RBrace
                    | TokKind::Comma | TokKind::Eof
                ) {
                    None
                } else {
                    Some(Box::new(self.parse_expr_bp(4)?))
                };
                return Ok(Expr::Range { start: None, end });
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
                self.eat_lifetime();
                let v = if matches!(self.peek(), TokKind::Semi | TokKind::RBrace | TokKind::Comma | TokKind::Eof) {
                    None
                } else {
                    Some(Box::new(self.parse_expr()?))
                };
                return Ok(Expr::Break(v));
            }
            TokKind::KwContinue => {
                self.bump();
                self.eat_lifetime();
                return Ok(Expr::Continue);
            }
            TokKind::KwIf => return self.parse_if(),
            TokKind::KwWhile => return self.parse_while(),
            TokKind::KwLoop => {
                self.bump();
                Expr::Loop { body: self.parse_block()? }
            }
            TokKind::KwFor => return self.parse_for(),
            TokKind::KwMatch => return self.parse_match(),
            TokKind::KwUnsafe | TokKind::KwConst if self.peek2() == &TokKind::LBrace => {
                self.bump();
                Expr::Block(self.parse_block()?)
            }
            TokKind::KwAsync => {
                self.bump();
                if self.at(&TokKind::Or) || self.at(&TokKind::OrOr)
                    || (self.at(&TokKind::KwMove) && matches!(self.peek2(), TokKind::Or | TokKind::OrOr))
                {
                    return self.parse_closure();
                }
                let _ = self.eat(&TokKind::KwMove);
                Expr::AsyncBlock(self.parse_block()?)
            }
            TokKind::LBrace => Expr::Block(self.parse_block()?),
            TokKind::KwMove | TokKind::Or | TokKind::OrOr => return self.parse_closure(),
            TokKind::Int(..) => { self.bump(); Expr::Lit(Lit::Int) }
            TokKind::Float(..) => { self.bump(); Expr::Lit(Lit::Float) }
            TokKind::KwTrue | TokKind::KwFalse => { self.bump(); Expr::Lit(Lit::Bool) }
            TokKind::Char(_) => { self.bump(); Expr::Lit(Lit::Char) }
            TokKind::Str(_) => { self.bump(); Expr::Lit(Lit::Str) }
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
            // Qualified path expression: `<T as Trait>::method`
            TokKind::Lt => {
                self.bump();
                let _ = self.parse_type()?;
                if self.eat(&TokKind::KwAs) {
                    let _ = self.parse_type()?;
                }
                self.expect(&TokKind::Gt)?;
                let mut segs = Vec::new();
                while self.eat(&TokKind::ColonColon) {
                    if self.at(&TokKind::Lt) {
                        let _ = self.skip_generics();
                    } else {
                        segs.push(self.expect_ident()?);
                    }
                }
                Expr::Path(segs)
            }
            TokKind::ColonColon
            | TokKind::Ident(_)
            | TokKind::KwSelfLower
            | TokKind::KwSelfUpper
            | TokKind::KwCrate
            | TokKind::KwSuper => self.parse_path_expr()?,
            other => return Err(self.err(&format!("expected expression, found `{other:?}`"))),
        };
        self.parse_postfix(base)
    }

    fn parse_path_expr(&mut self) -> Result<Expr, String> {
        let _ = self.eat(&TokKind::ColonColon);
        let mut path = vec![self.expect_ident()?];
        while self.eat(&TokKind::ColonColon) {
            if self.at(&TokKind::Lt) {
                self.skip_generics()?;
            } else {
                path.push(self.expect_ident()?);
            }
        }
        // Macro invocation: `println!(...)`, `vec![...]`, `matches!(...)`, `my_mac!{...}`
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
            if name == "vec" && !self.at(&close) {
                if let Ok(first) = self.parse_expr() {
                    if self.eat(&TokKind::Semi) {
                        if let Ok(count) = self.parse_expr() {
                            if self.eat(&close) {
                                return Ok(Expr::MacroCall { name: "vec_repeat".into(), args: vec![first, count] });
                            }
                        }
                    } else {
                        args.push(first);
                        while self.eat(&TokKind::Comma) {
                            if self.at(&close) {
                                break;
                            }
                            if let Ok(e) = self.parse_expr() {
                                args.push(e);
                            } else {
                                self.skip_to_macro_sep_or_close(&close);
                            }
                        }
                        if self.eat(&close) {
                            return Ok(Expr::MacroCall { name, args });
                        }
                    }
                }
            }
            // Resiliently parse comma-separated expression arguments; if a macro uses custom DSL
            // tokens (e.g. `matches!(x, Some(_))` or `my_macro!(a => b)`), skip that argument cleanly.
            while !self.at(&close) && !self.at(&TokKind::Eof) {
                let save = self.pos;
                if let Ok(e) = self.parse_expr() {
                    if self.at(&TokKind::Comma) || self.at(&close) {
                        args.push(e);
                        let _ = self.eat(&TokKind::Comma);
                        continue;
                    }
                }
                self.pos = save;
                self.skip_to_macro_sep_or_close(&close);
                let _ = self.eat(&TokKind::Comma);
            }
            let _ = self.eat(&close);
            return Ok(Expr::MacroCall { name, args });
        }
        // Struct literal: `Point { x: 1, y, ..other }`
        if self.allow_struct_lit
            && self.at(&TokKind::LBrace)
            && path.last().is_some_and(|s| s.starts_with(|c: char| c.is_ascii_uppercase()) || s == "Self")
        {
            self.bump();
            let mut fields = Vec::new();
            let mut rest = None;
            while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
                if self.eat(&TokKind::DotDot) {
                    if !self.at(&TokKind::RBrace) {
                        rest = Some(Box::new(self.parse_expr()?));
                    }
                    let _ = self.eat(&TokKind::Comma);
                    break;
                }
                let _ = self.parse_attrs()?;
                let fname = self.expect_ident()?;
                let val = if self.eat(&TokKind::Colon) {
                    self.parse_expr()?
                } else {
                    Expr::Path(vec![fname])
                };
                fields.push(val);
                if !self.eat(&TokKind::Comma) {
                    break;
                }
            }
            self.expect(&TokKind::RBrace)?;
            return Ok(Expr::StructLit { path, fields, rest });
        }
        Ok(Expr::Path(path))
    }

    fn skip_to_macro_sep_or_close(&mut self, close: &TokKind) {
        let mut depth = 0usize;
        while !self.at(&TokKind::Eof) {
            if depth == 0 && (self.at(close) || self.at(&TokKind::Comma)) {
                break;
            }
            match self.bump().kind {
                TokKind::LParen | TokKind::LBracket | TokKind::LBrace => depth += 1,
                TokKind::RParen | TokKind::RBracket | TokKind::RBrace => {
                    if depth == 0 {
                        break;
                    }
                    depth -= 1;
                }
                _ => {}
            }
        }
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
                // Tuple index `t.0` or chained `t.0.1` (lexed as Float)
                if matches!(self.peek(), TokKind::Int(..) | TokKind::Float(..)) {
                    self.bump();
                    expr = Expr::Field { base: Box::new(expr) };
                    continue;
                }
                let field = self.expect_ident()?;
                if self.at(&TokKind::ColonColon) && self.peek2() == &TokKind::Lt {
                    self.bump();
                    self.skip_generics()?;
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
                    expr = Expr::MethodCall { receiver: Box::new(expr), method: field, args };
                } else {
                    expr = Expr::Field { base: Box::new(expr) };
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
            let mut expr = self.parse_expr_no_struct()?;
            // Support let-chains `if let Some(a) = x && let Some(b) = y && cond { ... }`
            let mut extra_pats = Vec::new();
            while self.eat(&TokKind::AndAnd) {
                if self.eat(&TokKind::KwLet) {
                    let p2 = self.parse_pat()?;
                    self.expect(&TokKind::Eq)?;
                    let e2 = self.parse_expr_no_struct()?;
                    extra_pats.push((p2, e2));
                } else {
                    let c2 = self.parse_expr_no_struct()?;
                    expr = Expr::Bin { op: BinOp::And, left: Box::new(expr), right: Box::new(c2) };
                }
            }
            let mut then_b = self.parse_block()?;
            for (p2, e2) in extra_pats.into_iter().rev() {
                then_b.stmts.insert(0, Stmt::Let { pat: p2, ty: None, init: Some(e2) });
            }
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
        self.skip_inner_attrs();
        let mut arms = Vec::new();
        while !self.at(&TokKind::RBrace) && !self.at(&TokKind::Eof) {
            let (_, active) = self.parse_attrs()?;
            let pat = self.parse_pat()?;
            let guard = if self.eat(&TokKind::KwIf) { Some(self.parse_expr()?) } else { None };
            self.expect(&TokKind::FatArrow)?;
            let body = self.parse_expr()?;
            let _ = self.eat(&TokKind::Comma);
            if active {
                arms.push(MatchArm { pat, guard, body });
            }
        }
        self.expect(&TokKind::RBrace)?;
        Ok(Expr::Match { expr: Box::new(expr), arms })
    }

    fn parse_closure(&mut self) -> Result<Expr, String> {
        let is_move = self.eat(&TokKind::KwMove);
        let mut params = Vec::new();
        if !self.eat(&TokKind::OrOr) {
            self.expect(&TokKind::Or)?;
            while !self.at(&TokKind::Or) && !self.at(&TokKind::Eof) {
                let pat = self.parse_pat()?;
                let pty = if self.eat(&TokKind::Colon) { Some(self.parse_type()?) } else { None };
                params.push((pat, pty));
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
        Ok(Expr::Closure { is_move, params, body: Box::new(body) })
    }
}
