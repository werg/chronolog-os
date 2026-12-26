//! Rust 2021 lexer with precise line:column diagnostics.

#[derive(Clone, Debug, PartialEq)]
pub struct Span {
    pub line: usize,
    pub col: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub enum TokKind {
    Ident(String),
    Int(i128, Option<String>),
    Float(f64, Option<String>),
    Str(String),
    Char(char),
    // Keywords
    KwFn, KwLet, KwMut, KwConst, KwStatic, KwStruct, KwEnum, KwImpl, KwTrait,
    KwFor, KwIn, KwWhile, KwLoop, KwIf, KwElse, KwMatch, KwReturn, KwBreak,
    KwContinue, KwPub, KwUse, KwMod, KwAs, KwType, KwWhere, KwTrue, KwFalse,
    KwSelfLower, KwSelfUpper, KwRef, KwMove, KwCrate, KwSuper, KwExtern, KwUnsafe,
    KwAsync, KwAwait, KwDyn,
    // Punctuation & operators
    LParen, RParen, LBrace, RBrace, LBracket, RBracket,
    Semi, Colon, ColonColon, Comma, Dot, DotDot, DotDotEq, Arrow, FatArrow,
    Question, Hash, At, Dollar,
    Plus, Minus, Star, Slash, Percent,
    Eq, EqEq, Ne, Lt, Le, Gt, Ge,
    And, AndAnd, Or, OrOr, Caret, Bang, Tilde, Shl, Shr,
    PlusEq, MinusEq, StarEq, SlashEq, PercentEq, AndEq, OrEq, CaretEq, ShlEq, ShrEq,
    Eof,
}

#[derive(Clone, Debug)]
pub struct Token {
    pub kind: TokKind,
    pub span: Span,
}

pub fn lex(src: &str, filename: &str) -> Result<Vec<Token>, String> {
    let bytes = src.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut out = Vec::new();

    let err = |l: usize, c: usize, msg: &str| format!("{filename}:{l}:{c}: error: {msg}");

    while i < n {
        let b = bytes[i];
        // Whitespace
        if b == b' ' || b == b'\t' || b == b'\r' {
            i += 1;
            col += 1;
            continue;
        }
        if b == b'\n' {
            i += 1;
            line += 1;
            col = 1;
            continue;
        }
        // Line comment
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Nested block comment
        if b == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            let (sl, sc) = (line, col);
            i += 2;
            col += 2;
            let mut depth = 1usize;
            while i < n && depth > 0 {
                if bytes[i] == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                    col += 2;
                } else if bytes[i] == b'*' && i + 1 < n && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                    col += 2;
                } else if bytes[i] == b'\n' {
                    i += 1;
                    line += 1;
                    col = 1;
                } else {
                    i += 1;
                    col += 1;
                }
            }
            if depth > 0 {
                return Err(err(sl, sc, "unterminated block comment"));
            }
            continue;
        }

        let span = Span { line, col };

        // Raw string: r"..." or r#"..."#
        if b == b'r' && i + 1 < n && (bytes[i + 1] == b'"' || bytes[i + 1] == b'#') {
            let mut j = i + 1;
            let mut hashes = 0usize;
            while j < n && bytes[j] == b'#' {
                hashes += 1;
                j += 1;
            }
            if j < n && bytes[j] == b'"' {
                j += 1;
                let start = j;
                let mut found = None;
                while j < n {
                    if bytes[j] == b'"' {
                        let mut h = 0;
                        while h < hashes && j + 1 + h < n && bytes[j + 1 + h] == b'#' {
                            h += 1;
                        }
                        if h == hashes {
                            found = Some((j, j + 1 + hashes));
                            break;
                        }
                    }
                    if bytes[j] == b'\n' {
                        line += 1;
                        col = 1;
                    } else {
                        col += 1;
                    }
                    j += 1;
                }
                let Some((end_str, next_i)) = found else {
                    return Err(err(span.line, span.col, "unterminated raw string literal"));
                };
                let s = src[start..end_str].to_string();
                i = next_i;
                col += 1 + hashes;
                out.push(Token { kind: TokKind::Str(s), span });
                continue;
            }
        }

        // String literal
        if b == b'"' {
            i += 1;
            col += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < n {
                let c = src[i..].chars().next().unwrap();
                let clen = c.len_utf8();
                i += clen;
                if c == '\n' {
                    line += 1;
                    col = 1;
                } else {
                    col += 1;
                }
                if c == '"' {
                    closed = true;
                    break;
                }
                if c == '\\' {
                    if i >= n {
                        return Err(err(span.line, span.col, "unterminated escape"));
                    }
                    let esc = bytes[i];
                    i += 1;
                    col += 1;
                    match esc {
                        b'n' => s.push('\n'),
                        b'r' => s.push('\r'),
                        b't' => s.push('\t'),
                        b'\\' => s.push('\\'),
                        b'"' => s.push('"'),
                        b'\'' => s.push('\''),
                        b'0' => s.push('\0'),
                        b'x' => {
                            if i + 2 > n {
                                return Err(err(span.line, span.col, "short hex escape"));
                            }
                            let hex = &src[i..i + 2];
                            let val = u8::from_str_radix(hex, 16)
                                .map_err(|_| err(span.line, span.col, "invalid hex escape"))?;
                            s.push(val as char);
                            i += 2;
                            col += 2;
                        }
                        b'\n' => {
                            line += 1;
                            col = 1;
                            while i < n && (bytes[i] == b' ' || bytes[i] == b'\t') {
                                i += 1;
                                col += 1;
                            }
                        }
                        _ => s.push(esc as char),
                    }
                } else {
                    s.push(c);
                }
            }
            if !closed {
                return Err(err(span.line, span.col, "unterminated string literal"));
            }
            out.push(Token { kind: TokKind::Str(s), span });
            continue;
        }

        // Char literal (or lifetime `'a` — ignore lifetimes gracefully)
        if b == b'\'' {
            if i + 2 < n && bytes[i + 1] != b'\\' && bytes[i + 2] == b'\'' {
                let ch = bytes[i + 1] as char;
                i += 3;
                col += 3;
                out.push(Token { kind: TokKind::Char(ch), span });
                continue;
            }
            if i + 3 < n && bytes[i + 1] == b'\\' && bytes[i + 3] == b'\'' {
                let ch = match bytes[i + 2] {
                    b'n' => '\n',
                    b'r' => '\r',
                    b't' => '\t',
                    b'0' => '\0',
                    b'\\' => '\\',
                    b'\'' => '\'',
                    b'"' => '"',
                    other => other as char,
                };
                i += 4;
                col += 4;
                out.push(Token { kind: TokKind::Char(ch), span });
                continue;
            }
            // Lifetime like `'static` or `'a`: skip it (borrow lifetimes are erased in codegen)
            i += 1;
            col += 1;
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
                col += 1;
            }
            continue;
        }

        // Number literal
        if b.is_ascii_digit() {
            let start = i;
            let mut is_float = false;
            if b == b'0' && i + 1 < n && matches!(bytes[i + 1], b'x' | b'X' | b'b' | b'B' | b'o' | b'O') {
                let radix = match bytes[i + 1] {
                    b'x' | b'X' => 16,
                    b'b' | b'B' => 2,
                    _ => 8,
                };
                i += 2;
                col += 2;
                let digits_start = i;
                while i < n && (bytes[i].is_ascii_hexdigit() || bytes[i] == b'_') {
                    if radix == 2 && !matches!(bytes[i], b'0' | b'1' | b'_') {
                        break;
                    }
                    if radix == 8 && !matches!(bytes[i], b'0'..=b'7' | b'_') {
                        break;
                    }
                    i += 1;
                    col += 1;
                }
                let digits: String = src[digits_start..i].chars().filter(|&c| c != '_').collect();
                let suf_start = i;
                while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                    col += 1;
                }
                let suf = if i > suf_start { Some(src[suf_start..i].to_string()) } else { None };
                let val = i128::from_str_radix(&digits, radix)
                    .map_err(|_| err(span.line, span.col, "invalid integer literal"))?;
                out.push(Token { kind: TokKind::Int(val, suf), span });
                continue;
            }
            while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                i += 1;
                col += 1;
            }
            if i < n && bytes[i] == b'.' && !(i + 1 < n && (bytes[i + 1] == b'.' || bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_')) {
                is_float = true;
                i += 1;
                col += 1;
                while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                    i += 1;
                    col += 1;
                }
            }
            if i < n && (bytes[i] == b'e' || bytes[i] == b'E') {
                is_float = true;
                i += 1;
                col += 1;
                if i < n && (bytes[i] == b'+' || bytes[i] == b'-') {
                    i += 1;
                    col += 1;
                }
                while i < n && (bytes[i].is_ascii_digit() || bytes[i] == b'_') {
                    i += 1;
                    col += 1;
                }
            }
            let num_end = i;
            let suf_start = i;
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
                col += 1;
            }
            let suf = if i > suf_start { Some(src[suf_start..i].to_string()) } else { None };
            let clean: String = src[start..num_end].chars().filter(|&c| c != '_').collect();
            if is_float || matches!(suf.as_deref(), Some("f32" | "f64")) {
                let val: f64 = clean.parse().map_err(|_| err(span.line, span.col, "invalid float literal"))?;
                out.push(Token { kind: TokKind::Float(val, suf), span });
            } else {
                let val: i128 = clean.parse().map_err(|_| err(span.line, span.col, "invalid integer literal"))?;
                out.push(Token { kind: TokKind::Int(val, suf), span });
            }
            continue;
        }

        // Byte literal b'x'
        if b == b'b' && i + 3 < n && bytes[i + 1] == b'\'' {
            if bytes[i + 2] != b'\\' && bytes[i + 3] == b'\'' {
                let val = bytes[i + 2] as i128;
                i += 4;
                col += 4;
                out.push(Token { kind: TokKind::Int(val, Some("u8".into())), span });
                continue;
            }
        }

        // Identifier or keyword
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < n && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
                col += 1;
            }
            let word = &src[start..i];
            let kind = match word {
                "fn" => TokKind::KwFn,
                "let" => TokKind::KwLet,
                "mut" => TokKind::KwMut,
                "const" => TokKind::KwConst,
                "static" => TokKind::KwStatic,
                "struct" => TokKind::KwStruct,
                "enum" => TokKind::KwEnum,
                "impl" => TokKind::KwImpl,
                "trait" => TokKind::KwTrait,
                "for" => TokKind::KwFor,
                "in" => TokKind::KwIn,
                "while" => TokKind::KwWhile,
                "loop" => TokKind::KwLoop,
                "if" => TokKind::KwIf,
                "else" => TokKind::KwElse,
                "match" => TokKind::KwMatch,
                "return" => TokKind::KwReturn,
                "break" => TokKind::KwBreak,
                "continue" => TokKind::KwContinue,
                "pub" => TokKind::KwPub,
                "use" => TokKind::KwUse,
                "mod" => TokKind::KwMod,
                "as" => TokKind::KwAs,
                "type" => TokKind::KwType,
                "where" => TokKind::KwWhere,
                "true" => TokKind::KwTrue,
                "false" => TokKind::KwFalse,
                "self" => TokKind::KwSelfLower,
                "Self" => TokKind::KwSelfUpper,
                "ref" => TokKind::KwRef,
                "move" => TokKind::KwMove,
                "crate" => TokKind::KwCrate,
                "super" => TokKind::KwSuper,
                "extern" => TokKind::KwExtern,
                "unsafe" => TokKind::KwUnsafe,
                "async" => TokKind::KwAsync,
                "await" => TokKind::KwAwait,
                "dyn" => TokKind::KwDyn,
                _ => TokKind::Ident(word.to_string()),
            };
            out.push(Token { kind, span });
            continue;
        }

        // 3-char operators
        let rem = &src[i..];
        let mut matched = None;
        for &(pat, ref k) in &[
            ("..=", TokKind::DotDotEq),
            ("<<=", TokKind::ShlEq),
            (">>=", TokKind::ShrEq),
        ] {
            if rem.starts_with(pat) {
                matched = Some((pat.len(), k.clone()));
                break;
            }
        }
        if matched.is_none() {
            for &(pat, ref k) in &[
                ("::", TokKind::ColonColon),
                ("..", TokKind::DotDot),
                ("->", TokKind::Arrow),
                ("=>", TokKind::FatArrow),
                ("==", TokKind::EqEq),
                ("!=", TokKind::Ne),
                ("<=", TokKind::Le),
                (">=", TokKind::Ge),
                ("&&", TokKind::AndAnd),
                ("||", TokKind::OrOr),
                ("<<", TokKind::Shl),
                (">>", TokKind::Shr),
                ("+=", TokKind::PlusEq),
                ("-=", TokKind::MinusEq),
                ("*=", TokKind::StarEq),
                ("/=", TokKind::SlashEq),
                ("%=", TokKind::PercentEq),
                ("&=", TokKind::AndEq),
                ("|=", TokKind::OrEq),
                ("^=", TokKind::CaretEq),
            ] {
                if rem.starts_with(pat) {
                    matched = Some((pat.len(), k.clone()));
                    break;
                }
            }
        }
        if let Some((len, kind)) = matched {
            i += len;
            col += len;
            out.push(Token { kind, span });
            continue;
        }

        let single = match b {
            b'(' => TokKind::LParen,
            b')' => TokKind::RParen,
            b'{' => TokKind::LBrace,
            b'}' => TokKind::RBrace,
            b'[' => TokKind::LBracket,
            b']' => TokKind::RBracket,
            b';' => TokKind::Semi,
            b':' => TokKind::Colon,
            b',' => TokKind::Comma,
            b'.' => TokKind::Dot,
            b'?' => TokKind::Question,
            b'#' => TokKind::Hash,
            b'@' => TokKind::At,
            b'$' => TokKind::Dollar,
            b'+' => TokKind::Plus,
            b'-' => TokKind::Minus,
            b'*' => TokKind::Star,
            b'/' => TokKind::Slash,
            b'%' => TokKind::Percent,
            b'=' => TokKind::Eq,
            b'<' => TokKind::Lt,
            b'>' => TokKind::Gt,
            b'&' => TokKind::And,
            b'|' => TokKind::Or,
            b'^' => TokKind::Caret,
            b'!' => TokKind::Bang,
            b'~' => TokKind::Tilde,
            _ => return Err(err(span.line, span.col, &format!("unexpected character `{}`", b as char))),
        };
        i += 1;
        col += 1;
        out.push(Token { kind: single, span });
    }

    out.push(Token { kind: TokKind::Eof, span: Span { line, col } });
    Ok(out)
}
