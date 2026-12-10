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
/_control/set?key=value changes the reply (see Gateway.reset); a key that
is a row's label (e.g. "Line State") sets that row's value on the page,
/_control/later?seconds=N moves the gateway's clock and uptime on,
/_control/reset puts everything back.
"""

import argparse
import hashlib
import json
import os
import re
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


def row_re(label):
    return re.compile(r"(<th[^>]*>\s*" + re.escape(label) + r"\s*</th>\s*<td[^>]*>)\s*([^<]*?)\s*(</td>)")


def row_of(html, label):
    m = row_re(label).search(html)
    return m.group(2) if m else ""


def set_row(html, label, value):
    """The first row with this label gets this value (as the page writes it)."""
    return row_re(label).sub(lambda m: m.group(1) + "\n" + value + "\n" + m.group(3), html, count=1)


def dhms_s(text):
    d, h, m, s = (int(x) for x in text.split(":"))
    return ((d * 24 + h) * 60 + m) * 60 + s


def dhms(secs):
    return "%02d:%02d:%02d:%02d" % (secs // 86400, secs // 3600 % 24, secs // 60 % 60, secs % 60)


def later_iso(text, secs):
    import datetime
    t = datetime.datetime.strptime(text.rstrip("Z"), "%Y-%m-%dT%H:%M:%S") + datetime.timedelta(seconds=secs)
    return t.strftime("%Y-%m-%dT%H:%M:%S") + ("Z" if text.endswith("Z") else "")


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
            "later": "0",       # 1: the counters of a later sample
            "status": "200",    # the HTTP status of the status pages
            "hang": "0",        # 1: never answer the status pages
            "garbage": "0",     # 1: a page that is not the gateway's
        }
        self.rows = {}          # label -> value, set on the pages
        self.ahead = 0          # seconds the clock and uptime have moved on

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
            q = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
            if url.path == "/_control/log":
                return self.send(200, {"log": gw.log, "logins": gw.logins, "refused": gw.refused, "forbidden": gw.forbidden})
            if url.path == "/_control/reset":
                gw.reset()
                return self.send(200, {"ok": True})
            if url.path == "/_control/set":
                for k, v in q.items():
                    if k in gw.state:
                        gw.state[k] = v
                    elif v == "":
                        gw.rows.pop(k, None)   # back to the page's own value
                    else:
                        gw.rows[k] = v
                return self.send(200, {"state": gw.state, "rows": gw.rows})
            if url.path == "/_control/later":
                gw.ahead += int(q.get("seconds", "300"))
                return self.send(200, {"ahead": gw.ahead})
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
                if gw.state["hang"] == "1":
                    import time
                    time.sleep(30)
                    return
                if gw.state["status"] != "200":
                    return self.send(int(gw.state["status"]), "<html><body>Error</body></html>")
                if gw.state["garbage"] == "1":
                    return self.send(200, "<html><body><table><tr><th>Model</th><td>x</td></tr></table></body></html>")
                body = page(OPEN[name])
                if name == "broadbandstatistics.ha" and gw.state["later"] == "1":
                    body = page("broadbandstatistics-later.html")
                if name == "sysinfo.ha" and gw.ahead:
                    body = set_row(body, "Time Since Last Reboot", dhms(dhms_s(row_of(body, "Time Since Last Reboot")) + gw.ahead))
                    body = set_row(body, "Current Date/Time", later_iso(row_of(body, "Current Date/Time"), gw.ahead))
                for label, value in gw.rows.items():
                    body = set_row(body, label, value)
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
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--code", default="2345678901")
    args = ap.parse_args()
    gw = Gateway(args.code)
    ThreadingHTTPServer((args.bind, args.port), handler_for(gw)).serve_forever()


if __name__ == "__main__":
    main()
