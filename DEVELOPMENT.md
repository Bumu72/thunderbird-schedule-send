# Development notes

How Schedule Send works inside, and Thunderbird quirks that shaped it. Useful
if you want to change it, or build something similar.

## Building and testing

```bash
./build.sh
```

This makes `dist/schedule-send-<version>.xpi`, a plain zip with
`manifest.json` at the root. Install it with **Add-ons and Themes → ⚙ →
Install Add-on From File…**. Thunderbird doesn't require add-ons to be signed.

For updates, bump `"version"` in `manifest.json` and rebuild.

Because of the Experiment API, addons.thunderbird.net requires a
`strict_max_version`, and it doesn't accept `*`. Use the highest `NNN.*` entry
in the Thunderbird list on
[the site's app versions page](https://addons.thunderbird.net/en-US/thunderbird/pages/appversions/).
When a newer Thunderbird comes out, raise it and release a new version. Keep the add-on
ID (`browser_specific_settings.gecko.id`) the same, so a new version installs
over the old one. If you publish your own fork, give it a new ID.

The server script runs without installation:

```bash
python3 server/schedule_send_server.py --config my-test.ini --dry-run
```

Tests are in [`tests/`](tests/README.md). The quick ones need only Node.js and
Playwright:

```bash
tests/run-all.sh --quick
```

The full run starts a real, headless Thunderbird 140 against a local test mail
server; `tests/setup.sh` prepares it once.

## How scheduling works

1. Scheduling saves the email as a draft, then files it in **Drafts ›
   Scheduled** (created on first use). Every other copy of the email in Drafts
   is removed: auto-saved copies, hand-saved copies, and the draft it was
   opened from.
2. The draft's `Date` header is set to the send time, so the folder's Date
   column shows when each email goes out.
3. **Thunderbird mode:** the add-on keeps the schedule in `storage` and uses
   `alarms`. When an email is due, `shared/outgoing.js` turns the draft into
   the email the compose window would have sent (fresh Date and Message-ID,
   draft-only headers removed, Send Format, receipts). The Experiment API in
   `experiments/quietSend/` then hands it to Thunderbird's own sender
   (`nsIMsgSend.sendMessageFile`, as the Outbox does), which delivers it over
   SMTP and files the copy in Sent. Signed or encrypted emails, FileLink and
   newsgroup posts still go through a minimized compose window
   (`compose.sendMessage`), because only it can prepare them.
4. **Server mode:** the add-on writes an `X-Schedule-Send-At` header (UTC, ISO
   8601) into the draft and leaves the sending to the server script. While the
   email is open for editing, it's moved out of Scheduled, so the server can't
   send a half-edited version.

## Thunderbird quirks worth knowing

- **Drafts get a new Message-ID on every save.** On IMAP, a just-saved message
  can also get a new internal id. Look messages up again by Message-ID before
  reading or deleting them.
- **`messages.import` fails if a message with the same Message-ID is already
  in the folder.** A new Message-ID is generated when re-filing.
- **Folders inside Drafts are treated as Drafts.** Re-saving a scheduled email
  lands it in Scheduled. That's useful, but watch out for nested
  Scheduled/Scheduled folders.
- **The compose window's security policy only allows `chrome:` and
  `moz-icon:` images.** For a theme-aware toolbar icon, `setIcon` has to use
  packaged SVGs, picked by how bright the theme's text colour is. Canvas or
  data-URL icons are blocked.
- **`compose.sendMessage` can resolve without a `headerMessageId` when SMTP
  fails.** Treat that as "not sent".
- **Add-ons can only send through a compose window, and Thunderbird brings it
  to the front.** Minimizing it works in headless tests but not on a real
  desktop. That's why 1.6.0 uses an Experiment API.
- **The background page can be suspended mid-send.** The experiment keeps it
  awake until the send reports back (`background-script-idle-waituntil`).
  Otherwise an email can stay marked "sending".

## How the server script stays safe

- A lock file stops two cron runs from overlapping.
- `state.json` records each email (by Message-ID and send time) as `sending`
  before the SMTP call and `sent` after it. If a run dies in between, the next
  run marks it `failed` and leaves a note, instead of risking a second send.
- Temporary SMTP errors are retried on the next runs, up to 5 times. Permanent
  errors (5xx, refused recipients, encrypted drafts) fail at once, with a note
  in the Inbox.
- A failed IMAP login pauses that account for 15 minutes.

## Useful references

- Thunderbird WebExtension API docs:
  [thunderbird/webext-docs](https://github.com/thunderbird/webext-docs)
- Thunderbird source:
  [thunderbird/thunderbird-desktop](https://github.com/thunderbird/thunderbird-desktop)
