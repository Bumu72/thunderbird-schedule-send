"""Full chain: Thunderbird (IMAP account on local Dovecot) + add-on in "My server" mode + the server script.

Needs the test IMAP server from setup.sh on 127.0.0.1:1143 (user@example.com / secret).
"""
import email
import email.policy
import email.utils
import imaplib
import os
import shutil
import subprocess
import sys
import threading
import time
import zipfile
from datetime import datetime, timezone
from http.server import ThreadingHTTPServer

from aiosmtpd.controller import Controller
from aiosmtpd.smtp import AuthResult, LoginPassword

sys.path.insert(0, os.path.dirname(__file__))
import test_local as base  # noqa: E402
from mn import Marionette  # noqa: E402

from paths import SERVER_SCRIPT as SCRIPT, work_dir  # noqa: E402

base.WORK = WORK = work_dir("imap-server")
EXT_ID = base.EXT_ID
check, wait_until, rpc = base.check, base.wait_until, base.rpc
USER, PASSWORD = "user@example.com", "secret"

server_mail = []


class ServerSink:
    async def handle_DATA(self, server, session, envelope):
        msg = email.message_from_bytes(envelope.content, policy=email.policy.default)
        body = msg.get_body(preferencelist=("html", "plain"))
        server_mail.append({"subject": msg["subject"], "rcpt": list(envelope.rcpt_tos), "body": body.get_content() if body else "",
                            "headers": list(msg.keys())})
        return "250 OK"


def auth(server, session, envelope, mechanism, data):
    return AuthResult(success=isinstance(data, LoginPassword) and data.password == PASSWORD.encode())


def imap():
    m = imaplib.IMAP4("127.0.0.1", 1143)
    m.login(USER, PASSWORD)
    return m


def reset_mailbox():
    m = imap()
    m.unsubscribe("Drafts/Scheduled")
    m.delete("Drafts/Scheduled")
    for folder in ("Drafts", "Sent", "INBOX"):
        typ, data = m.select(folder)
        if typ == "OK" and int(data[0]) > 0:
            m.store("1:*", "+FLAGS.SILENT", "(\\Deleted)")
            m.expunge()
    m.logout()


dates = {}


def folder_messages(folder):
    """[(subject, send_at_header, body_text)] for non-deleted messages on the IMAP server."""
    m = imap()
    typ, data = m.select(folder, readonly=True)
    out = []
    if typ == "OK":
        _, ids = m.search(None, "UNDELETED")
        for num in ids[0].split():
            _, d = m.fetch(num, "(BODY.PEEK[])")
            msg = email.message_from_bytes(d[0][1], policy=email.policy.default)
            body = msg.get_body(preferencelist=("html", "plain"))
            out.append((str(msg["Subject"]), msg["X-Schedule-Send-At"], body.get_content() if body else ""))
            dates[str(msg["Subject"])] = email.utils.parsedate_to_datetime(msg["Date"]).timestamp() if msg["Date"] else None
    m.logout()
    return out


def subjects(folder):
    return [s for s, _, _ in folder_messages(folder)]


def run_server_script():
    cfg = os.path.join(WORK, "server.ini")
    with open(cfg, "w") as f:
        f.write(f"""[general]
timezone = Europe/Berlin
state_dir = {WORK}/server-state
[account test]
username = {USER}
password = {PASSWORD}
imap_host = 127.0.0.1
imap_port = 1143
imap_security = none
smtp_host = 127.0.0.1
smtp_port = 2526
smtp_security = none
""")
    r = subprocess.run([sys.executable, SCRIPT, "--config", cfg], capture_output=True, text=True, timeout=120)
    if r.returncode:
        print(r.stdout, r.stderr)
    return r


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def main():
    shutil.rmtree(WORK, ignore_errors=True)
    profile = os.path.join(WORK, "profile")
    os.makedirs(os.path.join(profile, "extensions"))
    base.build_test_xpi(os.path.join(profile, "extensions", EXT_ID + ".xpi"))
    shutil.copy(os.path.join(base.HARNESS, "user-imap.js"), os.path.join(profile, "user.js"))
    reset_mailbox()

    rpc_server = ThreadingHTTPServer(("127.0.0.1", 8765), base.RpcHandler)
    threading.Thread(target=rpc_server.serve_forever, daemon=True).start()
    tb_sink = Controller(base.Sink(), hostname="127.0.0.1", port=2525)
    tb_sink.start()
    srv_sink = Controller(ServerSink(), hostname="127.0.0.1", port=2526, authenticator=auth, auth_require_tls=False)
    srv_sink.start()

    proc = subprocess.Popen([base.TB, "--headless", "--marionette", "-remote-allow-system-access", "-no-remote", "-profile", profile],
                            stdout=open(os.path.join(WORK, "tb.log"), "w"), stderr=subprocess.STDOUT, env=dict(os.environ, MOZ_HEADLESS="1"))
    try:
        m = Marionette()
        main_window = m.handles()[0]
        m.switch(main_window)
        m.js("""
          const server = MailServices.accounts.getIncomingServer("server3");
          server.password = "secret";
          server.performExpand(null);
          return true;
        """)
        tree = wait_until(lambda: rpc("folders"), 60, 1)
        check("Thunderbird sees the IMAP Drafts folder", any("drafts" in (f["specialUse"] or []) for f in tree), tree)
        rpc("setSettings", {"sender": "server"})
        now = lambda: int(time.time() * 1000)
        if os.environ.get("STEPS"):
            t = rpc("newCompose", {"to": ["a@example.org"], "bcc": ["hidden@example.org"], "subject": "Steps", "body": "<p>x</p>"})
            for row in __import__("json").loads(rpc("stepSchedule", t["tabId"], now() + 600000)):
                print("   ", row)
            return
        if os.environ.get("FIRSTMOVE"):
            t = rpc("newCompose", {"to": ["a@example.org"], "subject": "First move", "body": "<p>x</p>"})
            try:
                print("schedule ->", rpc("schedule", t["tabId"], now() + 600000).get("folderId"))
            except Exception as e:
                print("schedule failed:", str(e)[:200])
            print("server Scheduled:", subjects("Drafts/Scheduled"), "| Drafts:", subjects("Drafts"))
            return
        if os.environ.get("LOCALONLY"):
            rpc("setSettings", {"sender": "local"})
            t = rpc("newCompose", {"to": ["frank@example.org"], "subject": "LOCAL imap", "body": "<p>x</p>"})
            rpc("schedule", t["tabId"], now() + 15000)
            time.sleep(40)
            m.switch(main_window)
            print("offline:", m.js("return Services.io.offline;"))
            print("entries:", rpc("entries"))
            print("tb sink:", [x["subject"] for x in base.sent_mail])
            print("outbox:", m.js("""
              const f = MailServices.accounts.localFoldersServer.rootFolder.getFolderWithFlags(Ci.nsMsgFolderFlags.Queue);
              return f ? [...f.messages].map(h => h.subject) : "no outbox";"""))
            return

        def open_as_draft(header_id):
            m.switch(main_window)
            return m.js("""
              for (const folder of MailServices.accounts.allFolders) {
                if (folder.name !== "Scheduled" || folder.server.type !== "imap") continue;
                const hdr = folder.msgDatabase.getMsgHdrForMessageID(arguments[0]);
                if (hdr) {
                  ComposeMessage(Ci.nsIMsgCompType.Draft, Ci.nsIMsgCompFormat.Default, folder, [folder.getUriForMsg(hdr)]);
                  return folder.URI;
                }
              }
              return null;
            """, [header_id])

        def compose_window(subject, action):
            m.switch(main_window)
            return m.js(f"""
              for (const w of Services.wm.getEnumerator("msgcompose")) {{
                if (w.document.getElementById("msgSubject").value === arguments[0]) {{ {action}; return true; }}
              }}
              return false;
            """, [subject])

        def compose_tab(subject):
            return wait_until(lambda: next((t for t in rpc("composeTabs") if t["subject"] == subject), None), 30)

        def entry(subject):
            return next((e for e in rpc("entries") if e["subject"] == subject), None)

        def drafts_noinferiors(on):
            """What Proton Mail Bridge does: Drafts can't have subfolders (\\Noinferiors). Returns canCreateSubfolders."""
            m.switch(main_window)
            return m.js("""
              const drafts = MailServices.accounts.getIncomingServer("server3").rootFolder.getChildNamed("Drafts");
              if (arguments[0]) drafts.setFlag(Ci.nsMsgFolderFlags.ImapNoinferiors);
              else drafts.clearFlag(Ci.nsMsgFolderFlags.ImapNoinferiors);
              return drafts.canCreateSubfolders;
            """, [on])

        def server_folders():
            box = imap()
            _, data = box.list()
            box.logout()
            return [line.decode().split(' "/" ')[-1].strip('"') for line in data if line]

        # ---------------------------------------------------------------- SV0
        print("\nSV0 an account that allows no folder inside Drafts (like Proton Mail Bridge): Thunderbird sends it, from Drafts", flush=True)
        check("SV0 setup: Drafts can't have subfolders", drafts_noinferiors(True) is False)
        t = rpc("newCompose", {"to": ["pat@example.org"], "subject": "SV0 no folder", "body": "<p>Sent from Drafts</p>"})
        at0 = now() + 60000
        e0 = rpc("schedule", t["tabId"], at0)
        drafts_noinferiors(False)
        check("SV0 is scheduled for Thunderbird to send, not the server", e0.get("sender") == "local", e0)
        check("SV0 waits in Drafts", e0.get("folderId") == e0.get("draftsFolderId"), e0)
        sv0 = wait_until(lambda: [x for x in folder_messages("Drafts") if x[0] == "SV0 no folder"], 20, 1)
        check("SV0 is in Drafts on the server, without a send-time header", len(sv0) == 1 and sv0[0][1] is None, sv0)
        check("SV0 no Scheduled folder was created", "Drafts/Scheduled" not in server_folders(), server_folders())

        # ---------------------------------------------------------------- SV1
        print("\nSV1 schedule with 'My server': the draft carries the time, Thunderbird doesn't send", flush=True)
        t = rpc("newCompose", {"to": ["alice@example.org"], "bcc": ["hidden@example.org"], "subject": "SV1 server", "body": "<p>Sent by the server</p>"})
        at1 = now() + 75000
        e1 = rpc("schedule", t["tabId"], at1)
        check("entry is a server entry", e1.get("sender") == "server", e1)
        msgs = wait_until(lambda: folder_messages("Drafts/Scheduled"), 20, 1)
        check("draft on the IMAP server in Drafts/Scheduled", [s for s, _, _ in msgs] == ["SV1 server"], msgs)
        check("draft carries X-Schedule-Send-At", msgs and msgs[0][1] == iso(at1), msgs and msgs[0][1])
        check("not left in Drafts", "SV1 server" not in subjects("Drafts"))
        check("Date on the server is the send time", int(dates.get("SV1 server") or 0) == at1 // 1000, (dates.get("SV1 server"), at1))

        # ---------------------------------------------------------------- SV2 edit while open
        print("\nSV2 open it, edit, save, close: paused while open, edited copy goes back with its time", flush=True)
        t = rpc("newCompose", {"to": ["bob@example.org"], "subject": "SV2 edit", "body": "<p>Original</p>"})
        at2 = now() + 20 * 60 * 1000
        e2 = rpc("schedule", t["tabId"], at2)
        wait_until(lambda: "SV2 edit" in subjects("Drafts/Scheduled"), 20, 1)
        check("opened from Scheduled", open_as_draft(e2["headerMessageId"]) is not None)
        tab2 = compose_tab("SV2 edit")
        paused = wait_until(lambda: "SV2 edit" not in subjects("Drafts/Scheduled") and "SV2 edit" in subjects("Drafts"), 20, 1)
        check("paused: moved out of Scheduled while open", paused, (subjects("Drafts/Scheduled"), subjects("Drafts")))
        rpc("setBody", tab2["tabId"], "<p>Edited by hand</p>")
        compose_window("SV2 edit", "w.SaveAsDraft()")
        time.sleep(4)
        where = {f: [(s, h) for s, h, _ in folder_messages(f) if s == "SV2 edit"] for f in ("Drafts", "Drafts/Scheduled")}
        print("    after save, copies on the server:", where, flush=True)
        check("no copy with a send time in Scheduled while editing",
              not any(h for _, h in where["Drafts/Scheduled"]), where)
        r = run_server_script()
        check("server sends nothing while it's open", not any(x["subject"] == "SV2 edit" for x in server_mail))
        compose_window("SV2 edit", "w.close()")
        def settled():
            sched = [(s, h, b) for s, h, b in folder_messages("Drafts/Scheduled") if s == "SV2 edit"]
            return sched if sched and all(h for _, h, _ in sched) and "SV2 edit" not in subjects("Drafts") else None
        ok = wait_until(settled, 30, 1) or [(s, h, b) for s, h, b in folder_messages("Drafts/Scheduled") if s == "SV2 edit"]
        check("after closing: exactly one copy back in Scheduled", len(ok) == 1, ok)
        check("…with its send time", ok and ok[0][1] == iso(at2), ok)
        check("…and the edit", ok and "Edited by hand" in ok[0][2], ok)
        check("…and the send time as its Date again", int(dates.get("SV2 edit") or 0) == at2 // 1000, (dates.get("SV2 edit"), at2))
        check("nothing left in Drafts", "SV2 edit" not in subjects("Drafts"), subjects("Drafts"))

        # ---------------------------------------------------------------- SV3 open + close, no edit
        print("\nSV3 open and close without editing: back in Scheduled", flush=True)
        e2b = entry("SV2 edit")
        open_as_draft(e2b["headerMessageId"])
        compose_tab("SV2 edit")
        wait_until(lambda: "SV2 edit" not in subjects("Drafts/Scheduled"), 20, 1)
        compose_window("SV2 edit", "w.close()")
        back = wait_until(lambda: [(s, h) for s, h, _ in folder_messages("Drafts/Scheduled") if s == "SV2 edit"], 30, 1)
        check("back in Scheduled with its time", back == [("SV2 edit", iso(at2))], back)

        # ---------------------------------------------------------------- SV4 reschedule while open
        print("\nSV4 reschedule while open: one copy, new time", flush=True)
        open_as_draft(entry("SV2 edit")["headerMessageId"])
        tab = compose_tab("SV2 edit")
        wait_until(lambda: (entry("SV2 edit") or {}).get("openTabId") == tab["tabId"], 15)
        at4 = now() + 40 * 60 * 1000
        rpc("schedule", tab["tabId"], at4)
        res = wait_until(lambda: [(s, h) for s, h, _ in folder_messages("Drafts/Scheduled") if s == "SV2 edit"], 30, 1)
        time.sleep(2)
        res = [(s, h) for s, h, _ in folder_messages("Drafts/Scheduled") if s == "SV2 edit"]
        check("exactly one copy with the new time", res == [("SV2 edit", iso(at4))], res)
        check("no leftover in Drafts", "SV2 edit" not in subjects("Drafts"), subjects("Drafts"))
        check("one schedule", [e["sendAt"] for e in rpc("entries") if e["subject"] == "SV2 edit"] == [at4])

        # ---------------------------------------------------------------- SV5 cancel
        print("\nSV5 cancel: back to Drafts, the server leaves it alone", flush=True)
        t = rpc("newCompose", {"to": ["carol@example.org"], "subject": "SV5 cancel", "body": "<p>x</p>"})
        e5 = rpc("schedule", t["tabId"], now() + 30000)
        wait_until(lambda: "SV5 cancel" in subjects("Drafts/Scheduled"), 20, 1)
        rpc("cancel", e5["id"])
        check("moved to Drafts", wait_until(lambda: "SV5 cancel" in subjects("Drafts") and "SV5 cancel" not in subjects("Drafts/Scheduled"), 20, 1))

        # ---------------------------------------------------------------- SV1 due
        print("\nSV1 due: Thunderbird stays quiet, the server sends it", flush=True)
        while now() < at1 + 15000:
            time.sleep(1)
        rpc("processDue")
        time.sleep(3)
        check("Thunderbird did not send it", not base.mails_with("SV1 server"), [x["subject"] for x in base.sent_mail])
        run_server_script()
        sv1 = [x for x in server_mail if x["subject"] == "SV1 server"]
        check("server sent it once", len(sv1) == 1, server_mail)
        check("Bcc delivered but hidden", sv1 and "hidden@example.org" in sv1[0]["rcpt"] and "Bcc" not in sv1[0]["headers"], sv1)
        check("no Thunderbird-internal headers", sv1 and not [h for h in sv1[0]["headers"] if h.lower().startswith(("x-mozilla", "x-identity", "x-account", "x-schedule", "fcc"))], sv1 and sv1[0]["headers"])
        check("removed from Scheduled", "SV1 server" not in subjects("Drafts/Scheduled"))
        check("copy in Sent", "SV1 server" in subjects("Sent"))
        check("cancelled SV5 not sent", not any(x["subject"] == "SV5 cancel" for x in server_mail))
        run_server_script()
        check("a second run sends nothing more", len([x for x in server_mail if x["subject"] == "SV1 server"]) == 1)

        print("\nSV0 due: Thunderbird sent it from Drafts, the server didn't", flush=True)
        check("SV0 sent once, by Thunderbird", wait_until(lambda: len(base.mails_with("SV0 no folder")) == 1, 60, 1),
              [x["subject"] for x in base.sent_mail])
        check("SV0 not sent by the server", not any(x["subject"] == "SV0 no folder" for x in server_mail))
        check("SV0 removed from Drafts", wait_until(lambda: "SV0 no folder" not in subjects("Drafts"), 30, 1), subjects("Drafts"))
        check("SV0 copy in Sent", wait_until(lambda: "SV0 no folder" in subjects("Sent"), 30, 1), subjects("Sent"))

        # ---------------------------------------------------------------- SV6 due while open
        print("\nSV6 becomes due while open: waits, then the server sends it after closing", flush=True)
        t = rpc("newCompose", {"to": ["erin@example.org"], "subject": "SV6 open when due", "body": "<p>x</p>"})
        e6 = rpc("schedule", t["tabId"], now() + 20000)
        wait_until(lambda: "SV6 open when due" in subjects("Drafts/Scheduled"), 20, 1)
        open_as_draft(e6["headerMessageId"])
        compose_tab("SV6 open when due")
        wait_until(lambda: "SV6 open when due" not in subjects("Drafts/Scheduled"), 20, 1)
        time.sleep(22)
        run_server_script()
        check("not sent while open", not any(x["subject"] == "SV6 open when due" for x in server_mail))
        compose_window("SV6 open when due", "w.close()")
        wait_until(lambda: "SV6 open when due" in subjects("Drafts/Scheduled"), 30, 1)
        run_server_script()
        check("sent by the server after closing", len([x for x in server_mail if x["subject"] == "SV6 open when due"]) == 1, server_mail)

        # ---------------------------------------------------------------- local mode still works on IMAP
        print("\nLocal mode on IMAP: no header, Thunderbird sends it from one minimized compose window", flush=True)
        rpc("setSettings", {"sender": "local"})
        t = rpc("newCompose", {"to": ["frank@example.org"], "bcc": ["frank-bcc@example.org"], "subject": "LOCAL imap", "body": "<p>x <b>y</b></p>"})
        el = rpc("schedule", t["tabId"], now() + 15000)
        msgs = wait_until(lambda: [x for x in folder_messages("Drafts/Scheduled") if x[0] == "LOCAL imap"], 20, 1)
        check("local-mode draft has no send-time header", msgs and msgs[0][1] is None, msgs)
        # Count compose windows from now on: sending opens exactly one, minimized.
        m.switch(main_window)
        m.js("""
          window.__composeOpened = 0;
          window.__composeMinimized = 0;
          Services.ww.registerNotification({ observe(w, topic) {
            if (topic === "domwindowopened") w.addEventListener("load", () => {
              if (w.document.documentElement.getAttribute("windowtype") !== "msgcompose") return;
              window.__composeOpened++;
              const seen = () => { if (w.windowState === 2) window.__composeMinimized++; };
              seen();
              w.addEventListener("sizemodechange", seen);
            }, { once: true });
          } });
          return true;
        """)
        check("Thunderbird sent it on time", wait_until(lambda: len(base.mails_with("LOCAL imap")) == 1, 30, 1))
        opened = m.js("return [window.__composeOpened, window.__composeMinimized > 0];")
        check("one compose window opened to send it, minimized", opened == [1, True], opened)
        sent = base.mails_with("LOCAL imap")
        check("Bcc delivered and hidden", sent and "frank-bcc@example.org" in sent[0]["rcpt"] and "Bcc" not in sent[0]["msg"], sent and sent[0]["rcpt"])
        check("removed from Scheduled", wait_until(lambda: "LOCAL imap" not in subjects("Drafts/Scheduled"), 30, 1))
        check("copy in the IMAP Sent folder", wait_until(lambda: "LOCAL imap" in subjects("Sent"), 30, 1), subjects("Sent"))
        check("no copy left in Drafts", "LOCAL imap" not in subjects("Drafts"), subjects("Drafts"))
        run_server_script()
        check("server didn't send it too", not any(x["subject"] == "LOCAL imap" for x in server_mail))
    finally:
        print(f"\n{len(base.passed)} passed, {len(base.failed)} failed", flush=True)
        for f in base.failed:
            print("  failed:", f)
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        tb_sink.stop()
        srv_sink.stop()
        rpc_server.shutdown()


if __name__ == "__main__":
    main()
    sys.exit(1 if base.failed else 0)
