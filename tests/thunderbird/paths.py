"""Where the Thunderbird tests find things.

Everything is found relative to this repository, except:
  TEST_HOME  where setup.sh installs Thunderbird and the test mail server, and
             where test runs keep their profiles, logs and screenshots
             (default /var/tmp/schedule-send-tests)
  TB_BIN     a Thunderbird 140+ binary to use instead of the one setup.sh installs
"""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
ADDON = os.path.abspath(os.path.join(HERE, "..", ".."))
THEME_DIR = os.path.abspath(os.path.join(ADDON, "..", "rainbow-high-contrast-theme"))
SERVER_SCRIPT = os.path.join(ADDON, "server", "schedule_send_server.py")
TEST_HOME = os.environ.get("TEST_HOME", "/var/tmp/schedule-send-tests")
TB = os.environ.get("TB_BIN") or os.path.join(TEST_HOME, "thunderbird", "usr", "lib", "thunderbird", "thunderbird")


def work_dir(name):
    """A fresh folder per test run, e.g. /var/tmp/schedule-send-tests/runs/local."""
    return os.path.join(TEST_HOME, "runs", name)
