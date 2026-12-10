// SPDX-License-Identifier: MIT
//! A filesystem-backed Typst world with no package registry or host clock.
use std::{
    env, fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use typst::{
    Library, World,
    diag::{FileError, FileResult},
    foundations::{Bytes, Datetime},
    layout::{Abs, PagedDocument},
    syntax::{FileId, Source, VirtualPath},
    text::{Font, FontBook},
    utils::LazyHash,
};

const USAGE: &str =
    "typst compile [--font-path DIR] [--format pdf|svg|png] <input.typ|-> [output|-]";
const LIMIT: u64 = 8 * 1024 * 1024;

fn read(input: impl Read) -> FileResult<Bytes> {
    let mut bytes = vec![];
    input
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| FileError::Other(Some(e.to_string().into())))?;
    if bytes.len() as u64 > LIMIT {
        return Err(FileError::Other(Some("input exceeds 8 MiB".into())));
    }
    Ok(Bytes::new(bytes))
}

fn read_file(path: &Path) -> FileResult<Bytes> {
    read(fs::File::open(path).map_err(|e| FileError::from_io(e, path))?)
}

struct Workspace {
    library: LazyHash<Library>,
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
    id: FileId,
    root: PathBuf,
    input: Bytes,
}

impl World for Workspace {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }
    fn book(&self) -> &LazyHash<FontBook> {
        &self.book
    }
    fn main(&self) -> FileId {
        self.id
    }
    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.get(index).cloned()
    }
    fn today(&self, _: Option<i64>) -> Option<Datetime> {
        None
    }
    fn source(&self, id: FileId) -> FileResult<Source> {
        let bytes = self.file(id)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| FileError::InvalidUtf8)?;
        Ok(Source::new(id, text.trim_start_matches('\u{feff}').into()))
    }
    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if id == self.id {
            return Ok(self.input.clone());
        }
        if id.package().is_some() {
            return Err(FileError::AccessDenied);
        }
        let path = id
            .vpath()
            .resolve(&self.root)
            .ok_or(FileError::AccessDenied)?;
        read_file(&path)
    }
}

fn fonts(path: &Path) -> Result<Vec<Font>, String> {
    let entries =
        fs::read_dir(path).map_err(|e| format!("font directory {}: {e}", path.display()))?;
    let mut paths = Vec::new();
    for entry in entries {
        let path = entry.map_err(|e| e.to_string())?.path();
        if matches!(
            path.extension().and_then(|s| s.to_str()),
            Some("otf" | "ttf" | "ttc")
        ) {
            paths.push(path);
        }
    }
    paths.sort();
    let mut result = Vec::new();
    let mut total = 0;
    for path in paths {
        let bytes = read_file(&path).map_err(|e| e.to_string())?;
        total += bytes.len();
        if total > 32 * 1024 * 1024 {
            return Err("font pack exceeds 32 MiB".into());
        }
        result.extend(Font::iter(bytes));
    }
    if result.is_empty() {
        return Err("no usable fonts found".into());
    }
    Ok(result)
}

fn run() -> Result<(), String> {
    let mut args = env::args().skip(1);
    match args.next().as_deref() {
        Some("compile") => {}
        Some("--help" | "-h") => {
            println!("{USAGE}");
            return Ok(());
        }
        _ => return Err(USAGE.into()),
    }
    let cwd = PathBuf::from(env::var_os("PWD").unwrap_or_else(|| "/mnt".into()));
    let mut font_dir = PathBuf::from("/pkg/typst/lib/fonts");
    let mut format = None;
    let mut paths = vec![];
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--font-path" => font_dir = cwd.join(args.next().ok_or(USAGE)?),
            "--format" => format = Some(args.next().ok_or(USAGE)?),
            "-" => paths.push(arg),
            flag if flag.starts_with('-') => return Err(USAGE.into()),
            _ => paths.push(arg),
        }
    }
    if !(1..=2).contains(&paths.len()) {
        return Err(USAGE.into());
    }
    let stdin = paths[0] == "-";
    let path = cwd.join(if stdin { "stdin.typ" } else { &paths[0] });
    let format = format
        .as_deref()
        .or_else(|| {
            paths
                .get(1)
                .and_then(|s| Path::new(s).extension()?.to_str())
        })
        .unwrap_or("pdf");
    let input = if stdin {
        read(io::stdin().lock())
    } else {
        read_file(&path)
    }
    .map_err(|e| e.to_string())?;
    let fonts = fonts(&font_dir)?;
    let root = path.parent().ok_or(USAGE)?.to_path_buf();
    let id = FileId::new(None, VirtualPath::new(path.file_name().ok_or(USAGE)?));
    let world = Workspace {
        library: LazyHash::new(Library::default()),
        book: LazyHash::new(FontBook::from_fonts(&fonts)),
        fonts,
        id,
        root,
        input,
    };
    let compiled = typst::compile::<PagedDocument>(&world);
    for warning in compiled.warnings {
        eprintln!("warning: {}", warning.message);
    }
    let doc = compiled.output.map_err(|errors| {
        errors
            .iter()
            .map(|e| e.message.to_string())
            .collect::<Vec<_>>()
            .join("\n")
    })?;
    let bytes = match format {
        "pdf" => typst_pdf::pdf(&doc, &Default::default()).map_err(|e| format!("PDF: {e:?}"))?,
        "svg" => typst_svg::svg_merged(&doc, Abs::zero()).into_bytes(),
        "png" => {
            let mut w = 0.0f64;
            let mut h = 0.0f64;
            for page in &doc.pages {
                let size = page.frame.size();
                w = w.max(size.x.to_pt().ceil().max(1.0));
                h += size.y.to_pt().ceil().max(1.0);
            }
            if !(1.0..=8_388_608.0).contains(&(w * h)) {
                return Err("invalid PNG dimensions".into());
            }
            typst_render::render_merged(&doc, 1.0, Abs::zero(), None)
                .encode_png()
                .map_err(|e| e.to_string())?
        }
        _ => return Err(USAGE.into()),
    };
    if paths.get(1).is_some_and(|s| s == "-") || (stdin && paths.len() == 1) {
        io::stdout().write_all(&bytes)
    } else {
        let out = paths
            .get(1)
            .map(|s| cwd.join(s))
            .unwrap_or_else(|| path.with_extension(format));
        if out == path {
            return Err("refusing to overwrite the source".into());
        }
        fs::write(out, bytes)
    }
    .map_err(|e| e.to_string())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("typst: {e}");
        std::process::exit(1);
    }
}
