/* SPDX-License-Identifier: MIT */
/* POSIX TZ environment variable support: tzset(), tzname, timezone, daylight, and musl/wasi-libc's
 * __secs_to_zone / __tm_to_tzname hooks so localtime(), localtime_r(), mktime(), and strftime()
 * honor POSIX TZ strings (std offset[dst[offset][,start[/time],end[/time]]]). Defaults to UTC. */
#include <ctype.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

enum { TZ_NAME_MAX = 32, RULE_NONE = 0, RULE_J1 = 1, RULE_J0 = 2, RULE_M = 3 };

struct tz_rule {
  int kind;
  int m, w, d; /* RULE_M: month 1..12, week 1..5, wday 0..6; RULE_J0/J1: day in d */
  long secs;   /* seconds from midnight (default 7200) */
};

static char std_name[TZ_NAME_MAX] = "UTC";
static char dst_name[TZ_NAME_MAX] = "UTC";
static long std_off = 0;  /* POSIX west-positive seconds (timezone) */
static long dst_off = 0;  /* POSIX west-positive seconds (altzone) */
static int has_dst = 0;
static struct tz_rule r_start, r_end;
static char last_tz[128];
static int tz_initialized = 0;

char *tzname[2] = { std_name, dst_name };
int daylight = 0;
long timezone = 0;
/* What wasi-libc's gmtime_r and timegm take from the file this one is in place of: without it they bring
 * that file into the program too, and no name may be there twice. */
const char __utc[] = "UTC";

static int parse_name(const char **p, char out[TZ_NAME_MAX]) {
  const char *s = *p;
  size_t n = 0;
  if (*s == '<') {
    s++;
    while (*s && *s != '>') {
      if (n + 1 < TZ_NAME_MAX) out[n++] = *s;
      s++;
    }
    if (*s != '>' || n == 0) return 0;
    s++;
  } else {
    while (*s && isalpha((unsigned char)*s)) {
      if (n + 1 < TZ_NAME_MAX) out[n++] = *s;
      s++;
    }
    if (n < 3) return 0;
  }
  out[n] = '\0';
  *p = s;
  return 1;
}

static int parse_num(const char **p, int max_digits, int *out) {
  const char *s = *p;
  if (!isdigit((unsigned char)*s)) return 0;
  int v = 0, count = 0;
  while (isdigit((unsigned char)*s) && count < max_digits) {
    v = v * 10 + (*s++ - '0');
    count++;
  }
  *p = s;
  *out = v;
  return 1;
}

static int parse_offset(const char **p, long *out) {
  const char *s = *p;
  int sign = 1;
  if (*s == '+') s++;
  else if (*s == '-') { sign = -1; s++; }
  int hh = 0, mm = 0, ss = 0;
  if (!parse_num(&s, 3, &hh)) return 0;
  if (*s == ':') {
    s++;
    if (!parse_num(&s, 2, &mm)) return 0;
    if (*s == ':') {
      s++;
      if (!parse_num(&s, 2, &ss)) return 0;
    }
  }
  *p = s;
  *out = (long)sign * ((long)hh * 3600L + (long)mm * 60L + (long)ss);
  return 1;
}

static int parse_rule(const char **p, struct tz_rule *r) {
  const char *s = *p;
  memset(r, 0, sizeof *r);
  r->secs = 7200;
  if (*s == 'M' || *s == 'm') {
    s++;
    int m = 0, w = 0, d = 0;
    if (!parse_num(&s, 2, &m) || *s++ != '.') return 0;
    if (!parse_num(&s, 1, &w) || *s++ != '.') return 0;
    if (!parse_num(&s, 1, &d)) return 0;
    if (m < 1 || m > 12 || w < 1 || w > 5 || d < 0 || d > 6) return 0;
    r->kind = RULE_M;
    r->m = m;
    r->w = w;
    r->d = d;
  } else if (*s == 'J' || *s == 'j') {
    s++;
    int d = 0;
    if (!parse_num(&s, 3, &d) || d < 1 || d > 365) return 0;
    r->kind = RULE_J1;
    r->d = d;
  } else if (isdigit((unsigned char)*s)) {
    int d = 0;
    if (!parse_num(&s, 3, &d) || d < 0 || d > 365) return 0;
    r->kind = RULE_J0;
    r->d = d;
  } else {
    return 0;
  }
  if (*s == '/') {
    s++;
    long secs = 0;
    if (!parse_offset(&s, &secs)) return 0;
    r->secs = secs;
  }
  *p = s;
  return 1;
}

static void reset_utc(void) {
  strcpy(std_name, "UTC");
  strcpy(dst_name, "UTC");
  std_off = 0;
  dst_off = 0;
  has_dst = 0;
  r_start.kind = RULE_NONE;
  r_end.kind = RULE_NONE;
  tzname[0] = std_name;
  tzname[1] = dst_name;
  timezone = 0;
  daylight = 0;
}

void tzset(void) {
  const char *tz = getenv("TZ");
  tz_initialized = 1;
  if (!tz || !*tz) {
    last_tz[0] = '\0';
    reset_utc();
    return;
  }
  strncpy(last_tz, tz, sizeof last_tz - 1);
  last_tz[sizeof last_tz - 1] = '\0';

  const char *p = tz;
  if (*p == ':') p++; /* ignore leading ':' */
  char sname[TZ_NAME_MAX], dname[TZ_NAME_MAX];
  long soff = 0, doff = 0;
  if (!parse_name(&p, sname)) { reset_utc(); return; }
  if (!parse_offset(&p, &soff)) {
    /* Bare timezone name like "UTC" or "GMT" (or unknown) defaults to UTC. */
    reset_utc();
    return;
  }
  strcpy(std_name, sname);
  std_off = soff;
  has_dst = 0;
  r_start.kind = RULE_NONE;
  r_end.kind = RULE_NONE;

  if (*p && parse_name(&p, dname)) {
    strcpy(dst_name, dname);
    if (*p && *p != ',') {
      if (!parse_offset(&p, &doff)) doff = soff - 3600;
    } else {
      doff = soff - 3600;
    }
    dst_off = doff;
    has_dst = 1;
    if (*p == ',') {
      p++;
      struct tz_rule rs, re;
      if (parse_rule(&p, &rs) && *p == ',') {
        p++;
        if (parse_rule(&p, &re)) {
          r_start = rs;
          r_end = re;
        }
      }
    }
    if (r_start.kind == RULE_NONE) {
      /* Default US DST rules when DST name is specified without explicit rules. */
      r_start = (struct tz_rule){ .kind = RULE_M, .m = 3, .w = 2, .d = 0, .secs = 7200 };
      r_end   = (struct tz_rule){ .kind = RULE_M, .m = 11, .w = 1, .d = 0, .secs = 7200 };
    }
  } else {
    strcpy(dst_name, std_name);
    dst_off = std_off;
  }
  tzname[0] = std_name;
  tzname[1] = dst_name;
  timezone = std_off;
  daylight = has_dst ? 1 : 0;
}

static int is_leap(long long y) {
  return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
}

/* Days since 1970-01-01 for year-01-01. */
static long long year_to_days(long long y) {
  long long dy = y - 1970;
  /* Floor-divide leap years since 1970. */
  long long y1 = y - 1;
  long long leaps = (y1 >= 0 ? y1 / 4 : (y1 - 3) / 4)
                  - (y1 >= 0 ? y1 / 100 : (y1 - 99) / 100)
                  + (y1 >= 0 ? y1 / 400 : (y1 - 399) / 400);
  long long leaps1969 = 1969 / 4 - 1969 / 100 + 1969 / 400;
  return dy * 365 + (leaps - leaps1969);
}

/* Seconds from Jan 1 00:00:00 of `year` (in local time of the pre-transition zone) for rule `r`. */
static long long rule_to_secs(const struct tz_rule *r, long long year) {
  static const int mdays[12] = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 };
  static const int cumdays[12] = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334 };
  int leap = is_leap(year);
  long long day = 0;
  if (r->kind == RULE_J1) {
    day = r->d - 1 + (leap && r->d >= 60 ? 1 : 0);
  } else if (r->kind == RULE_J0) {
    day = r->d;
  } else if (r->kind == RULE_M) {
    int m = r->m - 1;
    long long d0 = cumdays[m] + (leap && m >= 2 ? 1 : 0);
    int len = mdays[m] + (leap && m == 1 ? 1 : 0);
    /* Day of week of Jan 1 1970 was Thursday (4). */
    long long epoch_day = year_to_days(year) + d0;
    int first_wday = (int)(((epoch_day + 4) % 7 + 7) % 7);
    int delta = (r->d - first_wday + 7) % 7;
    int dom = delta + (r->w - 1) * 7;
    if (dom >= len) dom -= 7;
    day = d0 + dom;
  }
  return day * 86400LL + r->secs;
}

static long long secs_to_year(long long t, long long *year_start_out) {
  long long days = t >= 0 ? t / 86400LL : (t - 86399LL) / 86400LL;
  long long y = 1970 + days / 365;
  while (year_to_days(y) > days) y--;
  while (year_to_days(y + 1) <= days) y++;
  if (year_start_out) *year_start_out = year_to_days(y) * 86400LL;
  return y;
}

static void ensure_tz(void) {
  if (!tz_initialized) tzset();
}

/* Overrides musl/wasi-libc's __secs_to_zone.
 * `offset` and `oppoff` are seconds EAST of UTC (tm_gmtoff = -POSIX_offset). */
void __secs_to_zone(long long t, int local, int *isdst, int *offset, long *oppoff, const char **zonename) {
  ensure_tz();
  long std_gmt = -std_off;
  long dst_gmt = -dst_off;
  if (!has_dst || r_start.kind == RULE_NONE || r_end.kind == RULE_NONE) {
    if (isdst) *isdst = 0;
    if (offset) *offset = (int)std_gmt;
    if (oppoff) *oppoff = std_gmt;
    if (zonename) *zonename = std_name;
    return;
  }
  long long ystart = 0;
  long long year = secs_to_year(local ? t : t + std_gmt, &ystart);
  /* Rule transition timestamps in UTC seconds: start is in std local time, end is in dst local time. */
  long long t_start_utc = ystart + rule_to_secs(&r_start, year) - std_gmt;
  long long t_end_utc   = ystart + rule_to_secs(&r_end, year)   - dst_gmt;
  long long t_cmp = local ? (t - std_gmt) : t;
  int in_dst;
  if (t_start_utc <= t_end_utc) {
    /* Northern hemisphere: DST between start and end. */
    in_dst = (t_cmp >= t_start_utc && t_cmp < t_end_utc);
  } else {
    /* Southern hemisphere: DST before end or at/after start. */
    in_dst = (t_cmp >= t_start_utc || t_cmp < t_end_utc);
  }
  if (local && in_dst) {
    /* Re-evaluate end boundary using dst offset for local timestamps near fall-back. */
    long long t_cmp_dst = t - dst_gmt;
    if (t_start_utc <= t_end_utc) in_dst = (t_cmp_dst >= t_start_utc && t_cmp_dst < t_end_utc);
    else in_dst = (t_cmp_dst >= t_start_utc || t_cmp_dst < t_end_utc);
  }
  if (isdst) *isdst = in_dst;
  if (offset) *offset = (int)(in_dst ? dst_gmt : std_gmt);
  if (oppoff) *oppoff = in_dst ? std_gmt : dst_gmt;
  if (zonename) *zonename = in_dst ? dst_name : std_name;
}

const char *__tm_to_tzname(const struct tm *tm) {
  ensure_tz();
  if (tm && tm->__tm_zone) return tm->__tm_zone;
  return (tm && tm->tm_isdst > 0 && has_dst) ? dst_name : std_name;
}
