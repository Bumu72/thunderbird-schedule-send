# Schedule Send – server sender

With this script running on a server, emails you schedule in Thunderbird go out
**even when your computer is off**.

Every minute, the script logs in to your mailbox, looks in **Drafts ›
Scheduled**, and sends every email whose time has come. It sends them through
your normal outgoing mail server, so they look exactly like emails sent from
Thunderbird. Afterwards it saves a copy in **Sent** and deletes the draft.

- It never sends an email twice, even if the server crashes mid-send.
- If something can't be sent, the draft stays where it is and a short note
  explaining why appears in your **Inbox**.
- After a failed login it waits 15 minutes before trying again, so a wrong
  password can't get your account locked.
- It's a single Python file that uses only the standard library. Nothing to
  install with pip.

## What you need

- **An always-on Linux machine** with SSH access: a small VPS, a home server or
  a Raspberry Pi. These steps are for Debian and Ubuntu; other distributions
  work the same way with their own package manager.
- **Python 3.9 or newer** on it. (On older systems, see
  [Python is too old](#python-is-too-old).)
- **A mail provider that allows IMAP and SMTP logins with a password**, or with
  an app password. Most do, but some only allow logins through their own sign-in
  page (OAuth). Microsoft's Outlook.com is one of them, so it won't work with
  this script. Proton Mail offers IMAP and SMTP only through its Bridge app on
  your own computer, so the script can't send for a Proton account either; the
  add-on has Thunderbird send those emails instead.
- The **Schedule Send add-on** in Thunderbird, set to **My server** (step 9).

**Tested with:** mailbox.org. Other IMAP providers should work. If you try one,
please open an issue and say how it went.

## How it fits together

1. In Thunderbird, **Add-ons and Themes → Schedule Send → Options → My
   server**.
2. Scheduled emails then carry their send time inside the draft (an
   `X-Schedule-Send-At` header, removed before sending), and Thunderbird no
   longer sends them itself.
3. This script, run by cron every minute on your server, does the sending.

Your computer and your server never talk to each other. They only share your
mailbox.

## Setup

In the commands below, replace `YOUR-SERVER` with your server's IP address or
host name. Run everything as root on the server unless a step says otherwise.

**1. Log in and check Python**

```bash
ssh root@YOUR-SERVER
```

```bash
python3 --version
```

It should say 3.9 or higher. If it doesn't, follow
[Python is too old](#python-is-too-old) first, then come back.

**2. Install the few tools the setup uses** (if they're already there, nothing
happens)

```bash
apt update && apt install -y cron sudo tzdata curl
```

**3. Create a separate user for the sender, and a folder for its files**

```bash
useradd --system --create-home --shell /usr/sbin/nologin schedulesend
```

```bash
mkdir -p /opt/schedule-send /var/lib/schedule-send && chown schedulesend: /var/lib/schedule-send && chmod 700 /var/lib/schedule-send
```

**4. Download the script**

```bash
curl -fsSL -o /opt/schedule-send/schedule_send_server.py https://raw.githubusercontent.com/Bumu72/thunderbird-schedule-send/main/server/schedule_send_server.py
```

```bash
ls -l /opt/schedule-send/
```

You should see `schedule_send_server.py`, about 21 KB.

**5. Create the settings file**

```bash
nano /etc/schedule-send.ini
```

Paste this, fill in your own details, then save with Ctrl+O, Enter, Ctrl+X:

```ini
[general]
# Your time zone. Only used for the Date line of sent emails.
timezone = Europe/Berlin
state_dir = /var/lib/schedule-send

[account me]
username = you@example.com
password = YOUR-PASSWORD
imap_host = imap.example.com
imap_port = 993
smtp_host = smtp.example.com
smtp_port = 465
```

- **Server names and ports:** use the same incoming (IMAP) and outgoing (SMTP)
  settings as Thunderbird. You'll find them in Thunderbird under **Account
  Settings → Server Settings** and **Outgoing Server (SMTP)**, or in your
  provider's help pages. For mailbox.org they are `imap.mailbox.org` (993) and
  `smtp.mailbox.org` (465).
- **Ports 993 and 465** use a secure connection from the start (SSL), which is
  the default. If your provider says port 587 with STARTTLS, add
  `smtp_security = starttls` and set `smtp_port = 587`. The same works for IMAP
  with `imap_security = starttls` on port 143.
- **Password:** use the one Thunderbird uses. If your provider lets you create
  an **app password** (a separate password just for mail programs), use one
  here. You can revoke it at any time without changing your main password. If
  you use two-factor login, you'll usually need an app password.
- **Time zone:** use a name from the
  [tz database](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones),
  such as `Europe/London` or `America/New_York`. Send times are exact
  regardless: the add-on stores them in UTC.
- The name after `account` (here `me`) is just a label for the log.

Then make the file readable only by the sender:

```bash
chown schedulesend: /etc/schedule-send.ini && chmod 600 /etc/schedule-send.ini
```

**6. Test the connection** (sends nothing)

```bash
sudo -u schedulesend python3 /opt/schedule-send/schedule_send_server.py --config /etc/schedule-send.ini --check
```

You should see something like:

```
[me] IMAP login OK. Scheduled folder(s): ['Drafts/Scheduled']; Sent: Sent
[me] SMTP login OK
```

"Scheduled folder(s): none yet" is fine. Thunderbird creates the folder the
first time you schedule an email. If a login fails, see
[Troubleshooting](#troubleshooting).

**7. Run it every minute**

```bash
crontab -u schedulesend -e
```

If it asks which editor to use, pick **nano**. Add this line at the very end,
then save and close (Ctrl+O, Enter, Ctrl+X):

```
* * * * * /usr/bin/python3 /opt/schedule-send/schedule_send_server.py --config /etc/schedule-send.ini >> /var/lib/schedule-send/log.txt 2>&1
```

It should say `crontab: installing new crontab`. A minute later, check that it
ran:

```bash
ls -l /var/lib/schedule-send/
```

`state.json` should show the current time (in the server's time zone, often
UTC). `log.txt` may be empty: the script only writes to it when it sends
something or something goes wrong.

**8. Check the server clock.** Emails are sent by the server's clock:

```bash
timedatectl
```

It should say `System clock synchronized: yes`. The server's own time zone
doesn't matter.

**9. Switch Thunderbird to the server.** In Thunderbird, open **Tools →
Add-ons and Themes → Schedule Send → Options** and choose **My server**.

Emails you scheduled before switching keep their old sender. To hand one over to
the server, open it from Drafts › Scheduled and click **Schedule** again.

**10. Try it.** Schedule an email to yourself for a few minutes from now
(untick "Randomize" for an exact time), then quit Thunderbird. On the server,
watch the log:

```bash
tail -f /var/lib/schedule-send/log.txt
```

At the scheduled minute you should see a line like:

```
2026-11-20 06:55:07,445 INFO [me] sent 'Test' (scheduled 2026-11-20 07:55)
```

The time at the start is the server's clock; the scheduled time is in your
time zone. Press Ctrl+C to stop watching. Check that the email arrived, that a
copy is in **Sent**, and that Drafts › Scheduled is empty.

That's it. You can close the SSH window and turn your computer off.

## Everyday use

- **See what's waiting:** open Drafts › Scheduled in Thunderbird; the Date
  column shows each email's send time. On the server:

  ```bash
  sudo -u schedulesend python3 /opt/schedule-send/schedule_send_server.py --config /etc/schedule-send.ini --dry-run
  ```

- **Edit or reschedule:** double-click the email in Drafts › Scheduled. While
  it's open, it's taken out of Scheduled so the server can't send a half-edited
  version. It goes back, with its time, when you close the window.
- **Cancel:** drag the email from Drafts › Scheduled back to Drafts, or delete
  it. The server only looks in Scheduled.
- **Something went wrong:** look for a "Scheduled email not sent" note in your
  Inbox, and at the log:

  ```bash
  tail -n 20 /var/lib/schedule-send/log.txt
  ```

## What gets sent

The server doesn't rebuild your email. It sends the draft exactly as
Thunderbird saved it, so attachments, formatting, images, links, signatures,
Reply-To and Bcc all work. Before sending, it only:

- removes the Bcc line (Bcc recipients still get the email, but nobody sees
  them; the copy in Sent keeps the Bcc line for you),
- removes Thunderbird's internal header lines (`X-Mozilla-*`, `X-Identity-Key`,
  `X-Account-Key`, `Fcc`) and the `X-Schedule-Send-At` line,
- sets a fresh `Date`.

It keeps the `Message-ID` the add-on gave the scheduled draft, so Thunderbird
knows in advance which email went out: a "no reply" reminder set on it with the
[Reply Reminder](https://github.com/Bumu72/thunderbird-reply-reminder) add-on
then recognises the replies. (Versions before Schedule Send 1.8 set a fresh
`Message-ID`.)

## Several mailboxes or several people

One server can send for any number of mailboxes. Add one `[account …]` section
per mailbox to `/etc/schedule-send.ini`, each with its own name:

```ini
[account partner]
username = partner@example.com
password = THEIR-APP-PASSWORD
imap_host = imap.example.com
imap_port = 993
smtp_host = smtp.example.com
smtp_port = 465
```

Then run the `--check` command from step 6. You'll see two lines per account.
The cron job doesn't change: it handles every account in the file. Accounts
don't affect each other: one account's wrong password doesn't hold up the
others, and each person's failure notes go to their own Inbox.

Each person installs the add-on in their own Thunderbird and chooses **My
server** in Options.

**Agree on this first:** the other person's mail password is stored on your
server, and anyone with root access to it can read it. An app password they can
revoke at any time is the right choice here. If they'd rather not, they can run
their own copy on their own server.

Tip: back up the settings file before editing it, and delete the backup
afterwards, because it contains passwords too:

```bash
cp /etc/schedule-send.ini /etc/schedule-send.ini.bak
```

## Troubleshooting

**`IMAP login failed` or `SMTP login FAILED`**
Check the user name, password and server names in `/etc/schedule-send.ini`.
Many providers need an app password for mail programs, especially with
two-factor login. After a failed login the cron runs wait 15 minutes before
trying again (the `--check` command always tries immediately).

**`Scheduled folder(s): none yet`**
Normal until you schedule the first email from Thunderbird with the add-on.

**Nothing happens at the scheduled time**

- Is the add-on set to **My server**? Emails scheduled before the switch are
  still sent by Thunderbird. Open them and click Schedule again.
- Is the email open in Thunderbird? While it's open for editing, it isn't in
  Scheduled and won't be sent.
- Is cron running? `ls -l /var/lib/schedule-send/` should show `state.json`
  updated within the last minute. If not, check `crontab -u schedulesend -l`.
- Does the server see the email? Run the `--dry-run` command from
  [Everyday use](#everyday-use). It lists every scheduled email and whether
  it's due.

**`sudo: command not found` or `crontab: command not found`**
Install them: `apt install -y sudo cron`.

**Two copies in Sent**
Some providers (Gmail, for example) put a copy in Sent automatically when you
send through their SMTP server. The script also saves one. It's harmless; delete
whichever you like.

**An encrypted email wasn't sent**
If Thunderbird saves drafts encrypted (an OpenPGP setting), the server can't
read them and puts a note in your Inbox instead. The server also can't encrypt
or sign emails: Thunderbird does that at the moment of sending. For encrypted
or signed emails, let Thunderbird send them (choose **Thunderbird** in the
add-on's Options).

### Python is too old

The script needs Python 3.9 or newer. If `python3 --version` shows 3.8 or older
(Ubuntu 20.04 has 3.8, for example), install a newer one next to it. That
doesn't change anything else on the system.

On **Ubuntu 20.04**:

```bash
apt update && apt install -y python3.9
```

If it can't find the package, enable Ubuntu's "universe" repository and try
again:

```bash
add-apt-repository -y universe && apt update && apt install -y python3.9
```

Then use `python3.9` instead of `python3` in every command in this guide, and
`/usr/bin/python3.9` in the cron line:

```
* * * * * /usr/bin/python3.9 /opt/schedule-send/schedule_send_server.py --config /etc/schedule-send.ini >> /var/lib/schedule-send/log.txt 2>&1
```

Ubuntu 20.04 no longer gets free security updates, so moving the server to a
current release is worth considering at some point.

## Updating the script

Run step 4 again, then step 6 to check the logins. Nothing else changes: your
settings, cron line and records stay as they are. If the script isn't in
`/opt/schedule-send`, the cron line shows where it is:
`crontab -u schedulesend -l`.

## Uninstalling

1. In Thunderbird, set the add-on's Options back to **Thunderbird**, and
   reschedule anything still waiting in Drafts › Scheduled.
2. On the server, remove the cron job, the files and the user:

   ```bash
   crontab -u schedulesend -r
   ```

   ```bash
   rm -rf /opt/schedule-send /var/lib/schedule-send /etc/schedule-send.ini
   ```

   ```bash
   userdel --remove schedulesend
   ```

3. If you created an app password for the server, revoke it at your mail
   provider.

## Security notes

- The password is stored on your server in `/etc/schedule-send.ini`, readable
  only by the `schedulesend` user (and root). Use an app password if you can.
- The script only connects to your mail provider's IMAP and SMTP servers, over
  TLS, with certificate checks.
- It runs as its own system user without a login shell, not as root.

## Reference

| Option | What it does |
| --- | --- |
| `--config PATH` | The settings file (required). |
| `--check` | Tests the logins and lists the folders it found. Sends nothing. |
| `--dry-run` | Lists scheduled emails and whether they're due. Sends nothing. |
| `--verbose` | Turns on debug-level logging. |

Settings for an `[account …]` section: `username`, `password`, `imap_host`,
`imap_port`, `imap_security` (`ssl` or `starttls`), `smtp_host`, `smtp_port`,
`smtp_security` (`ssl` or `starttls`), and optionally `smtp_username` and
`smtp_password` if your outgoing server uses a different login. If you leave
out the host and port lines, mailbox.org's servers are used.

See [`schedule-send.example.ini`](schedule-send.example.ini) for a commented
example.
