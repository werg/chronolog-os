use regex::Regex;
use std::env;
use std::fs;
use std::path::Path;

#[derive(Clone)]
pub struct GlobRule {
    pub negated: bool,
    pub dir_only: bool,
    pub re: Regex,
}

pub fn glob_to_regex(pat: &str, anchored: bool) -> Option<Regex> {
    let mut out = String::from(if anchored { "^" } else { "(?:^|/)" });
    let bytes = pat.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'*' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    if i + 2 < bytes.len() && bytes[i + 2] == b'/' {
                        out.push_str("(?:.*/)?");
                        i += 3;
                    } else {
                        out.push_str(".*");
                        i += 2;
                    }
                } else {
                    out.push_str("[^/]*");
                    i += 1;
                }
            }
            b'?' => {
                out.push_str("[^/]");
                i += 1;
            }
            b'[' => {
                let start = i;
                i += 1;
                if i < bytes.len() && (bytes[i] == b'!' || bytes[i] == b'^') {
                    out.push_str("[^");
                    i += 1;
                } else {
                    out.push('[');
                }
                while i < bytes.len() && bytes[i] != b']' {
                    let ch = bytes[i] as char;
                    if ch == '\\' {
                        out.push_str("\\\\");
                    } else {
                        out.push(ch);
                    }
                    i += 1;
                }
                if i < bytes.len() {
                    out.push(']');
                    i += 1;
                } else {
                    out.push_str(&regex::escape(&pat[start..]));
                }
            }
            c => {
                out.push_str(&regex::escape(&(c as char).to_string()));
                i += 1;
            }
        }
    }
    out.push('$');
    Regex::new(&out).ok()
}

pub fn parse_gitignore_rule(raw_line: &str) -> Option<GlobRule> {
    let line = raw_line.trim_end_matches(&['\r', '\n'][..]);
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let (negated, rest) = if let Some(s) = line.strip_prefix('!') {
        (true, s)
    } else {
        (false, line)
    };
    let (dir_only, rest) = if let Some(s) = rest.strip_suffix('/') {
        (true, s)
    } else {
        (false, rest)
    };
    let (anchored, pat) = if let Some(s) = rest.strip_prefix('/') {
        (true, s)
    } else {
        (rest.contains('/'), rest)
    };
    if pat.is_empty() {
        return None;
    }
    let re = glob_to_regex(pat, anchored)?;
    Some(GlobRule {
        negated,
        dir_only,
        re,
    })
}

pub fn load_gitignore(dir: &str, base_prefix: &str) -> Vec<(String, GlobRule)> {
    let path = if dir == "/" {
        "/.gitignore".to_string()
    } else {
        format!("{dir}/.gitignore")
    };
    let Ok(text) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut rules = Vec::new();
    for line in text.lines() {
        if let Some(rule) = parse_gitignore_rule(line) {
            rules.push((base_prefix.to_string(), rule));
        }
    }
    rules
}

pub fn is_ignored(rules: &[(String, GlobRule)], rel_path: &str, is_dir: bool) -> bool {
    let mut ignored = false;
    for (scope, rule) in rules {
        if rule.dir_only && !is_dir {
            continue;
        }
        let target = if scope.is_empty() {
            rel_path
        } else if let Some(sub) = rel_path.strip_prefix(&format!("{scope}/")) {
            sub
        } else {
            continue;
        };
        if rule.re.is_match(target) {
            ignored = !rule.negated;
        }
    }
    ignored
}

pub fn resolve_path(p: &str) -> String {
    let cwd = env::var("PWD").unwrap_or_else(|_| "/mnt".to_string());
    let joined = if p.starts_with('/') {
        p.to_string()
    } else if cwd == "/" {
        format!("/{p}")
    } else {
        format!("{cwd}/{p}")
    };
    let mut parts: Vec<&str> = Vec::new();
    for seg in joined.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            s => parts.push(s),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

pub struct WalkOptions {
    pub hidden: bool,
    pub no_ignore: bool,
    pub max_depth: Option<usize>,
}

#[allow(dead_code)]
pub struct WalkEntry {
    pub abs_path: String,
    pub display_path: String,
    pub rel_path: String,
    pub is_dir: bool,
}

pub fn walk_root(root_arg: &str, opts: &WalkOptions) -> Vec<WalkEntry> {
    let abs = resolve_path(root_arg);
    let mut out = Vec::new();
    let Ok(md) = fs::metadata(&abs) else {
        return out;
    };
    if !md.is_dir() {
        let name = Path::new(&abs)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(root_arg)
            .to_string();
        out.push(WalkEntry {
            abs_path: abs,
            display_path: root_arg.to_string(),
            rel_path: name,
            is_dir: false,
        });
        return out;
    }
    let display_prefix = if root_arg == "." || root_arg == "./" {
        String::new()
    } else {
        root_arg.trim_end_matches('/').to_string()
    };
    let mut rules = Vec::new();
    if !opts.no_ignore {
        rules.extend(load_gitignore(&abs, ""));
    }
    walk_dir(&abs, "", &display_prefix, 1, opts, &rules, &mut out);
    out
}

fn walk_dir(
    abs_dir: &str,
    rel_dir: &str,
    display_prefix: &str,
    depth: usize,
    opts: &WalkOptions,
    parent_rules: &[(String, GlobRule)],
    out: &mut Vec<WalkEntry>,
) {
    if let Some(max_d) = opts.max_depth {
        if depth > max_d {
            return;
        }
    }
    let Ok(rd) = fs::read_dir(abs_dir) else {
        return;
    };
    let mut names: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    names.sort();

    for name in names {
        if name == ".git" && !opts.no_ignore {
            continue;
        }
        if !opts.hidden && name.starts_with('.') {
            continue;
        }
        let child_abs = if abs_dir == "/" {
            format!("/{name}")
        } else {
            format!("{abs_dir}/{name}")
        };
        let child_rel = if rel_dir.is_empty() {
            name.clone()
        } else {
            format!("{rel_dir}/{name}")
        };
        let child_display = if display_prefix.is_empty() {
            child_rel.clone()
        } else {
            format!("{display_prefix}/{child_rel}")
        };
        let Ok(md) = fs::metadata(&child_abs) else {
            continue;
        };
        let is_dir = md.is_dir();
        if !opts.no_ignore && is_ignored(parent_rules, &child_rel, is_dir) {
            continue;
        }
        out.push(WalkEntry {
            abs_path: child_abs.clone(),
            display_path: child_display,
            rel_path: child_rel.clone(),
            is_dir,
        });
        if is_dir {
            let mut next_rules = parent_rules.to_vec();
            if !opts.no_ignore {
                next_rules.extend(load_gitignore(&child_abs, &child_rel));
            }
            walk_dir(
                &child_abs,
                &child_rel,
                display_prefix,
                depth + 1,
                opts,
                &next_rules,
                out,
            );
        }
    }
}
