//! Shell patterns: `*`, `?`, `[...]`, and a backslash before a character that stands for itself.

enum Part {
    Char(char),
    Any,
    Star,
    /// Ranges and named classes; `true` first when it matches what they do not hold.
    Set(bool, Vec<(char, char)>, Vec<fn(char) -> bool>),
}

pub struct Glob {
    parts: Vec<Part>,
    any_case: bool,
}

impl Glob {
    pub fn new(pattern: &str) -> Self {
        let chars: Vec<char> = pattern.chars().collect();
        let mut parts = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            let (part, next) = match chars[i] {
                '*' => (Part::Star, i + 1),
                '?' => (Part::Any, i + 1),
                '[' => set(&chars, i + 1).unwrap_or((Part::Char('['), i + 1)),
                '\\' if i + 1 < chars.len() => (Part::Char(chars[i + 1]), i + 2),
                c => (Part::Char(c), i + 1),
            };
            parts.push(part);
            i = next;
        }
        Self { parts, any_case: false }
    }

    /// With `yes`, a letter matches in either case, as `shopt -s nocasematch` has it.
    pub fn any_case(self, yes: bool) -> Self {
        Self { any_case: yes, ..self }
    }

    pub fn matches(&self, text: &str) -> bool {
        let parts = &self.parts;
        let (mut p, mut rest) = (0, text);
        // Where to go on when what follows the last star does not match
        let mut star: Option<(usize, &str)> = None;
        loop {
            let mut chars = rest.chars();
            match (parts.get(p), chars.next()) {
                (Some(Part::Star), _) => {
                    star = Some((p, rest));
                    p += 1;
                }
                (None, None) => return true,
                (Some(part), Some(c)) if part.holds(c, self.any_case) => {
                    p += 1;
                    rest = chars.as_str();
                }
                _ => {
                    let Some((at, from)) = star else { return false };
                    let mut chars = from.chars();
                    if chars.next().is_none() { return false; }
                    star = Some((at, chars.as_str()));
                    (p, rest) = (at + 1, chars.as_str());
                }
            }
        }
    }

    /// The one text a pattern without wildcards matches.
    pub fn literal(&self) -> Option<String> {
        self.parts.iter().map(|part| if let Part::Char(c) = part { Some(*c) } else { None }).collect()
    }
}

impl Part {
    fn holds(&self, c: char, any_case: bool) -> bool {
        let cases = [c, c.to_lowercase().next().unwrap_or(c), c.to_uppercase().next().unwrap_or(c)];
        let cases = if any_case { &cases[..] } else { &cases[..1] };
        match self {
            Part::Char(own) => cases.contains(own),
            Part::Any => true,
            Part::Star => false,
            Part::Set(negated, ranges, classes) =>
                cases.iter().any(|&c| ranges.iter().any(|(a, b)| (*a..=*b).contains(&c)) || classes.iter().any(|class| class(c))) != *negated,
        }
    }
}

/// The set whose `[` is before `i`, and where the pattern goes on; None when no `]` ends it.
fn set(chars: &[char], mut i: usize) -> Option<(Part, usize)> {
    let negated = matches!(chars.get(i), Some('!' | '^'));
    i += usize::from(negated);
    let first = i;
    let (mut ranges, mut classes) = (Vec::new(), Vec::new());
    let one = |i: &mut usize| -> Option<char> {
        if chars.get(*i) == Some(&'\\') { *i += 1; }
        *i += 1;
        chars.get(*i - 1).copied()
    };
    loop {
        match *chars.get(i)? {
            ']' if i > first => return Some((Part::Set(negated, ranges, classes), i + 1)),
            '[' if chars.get(i + 1) == Some(&':') => {
                let end = (i + 2..chars.len()).find(|&e| chars[e] == ':' && chars.get(e + 1) == Some(&']'))?;
                classes.push(class(&chars[i + 2..end].iter().collect::<String>())?);
                i = end + 2;
            }
            _ => {
                let from = one(&mut i)?;
                let mut to = from;
                if chars.get(i) == Some(&'-') && chars.get(i + 1).is_some_and(|c| *c != ']') {
                    i += 1;
                    to = one(&mut i)?;
                }
                ranges.push((from, to));
            }
        }
    }
}

fn class(name: &str) -> Option<fn(char) -> bool> {
    Some(match name {
        "alpha" => |c| c.is_alphabetic(),
        "digit" => |c| c.is_ascii_digit(),
        "alnum" => |c| c.is_alphanumeric(),
        "upper" => |c| c.is_uppercase(),
        "lower" => |c| c.is_lowercase(),
        "space" => |c| c.is_whitespace(),
        "blank" => |c| c == ' ' || c == '\t',
        "punct" => |c| c.is_ascii_punctuation(),
        "xdigit" => |c| c.is_ascii_hexdigit(),
        "cntrl" => |c| c.is_control(),
        "print" => |c| !c.is_control(),
        "graph" => |c| !c.is_control() && !c.is_whitespace(),
        _ => return None,
    })
}
