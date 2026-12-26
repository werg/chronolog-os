//! Full `macro_rules!` declarative macro expander over token streams.
//!
//! Supports:
//! - Multiple arms `(pattern) => { template };` (with `()`, `[]`, or `{}` delimiters)
//! - Fragment specifiers: `:ident`, `:expr`, `:ty`, `:stmt`, `:block`, `:pat`,
//!   `:literal`, `:path`, `:item`, `:tt`
//! - Repetitions: `$(...)*`, `$(...)+`, `$(...)?` with arbitrary separator tokens
//! - Recursive and nested macro expansion (up to depth 64)
//! - Built-in `stringify!`, `concat!`, `cfg!`, `env!`, `option_env!`, `line!`, `file!`, `column!`

#![allow(dead_code)]

use crate::lexer::{Span, TokKind, Token};
use std::collections::BTreeMap;

#[derive(Clone, Debug)]
struct MacroArm {
    pat: Vec<PatElem>,
    body: Vec<BodyElem>,
}

#[derive(Clone, Debug)]
enum PatElem {
    Tok(TokKind),
    Var { name: String, frag: String },
    Group { open: TokKind, close: TokKind, inner: Vec<PatElem> },
    Rep { inner: Vec<PatElem>, sep: Option<TokKind>, kind: RepKind },
}

#[derive(Clone, Debug)]
enum BodyElem {
    Tok(Token),
    Var(String),
    Group { open: Token, close: Token, inner: Vec<BodyElem> },
    Rep { inner: Vec<BodyElem>, sep: Option<Token>, kind: RepKind },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RepKind {
    ZeroOrMore, // *
    OneOrMore,  // +
    ZeroOrOne,  // ?
}

#[derive(Clone, Debug)]
enum Binding {
    Single(Vec<Token>),
    List(Vec<Vec<Token>>),
}

pub fn expand_macros(
    tokens: Vec<Token>,
    filename: &str,
    cfgs: &BTreeMap<String, Option<String>>,
) -> Result<Vec<Token>, String> {
    let mut macros: BTreeMap<String, Vec<MacroArm>> = BTreeMap::new();
    expand_pass(tokens, filename, cfgs, &mut macros, 0)
}

fn expand_pass(
    tokens: Vec<Token>,
    filename: &str,
    cfgs: &BTreeMap<String, Option<String>>,
    macros: &mut BTreeMap<String, Vec<MacroArm>>,
    depth: usize,
) -> Result<Vec<Token>, String> {
    if depth > 64 {
        return Err(format!("{filename}:1:1: error: recursion limit reached while expanding macro"));
    }
    let mut out = Vec::with_capacity(tokens.len());
    let mut i = 0;
    let n = tokens.len();

    while i < n {
        // Parse `macro_rules! name { ... }`
        if matches!(&tokens[i].kind, TokKind::Ident(s) if s == "macro_rules")
            && i + 2 < n
            && tokens[i + 1].kind == TokKind::Bang
        {
            let name = match &tokens[i + 2].kind {
                TokKind::Ident(s) => s.clone(),
                _ => return Err(format!("{filename}:{}:{}: error: expected macro name", tokens[i + 2].span.line, tokens[i + 2].span.col)),
            };
            let body_start = i + 3;
            let Some((inner, next_i)) = take_delimited(&tokens, body_start) else {
                return Err(format!("{filename}:{}:{}: error: expected macro_rules! body", tokens[i].span.line, tokens[i].span.col));
            };
            let arms = parse_macro_arms(inner, filename)?;
            macros.insert(name, arms);
            i = next_i;
            if i < n && tokens[i].kind == TokKind::Semi {
                i += 1;
            }
            continue;
        }

        // Expand `name!(...)` / `name![...]` / `name!{...}`
        if let TokKind::Ident(ref name) = tokens[i].kind {
            if i + 2 < n && tokens[i + 1].kind == TokKind::Bang && is_open_delim(&tokens[i + 2].kind) {
                let call_span = tokens[i].span.clone();
                if let Some((arg_slice, next_i)) = take_delimited(&tokens, i + 2) {
                    // Built-in compile-time utility macros
                    if let Some(builtin) = try_builtin_macro(name, arg_slice, &call_span, filename, cfgs)? {
                        out.extend(builtin);
                        i = next_i;
                        continue;
                    }
                    // User-defined `macro_rules!`
                    if let Some(arms) = macros.get(name).cloned() {
                        let expanded = invoke_macro(name, &arms, arg_slice, &call_span, filename)?;
                        let reexpanded = expand_pass(expanded, filename, cfgs, macros, depth + 1)?;
                        out.extend(reexpanded);
                        i = next_i;
                        // Trailing `;` after `{ ... }` macro invocation is optional, keep if present
                        continue;
                    }
                }
            }
        }

        out.push(tokens[i].clone());
        i += 1;
    }

    Ok(out)
}

fn try_builtin_macro(
    name: &str,
    args: &[Token],
    span: &Span,
    filename: &str,
    cfgs: &BTreeMap<String, Option<String>>,
) -> Result<Option<Vec<Token>>, String> {
    match name {
        "stringify" => {
            let s = tokens_to_string(args);
            Ok(Some(vec![Token { kind: TokKind::Str(s), span: span.clone() }]))
        }
        "concat" => {
            let mut s = String::new();
            for t in args {
                match &t.kind {
                    TokKind::Comma => {}
                    TokKind::Str(v) => s.push_str(v),
                    TokKind::Int(v, _) => s.push_str(&v.to_string()),
                    TokKind::Float(v, _) => s.push_str(&v.to_string()),
                    TokKind::KwTrue => s.push_str("true"),
                    TokKind::KwFalse => s.push_str("false"),
                    TokKind::Char(c) => s.push(*c),
                    _ => {}
                }
            }
            Ok(Some(vec![Token { kind: TokKind::Str(s), span: span.clone() }]))
        }
        "line" => Ok(Some(vec![Token { kind: TokKind::Int(span.line as i128, Some("u32".into())), span: span.clone() }])),
        "column" => Ok(Some(vec![Token { kind: TokKind::Int(span.col as i128, Some("u32".into())), span: span.clone() }])),
        "file" => Ok(Some(vec![Token { kind: TokKind::Str(filename.to_string()), span: span.clone() }])),
        "cfg" => {
            let matched = eval_cfg_tokens(args, cfgs);
            Ok(Some(vec![Token { kind: if matched { TokKind::KwTrue } else { TokKind::KwFalse }, span: span.clone() }]))
        }
        "env" => {
            if let Some(Token { kind: TokKind::Str(key), .. }) = args.first() {
                let val = std::env::var(key).unwrap_or_default();
                return Ok(Some(vec![Token { kind: TokKind::Str(val), span: span.clone() }]));
            }
            Ok(None)
        }
        "option_env" => {
            if let Some(Token { kind: TokKind::Str(key), .. }) = args.first() {
                if let Ok(val) = std::env::var(key) {
                    return Ok(Some(vec![
                        Token { kind: TokKind::Ident("Some".into()), span: span.clone() },
                        Token { kind: TokKind::LParen, span: span.clone() },
                        Token { kind: TokKind::Str(val), span: span.clone() },
                        Token { kind: TokKind::RParen, span: span.clone() },
                    ]));
                } else {
                    return Ok(Some(vec![Token { kind: TokKind::Ident("None".into()), span: span.clone() }]));
                }
            }
            Ok(None)
        }
        _ => Ok(None),
    }
}

pub fn eval_cfg_tokens(tokens: &[Token], cfgs: &BTreeMap<String, Option<String>>) -> bool {
    if tokens.is_empty() {
        return true;
    }
    match &tokens[0].kind {
        TokKind::Ident(name) => {
            if tokens.len() >= 2 && tokens[1].kind == TokKind::LParen {
                let Some((inner, _)) = take_delimited(tokens, 1) else { return false };
                let parts = split_top_commas(inner);
                return match name.as_str() {
                    "not" => !parts.first().is_some_and(|p| eval_cfg_tokens(p, cfgs)),
                    "all" => parts.iter().all(|p| eval_cfg_tokens(p, cfgs)),
                    "any" => parts.iter().any(|p| eval_cfg_tokens(p, cfgs)),
                    _ => false,
                };
            }
            if tokens.len() >= 3 && tokens[1].kind == TokKind::Eq {
                let want = match &tokens[2].kind {
                    TokKind::Str(s) => s.as_str(),
                    _ => return false,
                };
                if name == "feature" {
                    return cfgs.contains_key(&format!("feature={want}"));
                }
                return cfgs.get(name).and_then(|v| v.as_deref()) == Some(want);
            }
            cfgs.contains_key(name)
        }
        _ => false,
    }
}

fn split_top_commas(tokens: &[Token]) -> Vec<&[Token]> {
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (i, t) in tokens.iter().enumerate() {
        match t.kind {
            TokKind::LParen | TokKind::LBrace | TokKind::LBracket => depth += 1,
            TokKind::RParen | TokKind::RBrace | TokKind::RBracket => depth = depth.saturating_sub(1),
            TokKind::Comma if depth == 0 => {
                if start < i {
                    parts.push(&tokens[start..i]);
                }
                start = i + 1;
            }
            _ => {}
        }
    }
    if start < tokens.len() {
        parts.push(&tokens[start..]);
    }
    parts
}

fn is_open_delim(k: &TokKind) -> bool {
    matches!(k, TokKind::LParen | TokKind::LBracket | TokKind::LBrace)
}

fn matching_close(k: &TokKind) -> Option<TokKind> {
    match k {
        TokKind::LParen => Some(TokKind::RParen),
        TokKind::LBracket => Some(TokKind::RBracket),
        TokKind::LBrace => Some(TokKind::RBrace),
        _ => None,
    }
}

fn take_delimited(tokens: &[Token], start: usize) -> Option<(&[Token], usize)> {
    let open = tokens.get(start)?.kind.clone();
    let close = matching_close(&open)?;
    let mut depth = 1usize;
    let mut i = start + 1;
    while i < tokens.len() {
        if tokens[i].kind == open {
            depth += 1;
        } else if tokens[i].kind == close {
            depth -= 1;
            if depth == 0 {
                return Some((&tokens[start + 1..i], i + 1));
            }
        }
        i += 1;
    }
    None
}

fn parse_macro_arms(tokens: &[Token], filename: &str) -> Result<Vec<MacroArm>, String> {
    let mut arms = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let Some((pat_toks, after_pat)) = take_delimited(tokens, i) else {
            return Err(format!("{filename}:{}:{}: error: expected macro arm pattern", tokens[i].span.line, tokens[i].span.col));
        };
        i = after_pat;
        if i >= tokens.len() || tokens[i].kind != TokKind::FatArrow {
            return Err(format!("{filename}:1:1: error: expected `=>` in macro_rules! arm"));
        }
        i += 1;
        let Some((body_toks, after_body)) = take_delimited(tokens, i) else {
            return Err(format!("{filename}:1:1: error: expected macro arm body"));
        };
        i = after_body;
        if i < tokens.len() && tokens[i].kind == TokKind::Semi {
            i += 1;
        }
        arms.push(MacroArm {
            pat: parse_pat_elems(pat_toks)?,
            body: parse_body_elems(body_toks)?,
        });
    }
    Ok(arms)
}

fn parse_pat_elems(tokens: &[Token]) -> Result<Vec<PatElem>, String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i].kind == TokKind::Dollar {
            if i + 1 < tokens.len() && tokens[i + 1].kind == TokKind::LParen {
                let (inner, after) = take_delimited(tokens, i + 1)
                    .ok_or("unterminated macro repetition pattern")?;
                let inner_elems = parse_pat_elems(inner)?;
                let mut j = after;
                let mut sep = None;
                let kind = if let Some(rk) = rep_kind(tokens.get(j).map(|t| &t.kind)) {
                    j += 1;
                    rk
                } else if j + 1 < tokens.len() {
                    if let Some(rk) = rep_kind(Some(&tokens[j + 1].kind)) {
                        sep = Some(tokens[j].kind.clone());
                        j += 2;
                        rk
                    } else {
                        return Err("expected `*`, `+`, or `?` after macro repetition".into());
                    }
                } else {
                    return Err("expected `*`, `+`, or `?` after macro repetition".into());
                };
                out.push(PatElem::Rep { inner: inner_elems, sep, kind });
                i = j;
                continue;
            }
            if i + 3 < tokens.len() && tokens[i + 2].kind == TokKind::Colon {
                let name = match &tokens[i + 1].kind {
                    TokKind::Ident(s) => s.clone(),
                    _ => return Err("expected metavariable name after `$`".into()),
                };
                let frag = match &tokens[i + 3].kind {
                    TokKind::Ident(s) => s.clone(),
                    _ => return Err("expected fragment specifier after `:`".into()),
                };
                out.push(PatElem::Var { name, frag });
                i += 4;
                continue;
            }
        }
        if is_open_delim(&tokens[i].kind) {
            let open = tokens[i].kind.clone();
            let close = matching_close(&open).unwrap();
            let (inner, after) = take_delimited(tokens, i)
                .ok_or("unterminated delimiter in macro pattern")?;
            out.push(PatElem::Group { open, close, inner: parse_pat_elems(inner)? });
            i = after;
            continue;
        }
        out.push(PatElem::Tok(tokens[i].kind.clone()));
        i += 1;
    }
    Ok(out)
}

fn parse_body_elems(tokens: &[Token]) -> Result<Vec<BodyElem>, String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i].kind == TokKind::Dollar {
            if i + 1 < tokens.len() && tokens[i + 1].kind == TokKind::LParen {
                let (inner, after) = take_delimited(tokens, i + 1)
                    .ok_or("unterminated macro repetition template")?;
                let inner_elems = parse_body_elems(inner)?;
                let mut j = after;
                let mut sep = None;
                let kind = if let Some(rk) = rep_kind(tokens.get(j).map(|t| &t.kind)) {
                    j += 1;
                    rk
                } else if j + 1 < tokens.len() {
                    if let Some(rk) = rep_kind(Some(&tokens[j + 1].kind)) {
                        sep = Some(tokens[j].clone());
                        j += 2;
                        rk
                    } else {
                        return Err("expected `*`, `+`, or `?` after macro repetition".into());
                    }
                } else {
                    return Err("expected `*`, `+`, or `?` after macro repetition".into());
                };
                out.push(BodyElem::Rep { inner: inner_elems, sep, kind });
                i = j;
                continue;
            }
            if i + 1 < tokens.len() {
                if let TokKind::Ident(ref name) = tokens[i + 1].kind {
                    out.push(BodyElem::Var(name.clone()));
                    i += 2;
                    continue;
                }
            }
        }
        if is_open_delim(&tokens[i].kind) {
            let open = tokens[i].clone();
            let (inner, after) = take_delimited(tokens, i)
                .ok_or("unterminated delimiter in macro body")?;
            let close = tokens[after - 1].clone();
            out.push(BodyElem::Group { open, close, inner: parse_body_elems(inner)? });
            i = after;
            continue;
        }
        out.push(BodyElem::Tok(tokens[i].clone()));
        i += 1;
    }
    Ok(out)
}

fn rep_kind(k: Option<&TokKind>) -> Option<RepKind> {
    match k {
        Some(TokKind::Star) => Some(RepKind::ZeroOrMore),
        Some(TokKind::Plus) => Some(RepKind::OneOrMore),
        Some(TokKind::Question) => Some(RepKind::ZeroOrOne),
        _ => None,
    }
}

fn invoke_macro(
    name: &str,
    arms: &[MacroArm],
    input: &[Token],
    span: &Span,
    filename: &str,
) -> Result<Vec<Token>, String> {
    for arm in arms {
        let mut binds = BTreeMap::new();
        if let Some(end) = match_pat(&arm.pat, 0, input, 0, &mut binds) {
            if end == input.len() {
                let mut out = Vec::new();
                expand_body(&arm.body, &binds, None, span, &mut out)?;
                return Ok(out);
            }
        }
    }
    Err(format!("{filename}:{}:{}: error: no rules expected the tokens in `{name}!`", span.line, span.col))
}

fn match_pat(
    pat: &[PatElem],
    pi: usize,
    input: &[Token],
    ii: usize,
    binds: &mut BTreeMap<String, Binding>,
) -> Option<usize> {
    if pi >= pat.len() {
        return Some(ii);
    }
    match &pat[pi] {
        PatElem::Tok(tk) => {
            if input.get(ii).is_some_and(|t| &t.kind == tk) {
                match_pat(pat, pi + 1, input, ii + 1, binds)
            } else {
                None
            }
        }
        PatElem::Group { open, inner, .. } => {
            if input.get(ii).is_some_and(|t| &t.kind == open) {
                let (slice, next_ii) = take_delimited(input, ii)?;
                let mut sub = binds.clone();
                let end = match_pat(inner, 0, slice, 0, &mut sub)?;
                if end == slice.len() {
                    *binds = sub;
                    match_pat(pat, pi + 1, input, next_ii, binds)
                } else {
                    None
                }
            } else {
                None
            }
        }
        PatElem::Var { name, frag } => {
            let follow = next_literal_tok(pat, pi + 1);
            let next_ii = capture_frag(frag, input, ii, follow.as_ref())?;
            let captured = input[ii..next_ii].to_vec();
            binds.insert(name.clone(), Binding::Single(captured));
            match_pat(pat, pi + 1, input, next_ii, binds)
        }
        PatElem::Rep { inner, sep, kind } => {
            let mut var_names = Vec::new();
            collect_pat_vars(inner, &mut var_names);
            let mut lists: BTreeMap<String, Vec<Vec<Token>>> =
                var_names.iter().map(|n| (n.clone(), Vec::new())).collect();
            let mut cur = ii;
            let mut count = 0usize;

            loop {
                if *kind == RepKind::ZeroOrOne && count >= 1 {
                    break;
                }
                let attempt_start = if count > 0 {
                    if let Some(s) = sep {
                        if input.get(cur).is_some_and(|t| &t.kind == s) {
                            cur + 1
                        } else {
                            break;
                        }
                    } else {
                        cur
                    }
                } else {
                    cur
                };
                // Allow trailing separator before end of repetition
                if count > 0 && sep.is_some() && attempt_start >= input.len() {
                    cur = attempt_start;
                    break;
                }
                let mut iter_binds = BTreeMap::new();
                // Hint the stop token for fragments inside repetitions: either the separator or the follow token
                if let Some(next_pos) = match_pat_with_stop(inner, input, attempt_start, sep.as_ref(), next_literal_tok(pat, pi + 1).as_ref(), &mut iter_binds) {
                    if next_pos == attempt_start && count > 0 {
                        break;
                    }
                    for vn in &var_names {
                        if let Some(Binding::Single(toks)) = iter_binds.remove(vn) {
                            lists.get_mut(vn).unwrap().push(toks);
                        }
                    }
                    cur = next_pos;
                    count += 1;
                } else {
                    // If we consumed a trailing separator right before the end, keep it when matching ZeroOrMore/OneOrMore
                    if count > 0 && sep.is_some() {
                        let mut try_binds = binds.clone();
                        for (k, v) in &lists {
                            try_binds.insert(k.clone(), Binding::List(v.clone()));
                        }
                        if let Some(end) = match_pat(pat, pi + 1, input, attempt_start, &mut try_binds) {
                            *binds = try_binds;
                            return Some(end);
                        }
                    }
                    break;
                }
            }
            if *kind == RepKind::OneOrMore && count == 0 {
                return None;
            }
            for (k, v) in lists {
                binds.insert(k, Binding::List(v));
            }
            match_pat(pat, pi + 1, input, cur, binds)
        }
    }
}

fn match_pat_with_stop(
    inner: &[PatElem],
    input: &[Token],
    start: usize,
    sep: Option<&TokKind>,
    follow: Option<&TokKind>,
    binds: &mut BTreeMap<String, Binding>,
) -> Option<usize> {
    let mut cur = start;
    for (idx, elem) in inner.iter().enumerate() {
        let stop = next_literal_tok(inner, idx + 1)
            .or_else(|| sep.cloned())
            .or_else(|| follow.cloned());
        match elem {
            PatElem::Tok(tk) => {
                if input.get(cur).is_some_and(|t| &t.kind == tk) {
                    cur += 1;
                } else {
                    return None;
                }
            }
            PatElem::Group { open, inner: g_in, .. } => {
                if input.get(cur).is_some_and(|t| &t.kind == open) {
                    let (slice, next) = take_delimited(input, cur)?;
                    let end = match_pat(g_in, 0, slice, 0, binds)?;
                    if end != slice.len() {
                        return None;
                    }
                    cur = next;
                } else {
                    return None;
                }
            }
            PatElem::Var { name, frag } => {
                let next = capture_frag(frag, input, cur, stop.as_ref())?;
                binds.insert(name.clone(), Binding::Single(input[cur..next].to_vec()));
                cur = next;
            }
            PatElem::Rep { .. } => {
                cur = match_pat(inner, idx, input, cur, binds)?;
                return Some(cur);
            }
        }
    }
    Some(cur)
}

fn next_literal_tok(pat: &[PatElem], from: usize) -> Option<TokKind> {
    match pat.get(from) {
        Some(PatElem::Tok(tk)) => Some(tk.clone()),
        Some(PatElem::Group { open, .. }) => Some(open.clone()),
        _ => None,
    }
}

fn collect_pat_vars(pat: &[PatElem], out: &mut Vec<String>) {
    for p in pat {
        match p {
            PatElem::Var { name, .. } => out.push(name.clone()),
            PatElem::Group { inner, .. } | PatElem::Rep { inner, .. } => collect_pat_vars(inner, out),
            PatElem::Tok(_) => {}
        }
    }
}

fn capture_frag(frag: &str, input: &[Token], start: usize, stop: Option<&TokKind>) -> Option<usize> {
    if start >= input.len() {
        return None;
    }
    match frag {
        "ident" => match &input[start].kind {
            TokKind::Ident(_) | TokKind::KwSelfLower | TokKind::KwSelfUpper => Some(start + 1),
            _ => None,
        },
        "literal" => match &input[start].kind {
            TokKind::Int(..) | TokKind::Float(..) | TokKind::Str(_) | TokKind::Char(_) | TokKind::KwTrue | TokKind::KwFalse => Some(start + 1),
            TokKind::Minus if matches!(input.get(start + 1).map(|t| &t.kind), Some(TokKind::Int(..) | TokKind::Float(..))) => Some(start + 2),
            _ => None,
        },
        "block" => {
            if input[start].kind == TokKind::LBrace {
                take_delimited(input, start).map(|(_, next)| next)
            } else {
                None
            }
        }
        "tt" => {
            if is_open_delim(&input[start].kind) {
                take_delimited(input, start).map(|(_, next)| next)
            } else {
                Some(start + 1)
            }
        }
        "path" => {
            let mut i = start;
            if input.get(i).is_some_and(|t| t.kind == TokKind::ColonColon) {
                i += 1;
            }
            if !matches!(input.get(i).map(|t| &t.kind), Some(TokKind::Ident(_) | TokKind::KwCrate | TokKind::KwSuper | TokKind::KwSelfLower | TokKind::KwSelfUpper)) {
                return None;
            }
            i += 1;
            while i + 1 < input.len() && input[i].kind == TokKind::ColonColon {
                i += 2;
            }
            Some(i)
        }
        "ty" | "expr" | "pat" | "stmt" | "item" => {
            let mut i = start;
            let mut depth = 0usize;
            let mut angle = 0usize;
            while i < input.len() {
                if depth == 0 && angle == 0 {
                    if let Some(st) = stop {
                        if &input[i].kind == st {
                            break;
                        }
                    }
                    if frag == "stmt" && input[i].kind == TokKind::Semi {
                        i += 1;
                        break;
                    }
                }
                match input[i].kind {
                    TokKind::LParen | TokKind::LBracket | TokKind::LBrace => depth += 1,
                    TokKind::RParen | TokKind::RBracket | TokKind::RBrace => {
                        if depth == 0 {
                            break;
                        }
                        depth -= 1;
                    }
                    TokKind::Lt if frag == "ty" => angle += 1,
                    TokKind::Gt if frag == "ty" && angle > 0 => angle -= 1,
                    _ => {}
                }
                i += 1;
            }
            if i > start { Some(i) } else { None }
        }
        _ => Some(start + 1),
    }
}

fn expand_body(
    elems: &[BodyElem],
    binds: &BTreeMap<String, Binding>,
    rep_idx: Option<usize>,
    span: &Span,
    out: &mut Vec<Token>,
) -> Result<(), String> {
    for el in elems {
        match el {
            BodyElem::Tok(t) => {
                let mut tc = t.clone();
                tc.span = span.clone();
                out.push(tc);
            }
            BodyElem::Var(name) => {
                match binds.get(name) {
                    Some(Binding::Single(toks)) => out.extend(toks.iter().cloned()),
                    Some(Binding::List(list)) => {
                        let idx = rep_idx.ok_or_else(|| format!("macro metavariable `${name}` is still repeating"))?;
                        if let Some(toks) = list.get(idx) {
                            out.extend(toks.iter().cloned());
                        }
                    }
                    None => {
                        out.push(Token { kind: TokKind::Dollar, span: span.clone() });
                        out.push(Token { kind: TokKind::Ident(name.clone()), span: span.clone() });
                    }
                }
            }
            BodyElem::Group { open, close, inner } => {
                let mut o = open.clone();
                o.span = span.clone();
                out.push(o);
                expand_body(inner, binds, rep_idx, span, out)?;
                let mut c = close.clone();
                c.span = span.clone();
                out.push(c);
            }
            BodyElem::Rep { inner, sep, .. } => {
                let count = find_rep_len(inner, binds).unwrap_or(0);
                for idx in 0..count {
                    if idx > 0 {
                        if let Some(s) = sep {
                            let mut sc = s.clone();
                            sc.span = span.clone();
                            out.push(sc);
                        }
                    }
                    expand_body(inner, binds, Some(idx), span, out)?;
                }
            }
        }
    }
    Ok(())
}

fn find_rep_len(elems: &[BodyElem], binds: &BTreeMap<String, Binding>) -> Option<usize> {
    for el in elems {
        match el {
            BodyElem::Var(name) => {
                if let Some(Binding::List(l)) = binds.get(name) {
                    return Some(l.len());
                }
            }
            BodyElem::Group { inner, .. } | BodyElem::Rep { inner, .. } => {
                if let Some(n) = find_rep_len(inner, binds) {
                    return Some(n);
                }
            }
            BodyElem::Tok(_) => {}
        }
    }
    None
}

fn tokens_to_string(tokens: &[Token]) -> String {
    let mut s = String::new();
    for (i, t) in tokens.iter().enumerate() {
        if i > 0 {
            s.push(' ');
        }
        match &t.kind {
            TokKind::Ident(v) => s.push_str(v),
            TokKind::Int(v, _) => s.push_str(&v.to_string()),
            TokKind::Float(v, _) => s.push_str(&v.to_string()),
            TokKind::Str(v) => s.push_str(&format!("\"{v}\"")),
            TokKind::Char(c) => s.push_str(&format!("'{c}'")),
            TokKind::Plus => s.push('+'),
            TokKind::Minus => s.push('-'),
            TokKind::Star => s.push('*'),
            TokKind::Slash => s.push('/'),
            TokKind::Comma => s.push(','),
            TokKind::LParen => s.push('('),
            TokKind::RParen => s.push(')'),
            TokKind::KwTrue => s.push_str("true"),
            TokKind::KwFalse => s.push_str("false"),
            other => s.push_str(&format!("{other:?}")),
        }
    }
    s
}
