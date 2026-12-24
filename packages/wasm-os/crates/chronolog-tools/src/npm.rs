use crate::http::{chronolog_get_all, Each, HttpResponse};
use base64::Engine as _;
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use tar::Archive;

const DEFAULT_REGISTRY: &str = "https://registry.npmjs.org";
const DOWNLOAD_COUNTS: &str = "https://api.npmjs.org/versions";
/// The registry's listing with what an install needs of each version alone.
const ABBREVIATED: &str = "application/vnd.npm.install-v1+json";

// Pure-Rust FIPS 180-4 SHA-512 (zero external crate deps -> offline Cargo.lock compatible)
const SHA512_K: [u64; 80] = [
    0x428a2f98d728ae22, 0x7137449123ef65cd, 0xb5c0fbcfec4d3b2f, 0xe9b5dba58189dbbc,
    0x3956c25bf348b538, 0x59f111f1b605d019, 0x923f82a4af194f9b, 0xab1c5ed5da6d8118,
    0xd807aa98a3030242, 0x12835b0145706fbe, 0x243185be4ee4b28c, 0x550c7dc3d5ffb4e2,
    0x72be5d74f27b896f, 0x80deb1fe3b1696b1, 0x9bdc06a725c71235, 0xc19bf174cf692694,
    0xe49b69c19ef14ad2, 0xefbe4786384f25e3, 0x0fc19dc68b8cd5b5, 0x240ca1cc77ac9c65,
    0x2de92c6f592b0275, 0x4a7484aa6ea6e483, 0x5cb0a9dcbd41fbd4, 0x76f988da831153b5,
    0x983e5152ee66dfab, 0xa831c66d2db43210, 0xb00327c898fb213f, 0xbf597fc7beef0ee4,
    0xc6e00bf33da88fc2, 0xd5a79147930aa725, 0x06ca6351e003826f, 0x142929670a0e6e70,
    0x27b70a8546d22ffc, 0x2e1b21385c26c926, 0x4d2c6dfc5ac42aed, 0x53380d139d95b3df,
    0x650a73548baf63de, 0x766a0abb3c77b2a8, 0x81c2c92e47edaee6, 0x92722c851482353b,
    0xa2bfe8a14cf10364, 0xa81a664bbc423001, 0xc24b8b70d0f89791, 0xc76c51a30654be30,
    0xd192e819d6ef5218, 0xd69906245565a910, 0xf40e35855771202a, 0x106aa07032bbd1b8,
    0x19a4c116b8d2d0c8, 0x1e376c085141ab53, 0x2748774cdf8eeb99, 0x34b0bcb5e19b48a8,
    0x391c0cb3c5c95a63, 0x4ed8aa4ae3418acb, 0x5b9cca4f7763e373, 0x682e6ff3d6b2b8a3,
    0x748f82ee5defb2fc, 0x78a5636f43172f60, 0x84c87814a1f0ab72, 0x8cc702081a6439ec,
    0x90befffa23631e28, 0xa4506cebde82bde9, 0xbef9a3f7b2c67915, 0xc67178f2e372532b,
    0xca273eceea26619c, 0xd186b8c721c0c207, 0xeada7dd6cde0eb1e, 0xf57d4f7fee6ed178,
    0x06f067aa72176fba, 0x0a637dc5a2c898a6, 0x113f9804bef90dae, 0x1b710b35131c471b,
    0x28db77f523047d84, 0x32caab7b40c72493, 0x3c9ebe0a15c9bebc, 0x431d67c49c100d4c,
    0x4cc5d4becb3e42b6, 0x597f299cfc657e2a, 0x5fcb6fab3ad6faec, 0x6c44198c4a475817,
];

pub fn sha512(data: &[u8]) -> [u8; 64] {
    let mut h: [u64; 8] = [
        0x6a09e667f3bcc908, 0xbb67ae8584caa73b, 0x3c6ef372fe94f82b, 0xa54ff53a5f1d36f1,
        0x510e527fade682d1, 0x9b05688c2b3e6c1f, 0x1f83d9abfb41bd6b, 0x5be0cd19137e2179,
    ];
    let bit_len = (data.len() as u128) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while (msg.len() % 128) != 112 { msg.push(0); }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for block in msg.chunks_exact(128) {
        let mut w = [0u64; 80];
        for i in 0..16 {
            w[i] = u64::from_be_bytes(block[i * 8..i * 8 + 8].try_into().unwrap());
        }
        for i in 16..80 {
            let s0 = w[i - 15].rotate_right(1) ^ w[i - 15].rotate_right(8) ^ (w[i - 15] >> 7);
            let s1 = w[i - 2].rotate_right(19) ^ w[i - 2].rotate_right(61) ^ (w[i - 2] >> 6);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..80 {
            let s1 = e.rotate_right(14) ^ e.rotate_right(18) ^ e.rotate_right(41);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA512_K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(28) ^ a.rotate_right(34) ^ a.rotate_right(39);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1);
            d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        for (slot, delta) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(delta);
        }
    }
    let mut out = [0u8; 64];
    for (i, word) in h.iter().enumerate() {
        out[i * 8..i * 8 + 8].copy_from_slice(&word.to_be_bytes());
    }
    out
}

pub fn verify_sri(data: &[u8], integrity: &str) -> Result<(), String> {
    if integrity.is_empty() { return Ok(()); }
    for token in integrity.split_whitespace() {
        if let Some(expected_b64) = token.strip_prefix("sha512-") {
            let actual = base64::engine::general_purpose::STANDARD.encode(sha512(data));
            if actual == expected_b64 { return Ok(()); }
            return Err("NPM_INTEGRITY_MISMATCH: tarball SHA-512 does not match registry integrity".to_string());
        }
    }
    Err(format!("NPM_INTEGRITY_UNSUPPORTED: {integrity}"))
}

/// One part of a prerelease: numbers come before words.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Part { Number(u64), Word(String) }

/// A full version, in npm's order: `1.0.0-beta.2` < `1.0.0-beta.10` < `1.0.0`.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Version { core: (u64, u64, u64), pre: Vec<Part> }

impl Ord for Version {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.core.cmp(&other.core)
            .then_with(|| self.pre.is_empty().cmp(&other.pre.is_empty()))
            .then_with(|| self.pre.cmp(&other.pre))
    }
}
impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> { Some(self.cmp(other)) }
}

fn release(major: u64, minor: u64, patch: u64) -> Version { Version { core: (major, minor, patch), pre: Vec::new() } }

/// A version as a range writes it: `2`, `2.1`, `2.x` and `*` leave parts open.
fn parse_partial(v: &str) -> Option<([Option<u64>; 3], Vec<Part>)> {
    let v = v.strip_prefix('v').unwrap_or(v).split('+').next()?;
    let (core, pre) = v.split_once('-').map_or((v, None), |(core, pre)| (core, Some(pre)));
    let mut parts = [None; 3];
    if !core.is_empty() {
        for (at, part) in core.split('.').enumerate() {
            if at > 2 { return None; }
            if matches!(part, "x" | "X" | "*") { break; }
            parts[at] = Some(part.parse().ok()?);
        }
    }
    let pre = pre.map(|p| p.split('.').map(|part| part.parse().map_or_else(|_| Part::Word(part.to_string()), Part::Number)).collect());
    if pre.is_some() && parts[2].is_none() { return None; }
    Some((parts, pre.unwrap_or_default()))
}

fn parse_semver(v: &str) -> Option<Version> {
    match parse_partial(v)? {
        ([Some(major), Some(minor), Some(patch)], pre) => Some(Version { core: (major, minor, patch), pre }),
        _ => None,
    }
}

/// Whether `v` meets one comparator, such as `^1.2`, `>=2` or `1.x`. `None`: it is not one.
fn meets(v: &Version, comparator: &str) -> Option<bool> {
    let op = ["^", "~>", "~", ">=", "<=", ">", "<", "="].into_iter().find(|op| comparator.starts_with(op)).unwrap_or("");
    let ([major, minor, patch], pre) = parse_partial(&comparator[op.len()..])?;
    let Some(m) = major else { return Some(!matches!(op, ">" | "<")) };
    let low = &Version { core: (m, minor.unwrap_or(0), patch.unwrap_or(0)), pre };
    // The first release past everything the written parts cover; a full version covers itself.
    let past = match (minor, patch) {
        (None, _) => Some(release(m + 1, 0, 0)),
        (Some(n), None) => Some(release(m, n + 1, 0)),
        _ => None,
    };
    // A range ends before the prereleases of the version that ends it.
    let before = |end: Version| v.core < end.core;
    Some(match op {
        "^" => v >= low && before(match (m, minor, patch) {
            (0, Some(0), Some(p)) => release(0, 0, p + 1),
            (0, Some(n), _) => release(0, n + 1, 0),
            _ => release(m + 1, 0, 0),
        }),
        "~" | "~>" => v >= low && before(minor.map_or(release(m + 1, 0, 0), |n| release(m, n + 1, 0))),
        ">=" => v >= low,
        ">" => past.map_or(v > low, |past| *v >= past),
        "<" => v < low,
        "<=" => past.map_or(v <= low, before),
        _ => past.map_or(v == low, |past| v >= low && before(past)),
    })
}

/// Whether a published version is in an npm range: comparators, `a - b` and `||`.
/// A prerelease is only in a range that names a prerelease of the same release, as npm has it.
fn satisfies(version: &str, range: &str) -> bool {
    let Some(v) = parse_semver(version) else { return false };
    range.split("||").any(|set| {
        let mut comparators: Vec<String> = Vec::new();
        if let Some((from, to)) = set.split_once(" - ") {
            comparators.extend([format!(">={}", from.trim()), format!("<={}", to.trim())]);
        } else {
            let mut operator = String::new();
            for token in set.split_whitespace() {
                // `>= 1.2` is one comparator written in two words.
                if token.chars().all(|c| "^~<>=".contains(c)) { operator = token.to_string(); continue; }
                comparators.push(format!("{operator}{token}"));
                operator.clear();
            }
            if !operator.is_empty() { return false; }
        }
        let named = v.pre.is_empty() || comparators.iter().any(|c| {
            parse_semver(c.trim_start_matches(['^', '~', '<', '>', '='])).is_some_and(|n| n.core == v.core && !n.pre.is_empty())
        });
        named && comparators.iter().all(|c| meets(&v, c) == Some(true))
    })
}

/// Unpack a package into each of `dirs`; returns how many files it has.
pub fn extract_npm_tarball(data: &[u8], integrity: &str, dirs: &[PathBuf]) -> Result<usize, String> {
    verify_sri(data, integrity)?;
    for dir in dirs { fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    let gz = GzDecoder::new(data);
    let mut ar = Archive::new(gz);
    let mut count = 0usize;
    for entry in ar.entries().map_err(|e| format!("tar: {e}"))? {
        let mut entry = entry.map_err(|e| format!("tar entry: {e}"))?;
        if !entry.header().entry_type().is_file() { continue; }
        let raw = entry.path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        // One folder holds the package, usually `package`; that of `@types/node` is `node`
        let rel = raw.trim_start_matches("./").split_once('/').map_or(raw.as_str(), |(_, rest)| rest);
        let mut clean = PathBuf::new();
        let mut valid = !rel.is_empty() && !rel.starts_with('/');
        for comp in Path::new(rel).components() {
            match comp {
                Component::Normal(s) => clean.push(s),
                Component::CurDir => {}
                _ => { valid = false; break; }
            }
        }
        if !valid || clean.as_os_str().is_empty() {
            return Err(format!("NPM_INVALID_FILE: disallowed tarball entry {rel}"));
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        for dir in dirs {
            let target = dir.join(&clean);
            if let Some(p) = target.parent() { fs::create_dir_all(p).map_err(|e| e.to_string())?; }
            fs::write(&target, &buf).map_err(|e| e.to_string())?;
        }
        count += 1;
    }
    Ok(count)
}

fn split_spec(spec: &str) -> (&str, &str) {
    if let Some(rest) = spec.strip_prefix('@') {
        if let Some(idx) = rest.find('@') {
            return (&spec[..idx + 1], &rest[idx + 1..]);
        }
        return (spec, "latest");
    }
    if let Some((n, v)) = spec.split_once('@') { (n, v) } else { (spec, "latest") }
}

fn read_json(p: &Path) -> Value {
    fs::read_to_string(p).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(|| json!({}))
}

fn write_json(p: &Path, v: &Value) -> Result<(), String> {
    if let Some(par) = p.parent() { fs::create_dir_all(par).map_err(|e| e.to_string())?; }
    let s = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    fs::write(p, format!("{s}\n")).map_err(|e| e.to_string())
}

/// Whether the registry answers `/<package>/<range>` itself: one version, or a tag such as `next`.
fn names_one_version(range: &str) -> bool {
    parse_semver(range).is_some() || (parse_partial(range).is_none() && !range.contains(|c: char| c.is_whitespace() || "^~<>=|*/:".contains(c)))
}

/// What a package's listing says: its tags, and its versions.
struct Listing { tags: BTreeMap<String, String>, versions: BTreeMap<String, Package> }

/// What is asked next for a range. One version answers in about 3 KiB, the listing of all of them in
/// megabytes, which every replica keeps; and an OS response holds 8 MiB. npm takes `latest` whenever
/// the range does, so that one is asked for first.
enum Next {
    /// `/<package>/<version>`, or `latest`.
    One,
    Listing,
    /// The listing is larger than an OS response. npm's download counts name every version somebody
    /// fetched in the last week, in under 100 KiB.
    Counts,
    /// Those of the counts that fit, the best one last. One taken back since is still counted.
    Counted(Vec<String>),
}

/// The registry as an install asks it: everything it wants to know at a time in one go (`look_up`).
struct Registry<'a, G> {
    base: String,
    get: &'a mut G,
    found: BTreeMap<(String, String), Result<Package, String>>,
    asking: BTreeMap<(String, String), Next>,
    latest: BTreeMap<String, Package>,
    listings: BTreeMap<String, Listing>,
    /// The bytes of the listings kept.
    kept: usize,
}
/// Listings that are kept for the next range of the same package, in bytes. What is not is asked for again.
const LISTINGS_KEPT: usize = 4 * 1024 * 1024;

impl<G> Registry<'_, G>
where
    G: FnMut(&[String], &str, &mut Each) -> Result<(), String>,
{
    fn new<'a>(registry: &str, get: &'a mut G) -> Registry<'a, G> {
        Registry { base: registry.trim_end_matches('/').to_string(), get, found: BTreeMap::new(), asking: BTreeMap::new(), latest: BTreeMap::new(), listings: BTreeMap::new(), kept: 0 }
    }

    /// The package `range` of `name` takes, or nothing while `look_up` has not found out.
    fn find(&self, name: &str, range: &str) -> Result<Option<Package>, String> {
        self.found.get(&(name.to_string(), range.to_string())).cloned().transpose()
    }

    fn url(&self, name: &str, range: &str, next: &Next) -> String {
        let enc_name = name.replace('/', "%2F");
        let version = |version: &str| format!("{}/{enc_name}/{version}", self.base);
        match next {
            Next::One => version(if names_one_version(range) { range.strip_prefix('v').unwrap_or(range) } else { "latest" }),
            Next::Listing => format!("{}/{enc_name}", self.base),
            Next::Counts => format!("{DOWNLOAD_COUNTS}/{enc_name}/last-week"),
            Next::Counted(fitting) => version(fitting.last().map_or("", String::as_str)),
        }
    }

    /// Ask one thing more for each of `wanted` (a name and a range): afterwards it is found, or its next question is known.
    fn look_up(&mut self, wanted: Vec<(String, String)>) -> Result<(), String> {
        let mut asked: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for key in wanted {
            let range = version_range(&key.1);
            let next = self.asking.remove(&key).unwrap_or(Next::One);
            let next = match (next, self.listings.get(&key.0), self.latest.get(&key.0)) {
                (Next::One | Next::Listing, Some(listing), _) => { self.found.insert(key.clone(), choose(&key.0, range, listing)); continue; }
                (Next::One, _, Some(latest)) if !names_one_version(range) => {
                    if satisfies(&latest.version, range) { self.found.insert(key, Ok(latest.clone())); continue; }
                    Next::Listing
                }
                (next, _, _) => next,
            };
            let waiting = asked.entry(self.url(&key.0, range, &next)).or_default();
            if !waiting.contains(&key) { waiting.push(key.clone()); }
            self.asking.insert(key, next);
        }
        let (urls, waiting): (Vec<String>, Vec<_>) = asked.into_iter().unzip();
        if urls.is_empty() { return Ok(()); }
        let Registry { base, get, found, asking, latest, listings, kept } = self;
        get(&urls, ABBREVIATED, &mut |at, answer| {
            let name = &waiting[at][0].0;
            let bytes = answer.as_ref().map_or(0, |res| res.body.len());
            let about = read_answer(answer, &urls[at]);
            // Read once for all who wait for it: they ask the same of the same package
            let (mut one, mut listing) = (None, None);
            match (&about, &asking[&waiting[at][0]]) {
                (Ok(about), Next::One | Next::Counted(_)) => one = Some(Package::read(name, about)).filter(|p| !p.version.is_empty() && !p.resolved.is_empty()),
                (Ok(about), Next::Listing) => listing = Listing::read(name, about),
                _ => {}
            }
            for key in &waiting[at] {
                let range = version_range(&key.1);
                let told = match (asking.remove(key).unwrap_or(Next::One), &about) {
                    // The person said no, and is not asked the same again
                    (_, Err(error)) if error == "http:denied" => Err(error.clone()),
                    (Next::One, _) => Ok(match &one {
                        Some(package) if names_one_version(range) || satisfies(&package.version, range) => Told::Is(package.clone()),
                        _ => Told::Ask(Next::Listing),
                    }),
                    (Next::Listing, Err(error)) if error.contains("too_large") =>
                        if base == DEFAULT_REGISTRY { Ok(Told::Ask(Next::Counts)) } else { Err(too_many(name, range, "this registry has no shorter list")) },
                    (Next::Listing, Err(error)) => Err(error.clone()),
                    (Next::Listing, Ok(_)) => listing.as_ref().ok_or_else(|| format!("NPM_NO_VERSIONS: {name}"))
                        .and_then(|listing| choose(name, range, listing)).map(Told::Is),
                    (Next::Counts, about) => about.as_ref().ok().and_then(|about| about.get("downloads")?.as_object()).map(|all| {
                        let mut fitting: Vec<String> = all.keys().filter(|v| satisfies(v, range)).cloned().collect();
                        fitting.sort_by_key(|v| parse_semver(v));
                        Told::Ask(Next::Counted(fitting.split_off(fitting.len().saturating_sub(3))))
                    }).ok_or_else(|| too_many(name, range, &format!("npm's shorter list ({DOWNLOAD_COUNTS}) did not answer"))),
                    (Next::Counted(_), Err(error)) if !error.contains("HTTP 404") => Err(error.clone()),
                    (Next::Counted(mut fitting), _) => Ok(match &one {
                        Some(package) => Told::Is(package.clone()),
                        None => { fitting.pop(); Told::Ask(Next::Counted(fitting)) }
                    }),
                };
                match told {
                    Ok(Told::Ask(Next::Counted(fitting))) if fitting.is_empty() => { found.insert(key.clone(), Err(too_many(name, range, "npm's shorter list names none that fits"))); }
                    Ok(Told::Ask(next)) => { asking.insert(key.clone(), next); }
                    Ok(Told::Is(package)) => { found.insert(key.clone(), Ok(package)); }
                    Err(error) => { found.insert(key.clone(), Err(error)); }
                }
            }
            if let Some(package) = one.filter(|_| urls[at].ends_with("/latest")) { latest.insert(name.clone(), package); }
            if let Some(listing) = listing.filter(|_| *kept + bytes <= LISTINGS_KEPT) { *kept += bytes; listings.insert(name.clone(), listing); }
            Ok(())
        })
    }
}

/// What an answer says about a range: the package it takes, or what to ask then.
enum Told { Is(Package), Ask(Next) }

fn read_answer(answer: Result<HttpResponse, String>, url: &str) -> Result<Value, String> {
    let answer = answer?;
    if !(200..300).contains(&answer.status) { return Err(format!("NPM_FETCH_FAILED: HTTP {} for {url}", answer.status)); }
    serde_json::from_slice(&answer.body).map_err(|e| format!("bad packument: {e}"))
}

fn version_range(range: &str) -> &str { if range.trim().is_empty() { "latest" } else { range.trim() } }

fn too_many(name: &str, range: &str, why: &str) -> String {
    format!("NPM_LISTING_TOO_LARGE: {name} has too many versions to list them here for {range}, and {why}. Name one version in full, as {name}@1.2.3.")
}

impl Listing {
    fn read(name: &str, about: &Value) -> Option<Listing> {
        let versions = about.get("versions")?.as_object()?;
        Some(Listing {
            tags: strings(about.get("dist-tags")),
            versions: versions.iter().map(|(version, about)| (version.clone(), Package { version: version.clone(), ..Package::read(name, about) })).collect(),
        })
    }
}

/// As npm chooses: `latest` when the range takes it, else the newest version it takes.
fn choose(name: &str, range: &str, listing: &Listing) -> Result<Package, String> {
    let versions = &listing.versions;
    let version = if names_one_version(range) {
        listing.tags.get(range).or_else(|| versions.keys().find(|v| parse_semver(v) == parse_semver(range)))
    } else {
        listing.tags.get("latest").filter(|v| satisfies(v, range))
            .or_else(|| versions.keys().filter(|v| satisfies(v, range)).max_by_key(|v| parse_semver(v)))
    }.ok_or_else(|| format!("NPM_NO_MATCHING_VERSION: {name}@{range}"))?;
    versions.get(version).cloned().ok_or_else(|| format!("missing version {version}"))
}

/// `node_modules/.bin/<command>`: a script that runs `entry` of the package, as pnpm writes it. The
/// program it starts sees its own path, so it finds its files without a symbolic link to follow.
fn link_bin(bin_dir: &Path, package: &str, command: &str, entry: &str) -> std::io::Result<()> {
    // A name is one file here, and an entry stays in its package
    let entry = entry.trim_start_matches("./");
    if command.is_empty() || command.contains('/') || command.starts_with('.') || entry.split('/').any(|part| part == "..") { return Ok(()); }
    let program = bin_dir.parent().unwrap_or(bin_dir).join(package).join(entry);
    let mut head = [0u8; 256];
    let read = fs::File::open(&program).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    let runs_it = interpreter(&String::from_utf8_lossy(&head[..read]));
    let target = format!("{package}/{entry}");
    if [&target, &runs_it].iter().any(|text| text.contains(['\\', '"', '$', '`', '\n', ';', '&', '|'])) { return Ok(()); }
    fs::create_dir_all(bin_dir)?;
    fs::write(bin_dir.join(command), format!("#!/bin/sh\nexec {runs_it} \"$(dirname \"$0\")/../{target}\" \"$@\"\n"))
}

/// What the `#!` line of a program names: `node` for `#!/usr/bin/env node`, and without such a line.
fn interpreter(head: &str) -> String {
    let line = head.strip_prefix("#!").and_then(|rest| rest.lines().next()).unwrap_or("node");
    let mut words = line.split_whitespace().skip_while(|w| w.ends_with("/env") || *w == "-S");
    let program = words.next().unwrap_or("node");
    std::iter::once(program.rsplit('/').next().unwrap_or(program)).chain(words).collect::<Vec<_>>().join(" ")
}

/// The `PATH` of a package's commands, as npm sets it: the `.bin` of this directory and of each above it first.
fn path_with_bins(cwd: &Path, path: &str) -> String {
    let mut dirs: Vec<String> = cwd.ancestors().map(|dir| dir.join("node_modules/.bin").to_string_lossy().into_owned()).collect();
    if !path.is_empty() { dirs.push(path.to_string()); }
    dirs.join(":")
}

/// A package at a place of the tree, as a lock file describes it.
#[derive(Clone, Debug, Default, PartialEq)]
struct Package {
    /// Its name in the registry; its place names it otherwise when the range is an alias (`npm:real@^4`).
    name: String,
    version: String,
    resolved: String,
    integrity: String,
    dependencies: BTreeMap<String, String>,
    optional: BTreeMap<String, String>,
    /// What it expects beside it, without what it only knows of.
    peers: BTreeMap<String, String>,
    bin: BTreeMap<String, String>,
}
/// `node_modules/a/node_modules/b` -> the package there. The project itself is the place ``.
type Tree = BTreeMap<String, Package>;

fn strings(of: Option<&Value>) -> BTreeMap<String, String> {
    of.and_then(Value::as_object).map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()).unwrap_or_default()
}

impl Package {
    /// From a version's metadata, or from an entry of a lock file: both name these fields alike.
    fn read(name: &str, about: &Value) -> Package {
        let text = |at: &Value, key: &str| at.get(key).and_then(Value::as_str).unwrap_or("").to_string();
        let dist = about.get("dist").unwrap_or(&Value::Null);
        let optional = strings(about.get("optionalDependencies"));
        let mut dependencies = strings(about.get("dependencies"));
        // The registry lists the optional ones among the others too
        dependencies.retain(|name, _| !optional.contains_key(name));
        let mut peers = strings(about.get("peerDependencies"));
        peers.retain(|name, _| about.pointer(&format!("/peerDependenciesMeta/{}/optional", name.replace('~', "~0").replace('/', "~1"))) != Some(&Value::Bool(true)));
        let bin = match about.get("bin") {
            Some(Value::String(entry)) => BTreeMap::from([(name.rsplit('/').next().unwrap_or(name).to_string(), entry.clone())]),
            other => strings(other),
        };
        let or = |first: String, second: String| if first.is_empty() { second } else { first };
        Package {
            name: or(text(about, "name"), name.to_string()), version: text(about, "version"), dependencies, optional, peers, bin,
            resolved: or(text(dist, "tarball"), text(about, "resolved")), integrity: or(text(dist, "integrity"), text(about, "integrity")),
        }
    }

    fn to_lock(&self, place: &str) -> Value {
        let mut out = json!({ "version": self.version, "resolved": self.resolved, "integrity": self.integrity });
        if name_at(place) != self.name { out["name"] = json!(self.name); }
        for (key, what) in [("dependencies", &self.dependencies), ("optionalDependencies", &self.optional), ("peerDependencies", &self.peers), ("bin", &self.bin)] {
            if !what.is_empty() { out[key] = json!(what); }
        }
        out
    }
}

/// Whether a name is a folder of `node_modules`, or one in the folder of its `@scope`.
fn is_name(name: &str) -> bool {
    let parts: Vec<&str> = name.split('/').collect();
    parts.len() == if name.starts_with('@') { 2 } else { 1 } && parts.iter().all(|p| !p.is_empty() && !p.starts_with('.') && *p != "node_modules" && !p.contains(['\\', '\0']))
}

/// The name a place gives its package: `@a/b` for `node_modules/c/node_modules/@a/b`.
fn name_at(place: &str) -> &str { place.rsplit_once("node_modules/").map_or(place, |(_, name)| name) }
fn place_of(under: &str, name: &str) -> String { if under.is_empty() { format!("node_modules/{name}") } else { format!("{under}/node_modules/{name}") } }
/// The place a package's own folder of packages is in: `node_modules/a` for `node_modules/a/node_modules/b`.
fn parent_of(place: &str) -> &str { place.rfind("/node_modules/").map_or("", |at| &place[..at]) }
fn is_within(place: &str, under: &str) -> bool { under.is_empty() || place == under || place.strip_prefix(under).is_some_and(|rest| rest.starts_with('/')) }

/// What a dependency asks for: the registry's name and the range, which an alias writes in one.
fn asked(name: &str, range: &str) -> Result<(String, String), String> {
    if !is_name(name) { return Err(format!("NPM_INVALID_NAME: {name:?} names no package")); }
    if let Some(real) = range.strip_prefix("npm:") {
        let (real, range) = split_spec(real);
        return Ok((real.to_string(), range.to_string()));
    }
    if range.contains([':', '/']) {
        return Err(format!("NPM_NOT_FROM_REGISTRY: {name} is asked for as {range}. Packages come from the registry here."));
    }
    Ok((name.to_string(), range.to_string()))
}

/// Chooses a version for every dependency and a place for every version, as npm does: as high in the tree
/// as it goes, and under the package that needs it where another version is in the way. What `lock` names
/// and still fits is taken as it is; `find` has the rest from the registry. What it does not know yet
/// is left out, and so is what that needs: the tree is whole once `find` knew all it was asked for.
fn resolve<F>(roots: &BTreeMap<String, String>, lock: &Tree, mut find: F) -> Result<Tree, String>
where
    F: FnMut(&str, &str) -> Result<Option<Package>, String>,
{
    #[derive(Clone, Copy, PartialEq)]
    enum Kind { Needed, Optional, Peer }
    let mut tree = Tree::new();
    // Who found which package where: a place between the two would hide it
    let mut found: Vec<(String, String, String)> = Vec::new();
    let mut wanted: VecDeque<(String, String, String, Kind)> = roots.iter().map(|(n, r)| (String::new(), n.clone(), r.clone(), Kind::Needed)).collect();
    // What a package expects beside it is looked at last, when what others need is in place
    let mut peers: VecDeque<(String, String, String, Kind)> = VecDeque::new();
    while let Some((from, name, range, kind)) = wanted.pop_front().or_else(|| peers.pop_front()) {
        let (real, range) = match asked(&name, &range) { Err(_) if kind == Kind::Optional => continue, other => other? };
        let fits = |p: &Package| p.name == real && (satisfies(&p.version, &range) || range.is_empty() || (names_one_version(&range) && parse_semver(&range).is_none()));
        let looks_from = if kind == Kind::Peer { parent_of(&from) } else { from.as_str() };
        let mut levels = vec![looks_from];
        while let Some(last) = levels.last().filter(|l| !l.is_empty()) { levels.push(parent_of(last)); }
        let nearest = levels.iter().position(|level| tree.contains_key(&place_of(level, &name)));
        if let Some(at) = nearest {
            let place = place_of(levels[at], &name);
            if fits(&tree[&place]) { found.push((from, name, place)); continue; }
            if kind == Kind::Peer {
                eprintln!("npm WARN {} expects {name}@{range} beside it, and {} is there", name_at(&from), tree[&place].version);
                continue;
            }
        }
        let locked = levels.iter().map(|level| place_of(level, &name)).find_map(|place| lock.get(&place)).filter(|p| fits(p));
        let package = match locked {
            Some(package) => package.clone(),
            None => match find(&real, &range) {
                Ok(Some(package)) => package,
                Ok(None) => continue,
                Err(_) if kind == Kind::Optional => continue,
                Err(error) => return Err(error),
            },
        };
        // The highest level under the version in the way whose new package hides nothing from who found it above
        let level = levels[..nearest.unwrap_or(levels.len())].iter().rev()
            .find(|level| !found.iter().any(|(who, what, place)| *what == name && is_within(who, level) && !is_within(place, level)))
            .copied().unwrap_or(looks_from);
        let place = place_of(level, &name);
        for (what, kind) in [(&package.dependencies, Kind::Needed), (&package.optional, Kind::Optional), (&package.peers, Kind::Peer)] {
            let line = if kind == Kind::Peer { &mut peers } else { &mut wanted };
            for (name, range) in what {
                // Of a program built for each kind of machine, only the build for this one
                if kind == Kind::Optional && !name.contains("wasm32") { continue; }
                line.push_back((place.clone(), name.clone(), range.clone(), kind));
            }
        }
        found.push((from, name, place.clone()));
        tree.insert(place, package);
    }
    Ok(tree)
}

/// `resolve`, with everything one round over the tree lacks asked of the registry at once: as many
/// requests as the tree is deep, not as it has packages.
fn resolve_from<G>(roots: &BTreeMap<String, String>, lock: &Tree, registry: &mut Registry<G>) -> Result<Tree, String>
where
    G: FnMut(&[String], &str, &mut Each) -> Result<(), String>,
{
    loop {
        let mut unknown = Vec::new();
        let tree = resolve(roots, lock, |name, range| {
            let found = registry.find(name, range);
            if let Ok(None) = found { unknown.push((name.to_string(), range.to_string())); }
            found
        });
        // An error may be of a tree that lacks something still
        if unknown.is_empty() { return tree; }
        registry.look_up(unknown)?;
    }
}

/// The packages a `package-lock.json` names, none if there is no such file or an older kind of it.
fn read_lock(file: &Path) -> Tree {
    read_json(file).get("packages").and_then(Value::as_object).map(|all| all.iter()
        .filter(|(place, about)| place.strip_prefix("node_modules/").is_some_and(|rest| rest.split("/node_modules/").all(is_name)) && about.get("resolved").is_some())
        .map(|(place, about)| (place.clone(), Package::read(name_at(place), about))).collect()).unwrap_or_default()
}

/// Makes `node_modules` hold `tree`: what is there already stays, and what `before` put there and
/// nothing needs any more goes.
fn write_tree<G>(tree: &Tree, before: &Tree, cwd: &Path, get: &mut G) -> Result<usize, String>
where
    G: FnMut(&[String], &str, &mut Each) -> Result<(), String>,
{
    for place in before.keys().filter(|place| !tree.contains_key(*place)) { let _ = fs::remove_dir_all(cwd.join(place)); }
    let bins = cwd.join("node_modules/.bin");
    for command in before.iter().filter(|(place, _)| parent_of(place).is_empty()).flat_map(|(_, p)| p.bin.keys()).filter(|c| !c.contains('/') && !c.starts_with('.')) {
        let _ = fs::remove_file(bins.join(command));
    }
    // Each archive once, with every place its package goes to
    let mut archives: BTreeMap<&str, (&Package, Vec<PathBuf>)> = BTreeMap::new();
    let mut anew: BTreeSet<&str> = BTreeSet::new();
    for (place, package) in tree {
        let dir = cwd.join(place);
        let there = read_json(&dir.join("package.json"));
        // A place comes before those under it, and one that is written anew takes them with it
        if anew.contains(parent_of(place)) || before.get(place).is_none_or(|old| old.integrity != package.integrity) || there.get("version").and_then(Value::as_str) != Some(&package.version) {
            if package.resolved.is_empty() { return Err(format!("missing tarball for {}@{}", package.name, package.version)); }
            anew.insert(place);
            archives.entry(&package.resolved).or_insert((package, Vec::new())).1.push(dir);
        }
    }
    let added = archives.values().map(|(_, dirs)| dirs.len()).sum();
    let (urls, archives): (Vec<String>, Vec<_>) = archives.into_iter().map(|(url, archive)| (url.to_string(), archive)).unzip();
    let mut cleared = false;
    get(&urls, "*/*", &mut |i, answer| {
        let (package, dirs) = &archives[i];
        let at = format!("{}@{}", package.name, package.version);
        let tgz = answer.map_err(|error| if error.contains("too_large") {
            format!("NPM_PACKAGE_TOO_LARGE: {at} is packed in more than the 8 MiB an OS response holds, so it cannot be installed here.")
        } else { error })?;
        if tgz.status < 200 || tgz.status >= 300 { return Err(format!("NPM_TARBALL_FAILED: HTTP {} for {}", tgz.status, package.resolved)); }
        // Before the first is written, and not before the registry answered
        if !std::mem::replace(&mut cleared, true) {
            for dir in archives.iter().flat_map(|(_, dirs)| dirs) { let _ = fs::remove_dir_all(dir); }
        }
        extract_npm_tarball(&tgz.body, &package.integrity, dirs).map_err(|e| format!("{at}: {e}"))?;
        Ok(())
    })?;
    for (place, package) in tree {
        for (command, entry) in &package.bin {
            link_bin(&cwd.join(parent_of(place)).join("node_modules/.bin"), name_at(place), command, entry)
                .map_err(|e| format!("cannot write node_modules/.bin/{command}: {e}"))?;
        }
    }
    Ok(added)
}

/// The dependencies a project names, those of development too unless `production`.
fn roots_of(pkg: &Value, production: bool) -> BTreeMap<String, String> {
    let mut roots = if production { BTreeMap::new() } else { strings(pkg.get("devDependencies")) };
    roots.extend(strings(pkg.get("dependencies")));
    roots
}

fn write_lock(cwd: &Path, pkg: &Value, tree: &Tree) -> Result<(), String> {
    let mut project = json!({});
    for key in ["name", "version", "dependencies", "devDependencies"] { if let Some(v) = pkg.get(key) { project[key] = v.clone(); } }
    let mut packages = serde_json::Map::from_iter([(String::new(), project)]);
    packages.extend(tree.iter().map(|(place, package)| (place.clone(), package.to_lock(place))));
    let mut lock = json!({ "lockfileVersion": 3, "requires": true, "packages": packages });
    for key in ["name", "version"] { if let Some(v) = pkg.get(key) { lock[key] = v.clone(); } }
    write_json(&cwd.join("package-lock.json"), &lock)
}

pub fn run_npm_with<G, R>(args: &[String], cwd: &Path, mut get: G, mut run_shell: R) -> i32
where
    G: FnMut(&[String], &str, &mut Each) -> Result<(), String>,
    R: FnMut(&str, &Path) -> Result<i32, String>,
{
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    let rest = if args.len() > 1 { &args[1..] } else { &[] };
    let pkg_path = cwd.join("package.json");
    match cmd {
        "init" => {
            if !pkg_path.exists() {
                let name = cwd.file_name().and_then(|s| s.to_str()).unwrap_or("app");
                let _ = write_json(&pkg_path, &json!({ "name": name, "version": "1.0.0", "type": "module", "scripts": {} }));
            }
            println!("Wrote {}", pkg_path.display());
            0
        }
        "install" | "i" | "add" | "ci" | "clean-install" | "uninstall" | "rm" | "remove" | "un" => {
            let exact = matches!(cmd, "ci" | "clean-install");
            let removes = matches!(cmd, "uninstall" | "rm" | "remove" | "un");
            let save_dev = rest.iter().any(|a| a == "-D" || a == "--save-dev");
            let production = rest.iter().any(|a| a == "--omit=dev" || a == "--production");
            let named: Vec<&str> = rest.iter().map(String::as_str).filter(|a| !a.starts_with('-') && !exact).collect();
            let lock_path = cwd.join("package-lock.json");
            if exact && !lock_path.is_file() { eprintln!("npm ERR! npm ci needs a package-lock.json. Run npm install to make one."); return 1; }
            let mut pkg = read_json(&pkg_path);
            if !pkg.is_object() { pkg = json!({}); }
            let registry = std::env::var("NPM_CONFIG_REGISTRY").unwrap_or_else(|_| DEFAULT_REGISTRY.to_string());
            let before = read_lock(&lock_path);
            let mut lock = before.clone();
            let mut done = || -> Result<(usize, usize), String> {
                let mut registry = Registry::new(&registry, &mut get);
                // Named by hand without a version, it is looked up anew, and package.json then says what was found
                let newest = |range: &str| names_one_version(range) && parse_semver(range).is_none();
                let mut unknown = Vec::new();
                for spec in named.iter().filter(|_| !removes) {
                    let (name, range) = split_spec(spec);
                    unknown.push(asked(name, range)?);
                }
                loop {
                    unknown.retain(|(name, range)| newest(range) && matches!(registry.find(name, range), Ok(None)));
                    if unknown.is_empty() { break; }
                    registry.look_up(unknown.clone())?;
                }
                for spec in &named {
                    let (name, range) = split_spec(spec);
                    for section in ["dependencies", "devDependencies"] {
                        if let Some(m) = pkg.get_mut(section).and_then(Value::as_object_mut) { m.remove(name); }
                    }
                    if removes { continue; }
                    let place = place_of("", name);
                    lock.remove(&place);
                    let (real, wanted) = asked(name, range)?;
                    let range = match registry.find(&real, &wanted)? {
                        Some(package) if newest(&wanted) => {
                            let caret = format!("^{}", package.version);
                            lock.insert(place, package);
                            if real == name { caret } else { format!("npm:{real}@{caret}") }
                        }
                        _ => range.to_string(),
                    };
                    let section = if save_dev { "devDependencies" } else { "dependencies" };
                    if !pkg.get(section).is_some_and(Value::is_object) { pkg[section] = json!({}); }
                    pkg[section][name] = json!(range);
                }
                let roots = roots_of(&pkg, false);
                let tree = if exact {
                    resolve(&roots, &lock, |name, range| Err(format!("package.json and package-lock.json do not agree on {name}@{range}. Run npm install to bring them together.")))?
                } else { resolve_from(&roots, &lock, &mut registry)? };
                if exact { let _ = fs::remove_dir_all(cwd.join("node_modules")); }
                let installed = if production { resolve(&roots_of(&pkg, true), &tree, |name, range| Err(format!("{name}@{range} is not in the tree")))? } else { tree.clone() };
                let added = write_tree(&installed, &before, cwd, &mut get)?;
                if !named.is_empty() { write_json(&pkg_path, &pkg)?; }
                if !exact { write_lock(cwd, &pkg, &tree)?; }
                Ok((added, before.keys().filter(|place| !tree.contains_key(*place)).count()))
            };
            match done() {
                Err(e) => { eprintln!("npm ERR! {e}"); return 1; }
                Ok((0, 0)) => println!("up to date"),
                Ok((added, 0)) => println!("added {added} package(s)"),
                Ok((added, removed)) => println!("added {added} package(s), removed {removed}"),
            }
            0
        }
        "run" | "run-script" | "test" | "start" => {
            let script_name = if cmd == "test" || cmd == "start" { cmd } else {
                match rest.first() {
                    Some(s) => s.as_str(),
                    None => { eprintln!("npm ERR! missing script name"); return 1; }
                }
            };
            let pkg = read_json(&pkg_path);
            let Some(script) = pkg.get("scripts").and_then(|s| s.get(script_name)).and_then(Value::as_str) else {
                eprintln!("npm ERR! Missing script: \"{script_name}\"");
                return 1;
            };
            let given = rest.iter().skip(usize::from(cmd == "run" || cmd == "run-script")).filter(|a| *a != "--")
                .map(|a| format!(" '{}'", a.replace('\'', "'\\''"))).collect::<String>();
            let around = |when: &str| pkg.get("scripts").and_then(|s| s.get(format!("{when}{script_name}"))).and_then(Value::as_str).map(str::to_string);
            for script in [around("pre"), Some(format!("{script}{given}")), around("post")].into_iter().flatten() {
                match run_shell(&script, cwd) {
                    Ok(0) => {}
                    Ok(rc) => return rc,
                    Err(e) => { eprintln!("npm ERR! {e}"); return 1; }
                }
            }
            0
        }
        "ls" | "list" => {
            let pkg = read_json(&pkg_path);
            for sec in ["dependencies", "devDependencies"] {
                if let Some(m) = pkg.get(sec).and_then(Value::as_object) {
                    for (k, v) in m { println!("{k}@{}", v.as_str().unwrap_or("*")); }
                }
            }
            0
        }
        "--version" | "-v" => { println!("{}", env!("CARGO_PKG_VERSION")); 0 }
        _ => {
            let usage = "Usage: npm <init|install|ci|uninstall|run|test|ls> [args...]";
            if matches!(cmd, "help" | "--help" | "-h") { println!("{usage}"); return 0; }
            eprintln!("npm ERR! Unknown command: \"{cmd}\"\n{usage}");
            1
        }
    }
}

/// What was piped to this command, for the program it runs: all of it for the first one.
fn given() -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = std::io::stdin().read_to_end(&mut bytes);
    bytes
}

/// Run `argv` with the commands of installed packages on its `PATH`.
fn run_with_bins(argv: &[String], cwd: &Path) -> Result<i32, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    let path = path_with_bins(cwd, env.get("PATH").map_or("", String::as_str));
    env.insert("PATH".into(), path);
    let r = chronolog_proc_sdk::spawn_package("sh", argv, &env, &cwd.to_string_lossy(), &given())?;
    if !r.stdout.is_empty() { let _ = std::io::stdout().write_all(&r.stdout); }
    if !r.stderr.is_empty() { let _ = std::io::stderr().write_all(&r.stderr); }
    Ok(r.exit_code)
}

pub fn run_npx(args: &[String], cwd: &Path) -> i32 {
    let Some(name) = args.first() else { eprintln!("Usage: npx <cmd> [args...]"); return 1; };
    let command = cwd.ancestors().map(|dir| dir.join("node_modules/.bin").join(name)).find(|file| !name.contains('/') && file.is_file());
    let Some(command) = command else {
        eprintln!("npx: '{name}' not installed in node_modules/.bin (run `npm install {name}` first)");
        return 127;
    };
    let mut argv = vec!["sh".to_string(), command.to_string_lossy().into_owned()];
    argv.extend_from_slice(&args[1..]);
    run_with_bins(&argv, cwd).unwrap_or_else(|e| { eprintln!("npx: {e}"); 1 })
}

pub fn run_npm(args: &[String], cwd: &Path) -> i32 {
    run_npm_with(args, cwd, chronolog_get_all, |script, dir| run_with_bins(&["sh".into(), "-c".into(), script.into()], dir))
}

#[cfg(test)]
mod tests {
    use super::{interpreter, names_one_version, path_with_bins, resolve, resolve_from, satisfies, Package, Registry, Tree, DEFAULT_REGISTRY};
    use crate::http::{Each, HttpResponse};
    use serde_json::{json, Value};
    use std::collections::BTreeMap;
    use std::path::Path;

    /// Resolves against a registry of these versions, newest first: `(name, metadata)`.
    fn placed(registry: &[(&str, Value)], roots: &[(&str, &str)], lock: &Tree) -> (Result<Tree, String>, Vec<String>) {
        let mut asked = Vec::new();
        let roots: BTreeMap<String, String> = roots.iter().map(|(n, r)| (n.to_string(), r.to_string())).collect();
        let tree = resolve(&roots, lock, |name, range| {
            asked.push(format!("{name}@{range}"));
            registry.iter().find(|(n, about)| *n == name && (range == "latest" || satisfies(about["version"].as_str().unwrap(), range)))
                .map(|(n, about)| Some(Package::read(n, about))).ok_or_else(|| format!("no {name}@{range}"))
        });
        (tree, asked)
    }
    fn shown(tree: &Tree) -> Vec<String> { tree.iter().map(|(place, p)| format!("{}@{}", place.replace("node_modules/", ">"), p.version)).collect() }

    #[test]
    fn two_versions_of_a_package_each_go_where_who_needs_them_finds_them() {
        let registry = [
            ("commander", json!({ "version": "15.1.0" })), ("commander", json!({ "version": "2.20.3" })),
            ("terser", json!({ "version": "5.0.0", "dependencies": { "commander": "^2.20.0" } })),
            ("cli", json!({ "version": "7.0.0", "dependencies": { "commander": "^15.0.0", "deep": "1" }, "peerDependencies": { "pack": "^5", "dev": "*" }, "peerDependenciesMeta": { "dev": { "optional": true } } })),
            ("deep", json!({ "version": "1.0.0", "dependencies": { "commander": "^15.0.0" } })),
            ("pack", json!({ "version": "5.2.0", "dependencies": { "terser": "^5", "alias": "npm:deep@^1" }, "optionalDependencies": { "fsevents": "1", "gone-wasm32-wasi": "1" } })),
        ];
        let (tree, asked) = placed(&registry, &[("cli", "^7"), ("pack", "^5")], &Tree::new());
        let tree = tree.unwrap();
        // cli's commander came first and took the top, so terser's goes under terser; the alias finds the top one too
        assert_eq!(shown(&tree).join(" "), ">alias@1.0.0 >cli@7.0.0 >commander@15.1.0 >deep@1.0.0 >pack@5.2.0 >terser@5.0.0 >terser/>commander@2.20.3");
        assert_eq!(tree["node_modules/alias"].name, "deep");
        assert!(!asked.iter().any(|a| a.starts_with("fsevents")) && asked.iter().any(|a| a.starts_with("gone-wasm32")), "{asked:?}");

        // The same again from the lock file asks nobody, and one that no longer fits is asked for alone
        let (again, asked) = placed(&registry, &[("cli", "^7"), ("pack", "^5")], &tree);
        assert_eq!((again.unwrap(), asked.iter().filter(|a| !a.contains("wasm32")).count()), (tree.clone(), 0));
        let (moved, asked) = placed(&registry, &[("cli", "^7"), ("commander", "^2"), ("pack", "^5")], &tree);
        let moved = moved.unwrap();
        assert_eq!((moved["node_modules/commander"].version.as_str(), moved["node_modules/cli/node_modules/commander"].version.as_str()), ("2.20.3", "15.1.0"));
        assert!(asked.contains(&"commander@^2".to_string()));
        assert!(!moved.contains_key("node_modules/terser/node_modules/commander"));
    }

    #[test]
    fn what_the_tree_lacks_is_asked_for_together_and_nothing_twice() {
        // a needs an old b and c; c needs another old b; big has a listing no response holds
        let one = |name: &str, version: &str, needs: Value| json!({ "name": name, "version": version, "dependencies": needs, "dist": { "tarball": format!("https://r/{name}-{version}.tgz") } });
        let pages = BTreeMap::from([
            ("a/latest", one("a", "1.0.0", json!({ "b": "^1", "c": "^1" }))),
            ("b/latest", one("b", "3.0.0", json!({}))),
            ("b", json!({ "dist-tags": { "latest": "3.0.0" }, "versions": { "1.4.0": one("b", "1.4.0", json!({})), "2.0.0": one("b", "2.0.0", json!({})), "3.0.0": one("b", "3.0.0", json!({})) } })),
            ("c/latest", one("c", "1.0.0", json!({ "b": "^2" }))),
            ("big/latest", one("big", "9.0.0", json!({}))),
            ("big/8.2.0", one("big", "8.2.0", json!({}))),
        ]);
        let mut rounds: Vec<Vec<String>> = Vec::new();
        let mut get = |urls: &[String], _: &str, each: &mut Each| {
            rounds.push(urls.iter().map(|url| url.replace(DEFAULT_REGISTRY, "")).collect());
            // Answers come in any order
            for (at, url) in urls.iter().enumerate().rev() {
                let page = url.strip_prefix(DEFAULT_REGISTRY).map(|path| pages.get(&path[1..]));
                each(at, match page {
                    None => Ok((200, json!({ "downloads": { "8.2.0": 5, "8.3.0": 1, "9.0.0": 9 } }))),
                    Some(Some(page)) => Ok((200, page.clone())),
                    Some(None) if url.ends_with("/big") => Err("http:too_large".to_string()),
                    Some(None) => Ok((404, json!({}))),
                }.map(|(status, page)| HttpResponse { status, headers: BTreeMap::new(), body: page.to_string().into_bytes() }))?;
            }
            Ok(())
        };
        let roots = BTreeMap::from([("a".to_string(), "^1".to_string()), ("big".to_string(), "^8".to_string())]);
        let tree = resolve_from(&roots, &Tree::new(), &mut Registry::new(DEFAULT_REGISTRY, &mut get)).unwrap();
        assert_eq!(shown(&tree).join(" "), ">a@1.0.0 >b@1.4.0 >big@8.2.0 >c@1.0.0 >c/>b@2.0.0");
        assert_eq!(rounds, [vec!["/a/latest", "/big/latest"], vec!["/b/latest", "/big", "/c/latest"],
            vec!["https://api.npmjs.org/versions/big/last-week", "/b"], vec!["/big/8.3.0"], vec!["/big/8.2.0"]]);

        // Nearest refusal: a person who says no is asked once
        let mut asked = 0;
        let mut denied = |urls: &[String], _: &str, each: &mut Each| {
            asked += 1;
            (0..urls.len()).try_for_each(|at| each(at, Err("http:denied".to_string())))
        };
        assert_eq!(resolve_from(&roots, &Tree::new(), &mut Registry::new(DEFAULT_REGISTRY, &mut denied)).unwrap_err(), "http:denied");
        assert_eq!(asked, 1);
    }

    #[test]
    fn a_package_placed_later_hides_nothing_from_who_found_another() {
        // b under a finds the top c; when b's own child asks for another c, it may not go beside b
        let registry = [
            ("c", json!({ "version": "2.0.0" })), ("c", json!({ "version": "1.0.0" })),
            ("a", json!({ "version": "1.0.0", "dependencies": { "b": "2" } })),
            ("b", json!({ "version": "2.0.0", "dependencies": { "c": "1", "d": "1" } })), ("b", json!({ "version": "1.0.0" })),
            ("d", json!({ "version": "1.0.0", "dependencies": { "c": "2" } })), ("d", json!({ "version": "0.1.0" })),
        ];
        let (tree, _) = placed(&registry, &[("a", "1"), ("b", "1"), ("c", "1"), ("d", "0.1.0")], &Tree::new());
        let tree = tree.unwrap();
        assert_eq!(tree["node_modules/c"].version, "1.0.0");
        assert_eq!(tree["node_modules/a/node_modules/d/node_modules/c"].version, "2.0.0", "{:?}", shown(&tree));
        assert_eq!(tree.len(), 7);
    }

    #[test]
    fn what_is_not_in_the_registry_is_refused_by_name() {
        let (tree, _) = placed(&[], &[("mine", "github:me/mine")], &Tree::new());
        assert!(tree.unwrap_err().starts_with("NPM_NOT_FROM_REGISTRY: mine"));
        for name in ["../x", "@a/../../x", "a/b", "", ".bin", "@a"] {
            assert!(placed(&[], &[(name, "1")], &Tree::new()).0.unwrap_err().starts_with("NPM_INVALID_NAME"), "{name}");
        }
        let (tree, _) = placed(&[], &[("none", "^1")], &Tree::new());
        assert_eq!(tree.unwrap_err(), "no none@^1");
    }

    #[test]
    fn a_command_runs_with_what_its_first_line_names() {
        for (head, runs) in [
            ("#!/usr/bin/env node\nrequire('x')", "node"), ("#!/usr/bin/env -S node --no-warnings\r\n", "node --no-warnings"),
            ("#!/bin/sh\necho", "sh"), ("import x from 'y'", "node"), ("", "node"),
        ] { assert_eq!(interpreter(head), runs, "{head}"); }
    }

    #[test]
    fn packages_commands_come_first_on_the_path_the_nearest_first() {
        assert_eq!(path_with_bins(Path::new("/mnt/app"), "/pkg:/bin"), "/mnt/app/node_modules/.bin:/mnt/node_modules/.bin:/node_modules/.bin:/pkg:/bin");
    }

    #[test]
    fn a_range_takes_the_versions_npm_takes() {
        for (range, takes, refuses) in [
            ("^2.1", "2.1.3", "2.0.0"), ("^2", "2.9.0", "3.0.0"), ("^0.2.3", "0.2.9", "0.3.0"), ("^0.0.3", "0.0.3", "0.0.4"),
            ("^0.0", "0.0.9", "0.1.0"), ("~1.2", "1.2.9", "1.3.0"), ("~1", "1.9.0", "2.0.0"), ("1.x", "1.4.0", "2.0.0"),
            ("2.1", "2.1.7", "2.2.0"), (">= 1.5", "3.0.0", "1.4.9"), (">1.2", "1.3.0", "1.2.9"), ("<=2.1", "2.1.9", "2.2.0"),
            (">=1.2.0 <2", "1.9.9", "2.0.0"), ("1.2.3 - 2.3", "2.3.9", "2.4.0"), ("^1.0.0 || ^3.0.0", "3.1.0", "2.0.0"),
            ("*", "0.1.0", "1.0.0-beta.1"), ("1.0.0-beta.1", "1.0.0-beta.1", "1.0.0"), ("", "4.0.0", "4.0.0-rc.1"),
            ("^1.0.0-beta.2", "1.0.0-beta.10", "1.0.0-beta.1"), ("^1.0.0-beta.2", "1.4.0", "1.4.0-beta.3"), ("^1.2.0", "1.3.0", "2.0.0-rc.1"),
            ("<=2.0.0-rc.1", "2.0.0-rc.1", "2.0.0"), (">2.0.0-rc.1", "2.0.0", "2.0.0-rc.1"),
        ] {
            assert!(satisfies(takes, range), "{range} takes {takes}");
            assert!(!satisfies(refuses, range), "{range} refuses {refuses}");
        }
        assert!(!satisfies("1.0.0", "github:a/b"), "a range that is not one takes nothing");
        assert_eq!(["next", "1.2.3", "v1.2.3", "1.0.0-rc.1"].map(names_one_version), [true; 4]);
        assert_eq!(["1.2", "1.x", "^1.2.3", ">=1 <2", "*", "1 || 2"].map(names_one_version), [false; 6]);
    }
}
