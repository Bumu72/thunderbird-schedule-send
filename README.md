# Schedule Send for Thunderbird

Schedule an email in Thunderbird and have it go out on time, **even when your
computer is off**.

![The Schedule button in Thunderbird's compose window with its picker open: Today and Tomorrow with their exact send times, and Pick date & time with a date, a time and the "Randomize by up to 30 min" option](docs/screenshot.png)

Made by [bumu.studio](https://bumu.studio), built with
[Claude Code](https://claude.com/claude-code).

## Install

1. Download `schedule-send-<version>.xpi` from the
   [Releases page](../../releases/latest).
2. In Thunderbird open **Tools → Add-ons and Themes** (or ≡ → Add-ons and
   Themes).
3. Click the gear icon ⚙ → **Install Add-on From File…**, choose the `.xpi`
   file and confirm.

Requires **Thunderbird 140 or newer**. The **Schedule** button appears in the
compose window toolbar. If you don't see it, right-click the toolbar →
Customize… and drag it in.

To build the `.xpi` yourself, run `./build.sh` (needs `zip` and `python3`); the
file appears in `dist/`.

## How it works

Schedule Send has two parts:

1. **A Thunderbird add-on** that adds a **Schedule** button to the compose
   window. Scheduled emails wait in your own mailbox, in **Drafts › Scheduled**.
2. **An optional server script** (Python, no dependencies) that checks that
   folder every minute and sends whatever is due. Run it on any always-on
   Linux machine: a small VPS, a home server, a Raspberry Pi.

Without the server script, Thunderbird sends scheduled emails itself, so it
has to be running at the scheduled time. With it, Thunderbird can be closed.

**Why?** Thunderbird's built-in "Send Later" only puts an email in the Outbox
until you next click "Send Unsent Messages", and scheduling add-ons can only
send while Thunderbird is running. Webmail services can schedule because they
send from their servers. This project gives a desktop mail program the same
ability, using the IMAP mailbox you already have as the shared queue.

## The add-on

Click **Schedule** (clock icon) in the compose window and pick:

| Option | When it's sent |
| --- | --- |
| **Today** | A random time between 10:00 and 10:30. If that window has already passed, a random time between (current hour + 2):00 and :30. For example, at 14:47 it picks 16:00–16:30. |
| **Tomorrow** | A random time between 10:00 and 10:30 tomorrow. |
| **Pick date & time** | Pick a day in the calendar. The time defaults to 10:00; pick another from the list or type one (`14:30`, `2:30 pm`). "Randomize by up to 30 min" is on by default, so 10:00 becomes 10:00–10:30. Untick it for an exact time. |

Each option shows its date and the exact time before you click it.

**Why the odd times?** The random minutes make the email look sent by hand,
not by a timer. Hover over an option and a tooltip explains the time it picked.
You can change the defaults (see [Change the defaults](#change-the-defaults)).

**Format:** in **Pick date & time**, click **Format** to choose how dates
(`Fri 20 Nov`, `Fri, Nov 20`, `Fri 20.11.2026`, `Fri 20/11/2026`,
`Fri 11/20/2026`, `Fri 2026-11-20`) and times (24-hour or AM/PM) are shown.

### Everyday use

- **Schedule:** write the email, click **Schedule**, pick a time. The email is
  saved and filed in **Drafts › Scheduled**, and the window closes.
- **See what's waiting:** open Drafts › Scheduled. The Date column shows each
  email's send time. (The real date is set when the email is sent.)
- **Edit:** double-click the email in Drafts › Scheduled. When you close the
  window, it goes back into Scheduled with its time.
- **Change the time:** open it and click **Schedule** again.
- **Send now:** open it and click **Send**. The schedule is removed, so it won't
  go out twice.
- **Cancel:** drag it from Scheduled back to Drafts, or delete it.

There is only ever one copy of a scheduled email. Drafts saved by you or by
Thunderbird's auto-save are replaced when you schedule.

At the scheduled time, Thunderbird opens the email in a compose window, which
the add-on minimizes right away, and sends it from there, exactly as if you'd
clicked Send: a fresh date, your Send Format, Bcc delivered but hidden, your
read receipt and delivery status requests, signing and encryption if you use
them, and the identity you picked. A copy goes to Sent and the window closes.

### Good to know

- **Thunderbird sends by default**, so it has to be running at the scheduled
  time. Emails that come due while it's closed are sent about a minute after
  you next open it. To send while it's closed, set up the
  [server sender](#sending-while-your-computer-is-off).
- **A compose window opens for a moment at send time.** Add-ons can only send
  an email from a compose window. The add-on minimizes it as soon as it opens,
  but depending on your desktop it may still show up briefly.
- If sending fails (for example, the outgoing mail server is down), the email
  is **not** deleted. The compose window comes back with Thunderbird's
  "Sending of the message failed" message, you get a notification, and the
  email stays in Drafts › Scheduled. Click **Send** in that window to try
  again, or close it and schedule the email again later.
- If Thunderbird needs to ask you something before sending (your SMTP password
  if it isn't saved, or an attachment reminder), the window comes back after
  20 seconds so you can answer.
- If you're offline at send time (File → Work Offline), it goes to your Outbox
  and is sent when Thunderbird is back online.
- **Proton Mail** (through Proton Mail Bridge) allows no folder inside Drafts.
  A Proton account's scheduled emails wait in Drafts itself, and Thunderbird
  sends them, even with **My server** selected, so Thunderbird and Bridge have
  to be running then. Drafts shows them with the time they were saved, not the
  send time. (The account's own "Scheduled" folder is for Proton's own
  scheduling.) Other mail services that allow no folder inside Drafts work the
  same way.
- Tip: to make the folder stand out, right-click **Scheduled** → **Properties**
  → **Icon Color**.

### With Email Reminder

[Email Reminder](https://github.com/Bumu72/thunderbird-reply-reminder) is a
separate add-on that reminds you about emails: when nobody replies to one you
sent, or when it's time to come back to one you received. If you use both, a reminder you set while writing stays with the email when you schedule
it, and starts when the email is sent, whether Thunderbird or your server
sends it. Opening a scheduled email shows its reminder on the Remind button,
where you can change it.

For this, Schedule Send tells Email Reminder when you schedule, open, re-file
or cancel a scheduled email, and when Thunderbird sends one. The messages stay
inside Thunderbird, and the two add-ons accept them only from each other.
Without Email Reminder, nothing changes.

## Sending while your computer is off

Run [`server/schedule_send_server.py`](server/schedule_send_server.py) on an
always-on Linux machine. Cron starts it every minute. It logs in to your
mailbox, sends whatever is due in Drafts › Scheduled through your normal
outgoing mail server, saves a copy in Sent and deletes the draft.

Then, in Thunderbird, open **Add-ons and Themes → Schedule Send → Options** and
choose **My server**.

With **My server**:

- Scheduled emails carry their send time in a hidden `X-Schedule-Send-At`
  header, and Thunderbird no longer sends them itself, so nothing is sent
  twice.
- While you have a scheduled email open, it's taken out of Scheduled, so the
  server can't send a half-edited version.
- If the server can't send something, a note explaining why appears in your
  Inbox.
- Accounts that allow no folder inside Drafts, such as Proton Mail, are still
  sent by Thunderbird. The notification after scheduling says so.

**[Server setup guide →](server/README.md)**

You need: a Linux server with Python 3.9 or newer, and a mail provider that
lets mail programs log in over IMAP and SMTP with a password or app password.

## Change the defaults

Edit the constants at the top of `shared/time.js`, then rebuild with
`./build.sh`:

- `DEFAULT_HOUR`: the hour Today and Tomorrow aim for (default 10).
- `WINDOW_MINUTES`: how many random minutes are added (default 30).
- `LATER_TODAY_HOURS`: how far ahead Today goes once the morning window has
  passed (default 2).

If you share a changed version, give it its own add-on ID in `manifest.json`
(`browser_specific_settings.gecko.id`) so it doesn't clash with this one.

## Permissions

| Permission | Why |
| --- | --- |
| `compose`, `compose.save`, `compose.send` | Save the draft and send it later. |
| `messagesRead`, `accountsRead` | Find the scheduled email again and keep the same sender identity. |
| `accountsFolders`, `messagesMove` | Create Drafts › Scheduled and move emails into it (and back when cancelled). |
| `messagesImport` | File the scheduled email with its send time as its date (and, with **My server**, in its own header). |
| `messagesDelete` | Remove the scheduled copy after it has been sent, and leftover draft copies. |
| `alarms`, `storage`, `notifications` | Run the timer, remember the schedule, and tell you what happened. |

The add-on uses only Thunderbird's standard add-on APIs. It collects no data
and talks to nothing except Thunderbird itself, and to the Email Reminder
add-on if that's installed. The server script talks only to
your own mail provider.

## Files

```
manifest.json      add-on manifest (Manifest V3)
background.js      saves and files drafts, keeps the schedule, sends at the right time
shared/time.js     the Today / Tomorrow / Pick-date time rules, time parsing and formatting
popup/             the Schedule popup
options/           the Options page (who sends: Thunderbird or your server)
icons/             toolbar clocks (clock.svg turns light or dark by itself; clock-light/-dark for themes with their own colours) and add-on icons (addon.svg is the source of the PNGs)
server/            the server sender script, an example config and its setup guide
tests/             automated tests (see tests/README.md)
docs/              screenshots, and how to publish a version (publishing.md)
build.sh           builds dist/schedule-send-<version>.xpi
DEVELOPMENT.md     how it works inside, and Thunderbird quirks worth knowing
```

## How this was made

Both the add-on and the server script were **vibe coded**: I described what I
wanted in plain language, and an AI coding assistant (Claude Code) wrote the
code. I tested every version on my own Thunderbird and mail server, and it comes
with automated tests that run a real Thunderbird against a test mail server
(see [tests/README.md](tests/README.md)). Still, read the code before you trust
it with your email, and please report anything odd as an issue.

## Licence

[MIT](LICENSE). Use it, change it, share it.
