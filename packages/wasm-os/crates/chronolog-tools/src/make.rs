use chronolog_proc_sdk as sdk;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Clone, Default)]
struct Rule {
    deps: Vec<String>,
    recipes: Vec<String>,
}

struct ParsedMakefile {
    vars: BTreeMap<String, String>,
    rules: BTreeMap<String, Rule>,
    patterns: Vec<(String, Vec<String>, Vec<String>)>,
    phony: BTreeSet<String>,
    first_target: Option<String>,
}

fn expand(mut text: String, vars: &BTreeMap<String, String>, auto: &BTreeMap<char, String>) -> String {
    for _ in 0..16 {
        let mut out = String::with_capacity(text.len());
        let bytes = text.as_bytes();
        let mut i = 0;
        let mut changed = false;
        while i < bytes.len() {
            if bytes[i] == b'$' && i + 1 < bytes.len() {
                let next = bytes[i + 1];
                if next == b'$' {
                    out.push('$');
                    i += 2;
                    continue;
                }
                if next == b'(' || next == b'{' {
                    let close = if next == b'(' { b')' } else { b'}' };
                    if let Some(rel_end) = bytes[i + 2..].iter().position(|&b| b == close) {
                        let key = &text[i + 2..i + 2 + rel_end];
                        let val = if key.len() == 1 {
                            auto.get(&key.chars().next().unwrap())
                                .or_else(|| vars.get(key))
                                .cloned()
                                .or_else(|| std::env::var(key).ok())
                                .unwrap_or_default()
                        } else {
                            vars.get(key).cloned().or_else(|| std::env::var(key).ok()).unwrap_or_default()
                        };
                        out.push_str(&val);
                        i += 3 + rel_end;
                        changed = true;
                        continue;
                    }
                } else if matches!(next, b'@' | b'<' | b'^' | b'*') {
                    let ch = next as char;
                    if let Some(v) = auto.get(&ch) {
                        out.push_str(v);
                    }
                    i += 2;
                    changed = true;
                    continue;
                }
            }
            let ch = text[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        if !changed || out == text {
            return out;
        }
        text = out;
    }
    text
}

fn parse_var_assign(line: &str) -> Option<(&str, &str, &str)> {
    for op in [":=", "?=", "+=", "="] {
        if let Some(pos) = line.find(op) {
            let lhs = line[..pos].trim();
            if !lhs.is_empty() && !lhs.contains(':') && !lhs.contains(' ')
                && lhs.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
            {
                return Some((lhs, op, line[pos + op.len()..].trim()));
            }
        }
    }
    None
}

fn parse_makefile(text: &str, cli_vars: &BTreeMap<String, String>) -> ParsedMakefile {
    let mut vars = cli_vars.clone();
    let mut rules: BTreeMap<String, Rule> = BTreeMap::new();
    let mut patterns: Vec<(String, Vec<String>, Vec<String>)> = Vec::new();
    let mut phony = BTreeSet::new();
    let mut first_target = None;
    let raw_lines: Vec<&str> = text.lines().collect();
    let mut lines = Vec::new();
    let mut idx = 0;
    while idx < raw_lines.len() {
        let mut cur = raw_lines[idx].to_string();
        while cur.ends_with('\\') && !cur.starts_with('\t') && idx + 1 < raw_lines.len() {
            cur.pop();
            idx += 1;
            cur.push(' ');
            cur.push_str(raw_lines[idx].trim_start());
        }
        lines.push(cur);
        idx += 1;
    }
    let mut cur_targets: Vec<Result<String, usize>> = Vec::new();
    let empty_auto = BTreeMap::new();
    for line in lines {
        if let Some(recipe) = line.strip_prefix('\t') {
            for t in &cur_targets {
                match t {
                    Ok(name) => {
                        if let Some(r) = rules.get_mut(name) {
                            r.recipes.push(recipe.to_string());
                        }
                    }
                    Err(pi) => {
                        if let Some(p) = patterns.get_mut(*pi) {
                            p.2.push(recipe.to_string());
                        }
                    }
                }
            }
            continue;
        }
        let stripped = line.split('#').next().unwrap_or("").trim();
        if stripped.is_empty() {
            cur_targets.clear();
            continue;
        }
        if let Some((name, op, val)) = parse_var_assign(stripped) {
            if !cli_vars.contains_key(name) {
                match op {
                    ":=" => {
                        let exp = expand(val.to_string(), &vars, &empty_auto);
                        vars.insert(name.to_string(), exp);
                    }
                    "?=" => {
                        vars.entry(name.to_string()).or_insert_with(|| val.to_string());
                    }
                    "+=" => {
                        let prev = vars.get(name).cloned().unwrap_or_default();
                        let next = if prev.is_empty() { val.to_string() } else { format!("{prev} {val}") };
                        vars.insert(name.to_string(), next);
                    }
                    _ => {
                        vars.insert(name.to_string(), val.to_string());
                    }
                }
            }
            cur_targets.clear();
            continue;
        }
        if let Some((lhs, rhs)) = stripped.split_once(':') {
            let t_exp = expand(lhs.to_string(), &vars, &empty_auto);
            let d_exp = expand(rhs.to_string(), &vars, &empty_auto);
            let targets: Vec<String> = t_exp.split_whitespace().map(str::to_string).collect();
            let deps: Vec<String> = d_exp.split_whitespace().map(str::to_string).collect();
            if targets.len() == 1 && targets[0] == ".PHONY" {
                for d in deps { phony.insert(d); }
                cur_targets.clear();
                continue;
            }
            cur_targets.clear();
            for t in targets {
                if t.contains('%') {
                    let pi = patterns.len();
                    patterns.push((t, deps.clone(), Vec::new()));
                    cur_targets.push(Err(pi));
                } else {
                    if first_target.is_none() && !t.starts_with('.') {
                        first_target = Some(t.clone());
                    }
                    rules.entry(t.clone()).or_default().deps.extend(deps.clone());
                    cur_targets.push(Ok(t));
                }
            }
        }
    }
    ParsedMakefile { vars, rules, patterns, phony, first_target }
}

fn match_pattern(target: &str, patterns: &[(String, Vec<String>, Vec<String>)]) -> Option<(Vec<String>, Vec<String>, String)> {
    for (pat, pdeps, precipes) in patterns {
        if let Some((pre, suf)) = pat.split_once('%') {
            if target.starts_with(pre) && target.ends_with(suf) && target.len() >= pre.len() + suf.len() {
                let stem = &target[pre.len()..target.len() - suf.len()];
                let deps = pdeps.iter().map(|d| d.replace('%', stem)).collect();
                return Some((deps, precipes.clone(), stem.to_string()));
            }
        }
    }
    None
}

fn mtime_ns(p: &Path) -> Option<u128> {
    fs::metadata(p).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_nanos())
}

fn run_shell_recipe(cmd: &str, cwd: &Path) -> Result<i32, String> {
    let env: BTreeMap<String, String> = std::env::vars().collect();
    let argv = vec!["sh".to_string(), "-c".to_string(), cmd.to_string()];
    let res = sdk::spawn_package("sh", &argv, &env, &cwd.to_string_lossy(), &[])?;
    if !res.stdout.is_empty() { let _ = std::io::Write::write_all(&mut std::io::stdout(), &res.stdout); }
    if !res.stderr.is_empty() { let _ = std::io::Write::write_all(&mut std::io::stderr(), &res.stderr); }
    Ok(res.exit_code)
}

pub fn run_make_with<F>(args: &[String], cwd: &Path, mut run_cmd: F) -> i32
where
    F: FnMut(&str, &Path) -> Result<i32, String>,
{
    let mut work_dir = cwd.to_path_buf();
    let mut makefile: Option<PathBuf> = None;
    let (mut dry_run, mut always) = (false, false);
    let mut cli_vars = BTreeMap::new();
    let mut targets = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if (a == "-f" || a == "--file") && i + 1 < args.len() {
            i += 1;
            makefile = Some(PathBuf::from(&args[i]));
        } else if (a == "-C" || a == "--directory") && i + 1 < args.len() {
            i += 1;
            work_dir = if Path::new(&args[i]).is_absolute() { PathBuf::from(&args[i]) } else { work_dir.join(&args[i]) };
        } else if matches!(a.as_str(), "-n" | "--just-print" | "--dry-run") {
            dry_run = true;
        } else if matches!(a.as_str(), "-B" | "--always-make") {
            always = true;
        } else if matches!(a.as_str(), "-s" | "--silent") {
            // silent
        } else if !a.starts_with('-') && a.contains('=') {
            let (k, v) = a.split_once('=').unwrap();
            cli_vars.insert(k.to_string(), v.to_string());
        } else if !a.starts_with('-') {
            targets.push(a.clone());
        }
        i += 1;
    }
    let mf_path = match makefile {
        Some(p) => if p.is_absolute() { p } else { work_dir.join(p) },
        None => ["GNUmakefile", "makefile", "Makefile"]
            .iter()
            .map(|c| work_dir.join(c))
            .find(|p| p.exists())
            .unwrap_or_else(|| work_dir.join("Makefile")),
    };
    let text = match fs::read_to_string(&mf_path) {
        Ok(t) => t,
        Err(_) => {
            eprintln!("make: *** No targets specified and no makefile found.  Stop.");
            return 2;
        }
    };
    let parsed = parse_makefile(&text, &cli_vars);
    if targets.is_empty() {
        match parsed.first_target {
            Some(ref t) => targets.push(t.clone()),
            None => { eprintln!("make: *** No targets.  Stop."); return 2; }
        }
    }
    let mut built = BTreeSet::new();
    let mut visiting = BTreeSet::new();

    #[allow(clippy::too_many_arguments)]
    fn build_target<F: FnMut(&str, &Path) -> Result<i32, String>>(
        target: &str,
        parsed: &ParsedMakefile,
        work_dir: &Path,
        dry_run: bool,
        always: bool,
        built: &mut BTreeSet<String>,
        visiting: &mut BTreeSet<String>,
        run_cmd: &mut F,
    ) -> Result<bool, String> {
        if built.contains(target) { return Ok(true); }
        if !visiting.insert(target.to_string()) {
            return Err(format!("Circular dependency detected: {target}"));
        }
        let (deps, recipes, stem) = if let Some(r) = parsed.rules.get(target) {
            (r.deps.clone(), r.recipes.clone(), String::new())
        } else if let Some(m) = match_pattern(target, &parsed.patterns) {
            m
        } else if work_dir.join(target).exists() {
            visiting.remove(target);
            built.insert(target.to_string());
            return Ok(false);
        } else {
            return Err(format!("No rule to make target '{target}'"));
        };
        let mut dep_rebuilt = false;
        for d in &deps {
            if build_target(d, parsed, work_dir, dry_run, always, built, visiting, run_cmd)? {
                dep_rebuilt = true;
            }
        }
        let target_path = work_dir.join(target);
        let mut needs_run = always || parsed.phony.contains(target) || !target_path.exists() || dep_rebuilt;
        if !needs_run && !deps.is_empty() {
            if let Some(tm) = mtime_ns(&target_path) {
                for d in &deps {
                    if let Some(dm) = mtime_ns(&work_dir.join(d)) {
                        if dm > tm { needs_run = true; break; }
                    }
                }
            }
        }
        if needs_run && !recipes.is_empty() {
            let mut auto = BTreeMap::new();
            auto.insert('@', target.to_string());
            auto.insert('<', deps.first().cloned().unwrap_or_default());
            let mut uniq = Vec::new();
            for d in &deps { if !uniq.contains(d) { uniq.push(d.clone()); } }
            auto.insert('^', uniq.join(" "));
            auto.insert('*', stem);
            for raw in &recipes {
                let mut cmd = expand(raw.clone(), &parsed.vars, &auto);
                let (mut silent, mut ignore) = (false, false);
                loop {
                    if let Some(rest) = cmd.strip_prefix('@') { silent = true; cmd = rest.to_string(); }
                    else if let Some(rest) = cmd.strip_prefix('-') { ignore = true; cmd = rest.to_string(); }
                    else { break; }
                }
                let cmd = cmd.trim_start();
                if !silent || dry_run { println!("{cmd}"); }
                if !dry_run {
                    let rc = run_cmd(cmd, work_dir)?;
                    if rc != 0 && !ignore {
                        return Err(format!("Recipe for target '{target}' failed with status {rc}"));
                    }
                }
            }
        }
        visiting.remove(target);
        built.insert(target.to_string());
        Ok(needs_run)
    }

    for t in &targets {
        if let Err(e) = build_target(t, &parsed, &work_dir, dry_run, always, &mut built, &mut visiting, &mut run_cmd) {
            eprintln!("make: *** {e}.  Stop.");
            return 2;
        }
    }
    0
}

pub fn run_make(args: &[String], cwd: &Path) -> i32 {
    run_make_with(args, cwd, run_shell_recipe)
}
