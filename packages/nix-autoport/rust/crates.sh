# SPDX-License-Identifier: MIT
# What widely used crates lack on WASI, added to a build's vendored copy: crates.sh <vendor dir>.
# Each does what one thread without signals can do, or returns an error the program can report.
set -eu
crate() { find "$1" -maxdepth 2 -type d -regex ".*/$2-[0-9][^/]*"; }
edited() { chmod -R u+w "$1"; sed -i 's/"files":{[^}]*}/"files":{}/' "$1/.cargo-checksum.json"; }

# rayon: every pool is the current thread. rayon does this itself for its global pool where threads
# cannot start, but a pool the program builds fails.
for c in $(crate "$1" rayon-core); do
  edited "$c"
  sed -i '/let n_threads = Ord::min(builder/ i\        #[cfg(target_os = "wasi")]\n        { builder.num_threads = 1; builder.use_current_thread = true; }' "$c/src/registry.rs"
  grep -q 'target_os = "wasi"' "$c/src/registry.rs"
done

# home: HOME.
for c in $(crate "$1" home); do
  edited "$c"
  grep -q 'target_os = "wasi"' "$c/src/lib.rs" || cat >> "$c/src/lib.rs" <<'RUST'

#[cfg(target_os = "wasi")]
fn home_dir_inner() -> Option<PathBuf> {
    std::env::var_os("HOME").filter(|home| !home.is_empty()).map(PathBuf::from)
}
RUST
done

# ctrlc: no signal reaches a Rust program here, so setting a handler is an error.
for c in $(crate "$1" ctrlc); do
  edited "$c"
  cat >> "$c/src/platform/mod.rs" <<'RUST'

#[cfg(target_os = "wasi")]
mod wasi {
    #[derive(Debug, PartialEq)]
    pub enum Error { EEXIST, ENOSYS }
    impl std::fmt::Display for Error {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str(match self { Error::EEXIST => "a handler exists", Error::ENOSYS => "WASI has no signals" })
        }
    }
    impl std::error::Error for Error {}
    pub type Signal = i32;
    pub unsafe fn init_os_handler(_overwrite: bool) -> Result<(), Error> { Err(Error::ENOSYS) }
    pub unsafe fn block_ctrl_c() -> Result<(), crate::Error> { Err(Error::ENOSYS.into()) }
}
#[cfg(target_os = "wasi")]
pub use self::wasi::*;
RUST
done

# ignore (directory walks with .gitignore): its placeholder for other platforms fails every entry of a
# parallel walk, and the walk starts threads. Here it reads entries and one worker walks in place.
unsupported='Err\(Error::Io\(io::Error::[a-z]+\(\s*(io::ErrorKind::Other,)?\s*"unsupported platform",?\s*\)\)\)'
for c in $(crate "$1" ignore); do
  edited "$c"
  sed -z -E -i \
    -e "s/$unsupported/Ok(DirEntryRaw { path: ent.path(), ty, follow_link: false, depth })/" \
    -e "s/$unsupported/{ let md = fs::metadata(\&pb).map_err(|err| Error::Io(err).with_path(\&pb))?; Ok(DirEntryRaw { path: pb, ty: md.file_type(), follow_link: link, depth }) }/" \
    -e 's/s\.spawn\(\|\| worker\.run\(\)\)/worker.run()/; s/handle\.join\(\)\.unwrap\(\);/let () = handle;/; s/std::thread::scope\(\|s\|/std::thread::scope(|_|/' \
    -e 's/(fn threads\(&self\) -> usize \{)[^}]*\}[^}]*\}\s*\}/\1 1 }/' "$c/src/walk.rs"
  if grep -qE '"unsupported platform"|s\.spawn' "$c/src/walk.rs"; then echo "crates.sh: ignore has changed: $c" >&2; exit 1; fi
done
