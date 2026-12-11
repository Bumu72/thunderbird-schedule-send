"""End-to-end tests for Schedule Send in a real (headless) Thunderbird, with a local account.

Drives Thunderbird through Marionette (opening a scheduled email exactly like a
double-click) and the add-on through a test-only RPC channel, with a local SMTP
server capturing what is actually sent. A due email is sent from a compose
window that the add-on opens minimized; the tests check that window (one per
email, minimized, closed after sending, shown again when sending fails) and
what arrives, including the copy in Sent.
"""
import asyncio
import base64
import email
import email.utils
import json
import mailbox
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import zipfile
from email import policy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from aiosmtpd.controller import Controller

sys.path.insert(0, os.path.dirname(__file__))
from mn import Marionette  # noqa: E402

from paths import ADDON as SRC, TB, THEME_DIR, THEME_ID, work_dir  # noqa: E402

HARNESS = os.path.dirname(os.path.abspath(__file__))
# A 1×1 PNG, for a picture in the text.
PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
EXT_ID = "{0a290503-a759-4cb6-88a9-3ae89045dbe5}"
WORK = work_dir("local")

# --------------------------------------------------------------------------- RPC
commands = queue.Queue()
results = {}
result_events = {}
next_id = [0]
instances = {"latest": None, "seen": set()}


class RpcHandler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        inst = self.path.split("i=")[-1]
        if inst not in instances["seen"]:
            instances["seen"].add(inst)
            instances["latest"] = inst
        cmd = None
        end = time.time() + 15
        # Only the newest background page gets commands; requests left over from
        # a page that was unloaded just return empty.
        while cmd is None and time.time() < end and instances["latest"] == inst:
            try:
                cmd = commands.get(timeout=0.5)
            except queue.Empty:
                pass
        if cmd is not None and instances["latest"] != inst:
            commands.put(cmd)
            cmd = None
        try:
            self._send(cmd)
        except (BrokenPipeError, ConnectionResetError):
            # The add-on dropped this request (e.g. its page reloaded): hand the
            # command to its next request instead of losing it.
            if cmd is not None:
                commands.put(cmd)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        results[body["id"]] = body
        result_events[body["id"]].set()
        try:
            self._send(True)
        except (BrokenPipeError, ConnectionResetError):
            pass


def rpc(name, *args, timeout=90):
    next_id[0] += 1
    cid = next_id[0]
    result_events[cid] = threading.Event()
    commands.put({"id": cid, "name": name, "args": list(args)})
    if not result_events[cid].wait(timeout):
        raise TimeoutError(f"rpc {name} timed out")
    res = results.pop(cid)
    if not res["ok"]:
        raise RuntimeError(f"rpc {name} failed: {res['error']}\n{res.get('stack', '')}")
    return res["value"]


# --------------------------------------------------------------------------- SMTP
sent_mail = []


class Sink:
    async def handle_DATA(self, server, session, envelope):
        msg = email.message_from_bytes(envelope.content, policy=policy.default)
        if "slow" in str(msg["subject"]).lower():
            await asyncio.sleep(25)  # a send that takes longer than the add-on waits before showing the window
        body = msg.get_body(preferencelist=("html", "plain"))
        sent_mail.append({"subject": msg["subject"], "to": msg["to"], "from": msg["from"],
                          "body": body.get_content() if body else "", "at": time.time(),
                          "msg": msg, "mail_from": envelope.mail_from, "rcpt": list(envelope.rcpt_tos)})
        return "250 OK"


# --------------------------------------------------------------------------- helpers
passed, failed = [], []


def check(name, cond, detail=""):
    (passed if cond else failed).append(name)
    print(("  PASS " if cond else "  FAIL ") + name + (f"  [{detail}]" if detail and not cond else ""), flush=True)


def wait_until(fn, timeout, interval=0.5):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(interval)
    return fn()


def scheduled_folder(tree):
    return next((f for f in tree if f["name"] == "Scheduled"), None)


def drafts_folder(tree):
    return next((f for f in tree if "drafts" in (f["specialUse"] or [])), None)


def subjects(folder):
    return sorted(m["subject"] for m in (folder or {}).get("messages", []))


def mails_with(subject):
    return [m for m in sent_mail if m["subject"] == subject]


def structure(msg):
    """The MIME tree as nested content types, e.g. ["multipart/mixed", [...], "text/plain"]."""
    if msg.is_multipart():
        return [msg.get_content_type(), *[structure(p) for p in msg.iter_parts()]]
    return msg.get_content_type()


def sent_folder_copies(profile, subject):
    path = os.path.join(profile, "Mail", "localhost", "Sent")
    if not os.path.exists(path):
        return []
    return [m for m in mailbox.mbox(path, factory=lambda f: email.message_from_binary_file(f, policy=policy.default))
            if m["subject"] == subject]


def entry_for(subject):
    return next((e for e in rpc("entries") if e["subject"] == subject), None)


def build_test_xpi(path):
    build = os.path.join(WORK, "build")
    shutil.rmtree(build, ignore_errors=True)
    shutil.copytree(SRC, build, ignore=shutil.ignore_patterns("dist", "tests", "__pycache__", ".git", "README.md", "build.sh"))
    shutil.copy(os.path.join(HARNESS, "rpc.js"), build)
    m = json.load(open(os.path.join(build, "manifest.json")))
    m["background"]["scripts"].append("rpc.js")
    m["content_security_policy"] = {"extension_pages": "script-src 'self';"}
    json.dump(m, open(os.path.join(build, "manifest.json"), "w"), indent=2)
    with zipfile.ZipFile(path, "w") as z:
        for root, _, files in os.walk(build):
            for f in files:
                z.write(os.path.join(root, f), os.path.relpath(os.path.join(root, f), build))


# --------------------------------------------------------------------------- main
def main():
    shutil.rmtree(WORK, ignore_errors=True)
    profile = os.path.join(WORK, "profile")
    os.makedirs(os.path.join(profile, "extensions"))
    build_test_xpi(os.path.join(profile, "extensions", EXT_ID + ".xpi"))
    with zipfile.ZipFile(os.path.join(profile, "extensions", THEME_ID + ".xpi"), "w") as z:
        for f in os.listdir(THEME_DIR):
            z.write(os.path.join(THEME_DIR, f), f)
    shutil.copy(os.path.join(HARNESS, "user.js"), profile)
    with open(os.path.join(profile, "user.js"), "a") as f:
        # Keep the background page alive for the RPC channel; suspension is
        # forced explicitly where it matters.
        f.write('user_pref("extensions.background.idle.enabled", false);\n')
        f.write('user_pref("mail.compose.autosave", false);\n')

    server = ThreadingHTTPServer(("127.0.0.1", 8765), RpcHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    smtp = Controller(Sink(), hostname="127.0.0.1", port=2525)
    smtp.start()

    log = open(os.path.join(WORK, "tb.log"), "w")
    proc = subprocess.Popen([TB, "--headless", "--marionette", "-remote-allow-system-access", "-no-remote", "-profile", profile],
                            stdout=log, stderr=subprocess.STDOUT, env=dict(os.environ, MOZ_HEADLESS="1"))
    try:
        m = Marionette()
        main_window = m.handles()[0]
        m.switch(main_window)

        def bg(action):
            m.switch(main_window)
            return m.js(f"""
              const resolve = arguments[arguments.length - 1];
              const {{ ExtensionParent }} = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs");
              const ext = ExtensionParent.GlobalManager.getExtension("{EXT_ID}");
              Promise.resolve(ext.{action}()).then(() => resolve(ext._backgroundState ?? "?"), e => resolve(String(e)));
            """)

        def fresh_background():
            before = instances["latest"]
            state = bg("wakeupBackground")
            wait_until(lambda: instances["latest"] != before or state == "running" and before is not None, 10)
            return state

        def open_as_draft(header_id):
            """Exactly what a double-click on the message in Drafts › Scheduled does."""
            m.switch(main_window)
            return m.js("""
              for (const folder of MailServices.accounts.allFolders) {
                if (folder.name !== "Scheduled") continue;
                const hdr = folder.msgDatabase.getMsgHdrForMessageID(arguments[0]);
                if (hdr) {
                  ComposeMessage(Ci.nsIMsgCompType.Draft, Ci.nsIMsgCompFormat.Default, folder, [folder.getUriForMsg(hdr)]);
                  return folder.URI;
                }
              }
              return null;
            """, [header_id])

        def compose_tab_for(subject):
            return wait_until(lambda: next((t for t in rpc("composeTabs") if t["subject"] == subject), None), 20)

        # Record every compose window's state (minimized/normal) while it's open.
        m.js("""
          const names = { 1: "maximized", 2: "minimized", 3: "normal", 4: "fullscreen" };
          window.__composeStates = [];
          let seq = 0;
          const record = (w, id, when) => {
            try {
              window.__composeStates.push({ id, when, subject: w.document.getElementById("msgSubject")?.value ?? "",
                                            state: names[w.windowState] ?? String(w.windowState) });
            } catch (e) {}
          };
          Services.ww.registerNotification({
            observe(w, topic) {
              if (topic !== "domwindowopened") return;
              w.addEventListener("load", () => {
                if (w.document.documentElement.getAttribute("windowtype") !== "msgcompose") return;
                const id = ++seq;
                record(w, id, "load");
                w.addEventListener("sizemodechange", () => record(w, id, "change"));
                w.addEventListener("unload", () => record(w, id, "close"), { once: true });
              }, { once: true });
            },
          });
          return true;
        """)

        def compose_windows(subject):
            """How many compose windows with this subject have been open (and closed or not)."""
            m.switch(main_window)
            records = m.js("return window.__composeStates;")
            open_now = m.js("""
              return [...Services.wm.getEnumerator("msgcompose")].map(w => w.document.getElementById("msgSubject").value);
            """)
            closed = {r["id"] for r in records if r["when"] == "close" and r["subject"] == subject}
            return len(closed) + open_now.count(subject)

        def send_window(subject):
            """How sending this email used compose windows: (windows with this subject so far, including
            the one it was written in; whether one of them was minimized; how many are still open)."""
            m.switch(main_window)
            records = m.js("return window.__composeStates;")
            ids = {r["id"] for r in records if r["subject"] == subject}
            minimized = any(r["state"] == "minimized" for r in records if r["id"] in ids)
            open_now = m.js("""
              return [...Services.wm.getEnumerator("msgcompose")].map(w => w.document.getElementById("msgSubject").value);
            """)
            return compose_windows(subject), minimized, open_now.count(subject)

        def window_state(subject):
            """windowState of the open compose window with this subject (3 = normal, 2 = minimized), or None."""
            m.switch(main_window)
            return m.js("""
              for (const w of Services.wm.getEnumerator("msgcompose")) {
                if (w.document.getElementById("msgSubject").value === arguments[0]) return w.windowState;
              }
              return null;
            """, [subject])

        ids = wait_until(lambda: rpc("identities"), 30)
        if os.environ.get("POPUPONLY"):
            r = rpc("popupSmoke")
            print("popup smoke:", json.dumps(r, indent=1, ensure_ascii=False))
            check("popup renders with the saved format", r.get("tomorrowDate", "").count(" ") == 2 and "," not in r.get("tomorrowDate", "x,"), r)
            check("tooltip text set", "random time between" in (r.get("todayTipAttr") or ""), r.get("todayTipAttr"))
            check("tooltip waits, then shows", r.get("tipBeforeDelay") is False and r.get("tipAfterDelay") is True, r)
            check("setting saved", r.get("saved") == {"dateFormat": "dd.mm.yyyy"}, r.get("saved"))
            check("Settings sits left of Schedule, same row", r.get("settingsLeftOfSchedule") is True, r)
            check("using Settings doesn't schedule anything", r.get("noAccidentalSubmit") is True, r)
            check("rows use the new format", re.match(r"^\w+ \d\d\.\d\d\.\d{4}$", r.get("tomorrowAfter", "")) is not None, r.get("tomorrowAfter"))
            return
        if os.environ.get("ICONONLY"):
            return icon_check(m, main_window, rpc)
        print("identities:", ids, flush=True)
        now = lambda: int(time.time() * 1000)

        # ------------------------------------------------------------ S1/S2
        print("\nS1 schedule a new email -> it waits in Drafts › Scheduled", flush=True)
        t = rpc("newCompose", {"to": ["alice@example.org"], "subject": "S1 basic", "body": "<p>Hello from S1</p>"})
        e1 = rpc("schedule", t["tabId"], now() + 25000)
        tree = rpc("folders")
        sched, drafts = scheduled_folder(tree), drafts_folder(tree)
        check("Scheduled folder created inside Drafts", sched is not None and sched["path"].startswith(drafts["path"] + "/"), json.dumps([f["path"] for f in tree]))
        check("email is in Scheduled", subjects(sched) == ["S1 basic"], subjects(sched))
        check("email is not left in Drafts", "S1 basic" not in subjects(drafts), subjects(drafts))
        check("compose window closed", not any(x["subject"] == "S1 basic" for x in rpc("composeTabs")))
        check("entry points at the Scheduled folder", e1["folderId"] == sched["id"], e1)
        d1 = next((x["date"] for x in sched["messages"] if x["subject"] == "S1 basic"), None)
        check("its date in the folder list is the send time", d1 is not None and d1 // 1000 == e1["sendAt"] // 1000, (d1, e1["sendAt"]))

        # ------------------------------------------------------------ S3 reschedule
        print("\nS3 open a scheduled email (double-click) and reschedule it", flush=True)
        t = rpc("newCompose", {"to": ["bob@example.org"], "subject": "S3 reschedule", "body": "<p>S3</p>"})
        e3 = rpc("schedule", t["tabId"], now() + 10 * 60 * 1000)
        check("opened from Scheduled", open_as_draft(e3["headerMessageId"]) is not None)
        tab3 = compose_tab_for("S3 reschedule")
        check("opens as an editable draft", tab3 and tab3["type"] == "draft", tab3)
        tracked = wait_until(lambda: (entry_for("S3 reschedule") or {}).get("openTabId") == tab3["tabId"], 10)
        check("add-on knows the email is open", tracked)
        ctx = rpc("context", tab3["tabId"])
        check("popup says it's already scheduled", ctx["currentId"] == e3["id"], ctx["currentId"])
        e3b = rpc("schedule", tab3["tabId"], now() + 20 * 60 * 1000)
        tree = rpc("folders")
        check("still exactly one copy in Scheduled", subjects(scheduled_folder(tree)).count("S3 reschedule") == 1, json.dumps([(f["path"], f["specialUse"], subjects(f)) for f in tree]))
        check("no copy left in Drafts", "S3 reschedule" not in subjects(drafts_folder(tree)))
        s3_entries = [e for e in rpc("entries") if e["subject"] == "S3 reschedule"]
        check("one schedule with the new time", len(s3_entries) == 1 and s3_entries[0]["sendAt"] == e3b["sendAt"], s3_entries)
        check("rescheduled email still knows its Drafts folder", s3_entries and s3_entries[0]["draftsFolderId"] == drafts_folder(tree)["id"], s3_entries)

        if os.environ.get("QUICK"):
            print("entries:", json.dumps([(e["subject"], e["folderId"], e["headerMessageId"][:8]) for e in rpc("entries")]))
            return
        # ------------------------------------------------------------ S4 manual send
        print("\nS4 open a scheduled email and send it by hand", flush=True)
        t = rpc("newCompose", {"to": ["carol@example.org"], "subject": "S4 manual", "body": "<p>S4</p>"})
        e4 = rpc("schedule", t["tabId"], now() + 50000)
        open_as_draft(e4["headerMessageId"])
        tab4 = compose_tab_for("S4 manual")
        wait_until(lambda: (entry_for("S4 manual") or {}).get("openTabId") == tab4["tabId"], 10)
        rpc("sendNow", tab4["tabId"])
        check("sent once by hand", wait_until(lambda: len(mails_with("S4 manual")) == 1, 20))
        check("schedule removed", wait_until(lambda: entry_for("S4 manual") is None, 15))
        check("no copy left in Scheduled", wait_until(lambda: "S4 manual" not in subjects(scheduled_folder(rpc("folders"))), 15))

        # ------------------------------------------------------------ S5 edit + save + close (with suspension)
        print("\nS5 open, edit, save, close (background page suspended in between)", flush=True)
        t = rpc("newCompose", {"to": ["dave@example.org"], "subject": "S5 edit", "body": "<p>Original text</p>"})
        e5 = rpc("schedule", t["tabId"], now() + 55000)
        open_as_draft(e5["headerMessageId"])
        tab5 = compose_tab_for("S5 edit")
        wait_until(lambda: (entry_for("S5 edit") or {}).get("openTabId") == tab5["tabId"], 10)
        rpc("setBody", tab5["tabId"], "<p>Edited text</p>")
        print("    background:", bg("terminateBackground"), flush=True)
        # Save through Thunderbird itself (as Ctrl+S would), not through the add-on.
        m.switch(main_window)
        m.js("""
          for (const w of Services.wm.getEnumerator("msgcompose")) {
            if (w.document.getElementById("msgSubject").value === "S5 edit") { w.SaveAsDraft(); return true; }
          }
          return false;
        """)
        time.sleep(3)
        print("    background:", fresh_background(), flush=True)
        pending = (entry_for("S5 edit") or {}).get("pendingHeaderId")
        check("edited copy tracked after save", bool(pending) and pending != e5["headerMessageId"], entry_for("S5 edit"))
        print("    background:", bg("terminateBackground"), flush=True)
        m.switch(main_window)
        m.js("""
          for (const w of Services.wm.getEnumerator("msgcompose")) {
            if (w.document.getElementById("msgSubject").value === "S5 edit") { w.close(); return true; }
          }
          return false;
        """)
        time.sleep(4)
        print("    background:", fresh_background(), flush=True)
        e5b = wait_until(lambda: (lambda e: e if e and not e.get("pendingHeaderId") and not e.get("openTabId") else None)(entry_for("S5 edit")), 20)
        tree = rpc("folders")
        check("after closing: one copy, back in Scheduled", subjects(scheduled_folder(tree)).count("S5 edit") == 1, subjects(scheduled_folder(tree)))
        check("after closing: nothing left in Drafts", "S5 edit" not in subjects(drafts_folder(tree)), subjects(drafts_folder(tree)))
        check("schedule follows the edited copy (re-filed with a fresh Message-ID)", e5b and e5b["headerMessageId"] not in (pending, e5["headerMessageId"]), e5b)

        # ------------------------------------------------------------ S6 due while open
        print("\nS6 due while it's open for editing -> waits until closed", flush=True)
        t = rpc("newCompose", {"to": ["erin@example.org"], "subject": "S6 open when due", "body": "<p>S6</p>"})
        e6 = rpc("schedule", t["tabId"], now() + 6000)
        open_as_draft(e6["headerMessageId"])
        tab6 = compose_tab_for("S6 open when due")
        wait_until(lambda: (entry_for("S6 open when due") or {}).get("openTabId") == tab6["tabId"], 10)
        time.sleep(8)
        rpc("processDue")
        time.sleep(2)
        check("not sent while open", not mails_with("S6 open when due"))
        rpc("closeTab", tab6["tabId"])
        check("sent right after closing", wait_until(lambda: len(mails_with("S6 open when due")) == 1, 30))

        # ------------------------------------------------------------ S7 cancel
        print("\nS7 cancel (as the old popup list did) -> back to Drafts", flush=True)
        t = rpc("newCompose", {"to": ["frank@example.org"], "subject": "S7 cancel", "body": "<p>S7</p>"})
        e7 = rpc("schedule", t["tabId"], now() + 15 * 60 * 1000)
        rpc("cancel", e7["id"])
        tree = rpc("folders")
        check("cancelled email moved back to Drafts", "S7 cancel" in subjects(drafts_folder(tree)) and "S7 cancel" not in subjects(scheduled_folder(tree)))
        check("schedule removed", entry_for("S7 cancel") is None)

        # ------------------------------------------------------------ S8 cancel by moving out
        print("\nS8 drag it out of Scheduled -> cancelled", flush=True)
        t = rpc("newCompose", {"to": ["gina@example.org"], "subject": "S8 moved out", "body": "<p>S8</p>"})
        e8 = rpc("schedule", t["tabId"], now() + 8000)
        rpc("moveToDrafts", "S8 moved out")
        time.sleep(10)
        rpc("processDue")
        time.sleep(3)
        check("not sent after being moved to Drafts", not mails_with("S8 moved out"))
        check("schedule removed", entry_for("S8 moved out") is None)
        check("email kept in Drafts", "S8 moved out" in subjects(drafts_folder(rpc("folders"))))

        # ------------------------------------------------------------ folder list screenshot
        m.switch(main_window)
        m.js("window.resizeTo(1400, 860);")
        m.js("""
          for (const folder of MailServices.accounts.allFolders) {
            if (folder.name === "Scheduled") {
              document.getElementById("tabmail").currentAbout3Pane.displayFolder(folder.URI);
              return true;
            }
          }
          return false;
        """)
        time.sleep(3)
        m.screenshot(os.path.join(WORK, "scheduled-folder.png"))

        # ------------------------------------------------------------ S2 / S5 sends
        print("\nWaiting for S1 and S5 to go out on schedule…", flush=True)
        check("S1 sent on time", wait_until(lambda: len(mails_with("S1 basic")) == 1, 90), [m["subject"] for m in sent_mail])
        check("S1 removed from Scheduled", wait_until(lambda: "S1 basic" not in subjects(scheduled_folder(rpc("folders"))), 15))
        check("S1 was sent from one compose window, opened minimized and closed afterwards",
              wait_until(lambda: send_window("S1 basic") == (2, True, 0), 15), send_window("S1 basic"))
        s1 = mails_with("S1 basic")[0]
        sent_at = email.utils.parsedate_to_datetime(s1["msg"]["date"]).timestamp()
        check("S1 has a fresh Date: the time it was sent", abs(sent_at - s1["at"]) < 60, (s1["msg"]["date"], s1["at"]))
        check("S1 has a new Message-ID", s1["msg"]["message-id"].strip("<>") != e1["headerMessageId"], s1["msg"]["message-id"])
        check("S1 has no draft-only headers", not any(h in s1["msg"] for h in ("X-Mozilla-Draft-Info", "X-Identity-Key", "Fcc", "X-Mozilla-Status")),
              s1["msg"].keys())
        check("S1 copy is in Sent", wait_until(lambda: len(sent_folder_copies(profile, "S1 basic")) == 1, 15))
        check("S5 sent once, with the edited text", wait_until(lambda: len(mails_with("S5 edit")) == 1, 90) and "Edited text" in mails_with("S5 edit")[0]["body"],
              [(x["subject"], x["body"][:60]) for x in mails_with("S5 edit")])
        time.sleep(5)
        check("S4 was not sent a second time", len(mails_with("S4 manual")) == 1)
        check("no nested Scheduled folder", not any(f["path"].count("/Scheduled") > 1 for f in rpc("folders")), [f["path"] for f in rpc("folders")])
        check("nothing sent twice", all(len(mails_with(s)) <= 1 for s in {x["subject"] for x in sent_mail}), [x["subject"] for x in sent_mail])

        # ------------------------------------------------------------ S12 what arrives: format, Bcc, receipt, attachments
        print("\nS12 a formatted email with Bcc, an attachment, a picture and a read receipt, from another identity", flush=True)
        second = next(i["id"] for i in ids if i["email"] == "second@example.com")
        t = rpc("newComposeWithAttachment", {
            "to": ["jo@example.org"], "bcc": ["jo-boss@example.org"], "subject": "S12 rich", "identityId": second,
            "returnReceipt": True,
            "body": f"<p>Look <b>here</b> – ünïcödé: <img src='data:image/png;base64,{PNG}'></p>"}, "notes.txt", "hello notes")
        e12 = rpc("schedule", t["tabId"], now() + 15000)
        check("S12 sent once", wait_until(lambda: len(mails_with("S12 rich")) == 1, 60), [m["subject"] for m in sent_mail])
        s12 = mails_with("S12 rich")[0]
        msg = s12["msg"]
        check("S12 sent from one minimized compose window, closed afterwards",
              wait_until(lambda: send_window("S12 rich") == (2, True, 0), 15), send_window("S12 rich"))
        check("S12 sent from the identity it was scheduled with", s12["mail_from"] == "second@example.com" and "second@example.com" in msg["from"],
              (s12["mail_from"], msg["from"]))
        check("S12 delivered to the Bcc address", sorted(s12["rcpt"]) == ["jo-boss@example.org", "jo@example.org"], s12["rcpt"])
        check("S12 Bcc is hidden from the recipients", "Bcc" not in msg, msg.get("Bcc"))
        check("S12 asks for a read receipt", "second@example.com" in str(msg.get("Disposition-Notification-To")), msg.keys())
        want = ["multipart/mixed", ["multipart/alternative", "text/plain", ["multipart/related", "text/html", "image/png"]], "text/plain"]
        check("S12 has a plain text version, the picture and the attachment, as Thunderbird sends them", structure(msg) == want, structure(msg))
        plain = msg.get_body(preferencelist=("plain",)).get_content()
        check("S12 plain text version reads right", "Look *here* – ünïcödé" in plain, plain)
        copies = wait_until(lambda: sent_folder_copies(profile, "S12 rich"), 15)
        check("S12 copy in Sent keeps the Bcc", copies and "jo-boss@example.org" in str(copies[0].get("Bcc")), copies and copies[0].keys())
        check("S12 removed from Scheduled", wait_until(lambda: "S12 rich" not in subjects(scheduled_folder(rpc("folders"))), 15))
        check("S12 schedule removed", entry_for("S12 rich") is None)

        print("\nS13 a plain email to Bcc only goes out as plain text, to undisclosed recipients", flush=True)
        t = rpc("newCompose", {"bcc": ["kai@example.org"], "subject": "S13 plain", "body": "<p>Just text</p>"})
        rpc("schedule", t["tabId"], now() + 10000)
        check("S13 sent once", wait_until(lambda: len(mails_with("S13 plain")) == 1, 60), [m["subject"] for m in sent_mail])
        msg = mails_with("S13 plain")[0]["msg"]
        check("S13 is plain text only, like Thunderbird sends an unformatted email", structure(msg) == "text/plain" and
              msg.get_param("format") == "flowed", (structure(msg), msg["content-type"]))
        check("S13 says undisclosed-recipients", "undisclosed-recipients" in str(msg["to"]), msg["to"])
        check("S13 sent from one minimized compose window, closed afterwards",
              wait_until(lambda: send_window("S13 plain") == (2, True, 0), 15), send_window("S13 plain"))

        print("\nS16 the email's own send settings survive: Send Format 'HTML only' and High priority", flush=True)
        t = rpc("newCompose", {"to": ["max@example.org"], "subject": "S16 settings", "body": "<p>Only <b>HTML</b>, please</p>",
                               "deliveryFormat": "html", "priority": "high"})
        rpc("schedule", t["tabId"], now() + 10000)
        check("S16 sent once", wait_until(lambda: len(mails_with("S16 settings")) == 1, 60), [m["subject"] for m in sent_mail])
        if mails_with("S16 settings"):
            msg = mails_with("S16 settings")[0]["msg"]
            check("S16 keeps its Send Format: HTML only, no plain text version", structure(msg) == "text/html", structure(msg))
            check("S16 keeps its priority", str(msg.get("X-Priority", "")).startswith("2"), msg.get("X-Priority"))

        # ------------------------------------------------------------ S10 sending takes long
        print("\nS10 sending takes a while -> the window is shown after 20 s (Thunderbird may be asking something), closed once sent", flush=True)
        t = rpc("newCompose", {"to": ["gina@example.org"], "subject": "S10 slow", "body": "<p>S10</p>"})
        rpc("schedule", t["tabId"], now() + 20000)
        check("S10 sent in the end", wait_until(lambda: len(mails_with("S10 slow")) == 1, 150), [m["subject"] for m in sent_mail])
        check("S10 removed from Scheduled", wait_until(lambda: "S10 slow" not in subjects(scheduled_folder(rpc("folders"))), 15))
        check("S10 sent from one compose window, opened minimized and closed afterwards",
              wait_until(lambda: send_window("S10 slow") == (2, True, 0), 15), send_window("S10 slow"))

        # ------------------------------------------------------------ S11 send fails -> email kept, error shown
        print("\nS11 sending fails -> the email stays in Scheduled and Thunderbird's error is shown", flush=True)
        broken = next(i["id"] for i in ids if i["email"] == "broken@example.com")
        t = rpc("newCompose", {"to": ["ivy@example.org"], "subject": "S11 fails", "body": "<p>S11</p>", "identityId": broken})
        rpc("schedule", t["tabId"], now() + 15000)

        def read_error_messages():
            """Thunderbird's open alerts, dismissed the way a person would (OK)."""
            texts = []
            for h in m.handles():
                try:
                    m.switch(h)
                    m.js("return 1;")
                except RuntimeError as e:
                    if "no such window" in str(e):
                        continue  # closed in the meantime
                    if "unexpected alert open" not in str(e):
                        raise
                    texts.append(str(e))
            m.switch(main_window)
            return texts or None

        # Thunderbird 140 reports the failed send at once. Thunderbird 153 only
        # once its "Sending of the message failed" message is dismissed.
        alerts = []

        def failed_or_dismissed():
            if (entry_for("S11 fails") or {}).get("status") == "failed":
                return True
            alerts.extend(read_error_messages() or [])
            return None

        wait_until(failed_or_dismissed, 150)
        check("S11 marked as not sent", wait_until(lambda: (entry_for("S11 fails") or {}).get("status") == "failed", 60), entry_for("S11 fails"))
        error = (entry_for("S11 fails") or {}).get("error", "")
        check("S11 keeps a reason for the notification", bool(error), error)
        check("S11's compose window stays open and is shown again, so you see Thunderbird's error and can send by hand",
              wait_until(lambda: compose_windows("S11 fails") == 2 and window_state("S11 fails") == 3, 15),
              (compose_windows("S11 fails"), window_state("S11 fails")))
        check("S11 is still in Scheduled", "S11 fails" in subjects(scheduled_folder(rpc("folders"))))
        check("S11 was not sent", not mails_with("S11 fails"))
        if not alerts:
            alerts = wait_until(read_error_messages, 15) or []
        check("Thunderbird's 'sending failed' message is there to read", any("Sending of the message failed" in a for a in alerts),
              [a[:160] for a in alerts])

        t = rpc("newCompose", {"to": ["hal@example.org"], "subject": "S10 mine", "body": "<p>mine</p>"})
        m.switch(main_window)
        own = m.js("""
          for (const w of Services.wm.getEnumerator("msgcompose")) {
            if (w.document.getElementById("msgSubject").value === "S10 mine") return w.windowState;
          }
          return null;
        """)
        check("a compose window you open yourself isn't minimized", own == 3, own)
        rpc("closeTab", t["tabId"])

        # ------------------------------------------------------------ S15 offline -> Outbox
        print("\nS15 Thunderbird is offline at send time -> the email waits in the Outbox", flush=True)
        t = rpc("newCompose", {"to": ["lee@example.org"], "bcc": ["lee-bcc@example.org"], "subject": "S15 offline",
                               "body": "<p>off <i>line</i></p>", "identityId": second})
        rpc("schedule", t["tabId"], now() + 12000)
        m.switch(main_window)
        m.js("Services.io.offline = true; return true;")  # (the test channel is offline too until it's back)
        outbox_js = """
          const outbox = MailServices.accounts.localFoldersServer.rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Queue);
          return outbox ? [...outbox.messages].map(h => h.mime2DecodedSubject) : [];
        """
        queued = wait_until(lambda: "S15 offline" in m.js(outbox_js), 60)
        check("S15 waits in the Outbox", queued, m.js(outbox_js))
        check("S15 not sent while offline", not mails_with("S15 offline"))
        # Back online. Thunderbird would ask "send your unsent messages now?";
        # answer it for good with the setting "Send automatically".
        m.js('Services.prefs.setIntPref("offline.send.unsent_messages", 1); Services.io.offline = false; return true;')
        check("S15 schedule done", wait_until(lambda: entry_for("S15 offline") is None, 20), entry_for("S15 offline"))
        check("S15 removed from Scheduled", "S15 offline" not in subjects(scheduled_folder(rpc("folders"))))
        check("S15 sent once Thunderbird is back online", wait_until(lambda: len(mails_with("S15 offline")) == 1, 30))
        if mails_with("S15 offline"):
            s15 = mails_with("S15 offline")[0]
            check("S15 went out from its own identity, Bcc delivered and hidden",
                  s15["mail_from"] == "second@example.com" and "lee-bcc@example.org" in s15["rcpt"] and "Bcc" not in s15["msg"],
                  (s15["mail_from"], s15["rcpt"], s15["msg"].keys()))
            check("S15 has no Outbox-only headers", not any(h in s15["msg"] for h in ("X-Identity-Key", "X-Mozilla-Draft-Info", "Fcc")),
                  s15["msg"].keys())

        # ------------------------------------------------------------ S14 OpenPGP set up
        print("\nS14 an identity with OpenPGP set up: Thunderbird's compose window decides about signing", flush=True)
        pgp = next(i["id"] for i in ids if i["email"] == "pgp@example.com")
        t = rpc("newCompose", {"to": ["max@example.org"], "subject": "S14 not signed", "body": "<p>S14</p>", "identityId": pgp})
        rpc("schedule", t["tabId"], now() + 10000)
        # Set up "OpenPGP" only now: without a real key, the compose window can't save the draft.
        m.switch(main_window)
        m.js("""MailServices.accounts.allIdentities.find(i => i.email === "pgp@example.com")
                  .setUnicharAttribute("openpgp_key_id", "0123456789ABCDEF"); return true;""")
        check("S14 not signed: sent", wait_until(lambda: len(mails_with("S14 not signed")) == 1, 60))
        check("S14 not signed: sent from one minimized compose window, closed afterwards",
              wait_until(lambda: send_window("S14 not signed") == (2, True, 0), 15), send_window("S14 not signed"))

        icon_check(m, main_window, rpc)

        # Last, as the made-up key can't really sign: the compose window tries to.
        m.switch(main_window)
        m.js("""MailServices.accounts.allIdentities.find(i => i.email === "pgp@example.com").setUnicharAttribute("openpgp_key_id", ""); return true;""")
        t = rpc("newCompose", {"to": ["max@example.org"], "subject": "S14 signed", "body": "<p>S14</p>", "identityId": pgp})
        rpc("schedule", t["tabId"], now() + 10000)
        m.switch(main_window)
        m.js("""const i = MailServices.accounts.allIdentities.find(i => i.email === "pgp@example.com");
                i.setUnicharAttribute("openpgp_key_id", "0123456789ABCDEF"); i.signMail = true; return true;""")
        check("S14 signed by default: left to its compose window, which does the signing", wait_until(lambda: compose_windows("S14 signed") == 2, 60),
              compose_windows("S14 signed"))
    finally:
        print(f"\n{len(passed)} passed, {len(failed)} failed", flush=True)
        for f in failed:
            print("  failed:", f)
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        smtp.stop()
        server.shutdown()


def icon_check(m, main_window, rpc):
    if True:
        print("\nS9 Schedule icon follows the theme", flush=True)
        m.switch(main_window)
        m.js("""
          const resolve = arguments[arguments.length - 1];
          const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
          AddonManager.getAddonByID(arguments[0]).then(a => a.enable()).then(() => resolve(true));
        """, [THEME_ID])
        time.sleep(3)
        t = rpc("newCompose", {"to": ["x@example.org"], "subject": "S9 icon"})
        time.sleep(2)
        for h in m.handles():
            m.switch(h)
            if m.js('return document.getElementById("msgSubject")?.value ?? null;') == "S9 icon":
                break
        icon = m.js("""
          const b = document.querySelector('.webextension-action');
          const img = b.querySelector('.toolbarbutton-icon');
          return { css: getComputedStyle(b).listStyleImage, width: img?.getBoundingClientRect().width ?? 0 };
        """)
        text = json.load(open(os.path.join(THEME_DIR, "manifest.json")))["theme"]["colors"]["toolbar_text"].lstrip("#")
        light_text = sum(int(text[i:i + 2], 16) * w for i, w in ((0, 0.299), (2, 0.587), (4, 0.114))) > 128
        want = "clock-light.svg" if light_text else "clock-dark.svg"
        check(f"theme's icon colour picks {want}", want in icon["css"], icon["css"][:140])
        check("icon is displayed", icon["width"] >= 16, icon["width"])
        time.sleep(2)
        probe = m.js("""
          const b = document.querySelector('.webextension-action');
          const img = b.querySelector('.toolbarbutton-icon');
          const cs = getComputedStyle(img);
          const r = img.getBoundingClientRect();
          return { tag: img.localName, src: img.getAttribute('src'), lsi: cs.listStyleImage.slice(0, 50), opacity: cs.opacity, visibility: cs.visibility,
                   display: cs.display, rect: [r.x, r.y, r.width, r.height], buttonOpacity: getComputedStyle(b).opacity, disabled: b.disabled,
                   label: b.label, classes: b.className };
        """)
        print("    icon element:", probe, flush=True)
        el = m.cmd("WebDriver:FindElement", {"using": "css selector", "value": ".webextension-action"})["value"]
        shot = m.cmd("WebDriver:TakeScreenshot", {"id": list(el.values())[0], "full": False, "hash": False})
        open(os.path.join(WORK, "button.png"), "wb").write(base64.b64decode(shot["value"]))
        m.js("window.resizeTo(1100, 360);")
        time.sleep(1)
        m.screenshot(os.path.join(WORK, "compose-theme.png"))
        m.switch(main_window)
        m.js("window.resizeTo(1400, 860);")
        time.sleep(1)
        m.screenshot(os.path.join(WORK, "main-theme.png"))
        # Back to Thunderbird's default theme: the packaged light/dark icons return.
        m.js("""
          const resolve = arguments[arguments.length - 1];
          const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
          AddonManager.getAddonByID("default-theme@mozilla.org").then(a => a ? a.enable() : null).then(() => resolve(true), e => resolve(String(e)));
        """)
        time.sleep(3)
        for h in m.handles():
            m.switch(h)
            if m.js('return document.getElementById("msgSubject")?.value ?? null;') == "S9 icon":
                break
        css = m.js("return getComputedStyle(document.querySelector('.webextension-action')).listStyleImage.slice(0, 120);")
        # 1.7.2: the packaged icon is icons/clock.svg, which picks its own colour.
        check("default theme brings back the packaged icon", "/icons/clock.svg" in css, css)


if __name__ == "__main__":
    main()
    sys.exit(1 if failed else 0)
