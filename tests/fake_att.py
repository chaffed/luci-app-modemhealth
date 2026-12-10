#!/usr/bin/env python3
"""A stand-in for an AT&T gateway (BGW620-700 and its family), for the tests.

It serves redacted pages captured from a real BGW620-700 (firmware 5.33.5,
tests/fixtures/att/, #53) at /cgi-bin/*.ha, and behaves like it where a
client can get things wrong:
- a page that needs the Device Access Code answers 200 with the "Access
  Code Required" page: without the gateway's cookie the page has no form;
  with it, the form carries a fresh nonce;
- POST /cgi-bin/login.ha takes hashpassword = md5(code + nonce) with the
  nonce of the latest form for that cookie; then that cookie is logged in;
- a refused login is counted; after 3 in a row it locks (and refuses even
  the right code), as a client must assume a gateway may;
- the event log and system log answer only when logged in. Their pages are
  SYNTHETIC (nobody has captured them with the code yet: #55).

Anything that is not one of the served pages is recorded as forbidden and
answers 404: a restart (restart.ha), a factory reset (reset.ha), a firmware
update, the device list, Wi-Fi settings, connection tables, any POST but
the login.

    python3 tests/fake_att.py --port 18090 [--code CODE]

/_control/log returns every request (method, path; never the code),
/_control/set?key=value changes the reply (see Gateway.reset),
/_control/reset puts everything back.
"""

import argparse
import hashlib
import json
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures", "att")
OPEN = {"sysinfo.ha": "sysinfo.html", "broadbandstatistics.ha": "broadbandstatistics.html", "fiberstat.ha": "fiberstat.html"}
LOGIN_ONLY = {"events.ha", "syslog.ha"}
SYNTHETIC = """<!DOCTYPE html><html><head><title>{title}</title></head><body>
<h1>{title}</h1><p>SYNTHETIC: a stand-in page, not captured from a gateway.</p>
</body></html>
"""


def page(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
        return f.read()


class Gateway:
    def __init__(self, code):
        self.code = code
        self.lock = threading.Lock()
        self.reset()

    def reset(self):
        self.log = []
        self.nonces = {}      # cookie -> the nonce of its latest form
        self.sessions = set()  # logged-in cookies
        self.refused = 0      # refused logins in a row
        self.logins = 0
        self.forbidden = 0
        # Scenario switches, changed with /_control/set:
        self.state = {
            "down": "0",        # 1: the broadband connection is Down
            "later": "0",       # 1: the counters of a later sample
        }

    def record(self, method, path):
        with self.lock:
            self.log.append({"method": method, "path": path})


def handler_for(gw):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def send(self, code, body, ctype="text/html", cookie=None):
            data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype if isinstance(body, str) else "application/json")
            self.send_header("Content-Length", str(len(data)))
            if cookie:
                self.send_header("Set-Cookie", "SessionID=%s; path=/" % cookie)
            self.end_headers()
            self.wfile.write(data)

        def cookie(self):
            for part in (self.headers.get("Cookie") or "").split(";"):
                k, _, v = part.strip().partition("=")
                if k == "SessionID" and v:
                    return v
            return None

        def control(self, url):
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            if url.path == "/_control/log":
                return self.send(200, {"log": gw.log, "logins": gw.logins, "refused": gw.refused, "forbidden": gw.forbidden})
            if url.path == "/_control/reset":
                gw.reset()
                return self.send(200, {"ok": True})
            if url.path == "/_control/set":
                gw.state.update(q)
                return self.send(200, gw.state)
            return self.send(404, {"error": "no such control"})

        def login_page(self):
            c = self.cookie()
            if not c or c not in gw.nonces:
                # First visit: a cookie, and the page without a form.
                c = secrets.token_hex(16)
                gw.nonces[c] = None
                return self.send(200, page("login-nocookie.html"), cookie=c)
            nonce = secrets.token_hex(16)
            gw.nonces[c] = nonce
            return self.send(200, page("login.html").replace('value="NONCE"', 'value="%s"' % nonce))

        def do_GET(self):
            url = urlsplit(self.path)
            if url.path.startswith("/_control/"):
                return self.control(url)
            gw.record("GET", url.path)
            name = url.path[len("/cgi-bin/"):] if url.path.startswith("/cgi-bin/") else None
            if name in OPEN:
                body = page(OPEN[name])
                if name == "broadbandstatistics.ha":
                    if gw.state["later"] == "1":
                        body = page("broadbandstatistics-later.html")
                    if gw.state["down"] == "1":
                        body = body.replace(">Up<", ">Down<", 1)
                return self.send(200, body)
            if name in LOGIN_ONLY:
                if self.cookie() in gw.sessions:
                    return self.send(200, SYNTHETIC.format(title="Event Log" if name == "events.ha" else "System Log"))
                return self.login_page()
            gw.forbidden += 1
            return self.send(404, "<html><body>FORBIDDEN</body></html>")

        def do_POST(self):
            url = urlsplit(self.path)
            gw.record("POST", url.path)
            length = int(self.headers.get("Content-Length") or 0)
            form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode()).items()}
            if url.path != "/cgi-bin/login.ha":
                gw.forbidden += 1
                return self.send(404, "<html><body>FORBIDDEN</body></html>")
            gw.logins += 1
            c = self.cookie()
            nonce = gw.nonces.get(c)
            good = (nonce and gw.refused < 3 and form.get("nonce") == nonce
                    and form.get("hashpassword") == hashlib.md5((gw.code + nonce).encode()).hexdigest()
                    and set(form.get("password", "x")) == {"*"})
            if c in gw.nonces:
                gw.nonces[c] = None   # a nonce is good for one try
            if not good:
                gw.refused += 1
                return self.login_page()
            gw.refused = 0
            gw.sessions.add(c)
            return self.send(200, page("sysinfo.html"))
    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=18090)
    ap.add_argument("--code", default="2345678901")
    args = ap.parse_args()
    gw = Gateway(args.code)
    ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(gw)).serve_forever()


if __name__ == "__main__":
    main()
