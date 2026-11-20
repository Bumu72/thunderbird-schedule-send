"""Minimal Marionette client for driving a test Thunderbird (chrome context)."""
import base64
import json
import socket
import time


class Marionette:
    def __init__(self, host="127.0.0.1", port=2828, timeout=60):
        deadline = time.time() + timeout
        while True:
            try:
                self.sock = socket.create_connection((host, port), timeout=10)
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(0.5)
        self.sock.settimeout(120)
        self.buf = b""
        self.msg_id = 0
        self._read()  # greeting
        self.cmd("WebDriver:NewSession", {"capabilities": {}})
        self.cmd("Marionette:SetContext", {"value": "chrome"})

    def _read(self):
        while b":" not in self.buf:
            self.buf += self.sock.recv(65536)
        length, rest = self.buf.split(b":", 1)
        length = int(length)
        while len(rest) < length:
            rest += self.sock.recv(65536)
        body, self.buf = rest[:length], rest[length:]
        return json.loads(body)

    def cmd(self, name, params=None):
        self.msg_id += 1
        data = json.dumps([0, self.msg_id, name, params or {}]).encode()
        self.sock.sendall(str(len(data)).encode() + b":" + data)
        while True:
            msg = self._read()
            if msg[0] == 1 and msg[1] == self.msg_id:
                if msg[2]:
                    raise RuntimeError(f"{name}: {msg[2]}")
                return msg[3]

    def js(self, script, args=None, sandbox="system"):
        res = self.cmd("WebDriver:ExecuteAsyncScript" if "resolve" in script else "WebDriver:ExecuteScript",
                       {"script": script, "args": args or [], "sandbox": sandbox, "newSandbox": False})
        return res.get("value")

    def handles(self):
        return self.cmd("WebDriver:GetWindowHandles")

    def switch(self, handle):
        self.cmd("WebDriver:SwitchToWindow", {"handle": handle, "focus": True})

    def screenshot(self, path):
        res = self.cmd("WebDriver:TakeScreenshot", {"full": False, "hash": False})
        with open(path, "wb") as f:
            f.write(base64.b64decode(res["value"]))
