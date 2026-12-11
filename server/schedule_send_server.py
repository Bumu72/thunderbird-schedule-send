#!/usr/bin/env python3
"""Schedule Send – server sender.

Sends the emails you scheduled in Thunderbird even when your computer is off.
Run it every minute from cron. Each run, for every configured account:

  1. logs in over IMAP and opens Drafts › Scheduled,
  2. finds drafts whose "X-Schedule-Send-At" time has come (the Thunderbird
     add-on writes that header when "My server" sends your scheduled emails),
  3. sends each one through the account's SMTP server, exactly as written
     (Bcc recipients get it but aren't shown, internal Thunderbird headers are
     removed, Date is set at send time, the draft's Message-ID is kept),
  4. saves a copy in Sent and deletes the draft.

Safety:
  * A lock file stops two runs from working at the same time.
  * A small state file records each send before and after it happens, so an
    email is never sent twice, even if the server crashes mid-send.
  * If something can't be sent, the draft stays where it is and a short note
    explaining why is put in your Inbox.
  * After a failed login it waits 15 minutes before trying again, so a wrong
    password can't get the account locked.

Only the Python 3 standard library is used (Python 3.9 or newer).

Usage:
  schedule_send_server.py --config /etc/schedule-send.ini           # normal run (cron)
  schedule_send_server.py --config /etc/schedule-send.ini --check   # test logins and folders
  schedule_send_server.py --config /etc/schedule-send.ini --dry-run # show what would be sent
"""

import argparse
import configparser
import email
import email.header
import email.policy
import fcntl
import imaplib
import json
import logging
import os
import re
import smtplib
import socket
import ssl
import sys
import time
import uuid
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import format_datetime, getaddresses, parseaddr

if sys.version_info < (3, 9):
    sys.exit(f"Python 3.9 or newer is needed (this is {sys.version.split()[0]}). "
             "See 'Python is too old' in the server README.")

from zoneinfo import ZoneInfo  # noqa: E402  (after the version check on purpose)

HEADER = "X-Schedule-Send-At"
FOLDER_NAME = "Scheduled"
LOGIN_BACKOFF_SECONDS = 15 * 60
MAX_TEMPORARY_FAILURES = 5

# Headers Thunderbird keeps in drafts for itself; they must not go out.
DROP_HEADERS = {
    HEADER.lower(),
    "bcc",
    "x-identity-key",
    "x-account-key",
    "fcc",
    "return-path",
    "delivered-to",
    "received",
    "date",
    "message-id",
}
DROP_PREFIXES = ("x-mozilla-",)

log = logging.getLogger("schedule-send")


# --------------------------------------------------------------------------- config


class Account:
    def __init__(self, name, section):
        self.name = name
        self.username = section.get("username")
        self.password = section.get("password")
        self.imap_host = section.get("imap_host", "imap.mailbox.org")
        self.imap_port = section.getint("imap_port", 993)
        self.imap_security = section.get("imap_security", "ssl")
        self.smtp_host = section.get("smtp_host", "smtp.mailbox.org")
        self.smtp_port = section.getint("smtp_port", 465)
        self.smtp_security = section.get("smtp_security", "ssl")
        self.smtp_username = section.get("smtp_username", self.username)
        self.smtp_password = section.get("smtp_password", self.password)
        if not self.username or not self.password:
            raise SystemExit(f"[{name}] needs username and password")


def load_config(path):
    parser = configparser.ConfigParser(interpolation=None)
    if not parser.read(path):
        raise SystemExit(f"Can't read config file {path}")
    general = parser["general"] if parser.has_section("general") else {}
    tz = ZoneInfo(general.get("timezone", "Europe/Berlin"))
    state_dir = general.get("state_dir", os.path.expanduser("~/.local/state/schedule-send"))
    accounts = [Account(s.split(" ", 1)[1].strip(), parser[s]) for s in parser.sections() if s.startswith("account ")]
    if not accounts:
        raise SystemExit("No [account ...] section in the config file")
    return tz, state_dir, accounts


# --------------------------------------------------------------------------- state


class State:
    """Remembers sends across runs (keyed by Message-ID and scheduled time)."""

    def __init__(self, path):
        self.path = path
        try:
            with open(path) as f:
                self.data = json.load(f)
        except (FileNotFoundError, json.JSONDecodeError):
            self.data = {}
        self.data.setdefault("sends", {})
        self.data.setdefault("login_failed_until", {})

    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self.data, f, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)

    def get(self, key):
        return self.data["sends"].get(key, {})

    def set(self, key, **values):
        entry = self.data["sends"].setdefault(key, {})
        entry.update(values, updated=int(time.time()))
        self.save()

    def prune(self, days=60):
        cutoff = time.time() - days * 86400
        self.data["sends"] = {k: v for k, v in self.data["sends"].items() if v.get("updated", 0) > cutoff}


# --------------------------------------------------------------------------- IMAP helpers


def quote(name):
    return '"' + name.replace("\\", "\\\\").replace('"', '\\"') + '"'


LIST_RE = re.compile(r'\((?P<flags>[^)]*)\)\s+(?P<delim>"(?:[^"\\]|\\.)*"|NIL)\s+(?P<name>.+)$')


def list_folders(imap):
    typ, data = imap.list('""', "*")
    if typ != "OK":
        raise RuntimeError("LIST failed")
    folders = []
    for raw in data:
        if raw is None:
            continue
        if isinstance(raw, tuple):  # literal name
            line, name = raw[0].decode(), raw[1].decode()
            m = LIST_RE.match(line.rstrip() + ' ""')
        else:
            line = raw.decode()
            m = LIST_RE.match(line)
            name = None
        if not m:
            continue
        delim = None if m.group("delim") == "NIL" else m.group("delim")[1:-1].replace("\\\\", "\\")
        if name is None:
            name = m.group("name").strip()
            if name.startswith('"') and name.endswith('"'):
                name = name[1:-1].replace('\\"', '"').replace("\\\\", "\\")
        folders.append({"name": name, "delim": delim, "flags": m.group("flags").lower().split()})
    return folders


def find_folders(imap):
    folders = list_folders(imap)
    names = {f["name"] for f in folders}
    drafts = [f for f in folders if "\\drafts" in f["flags"]] or [
        f for f in folders if f["name"].split(f["delim"] or "/")[-1].lower() == "drafts"
    ]
    scheduled = []
    for d in drafts:
        candidate = f'{d["name"]}{d["delim"] or "/"}{FOLDER_NAME}'
        if candidate in names:
            scheduled.append(candidate)
    sent = next((f["name"] for f in folders if "\\sent" in f["flags"]), None)
    if not sent:
        sent = next((n for n in ("Sent", "INBOX.Sent", "Sent Items", "Sent Messages") if n in names), None)
    inbox = next((f["name"] for f in folders if f["name"].upper() == "INBOX"), "INBOX")
    return scheduled, sent, inbox


def connect_imap(acc):
    if acc.imap_security == "ssl":
        imap = imaplib.IMAP4_SSL(acc.imap_host, acc.imap_port, ssl_context=ssl.create_default_context(), timeout=60)
    else:
        imap = imaplib.IMAP4(acc.imap_host, acc.imap_port, timeout=60)
        if acc.imap_security == "starttls":
            imap.starttls(ssl_context=ssl.create_default_context())
    imap.login(acc.username, acc.password)
    return imap


def connect_smtp(acc):
    if acc.smtp_security == "ssl":
        smtp = smtplib.SMTP_SSL(acc.smtp_host, acc.smtp_port, context=ssl.create_default_context(), timeout=60)
    else:
        smtp = smtplib.SMTP(acc.smtp_host, acc.smtp_port, timeout=60)
        if acc.smtp_security == "starttls":
            smtp.starttls(context=ssl.create_default_context())
    smtp.login(acc.smtp_username, acc.smtp_password)
    return smtp


def fetch(imap, uid, what):
    typ, data = imap.uid("FETCH", uid, what)
    if typ != "OK":
        raise RuntimeError(f"FETCH {uid} failed")
    for part in data:
        if isinstance(part, tuple):
            return part[1]
    return b""


def delete_uid(imap, uid):
    imap.uid("STORE", uid, "+FLAGS.SILENT", "(\\Deleted)")
    if "UIDPLUS" in imap.capabilities:
        imap.uid("EXPUNGE", uid)
    else:
        imap.expunge()


def append(imap, folder, message_bytes, flags="(\\Seen)"):
    imap.append(quote(folder), flags, imaplib.Time2Internaldate(time.time()), message_bytes)


# --------------------------------------------------------------------------- message handling


def split_message(raw):
    """Header block (as text) and body (bytes, untouched), plus the line ending used."""
    for sep, eol in ((b"\r\n\r\n", "\r\n"), (b"\n\n", "\n")):
        i = raw.find(sep)
        if i != -1:
            return raw[:i].decode("latin-1"), raw[i + len(sep):], eol
    return raw.decode("latin-1"), b"", "\r\n"


def header_fields(head):
    """[(name, full raw text of the field incl. folded lines)] in order."""
    fields = []
    for line in re.split(r"\r?\n", head):
        if line[:1] in (" ", "\t") and fields:
            fields[-1] = (fields[-1][0], fields[-1][1] + "\r\n" + line)
        elif ":" in line:
            fields.append((line.split(":", 1)[0].strip(), line))
    return fields


def field_value(fields, name):
    for n, text in fields:
        if n.lower() == name.lower():
            return re.sub(r"\r?\n[ \t]+", " ", text.split(":", 1)[1]).strip()
    return None


def parse_when(value):
    value = value.strip()
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    when = datetime.fromisoformat(value)
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when


def build_outgoing(raw, tz):
    """Returns (wire_bytes, sent_copy_bytes, envelope_from, recipients, subject)."""
    head, body, _ = split_message(raw)
    fields = header_fields(head)
    content_type = (field_value(fields, "Content-Type") or "").lower()
    if "multipart/encrypted" in content_type or "application/pkcs7-mime" in content_type:
        raise PermanentError("the draft is encrypted (Thunderbird's 'encrypt drafts' setting), so the server can't send it")

    sender = parseaddr(field_value(fields, "From") or "")[1]
    if not sender or "@" not in sender:
        raise PermanentError("the draft has no From address")
    recipients = []
    for name in ("To", "Cc", "Bcc"):
        value = field_value(fields, name)
        if value:
            recipients += [addr for _, addr in getaddresses([value]) if "@" in addr]
    recipients = list(dict.fromkeys(recipients))
    if not recipients:
        raise PermanentError("the draft has no recipients")

    now = datetime.now(tz)
    # Keep the Message-ID the add-on gave the scheduled draft: Thunderbird then
    # knows in advance which email went out, so a reminder set on it (with the
    # Reply Reminder add-on) recognises the replies. A draft without a usable
    # one gets a new one.
    msgid = field_value(fields, "Message-ID") or ""
    if not re.fullmatch(r"<[^<>\s@]+@[^<>\s@]+>", msgid):
        msgid = f"<{uuid.uuid4()}@{sender.split('@', 1)[1]}>"
    new = [
        f"Date: {format_datetime(now.replace(microsecond=0))}",
        f"Message-ID: {msgid}",
    ]
    kept = [
        text
        for name, text in fields
        if name.lower() not in DROP_HEADERS and not name.lower().startswith(DROP_PREFIXES)
    ]
    bcc = [text for name, text in fields if name.lower() == "bcc"]

    def assemble(extra):
        out = "\r\n".join(new + kept + extra) + "\r\n\r\n"
        return out.encode("latin-1") + body

    subject = field_value(fields, "Subject") or ""
    return assemble([]), assemble(bcc), sender, recipients, decode_subject(subject)


def decode_subject(subject):
    try:
        return str(email.header.make_header(email.header.decode_header(subject)))
    except Exception:
        return subject


class PermanentError(Exception):
    """Something that won't fix itself by trying again."""


def note_to_inbox(imap, inbox, acc, title, text):
    msg = EmailMessage()
    msg["From"] = f"Schedule Send <{acc.username}>"
    msg["To"] = acc.username
    msg["Subject"] = title
    msg["Date"] = format_datetime(datetime.now(timezone.utc))
    msg.set_content(text)
    try:
        append(imap, inbox, msg.as_bytes(policy=email.policy.SMTP), flags="()")
    except Exception as e:  # never let the note itself break a run
        log.warning("could not put a note in the Inbox: %s", e)


# --------------------------------------------------------------------------- main work


def process_account(acc, tz, state, dry_run=False, check=False):
    until = state.data["login_failed_until"].get(acc.name, 0)
    if until > time.time() and not check:
        log.info("[%s] waiting after a failed login (until %s)", acc.name, time.strftime("%H:%M", time.localtime(until)))
        return
    try:
        imap = connect_imap(acc)
    except (imaplib.IMAP4.error, OSError) as e:
        state.data["login_failed_until"][acc.name] = int(time.time()) + LOGIN_BACKOFF_SECONDS
        state.save()
        log.error("[%s] IMAP login failed: %s", acc.name, e)
        return
    state.data["login_failed_until"].pop(acc.name, None)
    state.save()

    try:
        scheduled, sent_folder, inbox = find_folders(imap)
        if check:
            print(f"[{acc.name}] IMAP login OK. Scheduled folder(s): {scheduled or 'none yet'}; Sent: {sent_folder}")
            try:
                connect_smtp(acc).quit()
                print(f"[{acc.name}] SMTP login OK")
            except (smtplib.SMTPException, OSError) as e:
                print(f"[{acc.name}] SMTP login FAILED: {e}")
        for folder in scheduled:
            process_folder(imap, acc, tz, state, folder, sent_folder, inbox, dry_run or check)
    finally:
        try:
            imap.logout()
        except Exception:
            pass


def process_folder(imap, acc, tz, state, folder, sent_folder, inbox, dry_run):
    typ, _ = imap.select(quote(folder), readonly=dry_run)
    if typ != "OK":
        log.error("[%s] can't open %s", acc.name, folder)
        return
    typ, data = imap.uid("SEARCH", "HEADER", HEADER, '""')
    uids = data[0].split() if typ == "OK" and data and data[0] else []
    now = datetime.now(timezone.utc)
    smtp = None
    try:
        for uid in uids:
            uid = uid.decode()
            head = fetch(imap, uid, f"(BODY.PEEK[HEADER.FIELDS ({HEADER} MESSAGE-ID SUBJECT)])").decode("latin-1")
            fields = header_fields(head)
            try:
                when = parse_when(field_value(fields, HEADER) or "")
            except ValueError:
                log.warning("[%s] uid %s: unreadable %s header", acc.name, uid, HEADER)
                continue
            msgid = field_value(fields, "Message-ID") or f"uid-{uid}"
            subject = decode_subject(field_value(fields, "Subject") or "")
            if dry_run:
                status = "due now" if when <= now else "waiting"
                print(f"  {folder}: '{subject}' at {when.astimezone(tz):%Y-%m-%d %H:%M} ({status})")
                continue
            if when > now:
                continue
            key = f"{msgid}|{when.isoformat()}"
            record = state.get(key)

            if record.get("state") == "sent":
                # Sent earlier, but deleting the draft failed: just tidy up.
                delete_uid(imap, uid)
                continue
            if record.get("state") == "failed":
                continue
            if record.get("state") == "sending":
                # A previous run stopped in the middle of sending. It may or may
                # not have gone out; don't risk sending it twice.
                state.set(key, state="failed")
                note_to_inbox(imap, inbox, acc, f"Scheduled email may not have been sent: {subject}",
                              f'The server was interrupted while sending "{subject}". Please check your Sent folder.\n'
                              f"If it isn't there, open the draft in Drafts › {FOLDER_NAME} and send it yourself.\n")
                continue

            raw = fetch(imap, uid, "(BODY.PEEK[])")
            try:
                wire, sent_copy, sender, recipients, subject = build_outgoing(raw, tz)
            except PermanentError as e:
                state.set(key, state="failed")
                log.error("[%s] '%s' not sent: %s", acc.name, subject, e)
                note_to_inbox(imap, inbox, acc, f"Scheduled email not sent: {subject}",
                              f'"{subject}" was not sent because {e}.\nIt is still in Drafts › {FOLDER_NAME}.\n')
                continue

            state.set(key, state="sending")
            try:
                smtp = smtp or connect_smtp(acc)
                refused = smtp.sendmail(sender, recipients, wire)
            except (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused, smtplib.SMTPAuthenticationError) as e:
                state.set(key, state="failed")
                log.error("[%s] '%s' not sent: %s", acc.name, subject, e)
                note_to_inbox(imap, inbox, acc, f"Scheduled email not sent: {subject}",
                              f'"{subject}" was not sent. The mail server said:\n{e}\n\nIt is still in Drafts › {FOLDER_NAME}.\n')
                smtp = None
                continue
            except smtplib.SMTPResponseException as e:
                if e.smtp_code >= 500:  # the server refused the message for good
                    state.set(key, state="failed")
                    log.error("[%s] '%s' refused: %s", acc.name, subject, e)
                    note_to_inbox(imap, inbox, acc, f"Scheduled email not sent: {subject}",
                                  f'"{subject}" was refused by the mail server:\n{e.smtp_code} {e.smtp_error!r}\n\n'
                                  f"It is still in Drafts › {FOLDER_NAME}.\n")
                    smtp = None
                    continue
                # 4xx: temporary; handled like a connection problem below.
                error = e
            except (smtplib.SMTPException, OSError) as e:
                error = e
            else:
                error = None
            if error is not None:
                e = error
                attempts = record.get("attempts", 0) + 1
                smtp = None
                if attempts >= MAX_TEMPORARY_FAILURES:
                    state.set(key, state="failed", attempts=attempts)
                    note_to_inbox(imap, inbox, acc, f"Scheduled email not sent: {subject}",
                                  f'"{subject}" could not be sent after {attempts} tries. Last error:\n{e}\n\n'
                                  f"It is still in Drafts › {FOLDER_NAME}.\n")
                else:
                    state.set(key, state="retry", attempts=attempts)
                log.warning("[%s] '%s' send attempt %d failed: %s", acc.name, subject, attempts, e)
                continue

            state.set(key, state="sent")
            log.info("[%s] sent '%s' (scheduled %s)", acc.name, subject, when.astimezone(tz).strftime("%Y-%m-%d %H:%M"))
            if refused:
                note_to_inbox(imap, inbox, acc, f"Some recipients didn't get: {subject}",
                              f'"{subject}" was sent, but these addresses were refused:\n' + "\n".join(refused) + "\n")
            if sent_folder:
                try:
                    append(imap, sent_folder, sent_copy)
                except Exception as e:
                    log.warning("[%s] could not save to Sent: %s", acc.name, e)
            delete_uid(imap, uid)
    finally:
        if smtp:
            try:
                smtp.quit()
            except Exception:
                pass


def main(argv=None):
    ap = argparse.ArgumentParser(description="Send emails scheduled with the Schedule Send Thunderbird add-on.")
    ap.add_argument("--config", required=True, help="path to the .ini config file")
    ap.add_argument("--check", action="store_true", help="test logins and folders, send nothing")
    ap.add_argument("--dry-run", action="store_true", help="list scheduled emails, send nothing")
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    socket.setdefaulttimeout(60)

    tz, state_dir, accounts = load_config(args.config)
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    lock = open(os.path.join(state_dir, "lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log.info("another run is still busy; skipping this one")
        return 0
    state = State(os.path.join(state_dir, "state.json"))
    state.prune()
    for acc in accounts:
        try:
            process_account(acc, tz, state, dry_run=args.dry_run, check=args.check)
        except Exception:
            log.exception("[%s] unexpected error", acc.name)
    state.save()
    return 0


if __name__ == "__main__":
    sys.exit(main())
