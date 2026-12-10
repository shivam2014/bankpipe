// One home for calendar dates. Every parser, store and table that reads a day
// or asks for today imports from here, so the same printed date cannot be read
// two ways and "today" cannot depend on UTC.
//
// Days are ISO "YYYY-MM-DD" strings. A year outside 1900..2100 is refused: a
// spreadsheet cell can carry a serial or a typo, and a date we would not store
// is better left unread.

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MIN_YEAR = 1900;
const MAX_YEAR = 2100;

/** The month number 1-12, or 0 when the word is not a month. */
function monthNumber(word) {
  return MONTHS[String(word ?? "").slice(0, 3).toLowerCase()] || 0;
}

/** The short English month name for a 1-12 month number, or "". */
function monthShort(month) {
  return MONTH_NAMES[Number(month) - 1] || "";
}

/**
 * A two-digit year grown by the shared pivot. 00-79 are 2000-2079 and
 * 80-99 are 1980-1999, so a 2055 maturity and an older 1985 purchase both
 * read correctly. A past context passes a smaller pivot, so a year that would
 * land after the current year is read in the previous century. A four-digit
 * year is kept as printed; anything else is NaN.
 */
export function growYear(raw, pivot = 79) {
  const text = String(raw ?? "").trim();
  if (text.length === 3) return NaN;
  if (text.length === 4) return Number(text);
  if (text.length !== 2) return NaN;
  const year = Number(text);
  if (!Number.isInteger(year)) return NaN;
  return year <= pivot ? 2000 + year : 1900 + year;
}

/** A real calendar day as ISO, or "" when the parts are not one. */
export function isoFromParts(year, month, day, pivot = 79) {
  const y = growYear(year, pivot);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || y < MIN_YEAR || y > MAX_YEAR) return "";
  if (!Number.isInteger(m) || m < 1 || m > 12) return "";
  if (!Number.isInteger(d) || d < 1 || d > 31) return "";
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1
    || date.getUTCDate() !== d) return "";
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * The stored day of a date-shaped value. A Date keeps its UTC day, which is the
 * day a spreadsheet serial describes; a string keeps its first ten characters.
 * This is the one place the stored shape is sliced.
 */
export function isoDay(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  }
  return String(value ?? "").slice(0, 10);
}

/** The parts of a stored ISO day, or null. A timestamp keeps its day. */
function dayParts(value) {
  const m = isoDay(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
}

/** The UTC epoch of a stored ISO day, or null. */
export function dayValue(value) {
  const parts = dayParts(value);
  return parts ? Date.UTC(parts.year, parts.month - 1, parts.day) : null;
}

/** A stored day as "3 Dec 2026", or "" when it is not one. */
export function dayLabel(value, padDay = false) {
  const parts = dayParts(value);
  if (!parts) return "";
  const day = padDay ? String(parts.day).padStart(2, "0") : String(parts.day);
  return `${day} ${monthShort(parts.month)} ${parts.year}`;
}

/**
 * The local calendar day of an instant. A device set to India at 05:00 sees the
 * new Indian day; a device abroad sees its own calendar day. Maturity and
 * "matured" are calendar-date comparisons, so the day the person's clock shows
 * is the one the app compares against. A string that already names a day is
 * passed through unchanged.
 */
export function todayIso(now = new Date()) {
  if (typeof now === "string" && /^\d{4}-\d{2}-\d{2}$/.test(now.trim())) {
    return now.trim();
  }
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`
    + `-${String(date.getDate()).padStart(2, "0")}`;
}

const failed = () => ({ iso: "", ambiguous: false, order: "" });

/**
 * One date cell, with the reading it took. `pivot` is the last two-digit year
 * read as 20xx; a past context passes a smaller pivot.
 * @returns {{iso: string, ambiguous: boolean, order: "iso"|"day-first"|"month-first"|"named"|"serial"|""}}
 */
export function parseDateDetail(value, { pivot = 79 } = {}) {
  if (value instanceof Date) {
    const iso = isoDay(value);
    return iso ? { iso, ambiguous: false, order: "iso" } : failed();
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return failed();
    // Excel stores dates as days since 1899-12-30. A bare five-digit number in
    // a date column is almost always a serial, not a year or an amount.
    if (value >= 20000 && value <= 60000) {
      const date = new Date(Date.UTC(1899, 11, 30) + value * 86400000);
      return { iso: isoDay(date), ambiguous: false, order: "serial" };
    }
    return failed();
  }
  let s = String(value ?? "").replace(/\uFEFF/g, "").replace(/\s+/g, " ").trim();
  if (!s) return failed();
  const excel = s.match(/^="?([\s\S]*?)"?$/);
  if (excel && s.startsWith("=\"")) s = excel[1].trim();
  s = s.replace(/^"(.*)"$/s, "$1").trim();
  s = s.replace(/[.,;:]+$/, "").trim().replace(/[\[\]]/g, "").trim()
    .replace(/^[.\s]+/, "").replace(/\.\./g, ".");
  const tail = s.match(/^(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4})-\d+$/);
  if (tail) s = tail[1];

  // A four-digit year cannot be a day, so ISO is read before anything else.
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s][\s\S]*)?$/);
  if (m) {
    const iso = isoFromParts(m[1], m[2], m[3], pivot);
    return iso ? { iso, ambiguous: false, order: "iso" } : failed();
  }
  // 20240401, or the Indian 01042024 form.
  if (/^\d{8}$/.test(s)) {
    const iso = isoFromParts(s.slice(0, 4), s.slice(4, 6), s.slice(6, 8), pivot);
    if (iso) return { iso, ambiguous: false, order: "iso" };
    const indian = isoFromParts(s.slice(4, 8), s.slice(2, 4), s.slice(0, 2), pivot);
    if (indian) return { iso: indian, ambiguous: false, order: "day-first" };
  }
  if (/^\d{5}$/.test(s)) {
    const n = Number(s);
    if (n >= 20000 && n <= 60000) {
      const date = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
      return { iso: isoDay(date), ambiguous: false, order: "serial" };
    }
  }
  if ((m = s.match(/^([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{2,4})$/))) {
    const month = monthNumber(m[1]);
    const iso = month ? isoFromParts(m[3], month, m[2], pivot) : "";
    if (iso) return { iso, ambiguous: false, order: "named" };
    return failed();
  }
  if ((m = s.match(/^(\d{1,2})[\s\-/]([A-Za-z]{3,})[\s\-/](\d{2,4})$/))) {
    const month = monthNumber(m[2]);
    const iso = month ? isoFromParts(m[3], month, m[1], pivot) : "";
    if (iso) return { iso, ambiguous: false, order: "named" };
    return failed();
  }
  if ((m = s.match(/^(\d{1,2})[\/.\-,](\d{1,2})[\/.\-,](\d{2,4})$/))) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12 && b > 12) return failed();
    // A part above 12 settles the order. When both fit a month, the Indian
    // day-first reading wins and the result says it was ambiguous.
    const dayFirst = a > 12 || b <= 12;
    const iso = dayFirst ? isoFromParts(m[3], b, a, pivot) : isoFromParts(m[3], a, b, pivot);
    if (!iso) return failed();
    const ambiguous = a <= 12 && b <= 12 && a !== b;
    return { iso, ambiguous, order: dayFirst ? "day-first" : "month-first" };
  }
  if ((m = s.match(/^(\d{1,2})[\/.\-](\d{4})$/))) {
    const month = Number(m[1]);
    const iso = month >= 1 && month <= 12 ? isoFromParts(m[2], month, 1, pivot) : "";
    return iso ? { iso, ambiguous: false, order: "named" } : failed();
  }
  return failed();
}

/** The stored form of one date cell, or "" when it cannot be read. */
export function parseDate(value, options = {}) {
  return parseDateDetail(value, options).iso;
}

/**
 * A transaction or purchase cannot be in the future. A two-digit year is read
 * with a pivot at the current year, so a year that would land ahead of this
 * year is read in the previous century: in 2026, 75 is 1975. A four-digit year
 * and every term or maturity date keep the neutral pivot.
 */
export function parsePastDate(value, today = todayIso()) {
  return parseDate(value, { pivot: pastPivot(today) });
}

/** The last two-digit year that is not after `today`'s year. */
export function pastPivot(today = todayIso()) {
  const year = dayParts(today)?.year;
  return year ? year % 100 : 79;
}

/** The detail form of parsePastDate, for a table cell that knows its role. */
export function parsePastDateDetail(value, today = todayIso()) {
  return parseDateDetail(value, { pivot: pastPivot(today) });
}

/** The prose form of parsePastDate, for a purchase written in a register row. */
export function parsePastDateInText(value, today = todayIso()) {
  return parseDateInText(value, { pivot: pastPivot(today) });
}

// Register rows put the date in prose: "Issue 22/11/2025", "Maturity:
// 27/11/2026", "Policy upto July 2042". Take the first complete date in the
// text and ignore anything that fails the sanity check.
export function parseDateInText(value, { pivot = 79 } = {}) {
  const s = String(value ?? "");
  if (!s.trim()) return "";
  let m = s.match(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/);
  if (m) { const d = isoFromParts(m[1], m[2], m[3], pivot); if (d) return d; }
  m = s.match(/(?<!\d)(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})(?!\d)/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const d = a <= 12 && b > 12 ? isoFromParts(m[3], m[1], m[2], pivot)
      : isoFromParts(m[3], m[2], m[1], pivot);
    if (d) return d;
  }
  m = s.match(/(?<!\d)(\d{1,2})[\s\-/]+([A-Za-z]{3,})[\s\-/]+(\d{2,4})(?!\d)/);
  if (m) {
    const mo = monthNumber(m[2]);
    if (mo) { const d = isoFromParts(m[3], mo, m[1], pivot); if (d) return d; }
  }
  m = s.match(/(?<![A-Za-z])([A-Za-z]{3,})\s+(\d{1,2}),?\s+(\d{2,4})(?!\d)/);
  if (m) {
    const mo = monthNumber(m[1]);
    if (mo) { const d = isoFromParts(m[3], mo, m[2], pivot); if (d) return d; }
  }
  m = s.match(/(?<![A-Za-z])([A-Za-z]{3,})\s+(\d{4})(?!\d)/);
  if (m) {
    const mo = monthNumber(m[1]);
    if (mo) return isoFromParts(m[2], mo, 1, pivot);
  }
  return "";
}
