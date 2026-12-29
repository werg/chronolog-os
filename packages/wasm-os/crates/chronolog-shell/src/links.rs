//! Links and times of files, and what tells one file from another.
use crate::coreutils::resolve_path;
use std::ffi::CString;
use std::fs;
use std::io;
use std::path::Path;
use std::time::SystemTime;

/// Links followed before a path counts as a loop.
const MAX_LINKS: usize = 40;

fn c_text(text: &str) -> io::Result<CString> {
    CString::new(text).map_err(io::Error::other)
}

/// Make `path` a symbolic link that says `target`.
pub fn symlink(target: &str, path: &str) -> io::Result<()> {
    let (target, path) = (c_text(target)?, c_text(path)?);
    // SAFETY: both are C strings that live through the call.
    if unsafe { libc::symlink(target.as_ptr(), path.as_ptr()) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

/// The device and the number of the file at `path` itself, links not followed.
pub fn identity(path: &str) -> io::Result<(u64, u64)> {
    let path = c_text(path)?;
    // SAFETY: a stat of zeros is valid, and the call writes one.
    let (done, stat) = unsafe {
        let mut stat: libc::stat = std::mem::zeroed();
        (libc::lstat(path.as_ptr(), &mut stat), stat)
    };
    #[allow(clippy::unnecessary_cast)] // the types are the target's
    if done == 0 { Ok((stat.st_dev as u64, stat.st_ino as u64)) } else { Err(io::Error::last_os_error()) }
}

/// Give what is at `path` its time of change.
pub fn set_time(path: &str, time: SystemTime) -> io::Result<()> {
    fs::File::open(path)?.set_modified(time)
}

/// The size that `stat` gives for `path`, whose metadata this is. A link's is the length of what
/// it says, which the OS's `lstat` leaves at zero.
pub fn size(meta: &fs::Metadata, path: &str) -> u64 {
    if meta.is_symlink() && meta.len() == 0 { fs::read_link(path).map_or(0, |to| to.as_os_str().len() as u64) } else { meta.len() }
}

/// Whether anything is at `path`, a link that leads nowhere too.
pub fn is_there(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// `path` without links, in its directories either; what is not there stays as it is named. None
/// where links lead round in a circle.
pub fn resolved(path: &str) -> Option<String> {
    let mut left: Vec<String> = path.split('/').filter(|part| !part.is_empty()).rev().map(str::to_string).collect();
    let mut found = "/".to_string();
    let mut followed = 0;
    while let Some(part) = left.pop() {
        let next = resolve_path(&found, &part);
        match fs::read_link(&next) {
            Ok(target) => {
                followed += 1;
                if followed > MAX_LINKS { return None; }
                let target = target.to_string_lossy().into_owned();
                if target.starts_with('/') { found = "/".into(); }
                left.extend(target.split('/').filter(|part| !part.is_empty()).rev().map(str::to_string));
            }
            Err(_) => found = next,
        }
    }
    Some(found)
}

/// The way from the directory `from` to `to`, both absolute and without links.
pub fn relative(from: &str, to: &str) -> String {
    let parts = |path: &str| path.split('/').filter(|part| !part.is_empty()).map(str::to_string).collect::<Vec<_>>();
    let (from, to) = (parts(from), parts(to));
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let way: Vec<String> = std::iter::repeat_n("..".to_string(), from.len() - shared).chain(to[shared..].iter().cloned()).collect();
    if way.is_empty() { ".".into() } else { way.join("/") }
}

/// The directory that `path` is in.
pub fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("/", |(dir, _)| if dir.is_empty() { "/" } else { dir })
}

/// Make at `to` the link that is at `from`.
pub fn copy_link(from: &str, to: &str) -> io::Result<()> {
    let target = fs::read_link(from)?;
    if is_there(to) && !Path::new(to).is_dir() { fs::remove_file(to)?; }
    symlink(&target.to_string_lossy(), to)
}
