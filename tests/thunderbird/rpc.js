/* Test-only: lets the Python test harness call into the background page. Never shipped. */
"use strict";
/* global scheduleTab, loadEntries, popupContext, takeEntry, findCopy, processDue */

const RPC_BASE = "http://127.0.0.1:8765";
const RPC_INSTANCE = crypto.randomUUID();

async function listFolderTree() {
  const out = [];
  const visit = async folder => {
    let page = await messenger.messages.list(folder.id);
    const msgs = [...page.messages];
    while (page.id) {
      page = await messenger.messages.continueList(page.id);
      msgs.push(...page.messages);
    }
    out.push({
      id: folder.id,
      path: folder.path,
      name: folder.name,
      specialUse: folder.specialUse,
      messages: msgs.map(m => ({ subject: m.subject, headerMessageId: m.headerMessageId, date: new Date(m.date).getTime() })),
    });
    for (const sub of await messenger.folders.getSubFolders(folder.id, false)) {
      await visit(sub);
    }
  };
  for (const account of await messenger.accounts.list()) {
    if (account.type === "pop3" || account.type === "imap") {
      for (const f of await messenger.folders.getSubFolders(account.rootFolder.id, false)) {
        if (f.specialUse?.includes("drafts")) {
          await visit(f);
        }
      }
    }
  }
  return out;
}

const RPC_COMMANDS = {
  identities: async () => (await messenger.accounts.list()).find(a => a.type === "pop3" || a.type === "imap").identities.map(i => ({ id: i.id, email: i.email })),
  setSettings: async changes => {
    const settings = (await messenger.storage.local.get("settings")).settings || {};
    await messenger.storage.local.set({ settings: { ...settings, ...changes } });
    return true;
  },
  newCompose: async details => {
    const tab = await messenger.compose.beginNew(details);
    return { tabId: tab.id, windowId: tab.windowId };
  },
  // A new email with a text file attached (attachments can't travel as JSON).
  newComposeWithAttachment: async (details, name, text) => {
    const tab = await messenger.compose.beginNew({ ...details, attachments: [{ file: new File([text], name, { type: "text/plain" }) }] });
    return { tabId: tab.id, windowId: tab.windowId };
  },
  schedule: async (tabId, sendAt) => scheduleTab(tabId, sendAt),
  entries: async () => loadEntries(),
  folders: async () => listFolderTree(),
  composeTabs: async () => {
    const tabs = await messenger.tabs.query({ type: "messageCompose" });
    const out = [];
    for (const t of tabs) {
      const d = await messenger.compose.getComposeDetails(t.id);
      out.push({ tabId: t.id, type: d.type, subject: d.subject, relatedMessageId: d.relatedMessageId ?? null });
    }
    return out;
  },
  setBody: async (tabId, body) => messenger.compose.setComposeDetails(tabId, { body }),
  save: async tabId => {
    const r = await messenger.compose.saveMessage(tabId, { mode: "draft" });
    return r.messages.map(m => m.headerMessageId);
  },
  sendNow: async tabId => {
    const r = await messenger.compose.sendMessage(tabId);
    return { mode: r.mode, headerMessageId: r.headerMessageId ?? null };
  },
  closeTab: async tabId => {
    const tab = await messenger.tabs.get(tabId);
    await messenger.windows.remove(tab.windowId);
    return true;
  },
  context: async tabId => popupContext(tabId),
  // Same as dragging the email from Scheduled back to Drafts.
  cancel: async id => {
    const entry = await takeEntry(e => e.id === id);
    if (!entry || !entry.draftsFolderId || entry.folderId === entry.draftsFolderId) {
      return;
    }
    const copy = await findCopy(entry);
    if (copy && copy.folder?.id !== entry.draftsFolderId) {
      await messenger.messages.move([copy.id], entry.draftsFolderId);
    }
  },
  processDue: async () => processDue(),
  stepSchedule: async (tabId, sendAt) => {
    const log = [];
    const step = async (name, fn) => {
      try { const v = await fn(); log.push([name, "ok", JSON.stringify(v)?.slice(0, 160)]); return v; }
      catch (e) { log.push([name, "FAILED", String(e?.message || e)]); throw new Error(JSON.stringify(log)); }
    };
    try {
      const saved = await step("saveMessage", () => messenger.compose.saveMessage(tabId, { mode: "draft" }));
      const draft = saved.messages[0];
      const target = await step("scheduledFolderFor", () => scheduledFolderFor(draft.folder));
      const raw = await step("getRaw", async () => (await messenger.messages.getRaw(draft.id, { data_format: "File" })).size);
      await step("import plain copy", () => messenger.messages.import(new File(["Subject: probe\r\nMessage-ID: <p1@x>\r\n\r\nhi\r\n"], "p.eml"), target.id, { read: true }));
      await step("fileWithSendTime", () => fileWithSendTime(draft, sendAt, target.id, true));
    } catch (e) { return e.message; }
    return JSON.stringify(log);
  },
  moveToDrafts: async subject => {
    const tree = await listFolderTree();
    const sched = tree.find(f => f.name === "Scheduled");
    const drafts = tree.find(f => f.specialUse?.includes("drafts"));
    const page = await messenger.messages.list(sched.id);
    const m = page.messages.find(x => x.subject === subject);
    await messenger.messages.move([m.id], drafts.id);
    return true;
  },
  popupSmoke: async () => {
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    await messenger.storage.local.set({ settings: { dateFormat: "d-mon" } });
    const tab = await messenger.compose.beginNew({ to: ["p@example.org"], subject: "Popup smoke" });
    await sleep(800);
    const opened = await messenger.composeAction.openPopup({ windowId: tab.windowId });
    let view = null;
    for (let i = 0; i < 40 && !view; i++) {
      view = messenger.extension.getViews({ type: "popup" }).find(v => v.document.getElementById("time-today")?.textContent);
      if (!view) await sleep(250);
    }
    if (!view) return { opened, error: "popup did not render" };
    const doc = view.document;
    const out = { opened, todayDate: doc.getElementById("date-today").textContent, tomorrowDate: doc.getElementById("date-tomorrow").textContent };
    out.todayTipAttr = doc.getElementById("opt-today").dataset.tip;
    // Hover: Gecko dispatches pointerover on real mouse moves; simulate it.
    doc.getElementById("opt-today").dispatchEvent(new view.PointerEvent("pointerover", { bubbles: true }));
    await sleep(300);
    out.tipBeforeDelay = !doc.getElementById("tip").hidden;
    await sleep(700);
    out.tipAfterDelay = !doc.getElementById("tip").hidden;
    out.tipText = doc.getElementById("tip").textContent;
    // Settings live inside "Pick date & time", left of the Schedule button.
    doc.getElementById("opt-pick").click();
    const toggle = doc.getElementById("settings-toggle").getBoundingClientRect();
    const submit = doc.getElementById("pick-submit").getBoundingClientRect();
    out.settingsLeftOfSchedule = toggle.width > 0 && toggle.right < submit.left && Math.abs(toggle.top - submit.top) < 12;
    doc.getElementById("settings-toggle").click();
    out.settingsOpen = !doc.getElementById("settings").hidden;
    doc.querySelector('input[value="dd.mm.yyyy"]').click();
    await sleep(300);
    out.saved = (await messenger.storage.local.get("settings")).settings;
    out.tomorrowAfter = doc.getElementById("date-tomorrow").textContent;
    out.noAccidentalSubmit = doc.getElementById("status").hidden && (await messenger.tabs.query({ type: "messageCompose" })).some(t => t.id === tab.id);
    await messenger.windows.remove(tab.windowId);
    return out;
  },
};

(async function rpcLoop() {
  for (;;) {
    let cmd = null;
    try {
      cmd = await (await fetch(`${RPC_BASE}/next?i=${RPC_INSTANCE}`)).json();
    } catch (e) {
      await new Promise(r => setTimeout(r, 500));
      continue;
    }
    if (!cmd) {
      continue;
    }
    let result;
    try {
      result = { ok: true, value: (await RPC_COMMANDS[cmd.name](...(cmd.args || []))) ?? null };
    } catch (e) {
      result = { ok: false, error: String(e?.message || e), stack: String(e?.stack || "") };
    }
    try {
      await fetch(`${RPC_BASE}/result`, { method: "POST", body: JSON.stringify({ id: cmd.id, ...result }) });
    } catch (e) {
      console.error("rpc result post failed", e);
    }
  }
})();
