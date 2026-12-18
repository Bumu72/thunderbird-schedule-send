# Publishing a version

How to publish Schedule Send on GitHub and on
[addons.thunderbird.net](https://addons.thunderbird.net) (the add-on site),
with the texts to paste. The texts are for 1.8.0.

## Checklist

1. Put the version into `main` and build it: `./build.sh` makes
   `dist/schedule-send-<version>.xpi`.
2. Run Thunderbird's review linter on that file (see
   [DEVELOPMENT.md](../DEVELOPMENT.md#building-and-testing)). For 1.8.0 it
   reports no issues.
3. **GitHub:** Releases › Draft a new release. Tag `v<version>`, created on
   publish from `main`; title "Schedule Send <version>"; the release notes
   below; attach the `.xpi`.
4. **Add-on site:** search it for "Schedule Send" first, to see whether the
   name is free. Then Developer Hub › Submit a New Add-on, choose "On this
   site", upload the same `.xpi`, and fill in the fields below. It's plain,
   unminified source with no build tools, so no source code upload is needed.
5. Once it's approved, link the add-on page in the README's Install section.

For a later version: Developer Hub › your add-on › Upload New Version, with
its release notes and notes for reviewers.

## Listing

**Name:** Schedule Send

**Summary** (222 of 250 characters):

> Schedule emails to go out later: today, tomorrow or at a time you pick. They
> wait in Drafts › Scheduled, and Thunderbird sends them on time, or your own
> server does with the optional script, even when your computer is off.

**Description:**

```
Adds a Schedule button to the compose window. Click it and pick:
• Today: around 10:00, or a couple of hours from now if that's already past
• Tomorrow: around 10:00
• Pick date & time: any day and time

Each choice shows its exact date and time before you click it. Up to 30 random minutes are added, so the email looks sent by hand. For an exact time, use Pick date & time and untick "Randomize".

Scheduled emails wait in your own mailbox, in Drafts › Scheduled, with their send time as their date. Open one to edit it or change its time, click Send to send it right away, or move it back to Drafts to cancel.

WHO SENDS IT
• Thunderbird on this computer (the default). Thunderbird has to be running at the send time; if it isn't, the email goes out about a minute after Thunderbird starts again. It's sent exactly as if you'd clicked Send: your Send Format, Bcc, receipts, signing and encryption, and a copy in Sent. A compose window opens for a moment to send it, minimized, because add-ons can only send from one.
• My server. Emails go out even when your computer is off. This needs the free Schedule Send server script (Python, no dependencies) on an always-on Linux machine, such as a small VPS or a Raspberry Pi: https://github.com/Bumu72/thunderbird-schedule-send/blob/main/server/README.md

Choose in Add-ons and Themes › Schedule Send › Options.

WITH REPLY REMINDER
Email Reminder is a companion add-on that reminds you about emails, for example when nobody replies to one you sent: https://github.com/Bumu72/thunderbird-reply-reminder
If you use both, a reminder you set while writing stays with the email when you schedule it, and starts when the email goes out. For this, Schedule Send tells Email Reminder about your scheduled emails. These messages stay inside Thunderbird, and the two add-ons accept them only from each other. Without Email Reminder nothing changes.

PRIVACY
Schedule Send collects no data and makes no network requests of its own. Your scheduled emails stay in your own mailbox. The optional server script talks only to your own mail provider.

Requires Thunderbird 140 or newer.
Source code and help: https://github.com/Bumu72/thunderbird-schedule-send
```

**Category:** Message Composition.

**Homepage:** https://github.com/Bumu72/thunderbird-schedule-send

**Support website:** https://github.com/Bumu72/thunderbird-schedule-send/issues

**License:** MIT.

**Privacy policy:** none needed: the add-on collects and sends no data. The
description says so.

**Requires payment:** no.

**Screenshots:**

| File | Caption |
| --- | --- |
| `docs/screenshot.png` | The Schedule button in the compose window, with Today, Tomorrow and Pick date & time |
| `docs/options.png` | Options: Thunderbird sends your scheduled emails, or your own server does |

## Notes for reviewers (1.8.0)

```
Schedule Send uses only Thunderbird's built-in WebExtension APIs, no Experiment. The package is the plain, unminified source with no third-party libraries; build.sh only zips the files. Source: https://github.com/Bumu72/thunderbird-schedule-send

Files not reached from manifest.json: icons/clock-light.svg and icons/clock-dark.svg are set at run time with composeAction.setIcon (background.js, syncIconWithTheme), for themes that bring their own toolbar colours.

Messages to another add-on: background.js tells the companion add-on Email Reminder ({a97de7b7-1f6b-4f70-aeab-cb41b56e2d4b}) with runtime.sendMessage when an email is scheduled, opened, filed again, sent or cancelled, and answers its "hello" and "status" questions in runtime.onMessageExternal, which ignores every other sender. The messages carry the scheduled email's subject, recipients, identity id, Message-IDs and send time, and stay inside Thunderbird. Without Email Reminder, sendMessage fails at once and is ignored.

The add-on makes no network requests. The optional server script (server/ in the repository) is not part of the package: it runs on the user's own server.

To test: write an email, click Schedule › Pick date & time, pick a time 2 minutes ahead, untick "Randomize", and click Schedule. The email is filed in Drafts › Scheduled. At that time Thunderbird sends it from a compose window that the add-on minimizes, and a copy goes to Sent. Options: Add-ons and Themes › Schedule Send › Options; keep "Thunderbird on this computer" for testing.
```

## Release notes

### For the add-on site (1.8.0)

```
• Works with Email Reminder, a companion add-on: a reminder you set while writing stays with the email when you schedule it.
• The server script keeps the scheduled email's Message-ID.
```

### For GitHub (v1.8.0)

```markdown
Changes since 1.6.1:

- **1.8.0:** works with [Email Reminder](https://github.com/Bumu72/thunderbird-reply-reminder), a companion add-on that reminds you when nobody replies: a reminder you set while writing stays with the email when you schedule it, and starts when the email goes out. Without Email Reminder nothing changes. The server script now keeps the scheduled email's Message-ID, so Email Reminder recognises replies to emails your server sends straight away. Updating it is optional: run step 4 of the [server guide](https://github.com/Bumu72/thunderbird-schedule-send/blob/main/server/README.md) again, then step 6.
- **1.7.2:** the Schedule button's clock suits every theme in Thunderbird 153. With the Dark theme, or the default theme in dark mode, it showed a dark clock on a dark toolbar.
- **1.7.1:** accounts whose Drafts folder can't have subfolders, such as Proton Mail Bridge, work with "My server" selected: Thunderbird sends their scheduled emails itself, from Drafts.
- **1.7.0:** no Experiment API anymore, so Thunderbird no longer warns about "full, unrestricted access". A due email is sent from a minimized compose window, so Thunderbird applies the Send Format, Bcc, signing and encryption itself. New Thunderbird versions don't need a new release.
- **1.6.2:** a new add-on icon, an envelope with a clock.

Requires Thunderbird 140 or newer. To install, download `schedule-send-1.8.0.xpi` below, then in Thunderbird open ≡ → Add-ons and Themes → ⚙ → Install Add-on From File…
```
