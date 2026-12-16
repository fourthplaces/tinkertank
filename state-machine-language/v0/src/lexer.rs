use crate::ast::Span;

#[derive(Debug, Clone, PartialEq)]
pub enum TokenKind {
    Ident(String),
    String(String),
    Int(i64),
    Float(f64),
    Duration(String, u64),
    LBrace,
    RBrace,
    LParen,
    RParen,
    LBracket,
    RBracket,
    LAngle,
    RAngle,
    Colon,
    Comma,
    Dot,
    Slash,
    Pipe,
    Equals,
    Question,
    Arrow,
    FatArrow,
    Eof,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokenKind,
    pub span: Span,
}

pub fn tokenize(src: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    let mut line = 1;
    let mut col = 1;
    let mut out = Vec::new();

    while i < chars.len() {
        let ch = chars[i];
        if ch == ' ' || ch == '\t' || ch == '\r' {
            i += 1;
            col += 1;
            continue;
        }
        if ch == '\n' {
            i += 1;
            line += 1;
            col = 1;
            continue;
        }
        // Line comment `// ...`
        if ch == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
                col += 1;
            }
            continue;
        }

        let span = Span { line, col };

        // Arrow `->` and FatArrow `=>`
        if ch == '-' && i + 1 < chars.len() && chars[i + 1] == '>' {
            out.push(Token { kind: TokenKind::Arrow, span });
            i += 2;
            col += 2;
            continue;
        }
        if ch == '=' && i + 1 < chars.len() && chars[i + 1] == '>' {
            out.push(Token { kind: TokenKind::FatArrow, span });
            i += 2;
            col += 2;
            continue;
        }

        // Single-char punctuation
        let single = match ch {
            '{' => Some(TokenKind::LBrace),
            '}' => Some(TokenKind::RBrace),
            '(' => Some(TokenKind::LParen),
            ')' => Some(TokenKind::RParen),
            '[' => Some(TokenKind::LBracket),
            ']' => Some(TokenKind::RBracket),
            '<' => Some(TokenKind::LAngle),
            '>' => Some(TokenKind::RAngle),
            ':' => Some(TokenKind::Colon),
            ',' => Some(TokenKind::Comma),
            '.' => Some(TokenKind::Dot),
            '/' => Some(TokenKind::Slash),
            '|' => Some(TokenKind::Pipe),
            '=' => Some(TokenKind::Equals),
            '?' => Some(TokenKind::Question),
            _ => None,
        };
        if let Some(kind) = single {
            out.push(Token { kind, span });
            i += 1;
            col += 1;
            continue;
        }

        // String literal
        if ch == '"' {
            i += 1;
            col += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < chars.len() {
                let c = chars[i];
                if c == '"' {
                    i += 1;
                    col += 1;
                    closed = true;
                    break;
                }
                if c == '\\' {
                    i += 1;
                    col += 1;
                    if i >= chars.len() {
                        return Err(format!("{}:{}: unterminated escape in string", span.line, span.col));
                    }
                    let esc = match chars[i] {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        '"' => '"',
                        '\\' => '\\',
                        other => return Err(format!("{line}:{col}: invalid escape \\{other}")),
                    };
                    s.push(esc);
                    i += 1;
                    col += 1;
                } else if c == '\n' {
                    return Err(format!("{}:{}: unterminated string literal", span.line, span.col));
                } else {
                    s.push(c);
                    i += 1;
                    col += 1;
                }
            }
            if !closed {
                return Err(format!("{}:{}: unterminated string literal", span.line, span.col));
            }
            out.push(Token { kind: TokenKind::String(s), span });
            continue;
        }

        // Number or duration literal
        if ch.is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
                col += 1;
            }
            // Float
            if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                i += 1;
                col += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                    col += 1;
                }
                let raw: String = chars[start..i].iter().collect();
                let f: f64 = raw.parse().map_err(|_| format!("{}:{}: invalid float {raw}", span.line, span.col))?;
                out.push(Token { kind: TokenKind::Float(f), span });
                continue;
            }
            let num_raw: String = chars[start..i].iter().collect();
            // Duration suffix: ms | s | m | h
            if i < chars.len() && chars[i].is_ascii_alphabetic() {
                let ustart = i;
                while i < chars.len() && chars[i].is_ascii_alphabetic() {
                    i += 1;
                    col += 1;
                }
                let unit: String = chars[ustart..i].iter().collect();
                let n: u64 = num_raw.parse().map_err(|_| format!("{}:{}: invalid duration {num_raw}", span.line, span.col))?;
                let mult = match unit.as_str() {
                    "ms" => 1,
                    "s" => 1_000,
                    "m" => 60_000,
                    "h" => 3_600_000,
                    _ => return Err(format!("{}:{}: unknown duration unit '{unit}' (expected ms, s, m, h)", span.line, span.col)),
                };
                out.push(Token {
                    kind: TokenKind::Duration(format!("{num_raw}{unit}"), n.saturating_mul(mult)),
                    span,
                });
                continue;
            }
            let n: i64 = num_raw.parse().map_err(|_| format!("{}:{}: invalid int {num_raw}", span.line, span.col))?;
            out.push(Token { kind: TokenKind::Int(n), span });
            continue;
        }

        // Identifier / keyword
        if ch.is_ascii_alphabetic() || ch == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
                col += 1;
            }
            let ident: String = chars[start..i].iter().collect();
            out.push(Token { kind: TokenKind::Ident(ident), span });
            continue;
        }

        return Err(format!("{}:{}: unexpected character '{ch}'", span.line, span.col));
    }

    out.push(Token { kind: TokenKind::Eof, span: Span { line, col } });
    Ok(out)
}
