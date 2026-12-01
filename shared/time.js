/* Schedule Send – time helpers shared by the popup and the background script.
 *
 * Change these to tune the defaults:
 *   DEFAULT_HOUR       – the "around 10 am" hour used by Today / Tomorrow / Pick date.
 *   WINDOW_MINUTES     – how wide the random window is (10:00–10:30 → 30).
 *   LATER_TODAY_HOURS  – if today's window has passed, send this many hours
 *                        after the start of the current hour (14:47 → 16:00–16:30).
 */
"use strict";

var ScheduleTime = (() => {
  const DEFAULT_HOUR = 10;
  const WINDOW_MINUTES = 30;
  const LATER_TODAY_HOURS = 2;
  // Never schedule something less than this far in the future.
  const MIN_LEAD_MS = 2 * 60 * 1000;

  const MINUTE = 60 * 1000;

  function atTime(base, hours, minutes = 0) {
    const d = new Date(base);
    d.setHours(hours, minutes, 0, 0);
    return d;
  }

  function addDays(base, days) {
    const d = new Date(base);
    d.setDate(d.getDate() + days);
    return d;
  }

  /** Random moment in [start, start + windowMinutes). */
  function randomIn(start, windowMinutes = WINDOW_MINUTES, random = Math.random) {
    return new Date(start.getTime() + Math.floor(random() * windowMinutes * MINUTE));
  }

  /**
   * The window "Today" picks from: 10:00–10:30 (or what's left of it), or, once
   * that has passed, (current hour + 2):00–:30. `later` tells which one.
   */
  function todayWindow(now = new Date()) {
    const windowStart = atTime(now, DEFAULT_HOUR);
    const windowEnd = new Date(windowStart.getTime() + WINDOW_MINUTES * MINUTE);
    const earliest = new Date(Math.max(windowStart.getTime(), now.getTime() + MIN_LEAD_MS));
    if (earliest < windowEnd) {
      return { start: earliest, end: windowEnd, later: false, trimmed: earliest > windowStart };
    }
    const laterStart = atTime(now, now.getHours() + LATER_TODAY_HOURS);
    return { start: laterStart, end: new Date(laterStart.getTime() + WINDOW_MINUTES * MINUTE), later: true, trimmed: false };
  }

  /** The window "Tomorrow" picks from: 10:00–10:30 tomorrow. */
  function tomorrowWindow(now = new Date()) {
    const start = atTime(addDays(now, 1), DEFAULT_HOUR);
    return { start, end: new Date(start.getTime() + WINDOW_MINUTES * MINUTE) };
  }

  /** "Today": a random time in todayWindow(). */
  function today(now = new Date(), random = Math.random) {
    const w = todayWindow(now);
    return randomIn(w.start, (w.end - w.start) / MINUTE, random);
  }

  /** "Tomorrow": a random time between 10:00 and 10:30 tomorrow. */
  function tomorrow(now = new Date(), random = Math.random) {
    const w = tomorrowWindow(now);
    return randomIn(w.start, WINDOW_MINUTES, random);
  }

  /**
   * "Pick date": the chosen date + time, optionally plus a random 0–30 min.
   * dateStr is "YYYY-MM-DD", timeStr is "HH:MM" (local time).
   */
  function picked(dateStr, timeStr, randomize, random = Math.random, now = new Date()) {
    const [y, m, d] = String(dateStr).split("-").map(Number);
    const [hh, mm] = String(timeStr).split(":").map(Number);
    if (![y, m, d, hh, mm].every(Number.isFinite)) {
      return null;
    }
    const start = new Date(y, m - 1, d, hh, mm, 0, 0);
    if (!randomize) {
      return start;
    }
    // If part of the window has already passed, pick from what's left of it.
    const end = start.getTime() + WINDOW_MINUTES * MINUTE;
    const earliest = Math.max(start.getTime(), now.getTime() + MIN_LEAD_MS);
    if (earliest >= end) {
      return start; // Entirely in the past; the caller reports it.
    }
    return randomIn(new Date(earliest), (end - earliest) / MINUTE, random);
  }

  function isFarEnoughAhead(date, now = new Date()) {
    return date.getTime() - now.getTime() >= MIN_LEAD_MS / 2;
  }

  /** "YYYY-MM-DD" for a local date (for <input type="date">). */
  function toDateInput(date) {
    const pad = n => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function sameDay(a, b) {
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  }

  // Time formats: "24h" (14:30) or "12h" (2:30 PM). Until you choose, it
  // follows Thunderbird's language.
  const TIME_FORMATS = ["24h", "12h"];

  function defaultTimeFormat() {
    try {
      return new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hour12 ? "12h" : "24h";
    } catch (e) {
      return "24h";
    }
  }

  let timeFormat = defaultTimeFormat();

  function setTimeFormat(id) {
    timeFormat = TIME_FORMATS.includes(id) ? id : defaultTimeFormat();
  }

  function getTimeFormat() {
    return timeFormat;
  }

  function formatTime(date, format = timeFormat) {
    if (format === "24h") {
      return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
    }
    return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  }

  /** "10:00 AM" / "10:00" for an hour + minute, in the user's locale. */
  function formatHM(hour, minute) {
    return formatTime(new Date(2000, 0, 1, hour, minute));
  }

  /** "HH:MM" (24 h) for an hour + minute. */
  function toTimeValue(hour, minute) {
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  // Date formats you can choose in the popup ("Date format" button).
  const DATE_FORMATS = ["d-mon", "mon-d", "dd.mm.yyyy", "dd/mm/yyyy", "mm/dd/yyyy", "yyyy-mm-dd"];

  /** Until you choose one: "Fri, Nov 20" for US-style languages, else "Fri 20 Nov". */
  function defaultDateFormat() {
    try {
      const parts = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).formatToParts(new Date(2026, 10, 20));
      return parts.findIndex(p => p.type === "month") < parts.findIndex(p => p.type === "day") ? "mon-d" : "d-mon";
    } catch (e) {
      return "d-mon";
    }
  }

  let dateFormat = defaultDateFormat();

  function setDateFormat(id) {
    dateFormat = DATE_FORMATS.includes(id) ? id : defaultDateFormat();
  }

  function getDateFormat() {
    return dateFormat;
  }

  /** A day in the chosen format: "Thu 19 Nov", "Thu, Nov 19", "Thu 19.11.2026", … */
  function formatDayDate(date, now = new Date(), format = dateFormat) {
    const weekday = date.toLocaleDateString(undefined, { weekday: "short" });
    const month = date.toLocaleDateString(undefined, { month: "short" });
    const pad = n => String(n).padStart(2, "0");
    const [d, m, y] = [date.getDate(), date.getMonth() + 1, date.getFullYear()];
    const otherYear = y !== now.getFullYear();
    switch (format) {
      case "d-mon":
        return `${weekday} ${d} ${month}${otherYear ? ` ${y}` : ""}`;
      case "mon-d":
        return `${weekday}, ${month} ${d}${otherYear ? `, ${y}` : ""}`;
      case "dd.mm.yyyy":
        return `${weekday} ${pad(d)}.${pad(m)}.${y}`;
      case "dd/mm/yyyy":
        return `${weekday} ${pad(d)}/${pad(m)}/${y}`;
      case "mm/dd/yyyy":
        return `${weekday} ${pad(m)}/${pad(d)}/${y}`;
      case "yyyy-mm-dd":
        return `${weekday} ${y}-${pad(m)}-${pad(d)}`;
      default:
        return date.toLocaleDateString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          ...(otherYear ? { year: "numeric" } : {}),
        });
    }
  }

  /**
   * Parse a typed time: "14:30", "14.30", "1430", "930", "9", "2pm",
   * "2:30 pm", "12am". Returns { hour, minute } or null.
   */
  function parseTime(input) {
    const s = String(input ?? "")
      .replace(/[  ]/g, " ")
      .trim()
      .toLowerCase();
    const match = s.match(/^(\d{1,2})(?:[:.h]?(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?|a|p)?$/);
    if (!match) {
      return null;
    }
    let hour = Number(match[1]);
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    if (minute > 59) {
      return null;
    }
    if (match[3]) {
      if (hour < 1 || hour > 12) {
        return null;
      }
      hour = (hour % 12) + (match[3][0] === "p" ? 12 : 0);
    } else if (hour > 23) {
      return null;
    }
    return { hour, minute };
  }

  /** First day of the week for the user's locale: 0 = Sunday … 6 = Saturday. */
  function firstDayOfWeek(locale = undefined) {
    try {
      const loc = new Intl.Locale(locale ?? Intl.DateTimeFormat().resolvedOptions().locale);
      const info = typeof loc.getWeekInfo === "function" ? loc.getWeekInfo() : loc.weekInfo;
      if (info?.firstDay) {
        return info.firstDay % 7;
      }
      const sundayRegions = ["US", "CA", "MX", "BR", "JP", "IL", "PH", "KR", "TW", "HK", "IN", "ZA", "AU"];
      return sundayRegions.includes(loc.maximize().region) ? 0 : 1;
    } catch (e) {
      return 1;
    }
  }

  /** "10:14 AM", "Tomorrow 10:22 AM", "Mon 24 Nov, 10:05 AM" (date in the chosen format) */
  function formatWhen(date, now = new Date()) {
    if (sameDay(date, now)) {
      return formatTime(date);
    }
    if (sameDay(date, addDays(now, 1))) {
      return `Tomorrow ${formatTime(date)}`;
    }
    return `${formatDayDate(date, now)}, ${formatTime(date)}`;
  }

  /** An email Date header value: "Fri, 20 Nov 2026 10:17:42 +0100", in this computer's time zone. */
  function mailDate(ms) {
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, "0");
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const offset = -d.getTimezoneOffset();
    const zone = `${offset >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(offset) / 60))}${pad(Math.abs(offset) % 60)}`;
    return `${days[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} ${zone}`;
  }

  return {
    DEFAULT_HOUR,
    WINDOW_MINUTES,
    LATER_TODAY_HOURS,
    DATE_FORMATS,
    getDateFormat,
    TIME_FORMATS,
    setTimeFormat,
    getTimeFormat,
    setDateFormat,
    todayWindow,
    tomorrowWindow,
    today,
    tomorrow,
    picked,
    addDays,
    isFarEnoughAhead,
    toDateInput,
    sameDay,
    formatTime,
    formatHM,
    toTimeValue,
    formatDayDate,
    formatWhen,
    parseTime,
    firstDayOfWeek,
    mailDate,
  };
})();

if (typeof module !== "undefined") {
  module.exports = ScheduleTime;
}
