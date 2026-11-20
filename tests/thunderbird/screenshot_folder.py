"""Screenshot of Drafts › Scheduled with realistic send times (cards and table view)."""
import datetime as dt
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from zoneinfo import ZoneInfo

from aiosmtpd.controller import Controller

sys.path.insert(0, os.path.dirname(__file__))
import test_local as base  # noqa: E402
from mn import Marionette  # noqa: E402

from paths import work_dir  # noqa: E402

base.WORK = WORK = work_dir("screenshot")
rpc, wait_until = base.rpc, base.wait_until
BERLIN = ZoneInfo("Europe/Berlin")


def at(days, hour, minute):
    d = dt.datetime.now(BERLIN).date() + dt.timedelta(days=days)
    return int(dt.datetime(d.year, d.month, d.day, hour, minute, tzinfo=BERLIN).timestamp() * 1000)


def main():
    shutil.rmtree(WORK, ignore_errors=True)
    profile = os.path.join(WORK, "profile")
    os.makedirs(os.path.join(profile, "extensions"))
    base.build_test_xpi(os.path.join(profile, "extensions", base.EXT_ID + ".xpi"))
    shutil.copy(os.path.join(base.HARNESS, "user.js"), profile)
    rpc_server = ThreadingHTTPServer(("127.0.0.1", 8765), base.RpcHandler)
    threading.Thread(target=rpc_server.serve_forever, daemon=True).start()
    sink = Controller(base.Sink(), hostname="127.0.0.1", port=2525)
    sink.start()
    proc = subprocess.Popen([base.TB, "--headless", "--marionette", "-remote-allow-system-access", "-no-remote", "-profile", profile],
                            stdout=open(os.path.join(WORK, "tb.log"), "w"), stderr=subprocess.STDOUT,
                            env=dict(os.environ, MOZ_HEADLESS="1", TZ="Europe/Berlin"))
    try:
        m = Marionette()
        main_window = m.handles()[0]
        wait_until(lambda: rpc("folders"), 60, 1)
        plan = [
            ("Invoice November", "billing@example.org", at(4, 10, 23)),
            ("Re: Kickoff agenda for next week", "team@example.org", at(1, 10, 8)),
            ("Quarterly numbers", "ana@example.org", at(0, 10, 17)),
        ]
        for subject, to, send_at in plan:
            t = rpc("newCompose", {"to": [to], "subject": subject, "body": "<p>Hello</p>"})
            rpc("schedule", t["tabId"], send_at)
            wait_until(lambda: not any(x["subject"] == subject for x in rpc("composeTabs")), 30, 1)
        # A normal draft too, so Drafts isn't empty
        rpc("newCompose", {"to": ["sam@example.org"], "subject": "Notes (not scheduled)", "body": "<p>x</p>"})
        tab = wait_until(lambda: next((x for x in rpc("composeTabs") if x["subject"].startswith("Notes")), None), 30, 1)
        rpc("save", tab["tabId"])
        rpc("closeTab", tab["tabId"])
        m.switch(main_window)
        m.js("window.resizeTo(1180, 520);")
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
        m.screenshot(os.path.join(WORK, "scheduled-cards.png"))
        print(m.js("""
          const about3Pane = document.getElementById("tabmail").currentAbout3Pane;
          about3Pane.threadPane.updateThreadView("table");
          return true;
        """))
        time.sleep(2)
        m.screenshot(os.path.join(WORK, "scheduled-table.png"))
        print("entries:", [(e["subject"], dt.datetime.fromtimestamp(e["sendAt"] / 1000, BERLIN).isoformat()) for e in rpc("entries")])
    finally:
        proc.terminate()
        try:
            proc.wait(10)
        except subprocess.TimeoutExpired:
            proc.kill()
        sink.stop()
        rpc_server.shutdown()


if __name__ == "__main__":
    main()
