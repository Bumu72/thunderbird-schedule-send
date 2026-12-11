/* Schedule Send – background script.
 *
 * How it works:
 *  1. Picking a time saves the message as a draft, moves it into a "Scheduled"
 *     folder inside your Drafts folder and closes the window. The add-on
 *     remembers the draft's Message-ID and the send time.
 *  2. At that time it is opened in a compose window, which is minimized right
 *     away, and sent from there as if you had clicked Send: Thunderbird itself
 *     applies your Send Format, Bcc, signing and encryption. Then it is deleted
 *     from the Scheduled folder.
 *
 * You can open a scheduled email (double-click it in Drafts › Scheduled) to
 * edit it. When you close the window, the edited copy goes back into
 * Scheduled. Clicking Schedule again changes the time; sending it yourself
 * removes the schedule. Either way there is only ever one copy.
 *
 * Thunderbird has to be running for this to happen. If it was closed at the
 * scheduled time, overdue messages are sent shortly after the next start.
 *
 * If the Reply Reminder add-on is installed, it's told about each step, so a
 * "remind me if no reply" set while writing stays with the scheduled email
 * (see "Reply Reminder" below).
 */
"use strict";
/* global ScheduleTime */

const STORE_KEY = "scheduled";
const ALARM_NEXT = "schedule-send:next";
const ALARM_TICK = "schedule-send:tick";
const STARTUP_GRACE_MS = 60 * 1000;
const NOTIFY_ICON = "icons/addon-64.png";
const SCHEDULED_FOLDER = "Scheduled";
const NOT_CONFIRMED = "Thunderbird could not confirm that it was sent";
// Written into drafts that your own server sends (see server/README).
const SEND_AT_HEADER = "X-Schedule-Send-At";
// After this long past its time, a server-sent email leaves the popup's list.
const SERVER_HANDOFF_MS = 5 * 60 * 1000;

// Compose windows that are being scheduled right now: their own draft save is
// part of scheduling, not an edit.
const schedulingTabs = new Set();
// Every draft copy a compose window saved (auto-save or Save), by tab, so
// scheduling can remove them all; Thunderbird doesn't always manage that on IMAP.
const TAB_DRAFTS_KEY = "tabDrafts";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Storage. Every read-modify-write goes through `serialized()` so two events
// can't overwrite each other's changes.

let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function loadEntries() {
  const { [STORE_KEY]: list } = await messenger.storage.local.get(STORE_KEY);
  return Array.isArray(list) ? list : [];
}

async function saveEntries(list, notBefore = 0) {
  await messenger.storage.local.set({ [STORE_KEY]: list });
  await updateAlarms(list, notBefore);
}

/** Change one entry. `changes` values of `undefined` remove that field. */
function updateEntry(id, changes) {
  return serialized(async () => {
    const list = await loadEntries();
    const entry = list.find(e => e.id === id);
    if (entry) {
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) {
          delete entry[key];
        } else {
          entry[key] = value;
        }
      }
      await saveEntries(list);
    }
    return entry;
  });
}

/** Remove the first entry matching `match` and return it. */
function takeEntry(match) {
  return serialized(async () => {
    const list = await loadEntries();
    const entry = list.find(match);
    if (entry) {
      await saveEntries(list.filter(e => e !== entry));
    }
    return entry ?? null;
  });
}

async function updateAlarms(list, notBefore = 0) {
  // When Thunderbird next has something to do: send a local email, or drop a
  // server-sent one from the list once the server has had time to send it.
  const times = list
    .filter(e => e.status === "scheduled")
    .map(e => (e.sender === "server" ? e.sendAt + SERVER_HANDOFF_MS : e.sendAt));
  if (!times.length) {
    await messenger.alarms.clear(ALARM_NEXT);
    await messenger.alarms.clear(ALARM_TICK);
    return;
  }
  const next = Math.min(...times);
  messenger.alarms.create(ALARM_NEXT, { when: Math.max(next, Date.now() + 1000, notBefore) });
  // Safety net in case the exact alarm is missed (e.g. after the computer slept).
  const tick = await messenger.alarms.get(ALARM_TICK);
  if (!tick) {
    messenger.alarms.create(ALARM_TICK, { periodInMinutes: 1 });
  }
}

// ---------------------------------------------------------------------------
// Helpers

function asList(value) {
  if (Array.isArray(value)) {
    return value;
  }
  return value ? [value] : [];
}

function notify(title, message) {
  return messenger.notifications
    .create({ type: "basic", iconUrl: NOTIFY_ICON, title, message })
    .catch(e => console.warn("Schedule Send: notification failed", e));
}

// ---------------------------------------------------------------------------
// Reply Reminder, a separate add-on, reminds you when nobody replies to an
// email. So that a reminder set while writing stays with a scheduled email, it
// is told when the email is scheduled, opened, filed back, sent or cancelled.
// It answers within moments; without it these messages go nowhere and change
// nothing. Only Reply Reminder may ask this add-on anything.

const REPLY_REMINDER_ID = "{a97de7b7-1f6b-4f70-aeab-cb41b56e2d4b}";
// Scheduling and sending never wait longer than this for Reply Reminder.
const TELL_TIMEOUT_MS = 5 * 1000;

/** Subject, recipients and identity of a scheduled copy, for Reply Reminder. */
function emailFacts(message, identityId) {
  return {
    subject: message?.subject ?? "",
    to: asList(message?.recipients),
    cc: asList(message?.ccList),
    bcc: asList(message?.bccList),
    identityId: identityId ?? null,
  };
}

/** The Message-IDs a scheduled email is known by. */
const idsOfEntry = entry => [...new Set([entry?.headerMessageId, entry?.pendingHeaderId])].filter(Boolean);

async function tellReplyReminder(message) {
  let timer;
  try {
    return await Promise.race([
      messenger.runtime.sendMessage(REPLY_REMINDER_ID, { v: 1, ...message }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve(null), TELL_TIMEOUT_MS);
      }),
    ]);
  } catch (e) {
    return null; // Reply Reminder isn't installed, or is turned off.
  } finally {
    clearTimeout(timer);
  }
}

/** Which of these Message-IDs are still scheduled here, and which are open for editing. */
async function scheduleStatus(messageIds) {
  const wanted = new Set(asList(messageIds).filter(id => typeof id === "string"));
  const scheduled = [];
  const open = [];
  for (const entry of await loadEntries()) {
    const own = idsOfEntry(entry).filter(id => wanted.has(id));
    scheduled.push(...own);
    if (entry.openTabId || entry.paused) {
      open.push(...own);
    }
  }
  return { ok: true, scheduled, open };
}

messenger.runtime.onMessageExternal.addListener((message, sender) => {
  if (sender?.id !== REPLY_REMINDER_ID) {
    return undefined;
  }
  switch (message?.type) {
    case "hello":
      return Promise.resolve({ ok: true, version: messenger.runtime.getManifest().version });
    case "status":
      return scheduleStatus(message.messageIds);
    default:
      return undefined;
  }
});

function subjectOf(entry) {
  return entry.subject ? `"${entry.subject}"` : "Your message";
}

/** Where a scheduled email waits: Drafts › Scheduled, or Drafts if the mail service allows no folder inside it. */
function waitsIn(entry) {
  return entry.folderId && entry.folderId === entry.draftsFolderId ? "Drafts" : "Drafts › Scheduled";
}

function describe(sendAt) {
  const when = new Date(sendAt);
  const now = new Date();
  if (ScheduleTime.sameDay(when, now)) {
    return `today at ${ScheduleTime.formatTime(when)}`;
  }
  if (ScheduleTime.sameDay(when, ScheduleTime.addDays(now, 1))) {
    return `tomorrow at ${ScheduleTime.formatTime(when)}`;
  }
  return `on ${ScheduleTime.formatWhen(when, now)}`;
}

/**
 * Only trust a send that Thunderbird reports with the outgoing Message-ID (or
 * that went to the Outbox). When the SMTP connection fails, Thunderbird can
 * resolve the send without an error but also without a Message-ID; in that
 * case the draft must be kept.
 */
function confirmedSent(info) {
  return !info?.error && (info?.mode === "sendLater" || Boolean(info?.headerMessageId));
}

// ---------------------------------------------------------------------------
// Finding, moving and deleting the scheduled copy

async function queryAll(queryInfo) {
  let page = await messenger.messages.query(queryInfo);
  const found = [...page.messages];
  while (page.id) {
    page = await messenger.messages.continueList(page.id);
    found.push(...page.messages);
  }
  return found;
}

const isDraftsFolder = folder => Boolean(folder?.specialUse?.includes("drafts"));

/**
 * Find a copy of a scheduled email by Message-ID (message ids don't survive
 * restarts). Only its Scheduled folder and Drafts folders count, so the copy
 * in Sent is never picked up.
 */
async function findCopy(entry, headerMessageId = entry.headerMessageId) {
  if (!headerMessageId) {
    return null;
  }
  const ok = m => (entry.folderId && m.folder?.id === entry.folderId) || isDraftsFolder(m.folder);
  let found = [];
  if (entry.folderId) {
    try {
      found = await queryAll({ headerMessageId, folderId: entry.folderId });
    } catch (e) {
      // The folder may have been renamed or removed; fall back to a full search.
    }
  }
  if (!found.some(ok)) {
    found = await queryAll({ headerMessageId });
  }
  return found.find(ok) ?? null;
}

async function rememberDraftCopy(tabId, headerMessageId) {
  await serialized(async () => {
    const { [TAB_DRAFTS_KEY]: map = {} } = await messenger.storage.local.get(TAB_DRAFTS_KEY);
    (map[tabId] ??= []).push(headerMessageId);
    await messenger.storage.local.set({ [TAB_DRAFTS_KEY]: map });
  });
}

/** The draft copies a compose window saved; forgets them. */
async function takeDraftCopies(tabId) {
  return serialized(async () => {
    const { [TAB_DRAFTS_KEY]: map = {} } = await messenger.storage.local.get(TAB_DRAFTS_KEY);
    const ids = map[tabId] ?? [];
    if (map[tabId]) {
      delete map[tabId];
      await messenger.storage.local.set({ [TAB_DRAFTS_KEY]: map });
    }
    return ids;
  });
}

/**
 * Save the draft. If a save is already running (you pressed Save, or an
 * auto-save), Thunderbird reports the window as "not ready"; wait for it.
 */
async function saveDraftWhenReady(tabId) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await messenger.compose.saveMessage(tabId, { mode: "draft" });
    } catch (e) {
      if (attempt >= 20 || !/not ready/i.test(e?.message ?? "")) {
        throw e;
      }
      await sleep(500);
    }
  }
}

/** Delete these draft copies (only from Drafts or Scheduled folders), except `keep`. */
async function deleteDraftCopies(headerIds, keep) {
  for (const headerMessageId of new Set(headerIds)) {
    if (!headerMessageId || headerMessageId === keep) {
      continue;
    }
    for (const m of await queryAll({ headerMessageId }).catch(() => [])) {
      if (isDraftsFolder(m.folder) || isScheduledFolder(m.folder)) {
        await deleteMessage(m.id).catch(e => console.warn("Schedule Send: could not remove an old draft copy", e));
      }
    }
  }
}

/** The scheduled copy, only if it is still in its Scheduled folder. Moving it out cancels it. */
async function findScheduled(entry) {
  if (!entry.headerMessageId || !entry.folderId) {
    return null;
  }
  const found = await queryAll({ headerMessageId: entry.headerMessageId, folderId: entry.folderId });
  return found[0] ?? null;
}

async function deleteMessage(id) {
  try {
    await messenger.messages.delete([id], { deletePermanently: true });
  } catch (e) {
    // Fallback for Thunderbird versions that only understand the older boolean form.
    await messenger.messages.delete([id], true);
  }
}

async function deleteCopy(entry, headerMessageId) {
  const copy = await findCopy(entry, headerMessageId);
  if (copy) {
    await deleteMessage(copy.id);
  }
}

// Thunderbird never reports a folder that the mail server refused to create
// (unless it knows beforehand that the parent can't have any), so stop waiting
// after this long.
const CREATE_FOLDER_MS = 20 * 1000;

/**
 * The "Scheduled" folder inside a Drafts folder, created when needed. Null if
 * the mail service allows no folder there (Proton Mail through its Bridge, for
 * example): then the email waits in Drafts itself.
 */
async function scheduledFolderIn(draftsFolder) {
  try {
    const existing = (await messenger.folders.getSubFolders(draftsFolder.id, false)).find(
      f => f.name === SCHEDULED_FOLDER
    );
    return (
      existing ??
      (await Promise.race([
        messenger.folders.create(draftsFolder.id, SCHEDULED_FOLDER),
        sleep(CREATE_FOLDER_MS).then(() => {
          throw new Error("the mail server didn't create it");
        }),
      ]))
    );
  } catch (e) {
    console.warn("Schedule Send: no Scheduled folder, keeping the draft in Drafts", e);
    return null;
  }
}

const isScheduledFolder = folder => folder?.name === SCHEDULED_FOLDER;

/** Where a saved draft should be filed: its Scheduled folder (created when needed). */
async function scheduledFolderFor(folder) {
  if (isScheduledFolder(folder)) {
    return folder;
  }
  return isDraftsFolder(folder) ? scheduledFolderIn(folder) : null;
}

/** The Drafts folder an email goes back to when its schedule is cancelled. */
async function draftsFolderOf(folder) {
  if (!isScheduledFolder(folder)) {
    return folder?.id ?? null;
  }
  try {
    const [parent] = await messenger.folders.getParentFolders(folder.id, false);
    return parent?.id ?? null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Which schedule does a compose window belong to?

/**
 * The scheduled entry a compose window is editing: one we opened to send, one
 * the user opened from Drafts › Scheduled, or (if not tracked yet) the one
 * whose draft it was opened from.
 */
async function entryForCompose(tabId, details) {
  const list = await loadEntries();
  const byTab = list.find(e => e.openTabId === tabId || e.composeTabId === tabId);
  if (byTab) {
    return byTab;
  }
  if (details?.type !== "draft" || !details.relatedMessageId) {
    return null;
  }
  try {
    const related = await messenger.messages.get(details.relatedMessageId);
    return (
      list.find(e => e.headerMessageId === related.headerMessageId || e.pendingHeaderId === related.headerMessageId) ??
      null
    );
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Scheduling (called from the popup)

async function scheduleTab(tabId, sendAt) {
  if (!Number.isFinite(sendAt) || sendAt <= Date.now()) {
    throw new Error("That time has already passed. Pick a later time.");
  }

  const details = await messenger.compose.getComposeDetails(tabId);
  const recipients = [...asList(details.to), ...asList(details.cc), ...asList(details.bcc)];
  if (!recipients.length && !asList(details.newsgroups).length) {
    throw new Error("Add at least one recipient first.");
  }
  if (!details.subject?.trim()) {
    throw new Error("Add a subject first.");
  }

  // Rescheduling an email that is already scheduled replaces its old schedule.
  const previous = await entryForCompose(tabId, details);
  const sender = await senderMode();

  schedulingTabs.add(tabId);
  let entry;
  try {
    const saved = await saveDraftWhenReady(tabId);
    const draft = saved?.messages?.[0];
    if (!draft?.headerMessageId) {
      throw new Error("Thunderbird didn't report where the draft was saved.");
    }
    const draftsFolderId = previous?.draftsFolderId ?? (await draftsFolderOf(draft.folder));
    const target = await scheduledFolderFor(draft.folder);
    // Your server only looks in Drafts › Scheduled. Where the mail service
    // allows no folder inside Drafts (Proton Mail through its Bridge, for
    // example), Thunderbird sends the email itself, from Drafts.
    const sentBy = sender === "server" && !target ? "local" : sender;
    const folderId = (target ?? draft.folder).id;
    // File it with the send time as its date, so the folder list shows when
    // it goes out (and, for your server, the send time in its own header).
    const filed = await fileWithSendTime(draft, sendAt, folderId, sentBy === "server");

    entry = {
      id: crypto.randomUUID(),
      headerMessageId: filed.headerMessageId,
      folderId,
      draftsFolderId,
      identityId: details.identityId ?? null,
      subject: details.subject,
      recipients: recipients.filter(r => typeof r === "string").slice(0, 3),
      sendAt,
      sender: sentBy,
      status: "scheduled",
      createdAt: Date.now(),
    };

    // Remove every earlier draft of this email (auto-saved or saved by hand,
    // or the draft it was opened from), so only the scheduled copy remains.
    await deleteDraftCopies(await takeDraftCopies(tabId), filed.headerMessageId);

    // Drop the copies the old schedule kept, so only the new one remains.
    if (previous) {
      for (const headerId of new Set([previous.headerMessageId, previous.pendingHeaderId])) {
        if (headerId && headerId !== entry.headerMessageId) {
          await deleteCopy(previous, headerId).catch(e => console.error("Schedule Send: cleanup failed", e));
        }
      }
    }

    await serialized(async () => {
      const list = (await loadEntries()).filter(
        e => e.id !== previous?.id && e.headerMessageId !== entry.headerMessageId
      );
      list.push(entry);
      await saveEntries(list);
    });

    // Before the window closes: Reply Reminder keeps the reminder set in it
    // for when the email goes out.
    await tellReplyReminder({
      type: "scheduled",
      tabId,
      messageId: entry.headerMessageId,
      replaces: idsOfEntry(previous).filter(id => id !== entry.headerMessageId),
      sendAt,
      sender: entry.sender,
      email: emailFacts(filed, entry.identityId),
    });

    const tab = await messenger.tabs.get(tabId);
    justScheduled.set(tabId, filed.headerMessageId);
    await messenger.windows.remove(tab.windowId);
  } catch (e) {
    console.error("Schedule Send: scheduling failed", e);
    throw e;
  } finally {
    schedulingTabs.delete(tabId);
  }

  await applyDateFormat();
  const by =
    entry.sender === "server"
      ? " by your server"
      : sender === "server"
        ? " by Thunderbird, not your server: this account allows no folder inside Drafts. Keep Thunderbird running then"
        : "";
  notify(previous ? "Email rescheduled" : "Email scheduled", `${subjectOf(entry)} will be sent ${describe(sendAt)}${by}.`);
  return entry;
}

/** "local" (Thunderbird sends) or "server" (your own server sends). */
async function senderMode() {
  try {
    const { settings } = await messenger.storage.local.get("settings");
    return settings?.sender === "server" ? "server" : "local";
  } catch (e) {
    return "local";
  }
}

/** Use the date and time formats chosen in the popup (Format button). */
async function applyDateFormat() {
  try {
    const { settings } = await messenger.storage.local.get("settings");
    ScheduleTime.setDateFormat(settings?.dateFormat);
    ScheduleTime.setTimeFormat(settings?.timeFormat);
  } catch (e) {
    // Keep the default.
  }
}

// ---------------------------------------------------------------------------
// Editing a scheduled email (double-click in Drafts › Scheduled)

// Remember which compose window has a scheduled email open.
messenger.tabs.onCreated.addListener(tab => {
  if (tab.type === "messageCompose") {
    return trackOpenedCompose(tab.id);
  }
  return undefined;
});

async function trackOpenedCompose(tabId) {
  let details;
  try {
    details = await messenger.compose.getComposeDetails(tabId);
  } catch (e) {
    return;
  }
  if (details.type !== "draft" || !details.relatedMessageId) {
    return;
  }
  let related;
  try {
    related = await messenger.messages.get(details.relatedMessageId);
  } catch (e) {
    return;
  }
  // If this draft gets scheduled, the copy it was opened from goes.
  await rememberDraftCopy(tabId, related.headerMessageId);
  await serialized(async () => {
    const list = await loadEntries();
    const entry = list.find(
      e =>
        (e.status === "scheduled" || e.status === "failed") &&
        (e.headerMessageId === related.headerMessageId || e.pendingHeaderId === related.headerMessageId)
    );
    if (entry && entry.openTabId !== tabId) {
      entry.openTabId = tabId;
      await saveEntries(list);
    }
  });
  const entry = (await loadEntries()).find(e => e.openTabId === tabId);
  if (entry) {
    // Reply Reminder shows the reminder kept with this email on its Remind button.
    await tellReplyReminder({
      type: "opened",
      tabId,
      messageIds: idsOfEntry(entry),
      sendAt: entry.sendAt,
      sender: entry.sender,
      email: emailFacts(related, entry.identityId),
    });
  }
  if (entry?.sender === "server" && !entry.paused) {
    await pauseOnServer(entry);
  }
}

/**
 * While you edit a server-sent email, take it out of Scheduled so your server
 * can't send a half-edited version. It goes back when you close the window.
 */
async function pauseOnServer(entry) {
  try {
    const copy = await findCopy(entry);
    if (copy && copy.folder?.id === entry.folderId && entry.draftsFolderId && entry.draftsFolderId !== entry.folderId) {
      await messenger.messages.move([copy.id], entry.draftsFolderId);
      await updateEntry(entry.id, { paused: true });
    }
  } catch (e) {
    console.error("Schedule Send: could not pause the email on the server", e);
  }
}

// Thunderbird gives every saved draft a new Message-ID and puts it in Drafts.
// Keep track of the newest copy so the edit isn't lost.
messenger.compose.onAfterSave.addListener((tab, info) => {
  const savedId = info?.messages?.[0]?.headerMessageId;
  if (info?.error || !savedId || !["draft", "autoSave"].includes(info.mode)) {
    return undefined;
  }
  // Remembered even while scheduling: a save that was already running when you
  // clicked Schedule must be cleaned up too.
  return rememberDraftCopy(tab.id, savedId).then(() => schedulingTabs.has(tab.id) ? undefined : serialized(async () => {
    const list = await loadEntries();
    const entry = list.find(e => e.openTabId === tab.id);
    if (entry) {
      entry.pendingHeaderId = savedId;
      await saveEntries(list);
    }
  }));
});

// Compose windows closed right after scheduling, with the scheduled copy's Message-ID.
const justScheduled = new Map();

messenger.tabs.onRemoved.addListener(async tabId => {
  const saved = await takeDraftCopies(tabId);
  if (justScheduled.has(tabId)) {
    // Copies whose save finished only after the cleanup during scheduling.
    const keep = justScheduled.get(tabId);
    justScheduled.delete(tabId);
    await deleteDraftCopies(saved, keep);
    return;
  }
  await closeEditor(tabId, saved);
  await closedWhileSending(tabId);
});

/**
 * The window opened to send a due email was closed without sending (you
 * cancelled a question Thunderbird asked, then closed it). A successful send
 * closes the window too, so wait a moment for its confirmation first.
 */
async function closedWhileSending(tabId) {
  if (!(await loadEntries()).some(e => e.composeTabId === tabId && e.status === "sending")) {
    return;
  }
  await sleep(10 * 1000);
  await failEntry(e => e.composeTabId === tabId, "the window was closed before it was sent");
}

async function closeEditor(tabId, savedCopies = []) {
  const entry = (await loadEntries()).find(e => e.openTabId === tabId);
  if (!entry) {
    return; // An ordinary draft: its saved copies stay where they are.
  }
  try {
    // While this runs the entry still counts as open, so it can't be sent half-way.
    await refile(entry);
    // Only after a successful re-file: remove other copies saved while editing.
    const latest = (await loadEntries()).find(e => e.id === entry.id);
    if (latest) {
      await deleteDraftCopies(savedCopies, latest.headerMessageId);
    }
  } finally {
    await updateEntry(entry.id, { openTabId: undefined, notifiedOpen: undefined, paused: undefined });
  }
  processDue(); // It may have become due while it was open.
}

/**
 * After the window of a scheduled email closes: file its newest copy back
 * into Scheduled with the send time as its date, and delete older copies.
 * (For your server, an email is always re-filed, since it was taken out of
 * Scheduled while open.)
 */
async function refile(entry) {
  const forServer = entry.sender === "server";
  const pending = entry.pendingHeaderId ? await findCopy(entry, entry.pendingHeaderId).catch(() => null) : null;
  if (!pending && !forServer) {
    if (entry.pendingHeaderId) {
      // The edit was discarded; the original copy is still the scheduled one.
      await updateEntry(entry.id, { pendingHeaderId: undefined });
    }
    return;
  }
  const current = pending ?? (await findCopy(entry).catch(() => null));
  if (!current) {
    return; // Deleted while open: nothing to send.
  }
  const filed = await fileWithSendTime(current, entry.sendAt, entry.folderId, forServer);
  if (pending && entry.headerMessageId !== entry.pendingHeaderId) {
    await deleteCopy(entry, entry.headerMessageId).catch(e => console.error("Schedule Send: cleanup failed", e));
  }
  await updateEntry(entry.id, {
    headerMessageId: filed.headerMessageId,
    pendingHeaderId: undefined,
    subject: filed.subject || entry.subject,
  });
  await tellReplyReminder({
    type: "refiled",
    messageIds: idsOfEntry(entry),
    messageId: filed.headerMessageId,
    sendAt: entry.sendAt,
    email: emailFacts(filed, entry.identityId),
  });
}

function headerEnd(bytes) {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 10 && bytes[i + 1] === 10) {
      return [i, 2];
    }
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return [i, 4];
    }
  }
  return [bytes.length, 0];
}

/**
 * Copy a draft into `folderId` with its Date set to the send time (and, for
 * your server, the send time in its own header), with a fresh Message-ID as
 * Thunderbird does on every save; then delete the original. The real Date is
 * set again when the email is actually sent.
 */
async function fileWithSendTime(message, sendAt, folderId, forServer) {
  // On IMAP a just-saved message gets a new id once the server confirms it,
  // so always look it up again by its Message-ID.
  const copiesInSource = () =>
    message.folder?.id
      ? queryAll({ headerMessageId: message.headerMessageId, folderId: message.folder.id }).catch(() => [])
      : Promise.resolve([]);
  let raw = null;
  for (let attempt = 1; !raw; attempt++) {
    const source = (await copiesInSource())[0] ?? message;
    try {
      raw = new Uint8Array(await (await messenger.messages.getRaw(source.id, { data_format: "File" })).arrayBuffer());
    } catch (e) {
      if (attempt >= 4) {
        throw e;
      }
      await sleep(500 * attempt);
    }
  }
  const [end, sepLength] = headerEnd(raw);
  const head = Array.from(raw.subarray(0, end), b => String.fromCharCode(b)).join("");
  const eol = head.includes("\r\n") ? "\r\n" : "\n";
  const domain = /@([^>\s]+)>/.exec(/^message-id:.*$/im.exec(head)?.[0] ?? "")?.[1] ?? "schedule-send.invalid";
  const kept = [];
  let skipping = false;
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (!skipping) {
        kept.push(line);
      }
      continue;
    }
    const name = line.split(":", 1)[0].trim().toLowerCase();
    skipping =
      name === SEND_AT_HEADER.toLowerCase() ||
      name === "message-id" ||
      name === "date" ||
      name.startsWith("x-mozilla-status") ||
      name === "x-mozilla-keys";
    if (!skipping) {
      kept.push(line);
    }
  }
  const newHead = [
    `Date: ${ScheduleTime.mailDate(sendAt)}`,
    ...(forServer ? [`${SEND_AT_HEADER}: ${new Date(sendAt).toISOString()}`] : []),
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    ...kept,
  ].join(eol);
  const headBytes = Uint8Array.from(newHead, c => c.charCodeAt(0) & 0xff);
  const separator = sepLength === 4 ? "\r\n\r\n" : eol + eol;
  const file = new File([headBytes, separator, raw.subarray(end + sepLength)], "scheduled.eml", { type: "message/rfc822" });
  // A folder that was only just created on an IMAP server can need a moment.
  let imported;
  for (let attempt = 1; ; attempt++) {
    try {
      imported = await messenger.messages.import(file, folderId, { read: true });
      break;
    } catch (e) {
      console.warn(`Schedule Send: filing into Scheduled failed (try ${attempt})`, e);
      if (attempt >= 4) {
        throw e;
      }
      await sleep(1000 * attempt);
    }
  }
  // Remove the original. On IMAP a just-saved draft can be between ids for a
  // few seconds (the old id is gone, the new one isn't findable yet), so keep
  // looking until it's gone; otherwise a copy would be left behind in Drafts.
  for (let attempt = 1; ; attempt++) {
    const found = await copiesInSource();
    const targets = found.length ? found : attempt === 1 ? [message] : [];
    let removed = false;
    for (const original of targets) {
      try {
        await deleteMessage(original.id);
        removed = true;
      } catch (e) {
        // Not there under this id (any more); look again.
      }
    }
    if (removed) {
      break;
    }
    if (attempt >= 8) {
      console.warn("Schedule Send: could not remove the original draft", message.headerMessageId);
      break;
    }
    await sleep(500 * attempt);
  }
  return imported;
}

// ---------------------------------------------------------------------------
// Sending

let processing = null;
function processDue() {
  // Collapse overlapping triggers (two alarms firing together) into one run.
  processing ??= runDue().finally(() => {
    processing = null;
  });
  return processing;
}

async function runDue() {
  const { due, waiting } = await serialized(async () => {
    const list = await loadEntries();
    const now = Date.now();
    const ready = list.filter(e => e.status === "scheduled" && e.sendAt <= now);
    // Emails your server sends are only tracked here, never sent by Thunderbird.
    const picked = ready.filter(e => !e.openTabId && e.sender !== "server");
    const open = ready.filter(e => e.openTabId && !e.notifiedOpen);
    const handedOff = ready.filter(e => e.sender === "server" && !e.openTabId && e.sendAt + SERVER_HANDOFF_MS <= now);
    for (const e of picked) {
      // Mark first, so a message is never picked up twice.
      e.status = "sending";
      e.startedAt = now;
    }
    for (const e of open) {
      e.notifiedOpen = true;
    }
    if (picked.length || open.length || handedOff.length) {
      await saveEntries(list.filter(e => !handedOff.includes(e)));
    } else {
      await updateAlarms(list);
    }
    return { due: picked, waiting: open };
  });

  for (const entry of waiting) {
    notify("Scheduled email is open", `${subjectOf(entry)} is due, but it's open for editing. It will be sent when you close it.`);
  }
  for (const entry of due.sort((a, b) => a.sendAt - b.sendAt)) {
    await sendEntry(entry);
  }
}

// Add-ons can only send an email from a compose window, so a due email is
// opened in one and sent from there. Keep the window out of the way as well as
// possible by minimizing it the moment it opens.
let openingToSend = 0;
messenger.windows.onCreated.addListener(win => {
  // This early, a compose window can still report itself as "unknown".
  if (openingToSend > 0 && (win.type === "messageCompose" || win.type === "unknown")) {
    minimize(win.id);
  }
});

function minimize(windowId) {
  return messenger.windows.update(windowId, { state: "minimized" }).catch(() => {});
}

// If Thunderbird asks something before sending (an attachment reminder, for
// example), the question would stay hidden in the minimized window. If sending
// hasn't finished after this long, show the window again.
const SHOW_IF_STUCK_MS = 20 * 1000;

const SEND_FORMATS = ["auto", "plaintext", "html", "both"]; // by nsIMsgCompSendFormat value
const PRIORITIES = ["highest", "high", "normal", "low", "lowest"]; // X-Priority 1 to 5

/**
 * The send settings saved with a scheduled email: read receipt, delivery status
 * notification, vCard, Send Format and priority, as compose details. A compose
 * window that opens the email as a new message (the only way an add-on can
 * reopen it to send) would otherwise reset them to the identity's defaults.
 */
async function savedSendSettings(messageId) {
  const raw = new Uint8Array(await (await messenger.messages.getRaw(messageId, { data_format: "File" })).arrayBuffer());
  const [end] = headerEnd(raw);
  const head = Array.from(raw.subarray(0, end), b => String.fromCharCode(b))
    .join("")
    .replace(/\r?\n[ \t]+/g, " ");
  const header = name => new RegExp(`^${name}:(.*)$`, "im").exec(head)?.[1].trim() ?? "";
  // "internal/draft; vcard=0; receipt=1; DSN=0; uuencode=0; attachmentreminder=0; deliveryformat=1"
  const info = {};
  for (const [, key, value] of header("X-Mozilla-Draft-Info").matchAll(/([\w-]+)=(\d+)/g)) {
    info[key.toLowerCase()] = Number(value);
  }
  const settings = {};
  if ("receipt" in info) {
    settings.returnReceipt = info.receipt > 0;
  }
  if ("dsn" in info) {
    settings.deliveryStatusNotification = info.dsn === 1;
  }
  if ("vcard" in info) {
    settings.attachVCard = info.vcard === 1;
  }
  if (SEND_FORMATS[info.deliveryformat]) {
    settings.deliveryFormat = SEND_FORMATS[info.deliveryformat];
  }
  const priority = PRIORITIES[Number(/^(\d)/.exec(header("X-Priority"))?.[1]) - 1];
  if (priority) {
    settings.priority = priority;
  }
  return settings;
}

async function sendEntry(entry) {
  let copy = null;
  try {
    copy = await findScheduled(entry);
  } catch (e) {
    console.error("Schedule Send: draft lookup failed", e);
  }
  if (!copy) {
    // Moved out of its folder or deleted: that cancels it.
    await takeEntry(e => e.id === entry.id);
    await tellReplyReminder({ type: "cancelled", messageIds: idsOfEntry(entry) });
    notify("Scheduled email not sent", `${subjectOf(entry)} was moved out of ${waitsIn(entry)} or deleted, so it wasn't sent.`);
    return;
  }

  let settings = {};
  try {
    settings = await savedSendSettings(copy.id);
  } catch (e) {
    // Still send it on time, with the identity's default settings.
    console.warn("Schedule Send: could not read the email's send settings", e);
  }

  let tab;
  try {
    // Only the window opened right here is minimized, never one you open yourself.
    // It opens with the identity chosen when scheduling (otherwise Thunderbird
    // would use the default identity), so the email goes out from that address,
    // and with the settings saved with the email.
    openingToSend++;
    try {
      tab = await messenger.compose.beginNew(copy.id, {
        ...(entry.identityId ? { identityId: entry.identityId } : {}),
        ...settings,
      });
    } finally {
      openingToSend--;
    }
    await minimize(tab.windowId);
    await updateEntry(entry.id, { composeTabId: tab.id });
    // Reply Reminder: this window is ours, so the reminder set when the email
    // was scheduled applies to it, not "Remind on for every new email".
    await tellReplyReminder({ type: "sending", tabId: tab.id, messageIds: idsOfEntry(entry) });

    // Default mode: sends now if online, otherwise queues it in the Outbox.
    const showIfStuck = setTimeout(() => {
      messenger.windows.update(tab.windowId, { state: "normal", focused: true }).catch(() => {});
    }, SHOW_IF_STUCK_MS);
    let result;
    try {
      result = await messenger.compose.sendMessage(tab.id);
    } finally {
      clearTimeout(showIfStuck);
    }
    if (!confirmedSent(result)) {
      throw new Error(NOT_CONFIRMED);
    }
    await finishEntry(e => e.id === entry.id, result.mode, false);
  } catch (error) {
    // Show the window again, so you see Thunderbird's error and can send by hand.
    if (tab) {
      messenger.windows.update(tab.windowId, { state: "normal", focused: true }).catch(() => {});
    }
    await failEntry(e => e.id === entry.id, error?.message || String(error));
  }
}

/** Once Thunderbird confirms a send: forget the schedule and delete the scheduled copy. */
async function finishEntry(match, mode, sentByUser) {
  const entry = await takeEntry(match);
  if (!entry) {
    return;
  }
  for (const headerId of new Set([entry.headerMessageId, entry.pendingHeaderId])) {
    if (headerId) {
      await deleteCopy(entry, headerId).catch(e => console.error("Schedule Send: could not remove the draft", e));
    }
  }
  if (sentByUser) {
    return;
  }
  if (mode === "sendLater") {
    notify("Scheduled email queued", `${subjectOf(entry)} is in your Outbox and will go out when Thunderbird is back online.`);
  } else {
    notify("Scheduled email sent", `${subjectOf(entry)} was sent.`);
  }
}

async function failEntry(match, message) {
  const entry = await serialized(async () => {
    const list = await loadEntries();
    const found = list.find(e => match(e) && e.status === "sending");
    if (found) {
      found.status = "failed";
      found.error = message;
      await saveEntries(list);
    }
    return found;
  });
  if (entry) {
    notify(
      "Scheduled email not sent",
      `${subjectOf(entry)} could not be sent (${message}). It is still in ${waitsIn(entry)}.`
    );
  }
}

messenger.compose.onAfterSend.addListener((tab, sendInfo) => {
  if (!confirmedSent(sendInfo)) {
    return failEntry(e => e.composeTabId === tab.id, sendInfo.error || NOT_CONFIRMED);
  }
  // Sent by us (the background page may have been unloaded while it ran), or
  // sent by hand from a scheduled email the user had opened.
  return serialized(async () => (await loadEntries()).find(e => e.openTabId === tab.id)).then(async openedByUser => {
    await finishEntry(e => e.composeTabId === tab.id || e.openTabId === tab.id, sendInfo.mode, Boolean(openedByUser));
    if (openedByUser) {
      await deleteDraftCopies(await takeDraftCopies(tab.id), null);
    }
  });
});

// ---------------------------------------------------------------------------
// Toolbar icon. The manifest's clock picks its own colour from light or dark
// mode. (Not theme_icons: Thunderbird 153 shows those the wrong way round.)
// Light or dark mode doesn't always match the theme, though (a theme can use
// dark icons in dark mode). So for a theme with its own colours, look at the
// theme's actual icon colour and pick the matching clock. (Drawn images can't
// be used: the compose window only loads packaged files.) Built-in themes use
// the manifest's clock.

/** Brightness 0–255 of a theme colour, or null if there is none. */
function brightness(value) {
  if (Array.isArray(value)) {
    const [r, g, b] = value;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const ctx = document.createElement("canvas").getContext("2d");
  ctx.fillStyle = "#808081"; // sentinel: unchanged means the colour didn't parse
  ctx.fillStyle = value.trim();
  const parsed = ctx.fillStyle;
  if (parsed === "#808081") {
    return null;
  }
  const [r, g, b] = parsed.startsWith("#")
    ? [1, 3, 5].map(i => parseInt(parsed.slice(i, i + 2), 16))
    : parsed.match(/[\d.]+/g).map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

async function syncIconWithTheme() {
  try {
    const colors = (await messenger.theme.getCurrent())?.colors ?? null;
    const level = brightness(
      colors?.icons ?? colors?.toolbar_text ?? colors?.bookmark_text ?? colors?.tab_background_text ?? colors?.textcolor
    );
    if (level === null) {
      await messenger.composeAction.setIcon({}); // back to the manifest's clock
      return;
    }
    await messenger.composeAction.setIcon({ path: level > 128 ? "icons/clock-light.svg" : "icons/clock-dark.svg" });
  } catch (e) {
    console.warn("Schedule Send: could not match the icon to the theme", e);
  }
}

messenger.theme.onUpdated.addListener(() => syncIconWithTheme());

// ---------------------------------------------------------------------------
// Popup API

async function popupContext(tabId) {
  let details = null;
  try {
    details = await messenger.compose.getComposeDetails(tabId);
  } catch (e) {
    // Not a compose window.
  }
  const current = await entryForCompose(tabId, details);

  // Forget schedules whose email was deleted or moved away in the meantime
  // (skipping fresh ones: an IMAP move can take a moment to show up).
  for (const e of await loadEntries()) {
    const settled = Date.now() - (e.createdAt ?? 0) > 2 * 60 * 1000;
    const waiting = e.status === "scheduled" || e.status === "failed";
    if (waiting && settled && !e.openTabId && !e.pendingHeaderId && e.id !== current?.id) {
      const copy = await findScheduled(e).catch(() => undefined);
      if (copy === null && (await takeEntry(x => x.id === e.id && x.status === e.status))) {
        await tellReplyReminder({ type: "cancelled", messageIds: idsOfEntry(e) });
      }
    }
  }
  return { entries: await loadEntries(), currentId: current?.id ?? null };
}

messenger.runtime.onMessage.addListener(message => {
  switch (message?.type) {
    case "schedule":
      return scheduleTab(message.tabId, message.sendAt).then(
        entry => ({ ok: true, entry }),
        error => ({ ok: false, error: error?.message || String(error) })
      );
    case "context":
      return popupContext(message.tabId);
    default:
      return undefined;
  }
});

// ---------------------------------------------------------------------------
// Timers and startup

messenger.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM_NEXT || alarm.name === ALARM_TICK) {
    processDue();
  }
});

messenger.runtime.onStartup.addListener(async () => {
  syncIconWithTheme();
  await messenger.storage.local.remove(TAB_DRAFTS_KEY);
  const edited = await serialized(async () => {
    const list = await loadEntries();
    for (const e of list) {
      if (e.status === "sending") {
        // Thunderbird was closed in the middle of sending; don't risk a double send.
        e.status = "failed";
        e.error = "Thunderbird was closed while sending. Check your Sent folder";
      }
      // Compose windows from the last session are gone. An email that was being
      // edited stays blocked ("restart") until its newest copy is filed below.
      delete e.notifiedOpen;
      delete e.composeTabId;
      if (e.pendingHeaderId) {
        e.openTabId = "restart";
      } else {
        delete e.openTabId;
      }
    }
    // Give accounts and the network a minute to come up before sending overdue mail.
    await saveEntries(list, Date.now() + STARTUP_GRACE_MS);
    return list.filter(e => e.pendingHeaderId);
  });
  for (let i = 0; i < edited.length; i++) {
    await closeEditor("restart").catch(e => console.error("Schedule Send: refile failed", e));
  }
});

messenger.runtime.onInstalled.addListener(() => {
  syncIconWithTheme();
  return serialized(async () => updateAlarms(await loadEntries()));
});
