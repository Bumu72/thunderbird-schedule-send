"use strict";
/* global ScheduleTime */

const $ = id => document.getElementById(id);
const T = ScheduleTime;

const TIME_STEP_MINUTES = 15;
const FIRST_DAY = T.firstDayOfWeek();
const TIMES = Array.from({ length: (24 * 60) / TIME_STEP_MINUTES }, (_, i) => ({
  hour: Math.floor((i * TIME_STEP_MINUTES) / 60),
  minute: (i * TIME_STEP_MINUTES) % 60,
}));

const state = {
  composeTabId: null,
  todayAt: null,
  tomorrowAt: null,
  date: null, // picked day (local midnight)
  hour: T.DEFAULT_HOUR,
  minute: 0,
  viewMonth: null, // first day of the month shown in the calendar
  timeDirty: false, // the time field holds typed text that isn't applied yet
  activeTime: -1,
  // One random draw per popup, so the time shown for "Pick date & time" is
  // the time that will actually be used.
  pickRandom: Math.random(),
  settings: {},
  entries: [],
  currentId: null,
};

const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addMonths = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), 28));
const fromDateKey = key => {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d);
};

// ---------------------------------------------------------------------------
// Messages

function showStatus(text, kind = "info") {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("error", kind === "error");
  el.hidden = !text;
}

function setBusy(busy) {
  for (const el of document.querySelectorAll("button, input")) {
    el.disabled = busy;
  }
}

function dayName(date, now) {
  if (T.sameDay(date, now)) {
    return "today";
  }
  if (T.sameDay(date, T.addDays(now, 1))) {
    return "tomorrow";
  }
  return T.formatDayDate(date, now);
}

// ---------------------------------------------------------------------------
// Tooltips: hover (or focus with the keyboard) for a moment to see why a time
// was picked. Drawn by the popup itself, since native tooltips don't always
// show in add-on popups.

const TIP_DELAY_MS = 700;
let tipTimer = null;
let tipFor = null;

function setTip(element, text) {
  element.dataset.tip = text;
  element.setAttribute("aria-description", text);
}

function hideTip() {
  clearTimeout(tipTimer);
  tipTimer = null;
  tipFor = null;
  $("tip").hidden = true;
}

function showTip(target) {
  const tip = $("tip");
  tip.textContent = target.dataset.tip;
  tip.hidden = false;
  const r = target.getBoundingClientRect();
  const width = document.documentElement.clientWidth;
  const height = document.documentElement.clientHeight;
  const below = height - r.bottom;
  // Below the element if it fits (or there's more room there), else above.
  let top = tip.offsetHeight + 8 <= below || below >= r.top ? r.bottom + 4 : r.top - tip.offsetHeight - 4;
  top = Math.max(4, Math.min(top, height - tip.offsetHeight - 4));
  tip.style.top = `${top}px`;
  tip.style.left = `${Math.max(6, Math.min(r.left + 8, width - tip.offsetWidth - 6))}px`;
}

function scheduleTip(target) {
  if (target === tipFor) {
    return;
  }
  hideTip();
  if (target?.dataset.tip) {
    tipFor = target;
    tipTimer = setTimeout(() => showTip(target), TIP_DELAY_MS);
  }
}

function initTooltips() {
  document.addEventListener("pointerover", event => scheduleTip(event.target.closest?.("[data-tip]") ?? null));
  document.documentElement.addEventListener("mouseleave", hideTip);
  document.addEventListener("focusin", event => {
    if (event.target.matches?.(":focus-visible")) {
      scheduleTip(event.target.closest("[data-tip]"));
    }
  });
  document.addEventListener("focusout", hideTip);
  for (const type of ["pointerdown", "keydown", "wheel"]) {
    document.addEventListener(type, hideTip, true);
  }
}

const range = (start, end) => `${T.formatTime(start)} and ${T.formatTime(end)}`;
const WINDOW_TEXT = () => `${T.formatHM(T.DEFAULT_HOUR, 0)}–${T.formatHM(T.DEFAULT_HOUR, T.WINDOW_MINUTES)}`;
const WHY = "The random minutes make it look like you sent it yourself, not on a timer.";
const senderLine = () =>
  state.settings.sender === "server"
    ? "Your server sends it, even if this computer is off."
    : "Thunderbird sends it, so it needs to be running then.";

function todayTip(at, w, now) {
  const lines = [
    `Sends at ${T.formatTime(at)}, a random time between ${range(w.start, w.end)}${T.sameDay(at, now) ? "" : " (after midnight)"}.`,
  ];
  if (w.later) {
    lines.push(
      `Today's ${WINDOW_TEXT()} window has passed, so it goes ${T.LATER_TODAY_HOURS} hours after the start of the current hour.`
    );
  } else if (w.trimmed) {
    lines.push(`It's already past ${T.formatHM(T.DEFAULT_HOUR, 0)}, so it picks from what's left of ${WINDOW_TEXT()}.`);
  }
  lines.push(WHY, senderLine());
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Today / Tomorrow rows

function renderRows(now) {
  const { todayAt, tomorrowAt } = state;
  // After 22:00 the "today" choice lands after midnight.
  const label = T.sameDay(todayAt, now) ? "Today" : "Tonight";
  $("label-today").textContent = label;
  $("tile-today").textContent = String(todayAt.getDate());
  $("date-today").textContent = T.formatDayDate(todayAt, now);
  $("time-today").textContent = T.formatTime(todayAt);

  $("tile-tomorrow").textContent = String(tomorrowAt.getDate());
  $("date-tomorrow").textContent = T.formatDayDate(tomorrowAt, now);
  $("time-tomorrow").textContent = T.formatTime(tomorrowAt);

  $("opt-today").setAttribute("aria-label", `${label}, ${T.formatDayDate(todayAt, now)}, ${T.formatTime(todayAt)}`);
  $("opt-tomorrow").setAttribute("aria-label", `Tomorrow, ${T.formatDayDate(tomorrowAt, now)}, ${T.formatTime(tomorrowAt)}`);

  setTip($("opt-today"), todayTip(todayAt, T.todayWindow(now), now));
  const tw = T.tomorrowWindow(now);
  setTip($("opt-tomorrow"), `Sends tomorrow at ${T.formatTime(tomorrowAt)}, a random time between ${range(tw.start, tw.end)}.\n${WHY}\n${senderLine()}`);
  setTip(
    $("opt-pick"),
    `Choose any day and time. With "Randomize" on, a random 0–${T.WINDOW_MINUTES} minutes is added to the time you pick.`
  );
}

// ---------------------------------------------------------------------------
// Settings: date format

function renderFormatOptions() {
  const box = $("format-options");
  box.replaceChildren();
  const now = new Date();
  const sample = state.tomorrowAt;
  for (const id of T.DATE_FORMATS) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "date-format";
    input.value = id;
    input.checked = id === T.getDateFormat();
    input.addEventListener("change", () => changeFormat({ dateFormat: id }));
    label.append(input, T.formatDayDate(sample, now, id));
    box.append(label);
  }

  const timeBox = $("time-format-options");
  timeBox.replaceChildren();
  const sampleTime = new Date(2000, 0, 1, 14, 30);
  for (const id of T.TIME_FORMATS) {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "time-format";
    input.value = id;
    input.checked = id === T.getTimeFormat();
    input.addEventListener("change", () => changeFormat({ timeFormat: id }));
    label.append(input, `${T.formatTime(sampleTime, id)} (${id === "24h" ? "24-hour" : "AM/PM"})`);
    timeBox.append(label);
  }
}

async function changeFormat(changes) {
  state.settings = { ...state.settings, ...changes };
  T.setDateFormat(state.settings.dateFormat);
  T.setTimeFormat(state.settings.timeFormat);
  T.setTimeFormat(state.settings.timeFormat);
  try {
    await messenger.storage.local.set({ settings: state.settings });
  } catch (e) {
    console.error("Schedule Send: could not save the setting", e);
  }
  const now = new Date();
  renderRows(now);
  updateDateText();
  updatePickHint();
  renderNote(state.entries, state.currentId);
  if (!state.timeDirty) {
    setTime(state.hour, state.minute);
  }
  buildTimeList();
}

// ---------------------------------------------------------------------------
// Date picker

function updateDateText() {
  $("date-text").textContent = T.formatDayDate(state.date, new Date());
}

function renderWeekdays() {
  const row = $("cal-weekdays");
  row.replaceChildren();
  for (let i = 0; i < 7; i++) {
    // 7 Jan 2024 was a Sunday.
    const day = new Date(2024, 0, 7 + ((FIRST_DAY + i) % 7));
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = day.toLocaleDateString(undefined, { weekday: "narrow" });
    th.setAttribute("aria-label", day.toLocaleDateString(undefined, { weekday: "long" }));
    row.append(th);
  }
}

function renderCalendar(focusDate = state.date) {
  const today = startOfDay(new Date());
  const view = state.viewMonth;
  $("cal-title").textContent = view.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  $("cal-prev").disabled = view <= new Date(today.getFullYear(), today.getMonth(), 1);

  const start = T.addDays(view, -((view.getDay() - FIRST_DAY + 7) % 7));
  const focusKey = T.toDateInput(focusDate);
  const body = $("cal-body");
  body.replaceChildren();
  // Always six weeks, so the popup doesn't change height between months.
  for (let week = 0; week < 6; week++) {
    const tr = document.createElement("tr");
    for (let i = 0; i < 7; i++) {
      const day = T.addDays(start, week * 7 + i);
      const td = document.createElement("td");
      td.setAttribute("role", "gridcell");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "cal-day";
      button.textContent = String(day.getDate());
      button.dataset.date = T.toDateInput(day);
      button.setAttribute(
        "aria-label",
        day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
      );
      button.setAttribute("aria-selected", String(T.sameDay(day, state.date)));
      if (day.getMonth() !== view.getMonth()) {
        button.classList.add("outside");
      }
      if (T.sameDay(day, today)) {
        button.classList.add("today");
        button.setAttribute("aria-current", "date");
      }
      button.disabled = day < today;
      button.tabIndex = button.dataset.date === focusKey ? 0 : -1;
      td.append(button);
      tr.append(td);
    }
    body.append(tr);
  }
  if (!body.querySelector('[tabindex="0"]')) {
    const first = body.querySelector(".cal-day:not(.outside):not(:disabled)");
    if (first) {
      first.tabIndex = 0;
    }
  }
}

function openCalendar() {
  closeTimeList();
  state.viewMonth = new Date(state.date.getFullYear(), state.date.getMonth(), 1);
  renderCalendar();
  $("calendar").hidden = false;
  $("date-button").setAttribute("aria-expanded", "true");
  $("cal-body").querySelector('[tabindex="0"]')?.focus();
}

function closeCalendar(focusButton = false) {
  if ($("calendar").hidden) {
    return;
  }
  $("calendar").hidden = true;
  $("date-button").setAttribute("aria-expanded", "false");
  if (focusButton) {
    $("date-button").focus();
  }
}

function focusDay(date) {
  const today = startOfDay(new Date());
  const target = date < today ? today : date;
  if (target.getMonth() !== state.viewMonth.getMonth() || target.getFullYear() !== state.viewMonth.getFullYear()) {
    state.viewMonth = new Date(target.getFullYear(), target.getMonth(), 1);
  }
  renderCalendar(target);
  $("cal-body").querySelector(`[data-date="${T.toDateInput(target)}"]`)?.focus();
}

function selectDate(date) {
  state.date = date;
  updateDateText();
  closeCalendar(true);
  updatePickHint();
}

function onCalendarKey(event) {
  const button = event.target.closest(".cal-day");
  if (!button) {
    return;
  }
  const current = fromDateKey(button.dataset.date);
  const weekPos = (current.getDay() - FIRST_DAY + 7) % 7;
  const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekPos, End: 6 - weekPos };
  let next = null;
  if (event.key in steps) {
    next = T.addDays(current, steps[event.key]);
  } else if (event.key === "PageUp" || event.key === "PageDown") {
    next = addMonths(current, event.key === "PageUp" ? -1 : 1);
  }
  if (next) {
    event.preventDefault();
    focusDay(next);
  }
}

// ---------------------------------------------------------------------------
// Time picker: type a time or pick one from the list

function buildTimeList() {
  const list = $("time-list");
  list.replaceChildren();
  TIMES.forEach((t, i) => {
    const li = document.createElement("li");
    li.id = `time-option-${i}`;
    li.setAttribute("role", "option");
    li.dataset.index = String(i);
    li.textContent = T.formatHM(t.hour, t.minute);
    list.append(li);
  });
}

function nearestTimeIndex(hour, minute) {
  return Math.min(TIMES.length - 1, Math.round((hour * 60 + minute) / TIME_STEP_MINUTES));
}

function setActiveTime(index, center = false) {
  const list = $("time-list");
  list.querySelector(".active")?.classList.remove("active");
  state.activeTime = index;
  const li = list.children[index];
  if (!li) {
    return;
  }
  li.classList.add("active");
  $("time-input").setAttribute("aria-activedescendant", li.id);
  // Scroll only the list (scrollIntoView would also scroll the popup).
  if (center) {
    list.scrollTop = li.offsetTop - (list.clientHeight - li.offsetHeight) / 2;
  } else if (li.offsetTop < list.scrollTop) {
    list.scrollTop = li.offsetTop - 4;
  } else if (li.offsetTop + li.offsetHeight > list.scrollTop + list.clientHeight) {
    list.scrollTop = li.offsetTop + li.offsetHeight - list.clientHeight + 4;
  }
}

function openTimeList() {
  if (!$("time-list").hidden) {
    return;
  }
  closeCalendar();
  for (const li of $("time-list").children) {
    const t = TIMES[Number(li.dataset.index)];
    li.setAttribute("aria-selected", String(t.hour === state.hour && t.minute === state.minute));
  }
  $("time-list").hidden = false;
  $("time-input").setAttribute("aria-expanded", "true");
  setActiveTime(nearestTimeIndex(state.hour, state.minute), true);
}

function closeTimeList() {
  if ($("time-list").hidden) {
    return;
  }
  $("time-list").hidden = true;
  $("time-input").setAttribute("aria-expanded", "false");
  $("time-input").removeAttribute("aria-activedescendant");
  state.activeTime = -1;
}

function setTime(hour, minute) {
  state.hour = hour;
  state.minute = minute;
  state.timeDirty = false;
  const input = $("time-input");
  input.value = T.formatHM(hour, minute);
  input.removeAttribute("aria-invalid");
  updatePickHint();
}

/** Apply typed text. Returns false (and shows why) if it isn't a time. */
function commitTypedTime() {
  if (!state.timeDirty) {
    return true;
  }
  const parsed = T.parseTime($("time-input").value);
  if (!parsed) {
    $("time-input").setAttribute("aria-invalid", "true");
    const hint = $("pick-hint");
    hint.textContent = "Type a time like 14:30 or 2:30 pm.";
    hint.classList.add("error");
    return false;
  }
  setTime(parsed.hour, parsed.minute);
  return true;
}

function onTimeKey(event) {
  const open = !$("time-list").hidden;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!open) {
      openTimeList();
      return;
    }
    const from = state.activeTime < 0 ? nearestTimeIndex(state.hour, state.minute) : state.activeTime;
    const next = Math.min(TIMES.length - 1, Math.max(0, from + (event.key === "ArrowDown" ? 1 : -1)));
    setTime(TIMES[next].hour, TIMES[next].minute);
    setActiveTime(next);
  } else if (event.key === "Enter") {
    // Apply the time instead of submitting the form.
    event.preventDefault();
    if (commitTypedTime()) {
      closeTimeList();
    }
  } else if (event.key === "Escape" && open) {
    event.preventDefault();
    event.stopPropagation();
    closeTimeList();
  } else if (event.key === "Tab") {
    commitTypedTime();
    closeTimeList();
  }
}

// ---------------------------------------------------------------------------
// Picker summary and validation

/** The send time for the picked day and time (with this popup's random draw). */
function pickedSendTime() {
  return T.picked(
    T.toDateInput(state.date),
    T.toTimeValue(state.hour, state.minute),
    $("pick-random").checked,
    () => state.pickRandom
  );
}

function updatePickHint() {
  const hint = $("pick-hint");
  hint.classList.remove("error");
  delete hint.dataset.tip;
  const start = T.picked(T.toDateInput(state.date), T.toTimeValue(state.hour, state.minute), false);
  if (!start) {
    hint.textContent = "";
    return;
  }
  const now = new Date();
  if ($("pick-random").checked) {
    const end = new Date(start.getTime() + T.WINDOW_MINUTES * 60 * 1000);
    const at = pickedSendTime();
    hint.textContent = `Sends ${dayName(at, now)} at ${T.formatTime(at)} (random between ${T.formatTime(start)} and ${T.formatTime(end)}).`;
    setTip(
      hint,
      `${T.formatTime(at)} was picked at random between ${range(start, end)}.\n${WHY}\nUntick "Randomize" to send at exactly ${T.formatTime(start)}.`
    );
    if (end <= now) {
      hint.textContent = "That time has already passed.";
      hint.classList.add("error");
    }
  } else {
    hint.textContent = `Sends ${dayName(start, now)} at ${T.formatTime(start)}.`;
    if (start <= now) {
      hint.textContent = "That time has already passed.";
      hint.classList.add("error");
    }
  }
}

// ---------------------------------------------------------------------------
// "Already scheduled" note (when you open a scheduled email)

function renderNote(entries, currentId) {
  state.entries = entries;
  state.currentId = currentId;
  const current = entries.find(e => e.id === currentId && (e.status === "scheduled" || e.status === "failed"));
  const note = $("current-note");
  note.hidden = !current;
  if (current?.status === "failed") {
    note.textContent = `This email couldn't be sent${current.error ? ` (${current.error})` : ""}. Pick a new time to try again.`;
  } else if (current) {
    note.textContent = `This email is scheduled for ${T.formatWhen(
      new Date(current.sendAt),
      new Date()
    )}. Pick a new time to reschedule it.`;
  }
}

// ---------------------------------------------------------------------------
// Actions

async function schedule(date) {
  if (!date || !T.isFarEnoughAhead(date)) {
    showStatus("That time has already passed. Pick a later time.", "error");
    return;
  }
  setBusy(true);
  showStatus(`Scheduling for ${T.formatWhen(date)}…`);
  let response;
  try {
    response = await messenger.runtime.sendMessage({
      type: "schedule",
      tabId: state.composeTabId,
      sendAt: date.getTime(),
    });
  } catch (e) {
    // The compose window (and this popup) closes as soon as scheduling succeeds.
    return;
  }
  if (response && !response.ok) {
    setBusy(false);
    showStatus(response.error || "Couldn't schedule this message.", "error");
  }
}

function togglePicker(open) {
  $("picker").hidden = !open;
  $("opt-pick").setAttribute("aria-expanded", String(open));
  if (open) {
    $("date-button").focus();
  } else {
    closeCalendar();
    closeTimeList();
    $("settings").hidden = true;
    $("settings-toggle").setAttribute("aria-expanded", "false");
  }
}

// ---------------------------------------------------------------------------
// Setup

async function init() {
  const [tab] = await messenger.tabs.query({ active: true, currentWindow: true });
  state.composeTabId = tab?.id ?? null;

  try {
    const { settings } = await messenger.storage.local.get("settings");
    state.settings = { ...state.settings, ...(settings || {}) };
  } catch (e) {
    // Defaults are fine.
  }
  T.setDateFormat(state.settings.dateFormat);

  const now = new Date();
  state.todayAt = T.today(now);
  state.tomorrowAt = T.tomorrow(now);
  state.date = startOfDay(T.addDays(now, 1));
  renderRows(now);
  renderWeekdays();
  buildTimeList();
  updateDateText();
  setTime(T.DEFAULT_HOUR, 0);
  renderFormatOptions();
  initTooltips();
  setTip(
    $("pick-random").closest("label"),
    `Adds a random 0–${T.WINDOW_MINUTES} minutes to the time you pick: ${T.formatHM(T.DEFAULT_HOUR, 0)} becomes a time between ${WINDOW_TEXT().replace("–", " and ")}.\n${WHY}\nUntick it to send at exactly the time you pick.`
  );

  $("settings-toggle").addEventListener("click", () => {
    const open = $("settings").hidden;
    $("settings").hidden = !open;
    $("settings-toggle").setAttribute("aria-expanded", String(open));
  });

  $("opt-today").addEventListener("click", () => schedule(state.todayAt));
  $("opt-tomorrow").addEventListener("click", () => schedule(state.tomorrowAt));
  $("opt-pick").addEventListener("click", () => togglePicker($("picker").hidden));

  // Date
  $("date-button").addEventListener("click", () => ($("calendar").hidden ? openCalendar() : closeCalendar(true)));
  $("cal-prev").addEventListener("click", () => {
    state.viewMonth = addMonths(state.viewMonth, -1);
    renderCalendar();
  });
  $("cal-next").addEventListener("click", () => {
    state.viewMonth = addMonths(state.viewMonth, 1);
    renderCalendar();
  });
  $("cal-body").addEventListener("click", event => {
    const button = event.target.closest(".cal-day");
    if (button && !button.disabled) {
      selectDate(fromDateKey(button.dataset.date));
    }
  });
  $("cal-body").addEventListener("keydown", onCalendarKey);
  $("calendar").addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeCalendar(true);
    }
  });

  // Time
  const input = $("time-input");
  input.addEventListener("click", openTimeList);
  input.addEventListener("keydown", onTimeKey);
  input.addEventListener("input", () => {
    state.timeDirty = true;
    input.removeAttribute("aria-invalid");
    const parsed = T.parseTime(input.value);
    if (parsed && !$("time-list").hidden) {
      setActiveTime(nearestTimeIndex(parsed.hour, parsed.minute), true);
    }
  });
  input.addEventListener("change", commitTypedTime);
  $("time-toggle").addEventListener("click", () => {
    if ($("time-list").hidden) {
      openTimeList();
      input.focus();
    } else {
      closeTimeList();
    }
  });
  // Keep focus in the text field while picking from the list.
  $("time-list").addEventListener("mousedown", event => event.preventDefault());
  $("time-list").addEventListener("click", event => {
    const li = event.target.closest("li");
    if (li) {
      const t = TIMES[Number(li.dataset.index)];
      setTime(t.hour, t.minute);
      closeTimeList();
      input.focus();
    }
  });

  // A click anywhere outside an open calendar or time list closes it.
  document.addEventListener(
    "pointerdown",
    event => {
      const target = event.target;
      if (!$("calendar").hidden && !$("calendar").contains(target) && !$("date-button").contains(target)) {
        closeCalendar();
      }
      if (!$("time-list").hidden && !$("time-list").contains(target) && !$("time-box").contains(target)) {
        commitTypedTime();
        closeTimeList();
      }
    },
    true
  );

  $("pick-random").addEventListener("change", updatePickHint);
  $("picker").addEventListener("submit", event => {
    event.preventDefault();
    if (!commitTypedTime()) {
      return;
    }
    closeCalendar();
    closeTimeList();
    const date = pickedSendTime();
    schedule(date);
  });

  if (state.composeTabId == null) {
    setBusy(true);
    showStatus("Open this from a message you're writing.", "error");
    return;
  }

  try {
    const { entries, currentId } = await messenger.runtime.sendMessage({ type: "context", tabId: state.composeTabId });
    renderNote(entries || [], currentId);
  } catch (e) {
    console.error("Schedule Send: could not load scheduled messages", e);
  }
}

init();
