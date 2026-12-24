//! The dates `date -d` and `touch -d` are given, as GNU's tools read them, and how `date +...` shows one.
use crate::text::{civil, days_of};
use crate::zone::{Local, Zone};

const DAY: i64 = 86_400;
const MONTHS: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/// The number of a name in `names`, given whole or by its first three letters.
fn named(names: &[&str], word: &str) -> Option<i64> {
    let found = names.iter().position(|name| word.eq_ignore_ascii_case(name) || word.eq_ignore_ascii_case(&name[..3]) || word == "sept" && *name == "September");
    found.map(|at| at as i64)
}

/// A span of time by its name: months, days and seconds.
fn unit(word: &str) -> Option<(i64, i64, i64)> {
    Some(match word.strip_suffix('s').unwrap_or(word) {
        "year" => (12, 0, 0),
        "month" => (1, 0, 0),
        "fortnight" => (0, 14, 0),
        "week" => (0, 7, 0),
        "day" => (0, 1, 0),
        "hour" => (0, 0, 3600),
        "minute" | "min" => (0, 0, 60),
        "second" | "sec" => (0, 0, 1),
        _ => return None,
    })
}

fn nanos(digits: &str) -> Option<u32> {
    if !digits.bytes().all(|b| b.is_ascii_digit()) { return None; }
    format!("{:0<9}", &digits[..digits.len().min(9)]).parse().ok()
}

/// `+0130`, `+01:30` or `+1`, in seconds.
fn offset(word: &str) -> Option<i64> {
    let (sign, digits) = (if word.starts_with('-') { -1 } else { 1 }, word.strip_prefix(['+', '-'])?);
    let (hours, minutes) = match digits.split_once(':') {
        Some(parts) => parts,
        None if digits.len() <= 2 => (digits, "0"),
        None => digits.split_at_checked(digits.len() - 2)?,
    };
    let (hours, minutes) = (hours.parse::<i64>().ok()?, minutes.parse::<i64>().ok()?);
    (hours <= 24 && minutes < 60).then_some(sign * (hours * 3600 + minutes * 60))
}

#[derive(Default)]
struct Reader {
    date: Option<(i64, i64, i64)>,
    time: Option<(i64, u32)>,
    offset: Option<i64>,
    /// Months, days and seconds on or back.
    on: [i64; 3],
    /// The last of those, which `ago` turns round.
    last: [i64; 3],
    weekday: Option<(i64, i64)>,
}

impl Reader {
    fn span(&mut self, count: i64, (months, days, seconds): (i64, i64, i64)) {
        self.last = [count * months, count * days, count * seconds];
        for (sum, n) in self.on.iter_mut().zip(self.last) { *sum += n; }
    }

    fn set_date(&mut self, year: i64, month: i64, day: i64) -> Option<()> {
        let next = if month == 12 { days_of(year + 1, 1, 1) } else { days_of(year, month.clamp(1, 12) + 1, 1) };
        if self.date.is_some() || !(1..=12).contains(&month) || day < 1 || day > next - days_of(year, month, 1) { return None; }
        self.date = Some((year, month, day));
        Some(())
    }

    /// `12:30[:15[.5]]`, with `am`, `pm`, `Z` or `+0100` after it.
    fn set_time(&mut self, word: &str) -> Option<()> {
        let end = word.find(|c: char| !c.is_ascii_digit() && !":.".contains(c)).unwrap_or(word.len());
        let (clock, rest) = word.split_at(end);
        let (clock, part) = clock.split_once('.').unwrap_or((clock, "0"));
        let parts: Vec<i64> = clock.split(':').map(|n| n.parse().ok().filter(|_| n.len() <= 2)).collect::<Option<_>>()?;
        let (mut hour, minute, second) = match parts[..] {
            [hour] if matches!(rest, "am" | "pm") => (hour, 0, 0),
            [hour, minute] => (hour, minute, 0),
            [hour, minute, second] => (hour, minute, second),
            _ => return None,
        };
        match rest {
            "am" | "pm" => {
                if !(1..=12).contains(&hour) { return None; }
                hour = hour % 12 + if rest == "pm" { 12 } else { 0 };
            }
            "" => {}
            "z" | "utc" | "gmt" => self.offset = Some(0),
            _ => self.offset = Some(offset(rest)?),
        }
        if self.time.is_some() || hour > 24 || minute > 59 || second > 60 { return None; }
        self.time = Some((hour * 3600 + minute * 60 + second, nanos(part)?));
        Some(())
    }
}

/// The second and the nanoseconds in it that `text` means at `now` on the clocks of `zone`: a date,
/// a time, `@seconds`, `tomorrow`, `next monday`, `2 weeks ago`, `+3 days`, and those together.
pub fn moment(text: &str, now: (i64, u32), zone: &Zone) -> Option<(i64, u32)> {
    let text = text.to_ascii_lowercase().replace(", ", " ");
    let mut words: Vec<String> = text.split_whitespace().map(|word| word.trim_end_matches([',', '.']).to_string()).collect();
    words.reverse();
    let mut read = Reader::default();
    let mut after_time = false;
    while let Some(word) = words.pop() {
        let was_time = std::mem::take(&mut after_time);
        let digits = word.bytes().skip(usize::from(word.starts_with(['+', '-']))).take_while(u8::is_ascii_digit).count();
        let signed = word.starts_with(['+', '-']);
        let whole = digits > 0 && digits + usize::from(signed) == word.len();
        if let Some(at) = word.strip_prefix('@') {
            let (seconds, part) = at.split_once('.').unwrap_or((at, "0"));
            let seconds: i64 = seconds.parse().ok()?;
            let (year, month, day) = civil(seconds.div_euclid(DAY));
            read.set_date(year, month, day)?;
            (read.time, read.offset) = (Some((seconds.rem_euclid(DAY), nanos(part)?)), Some(0));
        } else if matches!(word.as_str(), "+" | "-") {
            let next = words.pop()?;
            if !next.starts_with(|c: char| c.is_ascii_digit()) { return None; }
            words.push(word + &next);
        } else if signed && was_time && read.offset.is_none() {
            // Right after a time it is a zone, also in `12:00 +2 days`
            read.offset = Some(offset(&word)?);
        } else if whole {
            let next = words.last().cloned().unwrap_or_default();
            if let Some(span) = unit(&next) {
                words.pop();
                read.span(word.parse().ok()?, span);
            } else if signed {
                return None;
            } else if let Some(month) = named(&MONTHS, &next) {
                // `1 jan [2020]`
                words.pop();
                let year = year_after(&mut words).unwrap_or_else(|| civil((now.0 + zone.at(now.0).offset).div_euclid(DAY)).0);
                read.set_date(year, month + 1, word.parse().ok()?)?;
            } else if matches!(next.as_str(), "am" | "pm") {
                words.pop();
                read.set_time(&format!("{word}{next}"))?;
            } else if digits == 8 {
                let n: i64 = word.parse().ok()?;
                read.set_date(n / 10_000, n / 100 % 100, n % 100)?;
            } else {
                return None;
            }
        } else if digits > 0 && unit(&word[digits + usize::from(signed)..]).is_some() {
            let (count, name) = word.split_at(digits + usize::from(signed));
            read.span(count.parse().ok()?, unit(name)?);
        } else if digits > 0 && !signed && word[digits..].starts_with('-') {
            // `2024-02-28[t12:30]`, `28-feb-2024`
            let (date, time) = word.split_once('t').filter(|(date, _)| date.ends_with(|c: char| c.is_ascii_digit())).unwrap_or((&word, ""));
            let parts: Vec<&str> = date.splitn(3, '-').collect();
            let [first, middle, last] = parts[..] else { return None };
            match named(&MONTHS, middle) {
                Some(month) => read.set_date(last.parse().ok()?, month + 1, first.parse().ok()?)?,
                None => read.set_date(first.parse().ok()?, middle.parse().ok()?, last.parse().ok()?)?,
            }
            if !time.is_empty() {
                read.set_time(time)?;
                after_time = true;
            }
        } else if digits > 0 && !signed && word[digits..].starts_with('/') {
            let parts: Vec<i64> = word.split('/').map(|n| n.parse().ok()).collect::<Option<_>>()?;
            match parts[..] {
                [year, month, day] if digits == 4 => read.set_date(year, month, day)?,
                [month, day, year] => read.set_date(if year < 69 { year + 2000 } else if year < 100 { year + 1900 } else { year }, month, day)?,
                [month, day] => read.set_date(civil((now.0 + zone.at(now.0).offset).div_euclid(DAY)).0, month, day)?,
                _ => return None,
            }
        } else if digits > 0 && !signed {
            let mut time = word;
            if words.last().is_some_and(|next| matches!(next.as_str(), "am" | "pm")) { time += &words.pop()?; }
            read.set_time(&time)?;
            after_time = true;
        } else if let Some(month) = named(&MONTHS, &word) {
            // `jan 1 [2020]`
            let day = words.pop()?.parse().ok()?;
            // `jan 1 12:30:00 2020`, as `date` itself prints it
            if words.last().is_some_and(|next| next.contains(':')) {
                let time = words.pop()?;
                read.set_time(&time)?;
                if words.last().is_some_and(|next| matches!(next.as_str(), "utc" | "gmt" | "z")) {
                    words.pop();
                    read.offset = Some(0);
                }
            }
            let year = year_after(&mut words).unwrap_or_else(|| civil((now.0 + zone.at(now.0).offset).div_euclid(DAY)).0);
            read.set_date(year, month + 1, day)?;
        } else if let Some(day) = named(&DAYS, &word) {
            read.weekday = Some((0, day));
        } else if let Some(span) = unit(&word) {
            read.span(1, span);
        } else {
            match word.as_str() {
                "now" | "today" => {}
                "yesterday" => read.span(-1, (0, 1, 0)),
                "tomorrow" => read.span(1, (0, 1, 0)),
                "noon" => read.set_time("12:00")?,
                "midnight" => read.set_time("00:00")?,
                "utc" | "gmt" | "z" => read.offset = Some(0),
                "ago" => {
                    let last = read.last;
                    for (sum, n) in read.on.iter_mut().zip(last) { *sum -= 2 * n; }
                }
                "next" | "last" | "this" => {
                    let count = match word.as_str() { "next" => 1, "last" => -1, _ => 0 };
                    let next = words.pop()?;
                    match (unit(&next), named(&DAYS, &next)) {
                        (Some(span), _) => read.span(count, span),
                        (_, Some(day)) => read.weekday = Some((count, day)),
                        _ => return None,
                    }
                }
                _ => return None,
            }
        }
    }
    let local = now.0 + read.offset.unwrap_or_else(|| zone.at(now.0).offset);
    let relative = read.on != [0; 3] || !text.trim().is_empty() && read.date.is_none() && read.weekday.is_none();
    let (second, part) = match read.time {
        Some(time) => time,
        None if relative && read.date.is_none() && read.weekday.is_none() => (local.rem_euclid(DAY), now.1),
        None => (0, 0),
    };
    let (year, month, day) = read.date.unwrap_or_else(|| civil(local.div_euclid(DAY)));
    let months = year * 12 + month - 1 + read.on[0];
    let mut days = days_of(months.div_euclid(12), months.rem_euclid(12) + 1, 1) + day - 1 + read.on[1];
    if let Some((count, wanted)) = read.weekday.filter(|_| read.date.is_none()) {
        let today = (days + 4).rem_euclid(7);
        days += (wanted - today).rem_euclid(7) + 7 * (count - i64::from(count > 0 && today != wanted));
    }
    let clock = days * DAY + second;
    let at = match read.offset {
        Some(east) => clock - east,
        None => zone.moment(clock)?,
    };
    Some((at + read.on[2], part))
}

fn year_after(words: &mut Vec<String>) -> Option<i64> {
    let year = words.last().filter(|word| word.len() == 4)?.parse().ok()?;
    words.pop();
    Some(year)
}

/// `at` (seconds since 1970) as `zone`'s clocks show it.
pub fn shown(format: &str, at: i64, nanos: u32, zone: &Zone) -> String {
    let Local { offset, name: zone_name, .. } = zone.at(at);
    let local = at + offset;
    let (days, second) = (local.div_euclid(DAY), local.rem_euclid(DAY));
    let (year, month, day) = civil(days);
    let (hour, minute, second) = (second / 3600, second / 60 % 60, second % 60);
    let weekday = (days + 4).rem_euclid(7);
    let since_monday = (weekday + 6) % 7;
    let half = if hour % 12 == 0 { 12 } else { hour % 12 };
    let of_year = days - days_of(year, 1, 1);
    // The year a week belongs to has its Thursday
    let thursday = days - since_monday + 3;
    let week_year = civil(thursday).0;
    let (month_name, day_name) = (MONTHS[month as usize - 1], DAYS[weekday as usize]);
    let again = |format: &str| shown(format, at, nanos, zone);
    let mut out = String::new();
    let mut rest = format;
    while let Some(found) = rest.find('%') {
        out.push_str(&rest[..found]);
        let spec = &rest[found..];
        let flags = spec[1..].bytes().take_while(|b| b"-_0^#".contains(b)).count();
        let (flags, after) = spec[1..].split_at(flags);
        let digits = after.bytes().take_while(u8::is_ascii_digit).count();
        let (width, after) = after.split_at(digits);
        let width: Option<usize> = width.parse::<usize>().ok().map(|n| n.min(1024));
        let after = after.strip_prefix(['E', 'O']).filter(|after| !after.is_empty()).unwrap_or(after);
        let colons = after.bytes().take_while(|b| *b == b':').count();
        let after = &after[colons..];
        let Some(kind) = after.chars().next() else {
            out.push_str(spec);
            return out;
        };
        rest = &after[kind.len_utf8()..];
        let number = |n: i64, usual: usize, fill: char| {
            let fill = if flags.contains('_') { ' ' } else if flags.contains('0') { '0' } else { fill };
            let width = if flags.contains('-') { 0 } else { width.unwrap_or(usual) };
            let (sign, n) = (if n < 0 { "-" } else { "" }, n.unsigned_abs());
            if fill == '0' { format!("{sign}{n:0>width$}") } else { format!("{:>width$}", format!("{sign}{n}")) }
        };
        let east = format!("{}{:02}", if offset < 0 { '-' } else { '+' }, offset.abs() / 3600);
        let mut text = match kind {
            'Y' => number(year, 0, '0'),
            'C' => number(year.div_euclid(100), 2, '0'),
            'y' => number(year.rem_euclid(100), 2, '0'),
            'G' => number(week_year, 0, '0'),
            'g' => number(week_year.rem_euclid(100), 2, '0'),
            'V' => number((thursday - days_of(week_year, 1, 1)) / 7 + 1, 2, '0'),
            'U' => number((of_year + 7 - weekday) / 7, 2, '0'),
            'W' => number((of_year + 7 - since_monday) / 7, 2, '0'),
            'q' => number((month + 2) / 3, 1, '0'),
            'm' => number(month, 2, '0'),
            'd' => number(day, 2, '0'),
            'e' => number(day, 2, ' '),
            'H' => number(hour, 2, '0'),
            'k' => number(hour, 2, ' '),
            'I' => number(half, 2, '0'),
            'l' => number(half, 2, ' '),
            'M' => number(minute, 2, '0'),
            'S' => number(second, 2, '0'),
            'j' => number(of_year + 1, 3, '0'),
            's' => number(at, 0, '0'),
            'u' => number(if weekday == 0 { 7 } else { weekday }, 1, '0'),
            'w' => number(weekday, 1, '0'),
            // `%3N`: so many digits
            'N' => format!("{nanos:09}")[..width.filter(|n| *n > 0).unwrap_or(9).min(9)].to_string(),
            'F' => again("%Y-%m-%d"),
            'T' | 'X' => again("%H:%M:%S"),
            'R' => again("%H:%M"),
            'r' => again("%I:%M:%S %p"),
            'D' | 'x' => again("%m/%d/%y"),
            'c' => again("%a %b %e %H:%M:%S %Y"),
            'a' => day_name[..3].into(),
            'A' => day_name.into(),
            'b' | 'h' => month_name[..3].into(),
            'B' => month_name.into(),
            'p' => if (hour < 12) != flags.contains('#') { "AM" } else { "PM" }.into(),
            'P' => if hour < 12 { "am" } else { "pm" }.into(),
            'Z' => zone_name.clone(),
            'z' => match colons {
                0 => format!("{east}{:02}", offset.abs() / 60 % 60),
                1 => format!("{east}:{:02}", offset.abs() / 60 % 60),
                _ => format!("{east}:{:02}:{:02}", offset.abs() / 60 % 60, offset.abs() % 60),
            },
            'n' => "\n".into(),
            't' => "\t".into(),
            '%' => "%".into(),
            _ => spec[..spec.len() - rest.len()].into(),
        };
        if flags.contains('^') || flags.contains('#') && kind != 'p' { text = text.to_uppercase(); }
        if flags.contains('#') && kind == 'p' { text = if hour < 12 { "am" } else { "pm" }.into(); }
        out.push_str(&text);
    }
    out + rest
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As `date -u -d` answers at 2024-02-28 10:20:30 UTC, a Wednesday.
    #[test]
    fn dates_are_read_as_gnu_date_reads_them() {
        let zone = Zone::utc();
        for (text, expected) in [
            ("2024-02-28 +2 days", "2024-03-01 00:00:00"), ("1 Jan 2020 1 month ago", "2019-12-01 00:00:00"), ("now", "2024-02-28 10:20:30"),
            ("yesterday", "2024-02-27 10:20:30"), ("tomorrow 12:00", "2024-02-29 12:00:00"), ("next month", "2024-03-28 10:20:30"),
            ("2 weeks ago", "2024-02-14 10:20:30"), ("3 days ago 5pm", "2024-02-25 17:00:00"), ("monday", "2024-03-04 00:00:00"),
            ("wednesday", "2024-02-28 00:00:00"), ("next wednesday", "2024-03-06 00:00:00"), ("next friday", "2024-03-01 00:00:00"),
            ("last monday", "2024-02-26 00:00:00"), ("Thu, 01 Jan 1970 00:00:10 +0100", "1969-12-31 23:00:10"), ("Jan 5, 2021 1:02 pm", "2021-01-05 13:02:00"),
            ("Wed Feb 28 10:20:30 UTC 2024", "2024-02-28 10:20:30"), ("20200102", "2020-01-02 00:00:00"), ("12/25/2023 23:59", "2023-12-25 23:59:00"),
            ("@86400", "1970-01-02 00:00:00"), ("@0 +1 day", "1970-01-02 00:00:00"), ("2020-01-31 +1 month", "2020-03-02 00:00:00"),
            ("2024-01-01T12:30:00+02:00", "2024-01-01 10:30:00"), ("2024-01-01 12:00 +2 days", "2024-01-02 10:00:00"), ("-90 minutes", "2024-02-28 08:50:30"),
            ("28-Feb-2024", "2024-02-28 00:00:00"), ("1hour", "2024-02-28 11:20:30"), ("", "2024-02-28 00:00:00"), ("12am", "2024-02-28 00:00:00"),
        ] {
            let found = moment(text, (1_709_115_630, 0), &zone).map(|(at, nanos)| shown("%F %T", at, nanos, &zone));
            assert_eq!(found.as_deref(), Some(expected), "{text}");
        }
        for text in ["nonsense", "2024-02-30", "13:61", "5", "12:00 13:00", "next", "2024-13-01"] { assert_eq!(moment(text, (0, 0), &zone), None, "{text}"); }
    }
}
