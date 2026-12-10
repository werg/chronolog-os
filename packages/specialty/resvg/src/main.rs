// SPDX-License-Identifier: MIT
//! Deterministic SVG → PNG. Resolve no image URLs and discover no host fonts.
use resvg::{tiny_skia, usvg};
use std::{
    env, fs,
    io::{self, Read, Write},
    path::PathBuf,
};

const USAGE: &str = "resvg [--font-file PATH] [--width PX | --height PX] INPUT.svg|- OUTPUT.png|-";
const MAX_SOURCE: u64 = 8 * 1024 * 1024;
const MAX_PIXELS: u64 = 8 * 1024 * 1024;

fn path(name: &str) -> PathBuf {
    PathBuf::from(env::var_os("PWD").unwrap_or_else(|| "/mnt".into())).join(name)
}

fn limited(input: impl Read) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    input
        .take(MAX_SOURCE + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_SOURCE {
        return Err("input exceeds 8 MiB".into());
    }
    Ok(bytes)
}

fn run() -> Result<(), String> {
    let mut opts = usvg::Options::default();
    opts.image_href_resolver.resolve_string = Box::new(|_, _| None);
    let mut args = env::args().skip(1);
    let mut operands = vec![];
    let mut size = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--font-file" => {
                let name = args.next().ok_or(USAGE)?;
                let font = limited(fs::File::open(path(&name)).map_err(|e| e.to_string())?)?;
                let fonts = opts.fontdb_mut();
                let before = fonts.len();
                fonts.load_font_data(font);
                if fonts.len() == before {
                    return Err(format!("unreadable font: {name}"));
                }
                if before == 0 {
                    let default_family = fonts
                        .faces()
                        .next()
                        .and_then(|f| f.families.first())
                        .map(|s| s.0.clone());
                    if let Some(family) = default_family {
                        opts.font_family = family;
                    }
                }
            }
            "--width" | "--height" if size.is_none() => {
                let px = args
                    .next()
                    .ok_or(USAGE)?
                    .parse::<u32>()
                    .map_err(|_| USAGE)?;
                if px == 0 {
                    return Err(USAGE.into());
                }
                size = Some((arg == "--width", px));
            }
            "--help" | "-h" => {
                println!("{USAGE}");
                return Ok(());
            }
            "-" => operands.push(arg),
            flag if flag.starts_with('-') => return Err(USAGE.into()),
            _ => operands.push(arg),
        }
    }
    let [src, dest] = operands.as_slice() else {
        return Err(USAGE.into());
    };
    let data = if src == "-" {
        limited(io::stdin().lock())?
    } else {
        limited(fs::File::open(path(src)).map_err(|e| e.to_string())?)?
    };
    let svg = std::str::from_utf8(&data).map_err(|_| "expected UTF-8 SVG input")?;
    let tree = usvg::Tree::from_str(svg, &opts).map_err(|e| e.to_string())?;
    let (width, height) = (tree.size().width(), tree.size().height());
    let scale = match size {
        Some((true, px)) => px as f32 / width,
        Some((false, px)) => px as f32 / height,
        None => 1.0,
    };
    let width = (width * scale).round().max(1.) as u32;
    let height = (height * scale).round().max(1.) as u32;
    if !scale.is_finite() || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err("output exceeds 8 megapixels".into());
    }
    let mut pixmap = tiny_skia::Pixmap::new(width, height).ok_or("invalid SVG dimensions")?;
    resvg::render(
        &tree,
        tiny_skia::Transform::from_scale(scale, scale),
        &mut pixmap.as_mut(),
    );
    let bytes = pixmap.encode_png().map_err(|e| e.to_string())?;
    if dest == "-" {
        io::stdout().write_all(&bytes)
    } else {
        fs::write(path(dest), bytes)
    }
    .map_err(|e| e.to_string())
}

fn main() {
    if let Err(message) = run() {
        eprintln!("resvg: {message}");
        std::process::exit(1);
    }
}
