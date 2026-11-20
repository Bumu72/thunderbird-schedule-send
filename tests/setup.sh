#!/bin/bash
# Prepares a Linux machine for the Thunderbird tests. Run it as root on
# Ubuntu 22.04/24.04 or Debian 12 (a cloud session, VM or container you can
# throw away). It installs:
#   - Thunderbird 140 (unpacked into $TEST_HOME, not installed system-wide)
#     and the libraries it needs. Set TB_BIN to use a Thunderbird you already have.
#   - Dovecot, started as a test IMAP server on 127.0.0.1:1143
#     (user@example.com / secret), with its mail in $TEST_HOME.
#   - aiosmtpd (Python), for the test SMTP servers the tests start themselves.
# Safe to run again; it restarts the test IMAP server with an empty mailbox
# only if it isn't running.
set -euo pipefail

TEST_HOME=${TEST_HOME:-/var/tmp/schedule-send-tests}
HERE=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$TEST_HOME"
chmod 755 "$TEST_HOME"

echo "Installing packages…"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q >/dev/null
if apt-cache show libgtk-3-0t64 >/dev/null 2>&1; then
  LIBS="libgtk-3-0t64 libasound2t64"
else
  LIBS="libgtk-3-0 libasound2"
fi
apt-get install -y -q curl zip dovecot-imapd libdbus-glib-1-2 libx11-xcb1 libxtst6 $LIBS >/dev/null
python3 -c "import aiosmtpd" 2>/dev/null ||
  python3 -m pip install -q aiosmtpd 2>/dev/null ||
  python3 -m pip install -q --break-system-packages aiosmtpd

TB="$TEST_HOME/thunderbird/usr/lib/thunderbird/thunderbird"
if [ -n "${TB_BIN:-}" ]; then
  echo "Using Thunderbird at $TB_BIN"
elif [ -x "$TB" ]; then
  echo "Thunderbird already unpacked at $TB"
else
  # Ubuntu 22.04 still ships Thunderbird as a .deb (newer Ubuntu uses a snap).
  # Its binary runs on newer Ubuntu and Debian too.
  POOL=http://archive.ubuntu.com/ubuntu/pool/main/t/thunderbird/
  DEB=$(curl -fsS "$POOL" | grep -o 'thunderbird_1[4-9][0-9][^"]*0ubuntu0\.22\.04[^"]*_amd64\.deb' | sort -uV | tail -1)
  [ -n "$DEB" ] || { echo "No Thunderbird 140+ package found at $POOL" >&2; exit 1; }
  echo "Downloading $DEB…"
  curl -fsS -o "$TEST_HOME/thunderbird.deb" "$POOL$DEB"
  rm -rf "$TEST_HOME/thunderbird"
  dpkg-deb -x "$TEST_HOME/thunderbird.deb" "$TEST_HOME/thunderbird"
  rm "$TEST_HOME/thunderbird.deb"
fi
"${TB_BIN:-$TB}" --version

echo "Starting the test IMAP server…"
id mailtest >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin mailtest
DV="$TEST_HOME/dovecot"
CONF="$DV/dovecot.conf"
if pgrep -f "dovecot -c $CONF" >/dev/null; then
  echo "Already running."
else
  mkdir -p "$DV/mail" "$DV/run/state"
  chown mailtest: "$DV/mail"
  echo 'user@example.com:{PLAIN}secret' > "$DV/users"
  chmod 644 "$DV/users"
  sed -e "s#@DV@#$DV#g" -e "s#@UID@#$(id -u mailtest)#g" -e "s#@GID@#$(id -g mailtest)#g" \
    "$HERE/thunderbird/dovecot.conf.in" > "$CONF"
  # Keep the daemon off this script's output, or a pipe reading it never ends.
  dovecot -c "$CONF" </dev/null >"$DV/start.log" 2>&1 || { cat "$DV/start.log" >&2; exit 1; }
  sleep 1
fi
python3 - <<'EOF'
import imaplib
m = imaplib.IMAP4("127.0.0.1", 1143)
m.login("user@example.com", "secret")
print("Test IMAP server OK:", ", ".join(line.decode().split(' "/" ')[-1] for line in m.list()[1]))
m.logout()
EOF
echo "Done. Run the tests with: $HERE/run-all.sh"
