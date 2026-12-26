// SPDX-License-Identifier: MIT
//! The time zone that `TZ` names: an IANA name (the table build.rs writes) or a POSIX rule such as
//! `CET-1CEST,M3.5.0,M10.5.0/3`. Without `TZ`, or with one that says nothing, it is UTC. As in
//! glibc, a word that is neither is a zone of that name without an offset.
use crate::text::{civil, days_of};
use std::collections::BTreeMap;

const TABLE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/zones.bin"));
const DAY: i64 = 86_400;

/// What clocks show at one moment: seconds east of UTC, whether it is summer time, and its name.
#[derive(Clone, Debug, PartialEq)]
pub struct Local {
    pub offset: i64,
    pub dst: bool,
    pub name: String,
}

#[derive(Default)]
pub struct Zone {
    types: Vec<Local>,
    /// When a type begins to apply; before the first it is the first type.
    changes: Vec<(i64, usize)>,
    /// For the times after the last change.
    rule: Option<Rule>,
}

struct Rule {
    standard: Local,
    summer: Option<(Local, Change, Change)>,
}

/// The day and the local time of day of a change.
#[derive(Clone, Copy)]
struct Change {
    day: Day,
    time: i64,
}

#[derive(Clone, Copy)]
enum Day {
    /// `Jn`: the n-th day of the year, never counting February 29.
    Julian(i64),
    /// `n`: days after January 1.
    Counted(i64),
    /// `Mm.w.d`: day `d` of the week (0 is Sunday) in week `w` of month `m`; week 5 is the last.
    Month(i64, i64, i64),
}

impl Zone {
    pub fn utc() -> Self {
        Self::default()
    }

    pub fn of(env: &BTreeMap<String, String>) -> Self {
        env.get("TZ").map_or_else(Self::utc, |tz| Self::named(tz))
    }

    pub fn named(tz: &str) -> Self {
        let tz = tz.strip_prefix(':').unwrap_or(tz);
        let name = tz.strip_prefix("/usr/share/zoneinfo/").unwrap_or(tz);
        table(name).unwrap_or_else(|| Zone { rule: rule(tz), ..Zone::default() })
    }

    /// What clocks here show at `at`, seconds since 1970 in UTC.
    pub fn at(&self, at: i64) -> Local {
        if self.changes.last().is_none_or(|&(last, _)| at >= last) {
            if let Some(rule) = &self.rule { return rule.at(at); }
        }
        let kind = match self.changes.partition_point(|&(from, _)| from <= at) {
            0 => 0,
            n => self.changes[n - 1].1,
        };
        self.types.get(kind).cloned().unwrap_or_else(|| Local { offset: 0, dst: false, name: "UTC".into() })
    }

    /// The moment at which clocks here show `local` (seconds since 1970 as if it were UTC). Of the
    /// two where they are set back, the standard time; None where they are set forward past it.
    pub fn moment(&self, local: i64) -> Option<i64> {
        [-DAY, 0, DAY].iter()
            .map(|near| local - self.at(local + near).offset)
            .filter(|&at| at + self.at(at).offset == local)
            .min_by_key(|&at| (self.at(at).dst, at))
    }
}

impl Rule {
    fn at(&self, at: i64) -> Local {
        let Some((summer, starts, ends)) = &self.summer else { return self.standard.clone() };
        let year = civil((at + self.standard.offset).div_euclid(DAY)).0;
        let start = starts.in_year(year) - self.standard.offset;
        let end = ends.in_year(year) - summer.offset;
        // South of the equator summer spans the new year
        let inside = if start <= end { start <= at && at < end } else { at >= start || at < end };
        if inside { summer.clone() } else { self.standard.clone() }
    }
}

impl Change {
    /// The local time of this change in `year`, as seconds since 1970.
    fn in_year(&self, year: i64) -> i64 {
        let new_year = days_of(year, 1, 1);
        let day = match self.day {
            Day::Julian(n) => {
                let leap = days_of(year, 3, 1) - days_of(year, 2, 1) == 29;
                new_year + n - 1 + i64::from(leap && n >= 60)
            }
            Day::Counted(n) => new_year + n,
            Day::Month(month, week, weekday) => {
                let first = days_of(year, month, 1);
                let next = if month == 12 { days_of(year + 1, 1, 1) } else { days_of(year, month + 1, 1) };
                let mut day = first + (weekday - (first + 4)).rem_euclid(7) + (week - 1) * 7;
                if day >= next { day -= 7; }
                day
            }
        };
        day * DAY + self.time
    }
}

fn take_varint(data: &mut &[u8]) -> Option<u64> {
    let (mut v, mut shift) = (0u64, 0u32);
    loop {
        let (&b, rest) = data.split_first()?;
        *data = rest;
        v |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 { return Some(v); }
        shift += 7;
    }
}

fn table(wanted: &str) -> Option<Zone> {
    let count = u32::from_le_bytes(TABLE[..4].try_into().ok()?);
    let index_len = u32::from_le_bytes(TABLE[4..8].try_into().ok()?) as usize;
    let mut rest = TABLE.get(8..8 + index_len)?;
    let mut found = None;
    let mut cur = Vec::with_capacity(64);
    let target = wanted.as_bytes();
    for _ in 0..count {
        let common = usize::from(*rest.first()?);
        let tail_len = usize::from(*rest.get(1)?);
        rest = rest.get(2..)?;
        let tail = rest.get(..tail_len)?;
        rest = &rest[tail_len..];
        let at = take_varint(&mut rest)? as usize;
        cur.truncate(common);
        cur.extend_from_slice(tail);
        if cur.as_slice() == target {
            found = Some(at);
            break;
        }
    }
    let mut data = TABLE.get(8 + index_len + found?..)?;
    fn take<'a>(data: &mut &'a [u8], n: usize) -> Option<&'a [u8]> {
        let (head, tail) = data.split_at_checked(n)?;
        *data = tail;
        Some(head)
    }
    let mut zone = Zone::utc();
    let type_count = take(&mut data, 1)?[0];
    zone.types.reserve(usize::from(type_count));
    for _ in 0..type_count {
        let offset = i64::from(i32::from_le_bytes(take(&mut data, 4)?.try_into().ok()?));
        let dst = take(&mut data, 1)?[0] != 0;
        let length = take(&mut data, 1)?[0];
        zone.types.push(Local { offset, dst, name: String::from_utf8_lossy(take(&mut data, length.into())?).into_owned() });
    }
    let changes = take_varint(&mut data)? as usize;
    zone.changes.reserve(changes);
    let mut at = 0i64;
    for _ in 0..changes {
        let raw = take_varint(&mut data)?;
        let delta = if raw & 1 == 0 {
            ((raw >> 1) as i64) * 3600
        } else {
            let zig = raw >> 1;
            ((zig >> 1) as i64) ^ -((zig & 1) as i64)
        };
        at += delta;
        zone.changes.push((at, take(&mut data, 1)?[0].into()));
    }
    let length = take(&mut data, 1)?[0];
    zone.rule = rule(&String::from_utf8_lossy(take(&mut data, length.into())?));
    Some(zone)
}

/// The letters of a zone's name, or what stands between `<` and `>`.
fn name(text: &mut &str) -> Option<String> {
    let (name, rest) = match text.strip_prefix('<') {
        Some(quoted) => quoted.split_once('>')?,
        None => text.split_at(text.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(text.len())),
    };
    if name.len() < 3 { return None; }
    *text = rest;
    Some(name.to_string())
}

/// `[+-]hh[:mm[:ss]]` in seconds.
fn clock(text: &mut &str) -> Option<i64> {
    let sign = if let Some(rest) = text.strip_prefix('-') { *text = rest; -1 } else {
        *text = text.strip_prefix('+').unwrap_or(text);
        1
    };
    let mut seconds = number(text)? * 3600;
    for unit in [60, 1] {
        let Some(rest) = text.strip_prefix(':') else { break };
        *text = rest;
        seconds += number(text)? * unit;
    }
    Some(sign * seconds)
}

fn number(text: &mut &str) -> Option<i64> {
    let (digits, rest) = text.split_at(text.find(|c: char| !c.is_ascii_digit()).unwrap_or(text.len()));
    *text = rest;
    digits.parse::<u16>().ok().map(i64::from)
}

fn change(text: &mut &str) -> Option<Change> {
    let day = if let Some(rest) = text.strip_prefix('M') {
        *text = rest;
        let month = number(text)?;
        *text = text.strip_prefix('.')?;
        let week = number(text)?;
        *text = text.strip_prefix('.')?;
        let weekday = number(text)?;
        ((1..=12).contains(&month) && (1..=5).contains(&week) && weekday <= 6).then_some(Day::Month(month, week, weekday))?
    } else if let Some(rest) = text.strip_prefix('J') {
        *text = rest;
        Day::Julian(number(text).filter(|n| (1..=365).contains(n))?)
    } else {
        Day::Counted(number(text).filter(|n| *n <= 365)?)
    };
    let mut time = 2 * 3600;
    if let Some(rest) = text.strip_prefix('/') {
        *text = rest;
        time = clock(text)?;
    }
    Some(Change { day, time })
}

/// A POSIX rule, as far as it can be read: `std offset [dst [offset] [,start,end]]`. POSIX offsets
/// count west of UTC.
fn rule(mut text: &str) -> Option<Rule> {
    let text = &mut text;
    let standard = name(text)?;
    let offset = -clock(text).unwrap_or(0);
    let standard = Local { offset, dst: false, name: standard };
    let summer = name(text).map(|name| {
        let summer = Local { offset: clock(text).map_or(offset + 3600, |west| -west), dst: true, name };
        let mut changes = || {
            *text = text.strip_prefix(',')?;
            let start = change(text)?;
            *text = text.strip_prefix(',')?;
            Some((start, change(text)?))
        };
        // Without days it is the rule of the United States
        let (start, end) = changes().unwrap_or((Change { day: Day::Month(3, 2, 0), time: 7200 }, Change { day: Day::Month(11, 1, 0), time: 7200 }));
        (summer, start, end)
    });
    Some(Rule { standard, summer })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_table_decodes_major_zones_and_transitions() {
        let ny = Zone::named("America/New_York");
        // Winter (2024-01-15T12:00:00Z) -> EST (-5h, dst=false)
        assert_eq!(ny.at(1_705_320_000), Local { offset: -18_000, dst: false, name: "EST".into() });
        // Summer (2024-07-15T12:00:00Z) -> EDT (-4h, dst=true)
        assert_eq!(ny.at(1_721_044_800), Local { offset: -14_400, dst: true, name: "EDT".into() });
        // Far future (2090-07-15T12:00:00Z) -> POSIX rule EDT (-4h, dst=true)
        assert_eq!(ny.at(3_803_803_200), Local { offset: -14_400, dst: true, name: "EDT".into() });

        let berlin = Zone::named("Europe/Berlin");
        assert_eq!(berlin.at(1_705_320_000), Local { offset: 3_600, dst: false, name: "CET".into() });
        assert_eq!(berlin.at(1_721_044_800), Local { offset: 7_200, dst: true, name: "CEST".into() });

        // Southern hemisphere & half-hour offset & historical LMT (non-hour delta)
        let sydney = Zone::named("Australia/Sydney");
        assert_eq!(sydney.at(1_705_320_000), Local { offset: 39_600, dst: true, name: "AEDT".into() });
        assert_eq!(sydney.at(1_721_044_800), Local { offset: 36_000, dst: false, name: "AEST".into() });

        let kolkata = Zone::named("Asia/Kolkata");
        assert_eq!(kolkata.at(1_705_320_000), Local { offset: 19_800, dst: false, name: "IST".into() });

        // Early negative timestamp (before 1900)
        assert!(ny.at(-2_500_000_000).offset != 0);
        assert!(table("No/Such_Zone").is_none());
    }
}
