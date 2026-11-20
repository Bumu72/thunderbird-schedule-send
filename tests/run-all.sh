#!/bin/bash
# Runs every test and prints a summary. The Thunderbird tests need setup.sh
# first; with --quick only the Node tests run (a few seconds, no setup).
cd "$(dirname "$0")"
results=()
status=0

run() {
  local name=$1
  shift
  echo
  echo "=== $name"
  if "$@"; then
    results+=("PASS  $name")
  else
    results+=("FAIL  $name")
    status=1
  fi
}

run "time windows and formats" node node/time.test.js
run "popup" node node/popup.test.js
run "popup tooltips" node node/tooltips.test.js
run "options page" node node/options.test.js
run "email as sent (format, Bcc, receipts)" node node/outgoing.test.js

if [ "${1:-}" != "--quick" ]; then
  run "server script" python3 -u thunderbird/test_server_script.py
  run "no leftover drafts (local account)" python3 -u thunderbird/test_drafts.py local
  run "no leftover drafts (IMAP account)" python3 -u thunderbird/test_drafts.py imap
  run "Thunderbird, local account" python3 -u thunderbird/test_local.py
  run "Thunderbird, IMAP + server sender" python3 -u thunderbird/test_imap_server.py
fi

echo
echo "=== Summary"
printf '%s\n' "${results[@]}"
exit $status
