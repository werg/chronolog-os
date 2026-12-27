//! `format-patch` and `am`: commits as mail, and back.

use super::diff;
use super::repo::{clean_message, norm_abs, parse_date, signature, Repo};
use super::{history, note, out, parse, sequence, work, Fail, Io, Res};
use crate::input::Input;
use serde_json::{json, Value};
use crate::files as fs;
use std::io::Write;

fn mail(repo: &Repo, sha: &str, number: &str) -> Result<Vec<u8>, Fail> {
    let commit = repo.commit(sha)?;
    let author = signature(&commit.author);
    let mut out = Vec::new();
    let _ = writeln!(out, "From {sha} Mon Sep 17 00:00:00 2001\nFrom: {} <{}>\nDate: {}\nSubject: [PATCH{number}] {}\n", author.name, author.email, history::date(&author, "rfc"), commit.subject());
    let body = commit.body();
    if !body.is_empty() {
        let _ = writeln!(out, "{}", body.trim_end());
    }
    out.extend_from_slice(b"---\n");
    let changes = history::changes_of(repo, sha, &|_| true)?;
    diff::stat(&changes, 72, &mut out);
    diff::summary(&changes, &mut out);
    out.push(b'\n');
    for c in &changes { diff::patch(c, 3, &mut out); }
    out.extend_from_slice(b"-- \n2.47.0.chronolog\n\n");
    Ok(out)
}

/// The file name `format-patch` gives a subject.
fn slug(subject: &str) -> String {
    let mut out = String::new();
    for c in subject.chars() {
        if c.is_ascii_alphanumeric() || c == '.' || c == '_' {
            if !(c == '.' && out.ends_with('.')) { out.push(c); }
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.truncate(52);
    out.trim_end_matches(['-', '.']).to_string()
}

pub fn format_patch(io: &mut Io, args: &[String]) -> Res {
    let o = parse("format-patch", "stdout o|output-directory= n|numbered N|no-numbered q|quiet max-count=", args)?;
    let repo = io.ctx.repo()?;
    let max: Option<usize> = o.value("max-count").map(|n| n.parse().map_err(|_| Fail::fatal(format!("'{n}': not an integer")))).transpose()?;
    let mut w = history::Walk { topo: true, ..Default::default() };
    history::revisions(&repo, &o, &mut w)?;
    if w.include.is_empty() {
        w.include.extend(repo.head());
    } else if max.is_none() && w.exclude.is_empty() && w.include.len() == 1 {
        // `format-patch main` is what HEAD has that main has not
        w.exclude = std::mem::take(&mut w.include);
        w.include.extend(repo.head());
    } else if max.is_none() && w.exclude.is_empty() {
        return Err(Fail::usage("name a range, such as main..topic"));
    }
    if max.is_none() && w.exclude.is_empty() {
        return Ok(());
    }
    let mut commits: Vec<String> = history::walk(&repo, &w)?.into_iter().map(|c| c.0)
        .filter(|s| repo.meta.commits.get(s).is_some_and(|c| c.parents.len() < 2))
        .take(max.unwrap_or(usize::MAX))
        .collect();
    commits.reverse();
    let total = commits.len();
    let folder = o.value("output-directory").map(|d| norm_abs(&io.ctx.cwd, d));
    if let Some(folder) = &folder {
        fs::create_dir_all(folder).map_err(|e| Fail::fatal(format!("could not create directory '{folder}': {e}")))?;
    }
    for (i, sha) in commits.iter().enumerate() {
        let number = if (total > 1 || o.has("numbered")) && !o.has("no-numbered") {
            format!(" {:0width$}/{total}", i + 1, width = total.to_string().len())
        } else {
            String::new()
        };
        let text = mail(&repo, sha, &number)?;
        if o.has("stdout") {
            io.out.extend(text);
            continue;
        }
        let name = format!("{:04}-{}.patch", i + 1, slug(&repo.commit(sha)?.subject()));
        let shown = o.value("output-directory").map_or_else(|| name.clone(), |d| format!("{}/{name}", d.trim_end_matches('/')));
        let path = norm_abs(folder.as_deref().unwrap_or(&io.ctx.cwd), &name);
        fs::write(&path, text).map_err(|e| Fail::fatal(format!("cannot open patch file {shown}: {e}")))?;
        if !o.has("quiet") { out!(io, "{shown}"); }
    }
    Ok(())
}

struct Mail {
    author: (String, String),
    date: Option<(i64, String)>,
    subject: String,
    message: String,
    patch: String,
}

fn parse_mail(text: &str) -> Result<Mail, Fail> {
    let (headers, rest) = text.split_once("\n\n").ok_or_else(|| Fail::new(128, "Patch format detection failed."))?;
    let mut fields: Vec<String> = Vec::new();
    for line in headers.lines() {
        match fields.last_mut() {
            Some(last) if line.starts_with([' ', '\t']) => { last.push(' '); last.push_str(line.trim()); }
            _ => fields.push(line.to_string()),
        }
    }
    let field = |name: &str| fields.iter().find_map(|f| f.strip_prefix(name)).map(str::trim);
    let from = field("From:").ok_or_else(|| Fail::new(128, "Patch format detection failed."))?;
    let (name, email) = from.split_once('<').map_or((from, ""), |(n, e)| (n.trim().trim_matches('"'), e.trim_end_matches('>')));
    let mut subject = field("Subject:").unwrap_or("").to_string();
    while let Some(end) = subject.starts_with('[').then(|| subject.find(']')).flatten() {
        subject = subject[end + 1..].trim_start().to_string();
    }
    let at = rest.find("\ndiff --git ").map(|i| i + 1).or_else(|| rest.starts_with("diff --git ").then_some(0))
        .ok_or_else(|| Fail::new(128, format!("Patch is empty.\nPatch failed at 0001 {subject}")))?;
    let before = &rest[..at];
    let cut = if before.starts_with("---\n") { Some(0) } else { before.find("\n---\n").map(|i| i + 1) };
    let body = &before[..cut.unwrap_or(before.len())];
    let mut patch = rest[at..].to_string();
    if let Some(end) = patch.rfind("\n-- \n") { patch.truncate(end + 1); }
    let message = clean_message(&format!("{subject}\n\n{body}"));
    Ok(Mail { author: (name.to_string(), email.to_string()), date: field("Date:").and_then(parse_date), subject, message, patch })
}

/// The paths a patch names, on either side.
fn touched(patch: &str) -> Vec<String> {
    let mut paths: Vec<String> = patch.lines()
        .filter_map(|l| l.strip_prefix("diff --git a/")?.split_once(" b/"))
        .flat_map(|(a, b)| [a.to_string(), b.to_string()])
        .collect();
    super::sort_names(&mut paths);
    paths.dedup();
    paths
}

/// Apply the mails that are left, one commit each.
fn run_mails(io: &mut Io, repo: &mut Repo) -> Res {
    loop {
        let mut todo: Vec<Value> = repo.meta.op["todo"].as_array().cloned().unwrap_or_default();
        if todo.is_empty() { break; }
        let text = todo.remove(0).as_str().unwrap_or("").to_string();
        repo.meta.op["current_mail"] = json!(text);
        repo.meta.op["todo"] = Value::Array(todo);
        let mail = parse_mail(&text)?;
        let quiet = repo.meta.op["quiet"] == true;
        if !quiet { out!(io, "Applying: {}", mail.subject); }
        if let Err(e) = crate::patch::apply(&[], &repo.root, &Input::of(mail.patch.as_bytes()), true) {
            repo.save()?;
            return Err(Fail::new(128, format!("error: patch failed: {e}\nPatch failed at 0001 {}\nhint: Use 'git am --show-current-patch' to see the failed patch\nhint: When you have resolved this problem, run \"git am --continue\".\nhint: If you prefer to skip this patch, run \"git am --skip\" instead.\nhint: To restore the original branch and stop patching, run \"git am --abort\".", mail.subject)));
        }
        for path in touched(&mail.patch) { work::stage(repo, &path)?; }
        commit_mail(repo, &mail)?;
    }
    repo.meta.op = Value::Null;
    repo.save()
}

fn commit_mail(repo: &mut Repo, mail: &Mail) -> Res {
    let committer = repo.identity("COMMITTER")?;
    let (at, zone) = match &mail.date {
        Some(d) => d.clone(),
        None => (signature(&committer).at, signature(&committer).zone),
    };
    let author = sequence::author_of(&mail.author.0, &mail.author.1, at, &zone);
    let files = repo.meta.index.clone();
    let parents = repo.head().into_iter().collect();
    let sha = repo.write_commit(&files, parents, author, committer, &mail.message)?;
    repo.set_head(&sha, &format!("am: {}", mail.subject));
    Ok(())
}

pub fn am(io: &mut Io, args: &[String]) -> Res {
    let o = parse("am", "q|quiet abort continue r|resolved skip quit 3|3way", args)?;
    let mut repo = io.ctx.repo()?;
    let stopped = repo.meta.op["kind"] == "am";
    if o.has("abort") || o.has("continue") || o.has("resolved") || o.has("skip") || o.has("quit") {
        if !stopped {
            return Err(Fail::fatal("Resolve operation not in progress, we are not resuming."));
        }
        if o.has("quit") {
            repo.meta.op = Value::Null;
            return repo.save();
        }
        if o.has("abort") {
            if let Some(orig) = repo.meta.op["orig_head"].as_str().map(str::to_string) {
                let tree = repo.tree(&orig)?;
                sequence::reset_to(&mut repo, &tree)?;
                repo.set_head(&orig, "am: abort");
            }
            repo.meta.op = Value::Null;
            return repo.save();
        }
        if o.has("skip") {
            let tree = repo.head_tree()?;
            sequence::reset_to(&mut repo, &tree)?;
        } else {
            let mail = parse_mail(repo.meta.op["current_mail"].as_str().unwrap_or(""))?;
            if diff::between(&repo, &*repo.head_tree()?, &repo.meta.index, &|_| true)?.is_empty() {
                return Err(Fail::new(128, "No changes - did you forget to use 'git add'?"));
            }
            out!(io, "Applying: {}", mail.subject);
            commit_mail(&mut repo, &mail)?;
        }
        return run_mails(io, &mut repo);
    }
    if stopped {
        return Err(Fail::fatal("previous rebase directory still exists but mbox given."));
    }
    if !diff::between(&repo, &*repo.head_tree()?, &repo.meta.index, &|_| true)?.is_empty() {
        return Err(Fail::fatal("Dirty index: cannot apply patches"));
    }
    let mut text = String::new();
    let files = o.all();
    if files.is_empty() {
        text = String::from_utf8(io.stdin.to_vec()).map_err(|_| Fail::fatal("expected a UTF-8 patch"))?;
    }
    for file in &files {
        text.push_str(&fs::read_to_string(norm_abs(&io.ctx.cwd, file)).map_err(|e| Fail::fatal(format!("could not open '{file}' for reading: {e}")))?);
    }
    let is_start = |l: &str| l.len() > 45 && l.starts_with("From ") && l[5..45].bytes().all(|b| b.is_ascii_hexdigit());
    let mut mails: Vec<String> = Vec::new();
    for line in text.split_inclusive('\n') {
        if is_start(line) || mails.is_empty() { mails.push(String::new()); }
        if !is_start(line) {
            if let Some(mail) = mails.last_mut() { mail.push_str(line); }
        }
    }
    if mails.is_empty() {
        return Err(Fail::new(128, "Patch format detection failed."));
    }
    repo.meta.op = json!({ "kind": "am", "todo": mails, "orig_head": repo.head(), "quiet": o.has("quiet") });
    match run_mails(io, &mut repo) {
        Err(e) => {
            if e.message.starts_with("Patch format") {
                note!(io, "{}", e.message);
                repo.meta.op = Value::Null;
                return Err(Fail::silent(128));
            }
            Err(e)
        }
        ok => ok,
    }
}
