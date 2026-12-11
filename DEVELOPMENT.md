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

For updates, bump `"version"` in `manifest.json` and rebuild. Keep the add-on
ID (`browser_specific_settings.gecko.id`) the same, so a new version installs
over the old one. If you publish your own fork, give it a new ID.

The add-on uses only Thunderbird's built-in WebExtension APIs, no Experiment
APIs, so `manifest.json` sets only a `strict_min_version`: new Thunderbird
versions don't need a new release of the add-on.

Before uploading to addons.thunderbird.net, run Thunderbird's own review
linter on the built file (needs Node.js 24.11 or newer); it should report no
issues:

```bash
npx @thunderbirdops/webext-linter dist/schedule-send-<version>.xpi
```

The steps for a release, and the texts for the add-on site, are in
[docs/publishing.md](docs/publishing.md).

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
   `alarms`. When an email is due, it opens the scheduled copy in a compose
   window (`compose.beginNew`, with the identity chosen when scheduling),
   minimizes it and sends it with `compose.sendMessage`. Thunderbird itself
   then does everything a send involves: a fresh Date and Message-ID, Send
   Format, Bcc, receipts, signing and encryption, the copy in Sent, or the
   Outbox when offline. If sending hasn't finished after 20 seconds
   (Thunderbird may be asking something) or fails, the window is shown again.
4. **Server mode:** the add-on writes an `X-Schedule-Send-At` header (UTC, ISO
   8601) into the draft and leaves the sending to the server script. While the
   email is open for editing, it's moved out of Scheduled, so the server can't
   send a half-edited version.

## Working with Reply Reminder

[Reply Reminder](https://github.com/Bumu72/thunderbird-reply-reminder) keeps a
"remind me if no reply" with a scheduled email. Schedule Send tells it what
happens, with `runtime.sendMessage` to Reply Reminder's add-on ID
(`{a97de7b7-1f6b-4f70-aeab-cb41b56e2d4b}`); Message-IDs are without `< >`, and
`email` is `{ subject, to, cc, bcc, identityId }` of the scheduled copy:

| Message | When |
| --- | --- |
| `scheduled` `{ tabId, messageId, replaces, sendAt, sender, email }` | An email was filed in Scheduled, just before its window closes. `replaces` are the Message-IDs of its earlier schedule. |
| `opened` `{ tabId, messageIds, sendAt, sender, email }` | You opened a scheduled email to edit it. |
| `refiled` `{ messageIds, messageId, sendAt, email }` | An edited scheduled email was filed back, with a new Message-ID. |
| `sending` `{ tabId, messageIds }` | The window opened to send a due email, before it sends. |
| `cancelled` `{ messageIds }` | A schedule was dropped because its email was moved out of Scheduled or deleted. |

Every message carries `v: 1`. `scheduled` and `sending` wait for the answer,
at most 5 seconds, so Reply Reminder knows the window before it closes or
sends. If Reply Reminder isn't installed, `sendMessage` fails at once and
nothing else changes.

Schedule Send answers two questions, only from Reply Reminder's ID
(`runtime.onMessageExternal`): `hello` (`{ ok, version }`, for its settings
page) and `status` `{ messageIds }`, which of those are still scheduled here
and which are open for editing.

The server script keeps the scheduled draft's Message-ID when it sends, so
Reply Reminder knows the sent email's ID beforehand.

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
- **Thunderbird 153 shows `theme_icons` the wrong way round** (still so in
  162): the toolkit now reads them by toolbar colour, but Thunderbird's toolbar
  CSS still reads them by icon colour, so dark themes get the dark icon. The
  manifest's `icons/clock.svg` picks its colour itself with
  `prefers-color-scheme`, which Thunderbird sets from the theme.
- **SVG icons can't use `context-fill`.** Thunderbird's own icons follow the
  toolbar's text colour that way, but an add-on's draw in solid black.
- **`compose.sendMessage` can resolve without a `headerMessageId` when SMTP
  fails.** Treat that as "not sent". Thunderbird 140 resolves at once;
  Thunderbird 153 only once its "Sending of the message failed" message is
  closed, so until then the scheduled email stays "sending".
- **Add-ons can only send through a compose window, and Thunderbird brings it
  to the front.** The add-on minimizes it the moment it opens
  (`windows.onCreated`) and again once `compose.beginNew` resolves. That works
  in headless tests, but on a real desktop the window can still flash up.
  Versions 1.6.x avoided the window with an Experiment API (`quietSend`, which
  called `nsIMsgSend.sendMessageFile` the way the Outbox does). 1.7.0 removed
  it: addons.thunderbird.net no longer accepts new Experiment APIs, and an
  Experiment gets full, unrestricted access to Thunderbird.
- **Background sending (`messages.sendMessage`, Thunderbird 153+) can't
  replace the compose window yet.** It sends without a window and keeps the
  identity, Send Format, Bcc, receipts, priority, attachments, the copy in
  Sent and the Outbox. But it has no security settings and never sets
  `compFields.composeSecure`, so an identity that signs or encrypts by
  default would send unsigned and unencrypted. Without an editor, pictures
  in the body aren't turned into MIME parts: they go out as `data:`/`cid:`
  links. And it can't set `References`/`In-Reply-To` (`customHeaders` only
  takes `X-` headers), so a scheduled reply would start a new conversation.
  Checked in December 2026 against Thunderbird 153 ESR, 160 and Daily
  (`ext-messages.js`, `MessageSend.sys.mjs`, `MimeMessage.sys.mjs`).
  Revisit if Thunderbird adds a way to send an existing draft as-is.
- **`compose.beginNew(messageId)` opens the message as a new one** (its type
  is `"new"`, not `"draft"`) **and uses the default identity** unless
  `details.identityId` is given. Pass the identity when opening: switching it
  afterwards also swaps the signature, Cc/Bcc, receipt and DSN defaults.
- **Opened as a new message, an email loses its own send settings**: the read
  receipt, delivery status notification and vCard go back to the identity's
  defaults. The add-on reads them, with the Send Format and priority, from the
  email's `X-Mozilla-Draft-Info` and `X-Priority` headers and passes them to
  `compose.beginNew`.
- **When SMTP fails, `compose.sendMessage` reports only a generic error**
  ("Message operation failed"). Thunderbird's own explanation is shown in the
  compose window, which is why that window is shown again on failure.
- **Proton Mail Bridge allows no folder inside Drafts.** It marks Drafts, like
  all its system folders, `\Noinferiors`, and creates new folders only under
  `Folders/` and `Labels/`. It also rebuilds every draft from what Proton
  stores (subject, body, sender, recipients, attachments and the Message-ID),
  so other headers such as `Date` and `X-Schedule-Send-At` are dropped. For
  such accounts the email waits in Drafts and Thunderbird sends it, also in
  server mode. Bridge's top-level "Scheduled" folder is Proton's own scheduled
  sending, not this add-on's.
- **`folders.create` never settles when the server refuses the folder,**
  unless Thunderbird already knows that the parent can't have subfolders: it
  only waits for the folder to appear. The add-on stops waiting after 20
  seconds and keeps the email in Drafts.
- **The background page can be suspended mid-send.** `compose.onAfterSend`
  wakes it up again, and the email is found by the compose tab it was sent
  from (`composeTabId`), so it isn't left marked "sending".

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
