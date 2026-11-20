"""Scheduling must leave no draft copy behind: after an auto-save, a manual save, or when scheduling an existing draft.

Usage: test_drafts.py local|imap  (imap needs the test IMAP server from setup.sh)
"""
import imaplib
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer

from aiosmtpd.controller import Controller

sys.path.insert(0, os.path.dirname(__file__))
import test_local as base  # noqa: E402
from mn import Marionette  # noqa: E402

MODE = sys.argv[1] if len(sys.argv) > 1 else "local"
from paths import work_dir  # noqa: E402

base.WORK = WORK = work_dir(f"drafts-{MODE}")
check, wait_until, rpc = base.check, base.wait_until, base.rpc


def server_subjects(folder):
    """IMAP only: what is really on the server (not deleted)."""
    m = imaplib.IMAP4("127.0.0.1", 1143)
    m.login("user@example.com", "secret")
    out = []
    typ, _ = m.select(folder, readonly=True)
    if typ == "OK":
        _, ids = m.search(None, "UNDELETED")
        for num in ids[0].split():
            _, d = m.fetch(num, "(BODY.PEEK[HEADER.FIELDS (SUBJECT)])")
            out.append(d[0][1].decode().split(":", 1)[1].strip())
    m.logout()
    return out


def reset_imap():
    m = imaplib.IMAP4("127.0.0.1", 1143)
    m.login("user@example.com", "secret")
    m.unsubscribe("Drafts/Scheduled")
    m.delete("Drafts/Scheduled")
    for folder in ("Drafts", "Sent", "INBOX"):
        typ, data = m.select(folder)
        if typ == "OK" and int(data[0]) > 0:
            m.store("1:*", "+FLAGS.SILENT", "(\\Deleted)")
            m.expunge()
    m.logout()


def main():
    shutil.rmtree(WORK, ignore_errors=True)
    profile = os.path.join(WORK, "profile")
    os.makedirs(os.path.join(profile, "extensions"))
    base.build_test_xpi(os.path.join(profile, "extensions", base.EXT_ID + ".xpi"))
    if MODE == "imap":
        reset_imap()
        shutil.copy(os.path.join(base.HARNESS, "user-imap.js"), os.path.join(profile, "user.js"))
    else:
        shutil.copy(os.path.join(base.HARNESS, "user.js"), profile)
        with open(os.path.join(profile, "user.js"), "a") as f:
            f.write('user_pref("extensions.background.idle.enabled", false);\nuser_pref("mail.compose.autosave", false);\n')

    rpc_server = ThreadingHTTPServer(("127.0.0.1", 8765), base.RpcHandler)
    threading.Thread(target=rpc_server.serve_forever, daemon=True).start()
    sink = Controller(base.Sink(), hostname="127.0.0.1", port=2525)
    sink.start()
    proc = subprocess.Popen([base.TB, "--headless", "--marionette", "-remote-allow-system-access", "-no-remote", "-profile", profile],
                            stdout=open(os.path.join(WORK, "tb.log"), "w"), stderr=subprocess.STDOUT, env=dict(os.environ, MOZ_HEADLESS="1"))
    try:
        m = Marionette()
        main_window = m.handles()[0]
        m.switch(main_window)
        if MODE == "imap":
            m.js('const s = MailServices.accounts.getIncomingServer("server3"); s.password = "secret"; s.performExpand(null); return true;')
        wait_until(lambda: rpc("folders"), 60, 1)
        now = lambda: int(time.time() * 1000)

        def tree_subjects(kind):
            tree = rpc("folders")
            if kind == "drafts":
                f = next(f for f in tree if "drafts" in (f["specialUse"] or []) and f["name"] != "Scheduled")
            else:
                f = next((f for f in tree if f["name"] == "Scheduled"), None)
            return [x["subject"] for x in (f or {}).get("messages", [])]

        def where(subject):
            """(copies in Drafts, copies in Scheduled), from the server for IMAP."""
            if MODE == "imap":
                return server_subjects("Drafts").count(subject), server_subjects("Drafts/Scheduled").count(subject)
            return tree_subjects("drafts").count(subject), tree_subjects("scheduled").count(subject)

        def in_compose(subject, js):
            m.switch(main_window)
            return m.js(f"""
              const resolve = arguments[arguments.length - 1];
              for (const w of Services.wm.getEnumerator("msgcompose")) {{
                if (w.document.getElementById("msgSubject").value === arguments[0]) {{
                  Promise.resolve((async () => {{ {js} }})()).then(() => resolve(true), e => resolve(String(e)));
                  return;
                }}
              }}
              resolve(false);
            """, [subject])

        # A1: Thunderbird's own auto-save, then Schedule
        print(f"\n[{MODE}] A1 new email auto-saved by Thunderbird, then scheduled", flush=True)
        t = rpc("newCompose", {"to": ["a@example.org"], "subject": "A1 autosaved", "body": "<p>one</p>"})
        in_compose("A1 autosaved", "w.gContentChanged = true; await w.AutoSave();")
        check("auto-save put a draft in Drafts", wait_until(lambda: where("A1 autosaved")[0] == 1, 20, 1), where("A1 autosaved"))
        rpc("setBody", t["tabId"], "<p>one, edited after the auto-save</p>")
        in_compose("A1 autosaved", "w.gContentChanged = true; await w.AutoSave();")
        time.sleep(2)
        rpc("schedule", t["tabId"], now() + 3600000)
        res = wait_until(lambda: where("A1 autosaved") == (0, 1) and where("A1 autosaved"), 30, 1) or where("A1 autosaved")
        check("after scheduling: none left in Drafts, one in Scheduled", res == (0, 1), res)

        # A2: saved by hand (twice), then Schedule
        print(f"\n[{MODE}] A2 new email saved by hand, then scheduled", flush=True)
        t = rpc("newCompose", {"to": ["b@example.org"], "subject": "A2 saved", "body": "<p>two</p>"})
        in_compose("A2 saved", "await w.SaveAsDraft();")
        time.sleep(2)
        in_compose("A2 saved", "w.gContentChanged = true; await w.SaveAsDraft();")
        check("manual save put a draft in Drafts", wait_until(lambda: where("A2 saved")[0] == 1, 20, 1), where("A2 saved"))
        rpc("schedule", t["tabId"], now() + 3600000)
        res = wait_until(lambda: where("A2 saved") == (0, 1) and where("A2 saved"), 30, 1) or where("A2 saved")
        check("after scheduling: none left in Drafts, one in Scheduled", res == (0, 1), res)

        # A3: an existing draft opened from Drafts, then Schedule
        print(f"\n[{MODE}] A3 existing draft opened from Drafts, then scheduled", flush=True)
        t = rpc("newCompose", {"to": ["c@example.org"], "subject": "A3 existing", "body": "<p>three</p>"})
        in_compose("A3 existing", "await w.SaveAsDraft();")
        wait_until(lambda: where("A3 existing")[0] == 1, 20, 1)
        rpc("closeTab", t["tabId"])
        m.switch(main_window)
        opened = m.js("""
          for (const folder of MailServices.accounts.allFolders) {
            if (!folder.isSpecialFolder(Ci.nsMsgFolderFlags.Drafts, false) || folder.name === "Scheduled") continue;
            for (const hdr of folder.messages) {
              if (hdr.mime2DecodedSubject === "A3 existing") {
                ComposeMessage(Ci.nsIMsgCompType.Draft, Ci.nsIMsgCompFormat.Default, folder, [folder.getUriForMsg(hdr)]);
                return true;
              }
            }
          }
          return false;
        """)
        check("opened the draft from Drafts", opened)
        tab = wait_until(lambda: next((x for x in rpc("composeTabs") if x["subject"] == "A3 existing"), None), 30, 1)
        rpc("schedule", tab["tabId"], now() + 3600000)
        res = wait_until(lambda: where("A3 existing") == (0, 1) and where("A3 existing"), 30, 1) or where("A3 existing")
        check("after scheduling: none left in Drafts, one in Scheduled", res == (0, 1), res)
        check("nothing was sent", not base.sent_mail, [x["subject"] for x in base.sent_mail])
    finally:
        print(f"\n[{MODE}] {len(base.passed)} passed, {len(base.failed)} failed", flush=True)
        for f in base.failed:
            print("  failed:", f)
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        sink.stop()
        rpc_server.shutdown()


if __name__ == "__main__":
    main()
    sys.exit(1 if base.failed else 0)
