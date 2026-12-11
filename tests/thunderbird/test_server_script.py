"""Tests for schedule_send_server.py against the test IMAP server from setup.sh (127.0.0.1:1143) and an AUTH-requiring SMTP server."""
import email
import email.policy
import imaplib
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from datetime import datetime, timedelta, timezone

from aiosmtpd.controller import Controller
from aiosmtpd.smtp import AuthResult, LoginPassword

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from paths import SERVER_SCRIPT as SCRIPT, work_dir  # noqa: E402

WORK = work_dir("server-script")
USER, PASSWORD = "user@example.com", "secret"

received = []
behaviour = {"mode": "ok", "delay": 0, "fail_count": 0}


class Handler:
    async def handle_RCPT(self, server, session, envelope, address, rcpt_options):
        if address.startswith("reject"):
            return "550 5.1.1 No such user"
        envelope.rcpt_tos.append(address)
        return "250 OK"

    async def handle_DATA(self, server, session, envelope):
        if behaviour["delay"]:
            time.sleep(behaviour["delay"])
        if behaviour["mode"] == "tempfail" and behaviour["fail_count"] > 0:
            behaviour["fail_count"] -= 1
            return "451 4.3.0 Try again later"
        if behaviour["mode"] == "reject":
            return "554 5.7.1 Message rejected as spam"
        received.append({"from": envelope.mail_from, "rcpt": list(envelope.rcpt_tos), "data": envelope.content})
        return "250 OK"


def authenticator(server, session, envelope, mechanism, auth_data):
    ok = isinstance(auth_data, LoginPassword) and auth_data.login == USER.encode() and auth_data.password == PASSWORD.encode()
    return AuthResult(success=ok)


smtp = Controller(Handler(), hostname="127.0.0.1", port=2526, authenticator=authenticator, auth_require_tls=False)
smtp.start()


def config(password=PASSWORD, smtp_port=2526):
    path = os.path.join(WORK, "config.ini")
    with open(path, "w") as f:
        f.write(f"""[general]
timezone = Europe/Berlin
state_dir = {WORK}/state

[account test]
username = {USER}
password = {password}
imap_host = 127.0.0.1
imap_port = 1143
imap_security = none
smtp_host = 127.0.0.1
smtp_port = {smtp_port}
smtp_security = none
""")
    return path


def run(*extra, password=PASSWORD, smtp_port=2526, background=False):
    cmd = [sys.executable, SCRIPT, "--config", config(password, smtp_port), *extra]
    if background:
        return subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return subprocess.run(cmd, capture_output=True, text=True, timeout=120)


def imap():
    m = imaplib.IMAP4("127.0.0.1", 1143)
    m.login(USER, PASSWORD)
    return m


def reset_mailbox():
    m = imap()
    for name in ("Drafts/Scheduled",):
        m.create(name)
    for folder in ("Drafts/Scheduled", "Drafts", "Sent", "INBOX"):
        typ, data = m.select(folder)
        if typ == "OK" and int(data[0]) > 0:
            m.store("1:*", "+FLAGS.SILENT", "(\\Deleted)")
            m.expunge()
    m.logout()


def draft(subject, when, to="Alice <alice@example.org>", bcc="hidden@example.org", encrypted=False, folder="Drafts/Scheduled", cc="carol@example.org", message_id=True):
    stamp = when.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z") if when else None
    boundary = "------------b0undary"
    headers = [
        "From: Test User <user@example.com>",
        "X-Mozilla-Draft-Info: internal/draft; vcard=0; receipt=0; DSN=0; uuencode=0;",
        " attachmentreminder=0; deliveryformat=0",
        "X-Identity-Key: id1",
        "X-Account-Key: account1",
        "Fcc: imap://user%40example.com@127.0.0.1/Sent",
        "Date: Thu, 19 Nov 2026 08:00:00 +0100",
        *([f"Message-ID: <{abs(hash((subject, str(when))))}@example.com>"] if message_id else []),
        "MIME-Version: 1.0",
        "User-Agent: Mozilla Thunderbird",
        "Content-Language: en-GB",
        f"To: {to}",
    ]
    if cc:
        headers.append(f"Cc: {cc}")
    if bcc:
        headers.append(f"Bcc: {bcc}")
    headers.append(f"Subject: {subject}")
    if stamp:
        headers.append(f"X-Schedule-Send-At: {stamp}")
    if encrypted:
        headers.append('Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="x"')
        body = "--x\r\n\r\nVersion: 1\r\n--x--\r\n"
    else:
        headers.append(f'Content-Type: multipart/mixed; boundary="{boundary}"')
        body = (
            f"--{boundary}\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n"
            "<html><body><p>Hallo, schöne Grüße ✓</p></body></html>\r\n"
            f"--{boundary}\r\nContent-Type: text/plain; charset=UTF-8; name=\"notes.txt\"\r\n"
            "Content-Disposition: attachment; filename=\"notes.txt\"\r\nContent-Transfer-Encoding: base64\r\n\r\n"
            "aGVsbG8gYXR0YWNobWVudA==\r\n"
            f"--{boundary}--\r\n"
        )
    raw = ("\r\n".join(headers) + "\r\n\r\n").encode() + body.encode("utf-8")
    m = imap()
    m.append(folder, "(\\Seen \\Draft)", imaplib.Time2Internaldate(time.time()), raw)
    m.logout()
    return raw


def folder_subjects(folder):
    m = imap()
    m.select(folder, readonly=True)
    _, data = m.search(None, "ALL")
    out = []
    for num in data[0].split():
        _, d = m.fetch(num, "(BODY.PEEK[])")
        msg = email.message_from_bytes(d[0][1], policy=email.policy.default)
        out.append(msg)
    m.logout()
    return out


passed, failed = [], []


def check(name, cond, detail=""):
    (passed if cond else failed).append(name)
    print(("  PASS " if cond else "  FAIL ") + name + (f"   [{detail}]" if detail and not cond else ""), flush=True)


def fresh():
    shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK)
    reset_mailbox()
    received.clear()
    behaviour.update(mode="ok", delay=0, fail_count=0)


now = datetime.now(timezone.utc)
past, future = now - timedelta(minutes=2), now + timedelta(hours=3)

print("1. due draft is sent exactly as written")
fresh()
scheduled_id = email.message_from_bytes(draft("Grüße aus Berlin", past))["Message-ID"]
draft("Later", future)
r = run()
check("run ok", r.returncode == 0, r.stdout + r.stderr)
check("one email delivered", len(received) == 1, len(received))
if received:
    wire = email.message_from_bytes(received[0]["data"], policy=email.policy.default)
    check("envelope has To, Cc and Bcc", sorted(received[0]["rcpt"]) == ["alice@example.org", "carol@example.org", "hidden@example.org"], received[0]["rcpt"])
    check("envelope from is the From address", received[0]["from"] == "user@example.com")
    check("Bcc not in the sent headers", wire["Bcc"] is None)
    leaked = [h for h in wire.keys() if h.lower().startswith(("x-mozilla", "x-identity", "x-account", "fcc", "x-schedule"))]
    check("no internal Thunderbird headers", not leaked, leaked)
    check("Date set at send time", wire["Date"] and "19 Nov 2026 08:00" not in wire["Date"], wire["Date"])
    check("keeps the scheduled draft's Message-ID", wire["Message-ID"] == scheduled_id, (wire["Message-ID"], scheduled_id))
    check("subject intact", wire["Subject"] == "Grüße aus Berlin", wire["Subject"])
    body = wire.get_body(("html",)).get_content()
    check("body intact (UTF-8)", "schöne Grüße ✓" in body, body[:80])
    att = [p for p in wire.iter_attachments()]
    check("attachment intact", len(att) == 1 and att[0].get_content() == "hello attachment")
    check("Thunderbird's User-Agent kept", wire["User-Agent"] == "Mozilla Thunderbird")
sent = folder_subjects("Sent")
check("copy saved in Sent (with Bcc visible to you)", len(sent) == 1 and sent[0]["Bcc"] == "hidden@example.org")
check("…with the same Message-ID", len(sent) == 1 and sent[0]["Message-ID"] == scheduled_id, sent and sent[0]["Message-ID"])
left = [m["Subject"] for m in folder_subjects("Drafts/Scheduled")]
check("sent draft removed, future one kept", left == ["Later"], left)
r = run()
check("second run sends nothing more", len(received) == 1)

print("2. two runs at once (slow server) send only once")
fresh()
draft("Only once", past)
behaviour["delay"] = 3
p1 = run(background=True)
time.sleep(0.5)
p2 = run(background=True)
out1, out2 = p1.communicate(timeout=60)[0], p2.communicate(timeout=60)[0]
check("delivered once", len(received) == 1, len(received))
check("second run noticed the first", "another run is still busy" in (out1 + out2))

print("3. interrupted send is never repeated")
fresh()
raw = draft("Interrupted", past)
mid = email.message_from_bytes(raw)["Message-ID"]
os.makedirs(f"{WORK}/state", exist_ok=True)
stamp = past.astimezone(timezone.utc).replace(microsecond=0)
key = f"{mid}|{datetime.fromisoformat(stamp.strftime('%Y-%m-%dT%H:%M:%S') + '+00:00').isoformat()}"
json.dump({"sends": {key: {"state": "sending", "updated": int(time.time())}}, "login_failed_until": {}}, open(f"{WORK}/state/state.json", "w"))
run()
check("not sent again", len(received) == 0)
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("note in Inbox", any("may not have been sent" in s for s in notes), notes)
check("draft kept", [m["Subject"] for m in folder_subjects("Drafts/Scheduled")] == ["Interrupted"])

print("4. server refuses the message (554) -> note, draft kept, no retries")
fresh()
draft("Spammy", past)
behaviour["mode"] = "reject"
run()
run()
check("nothing delivered", len(received) == 0)
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("one note in Inbox", notes.count("Scheduled email not sent: Spammy") == 1, notes)
check("draft kept", [m["Subject"] for m in folder_subjects("Drafts/Scheduled")] == ["Spammy"])

print("5a. one refused recipient (550) -> others get it, note about the refused one")
fresh()
draft("Bad address", past, to="reject@example.org", bcc=None)
run()
run()
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("delivered to the valid Cc only, once", len(received) == 1 and received[0]["rcpt"] == ["carol@example.org"], received)
check("note names the refused address", notes == ["Some recipients didn't get: Bad address"], notes)

print("5b. every recipient refused -> nothing sent, note, draft kept")
fresh()
draft("All bad", past, to="reject1@example.org", bcc=None, cc=None)
run()
run()
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("nothing delivered", len(received) == 0)
check("one note", notes == ["Scheduled email not sent: All bad"], notes)
check("draft kept", [m["Subject"] for m in folder_subjects("Drafts/Scheduled")] == ["All bad"])

print("6. temporary failure (451) -> retried next minute, sent once")
fresh()
draft("Retry me", past)
behaviour.update(mode="tempfail", fail_count=1)
run()
check("not sent on first try", len(received) == 0)
run()
check("sent on retry", len(received) == 1)
check("no note for a temporary hiccup", not folder_subjects("INBOX"))

print("7. SMTP server unreachable -> 5 tries, then a note")
fresh()
draft("Server down", past)
for _ in range(6):
    run(smtp_port=2599)
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("note after 5 tries", notes == ["Scheduled email not sent: Server down"], notes)
state = json.load(open(f"{WORK}/state/state.json"))
check("marked failed", any(v.get("state") == "failed" and v.get("attempts") == 5 for v in state["sends"].values()), state)

print("8. wrong password -> waits 15 min instead of retrying every minute")
fresh()
draft("Wrong password", past)
r1 = run(password="nope")
r2 = run(password="nope")
check("login failure logged", "IMAP login failed" in r1.stderr + r1.stdout)
check("next run waits", "waiting after a failed login" in r2.stderr + r2.stdout, r2.stderr)

print("9. encrypted draft -> note, kept")
fresh()
draft("Secret", past, encrypted=True)
run()
notes = [m["Subject"] for m in folder_subjects("INBOX")]
check("not sent", len(received) == 0)
check("note explains why", notes == ["Scheduled email not sent: Secret"], notes)

print("10. only Drafts/Scheduled counts; --check and --dry-run")
fresh()
draft("In plain Drafts", past, folder="Drafts")
draft("Planned", future)
r = run("--dry-run")
check("dry run lists it", "Planned" in r.stdout and "waiting" in r.stdout, r.stdout)
r = run("--check")
check("check reports logins", "IMAP login OK" in r.stdout and "SMTP login OK" in r.stdout, r.stdout)
run()
check("draft outside Scheduled ignored", len(received) == 0)

print("11. a draft without a Message-ID gets a fresh one")
fresh()
draft("No ID", past, message_id=False)
run()
wire = email.message_from_bytes(received[0]["data"], policy=email.policy.default) if received else {}
check("sent with a new Message-ID", len(received) == 1 and str(wire["Message-ID"]).endswith("@example.com>"), received and wire["Message-ID"])

print("12. no Scheduled folder yet -> no error")
fresh()
m = imap(); m.delete("Drafts/Scheduled"); m.logout()
r = run()
check("runs fine", r.returncode == 0 and "error" not in (r.stderr + r.stdout).lower(), r.stderr)

smtp.stop()
print(f"\n{len(passed)} passed, {len(failed)} failed")
for f in failed:
    print("  failed:", f)
sys.exit(1 if failed else 0)
