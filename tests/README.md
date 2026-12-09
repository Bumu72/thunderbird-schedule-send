# Schedule Send tests

Two kinds of tests:

| Folder | What it checks | Needs |
| --- | --- | --- |
| `node/` | The time rules (Today, Tomorrow, formats, the Date header), the popup (pickers, tooltips, Format) and the options page, in a browser with a fake Thunderbird API. A few seconds. | Node.js and Playwright |
| `thunderbird/` | The real thing: a headless Thunderbird 140 with the add-on installed, a local test mail server (IMAP) and test outgoing servers (SMTP) that record what is sent. Also the server sender script. About 30 minutes for everything. | Linux, root, and `setup.sh` once |

## Run them

Quick tests only (no setup):

```bash
tests/run-all.sh --quick
```

Everything, on a Linux machine where you're root (for example a VM or a
throwaway container):

```bash
tests/setup.sh
```

```bash
tests/run-all.sh
```

`run-all.sh` prints `PASS` or `FAIL` for each part and exits with an error if
anything failed. Each Thunderbird test prints one line per check.

Playwright: run `npm install playwright` and `npx playwright install chromium`
in this folder first.

## What `setup.sh` does

- Installs Dovecot and the libraries Thunderbird needs, plus `aiosmtpd`
  (Python) for the test SMTP servers.
- Downloads Thunderbird 140 from Ubuntu's archive and unpacks it into
  `/var/tmp/schedule-send-tests/thunderbird`. Nothing is installed
  system-wide. To use another Thunderbird 140+, set `TB_BIN` to its binary.
- Starts Dovecot as a test IMAP server on `127.0.0.1:1143` with one mailbox,
  `user@example.com` / `secret`, which has Drafts, Sent and Trash folders.

Everything the tests create (profiles, logs, screenshots) goes into
`/var/tmp/schedule-send-tests/runs/`. Set `TEST_HOME` to use another folder.

## The Thunderbird tests

| File | What it covers |
| --- | --- |
| `test_local.py` | A local (POP) account: scheduling into Drafts › Scheduled with the send time as the date; editing, rescheduling, sending by hand, cancelling, moving out; sending on time from one minimized compose window that closes afterwards; what arrives (Send Format, Bcc, read receipt, attachments, pictures, identity) and the copy in Sent; slow and failed sends (the window is shown again); offline (Outbox); OpenPGP identities; the clock icon following the theme. |
| `test_drafts.py local` / `imap` | Scheduling leaves no copy in Drafts: after an auto-save, after saving by hand, and when scheduling a draft opened from Drafts. |
| `test_imap_server.py` | An IMAP account in "My server" mode, with the real server script sending: Thunderbird stays quiet, the server sends on time, editing pauses the server, nothing is sent twice. Also an account that allows no folder inside Drafts (like Proton Mail Bridge), whose emails Thunderbird sends from Drafts even in "My server" mode. |
| `test_server_script.py` | The server script on its own: sending, Sent copies, retries, failed logins, notes in the Inbox, never sending twice. |
| `screenshot_folder.py` | Not a test: takes a screenshot of Drafts › Scheduled with a few scheduled emails. |

How they work:

- `mn.py` is a tiny Marionette client. It runs JavaScript inside Thunderbird,
  for example to double-click a message the way a person would.
- `rpc.js` is added to a test copy of the add-on only. It lets the test call
  the add-on's functions, such as schedule, send and list.
- `user.js` and `user-imap.js` are the test profiles' settings: the accounts
  and the test SMTP and IMAP servers.
- `theme/` is a small dark theme, for checking that the Schedule icon follows
  the theme. Set `THEME_DIR` to check against another unpacked theme instead.
- Ports used: 1143 (IMAP), 2525 and 2526 (SMTP), 2828 (Marionette) and 8765
  (test channel). Don't run two Thunderbird tests at the same time.
