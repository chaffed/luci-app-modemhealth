#!/usr/bin/env python3
"""Save what an AT&T gateway reports, to add or check support for it.

For AT&T's gateways with the /cgi-bin/*.ha web pages (CommScope/Arris
BGW620, BGW320, BGW210, and the older Pace and Arris models). Run it on a
computer connected to the gateway (directly, or behind your own router):

    python3 tools/capture-att.py              # about 2 minutes, no access code
    python3 tools/capture-att.py --login      # also the event log and system log
                                              # (asks for the Device Access Code
                                              # printed on the gateway)

It writes att-capture.zip. Look through it, then attach it to an issue at
https://github.com/chaffed/luci-app-modemhealth/issues.

What it does, and does not do:
- It only reads. The one thing it ever sends is the login, and only with
  --login: one attempt, and none after a refusal, so it can never lock the
  gateway's login. It never asks for anything that restarts, resets,
  updates or changes the gateway, and never for the list of your devices,
  your Wi-Fi settings or the connection tables.
- It reads the status pages that need no access code a few times, 30
  seconds apart, to see how the counters change.
- Before saving, it replaces what identifies you or your home: serial
  numbers, MAC addresses, public IPv4 addresses, every IPv6 address and Wi-Fi
  names. The same original gets the same stand-in everywhere. Your access
  code is never written anywhere. --raw saves the originals as well, for
  you only; never share that folder.
"""

import argparse
import getpass
import hashlib
import http.cookiejar
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

CGI = "/cgi-bin/"
# Read without the access code.
OPEN_PAGES = ["sysinfo.ha", "broadbandstatistics.ha", "fiberstat.ha"]
# Read after the login (--login). Not home.ha or devices.ha (your devices),
# not wconfig*.ha (Wi-Fi, with its password), not logs.ha or nattable.ha
# (every device's connections).
LOGIN_PAGES = ["events.ha", "syslog.ha"]
# Samples of these pages, to see the counters and uptime move.
SAMPLED = ["sysinfo.ha", "broadbandstatistics.ha"]
# Nothing outside this list is ever requested: the tool cannot ask for a
# restart (restart.ha), a factory reset (reset.ha), a firmware update
# (update.ha) or a setting by mistake.
ALLOWED = set(CGI + p for p in OPEN_PAGES + LOGIN_PAGES) | {CGI + "login.ha"}


# ------------------------------------------------------------------ redaction

# Table rows (<th scope="row">Label</th><td>value</td>) whose value
# identifies the gateway, the line or the home.
LABEL_KINDS = {
    "serial number": "serial", "vendor sn": "serial",
    "mac address": "mac",
    "broadband ipv4 address": "ip", "gateway ipv4 address": "ip",
    "global unicast ipv6 address": "ip", "link local address": "ip", "default ipv6 gateway address": "ip",
    "network name (ssid)": "ssid",
}
ROW_RE = re.compile(r'(<th[^>]*>\s*)([^<]+?)(\s*</th>\s*<td[^>]*>\s*)([^<]*?)(\s*</td>)', re.I)
MAC_RE = re.compile(r"(?<![0-9A-Fa-f:-])[0-9A-Fa-f]{2}([:-])[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}(?![0-9A-Fa-f:-])")
IPV4_RE = re.compile(r"(?<![\w.-])\d{1,3}(?:\.\d{1,3}){3}(?![\d.])")
# Candidates only; ipaddress decides. A time such as 15:58:32 is not one.
IPV6_RE = re.compile(r"(?<![0-9A-Za-z:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![0-9A-Za-z:])")
NONCE_RE = re.compile(r'(name="nonce"\s+value=")[^"]*(")', re.I)
UNAVAILABLE = {"", "unavailable", "n/a", "none", "-", "::", "0.0.0.0"}
# The stand-ins come from the documentation ranges (RFC 5737, RFC 3849, RFC
# 7042), which no real gateway reports: a value in them is already redacted.
DOC_NETS = [ipaddress.ip_network("192.0.2.0/24"), ipaddress.ip_network("2001:db8::/32")]


STANDIN_RE = re.compile(r"^(?:SERIAL|SSID)-\d+$")


def standin_already(value):
    if STANDIN_RE.match(value):
        return True
    if value.upper().startswith("00:00:5E:00:53:"):
        return True
    try:
        a = ipaddress.ip_address(value)
    except ValueError:
        return False
    return any(a in n for n in DOC_NETS)


class Redactor:
    """Replaces identifying values with stand-ins: the same original gets
    the same stand-in in every file."""

    def __init__(self):
        self.seen = {}      # (kind, original) -> stand-in
        self.counts = {}    # kind -> how many different values
        self.secrets = set()

    def standin(self, kind, value):
        k = (kind, value)
        if k in self.seen:
            return self.seen[k]
        n = self.counts.get(kind, 0) + 1
        self.counts[kind] = n
        if kind == "mac":
            s = "00:00:5E:00:53:%02X" % (n % 256)
        elif kind == "ip":
            s = "2001:db8::%x" % n if ":" in value else "192.0.2.%d" % (n % 254 + 1)
        else:
            s = "%s-%d" % (kind.upper(), n)
        self.seen[k] = s
        return s

    def page(self, html):
        if not isinstance(html, str):
            return html

        def row(m):
            kind = LABEL_KINDS.get(m.group(2).strip().lower())
            val = m.group(4)
            if not kind or val.strip().lower() in UNAVAILABLE or standin_already(val.strip()):
                return m.group(0)
            if kind == "mac":
                val = val.strip().upper().replace("-", ":")
            return m.group(1) + m.group(2) + m.group(3) + self.standin(kind, val.strip()) + m.group(5)
        html = ROW_RE.sub(row, html)
        html = NONCE_RE.sub(r"\1NONCE\2", html)
        return self.text(html)

    def text(self, s):
        """Free text: what the label rules found, anywhere, then patterns."""
        for (kind, orig), stand in list(self.seen.items()):
            if len(orig) >= 4:
                s = s.replace(orig, stand)
        s = MAC_RE.sub(lambda m: m.group(0) if standin_already(m.group(0)) else self.standin("mac", m.group(0).upper().replace("-", ":")), s)

        def ip4(m):
            try:
                a = ipaddress.ip_address(m.group(0))
            except ValueError:
                return m.group(0)
            keep = a.is_private or a.is_loopback or a.is_link_local or a.is_unspecified or standin_already(m.group(0))
            return m.group(0) if keep else self.standin("ip", m.group(0))

        def ip6(m):
            t = m.group(0)
            if "::" not in t and t.count(":") < 7:
                return t
            try:
                a = ipaddress.IPv6Address(t)
            except ValueError:
                return t
            return t if (a.is_unspecified or a.is_loopback or standin_already(t)) else self.standin("ip", t)
        s = IPV4_RE.sub(ip4, s)
        return IPV6_RE.sub(ip6, s)

    def summary(self):
        names = {"serial": "serial numbers", "mac": "MAC addresses", "ip": "IP addresses",
                 "ssid": "Wi-Fi names", "secret": "access codes"}
        return ["%d %s" % (n, names.get(k, k)) for k, n in sorted(self.counts.items())]


# ------------------------------------------------------------------ requests

class Gateway:
    def __init__(self, host, timeout):
        self.host = host
        self.timeout = timeout
        self.jar = http.cookiejar.CookieJar()
        self.opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(self.jar))
        self.requests = []   # what was asked, for the record (no bodies, no cookies)

    def request(self, path, form=None):
        if path not in ALLOWED:
            raise RuntimeError("not allowed: %s" % path)   # a bug in this tool, never a request
        url = "http://%s%s" % (self.host, path)
        data = urllib.parse.urlencode(form).encode() if form is not None else None
        req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
        t0 = time.time()
        rec = {"method": req.get_method(), "path": path, "at": round(t0, 3)}
        try:
            with self.opener.open(req, timeout=self.timeout) as r:
                text = r.read().decode("utf-8", "replace")
                rec.update(status=r.status, final=urllib.parse.urlparse(r.geturl()).path)
        except urllib.error.HTTPError as e:
            text = e.read().decode("utf-8", "replace")
            rec.update(status=e.code)
        except Exception as e:   # unreachable, refused, timed out
            text = None
            rec.update(status=None, error=type(e).__name__ + ": " + str(getattr(e, "reason", e)))
        rec["ms"] = round((time.time() - t0) * 1000)
        self.requests.append(rec)
        return rec, text


def needs_login(html):
    return bool(html) and "Access Code Required" in html


def nonce_of(html):
    m = re.search(r'name="nonce"\s+value="([^"]*)"', html or "")
    return m.group(1) if m else None


def is_att(html):
    return bool(html) and "Model Number" in html and ("AT&amp;T" in html or "AT&T" in html or "att_logo" in html)


def login(gw, code, say):
    """One attempt, as the gateway's own login page does it. Returns True
    when the gateway took the code."""
    # The form (and its nonce) comes only once the gateway has set its
    # cookie, so the page is asked for twice.
    rec, page = gw.request(CGI + LOGIN_PAGES[0])
    nonce = nonce_of(page)
    if not nonce:
        rec, page = gw.request(CGI + LOGIN_PAGES[0])
        nonce = nonce_of(page)
    if not nonce:
        say("The gateway's login page had no form; not logging in.")
        return False, {"status": rec.get("status"), "form": False}
    form = {"nonce": nonce, "password": "*" * len(code),
            "hashpassword": hashlib.md5((code + nonce).encode()).hexdigest(), "Continue": "Continue"}
    rec, reply = gw.request(CGI + "login.ha", form)
    ok = rec.get("status") == 200 and not needs_login(reply)
    if ok:
        rec2, page = gw.request(CGI + LOGIN_PAGES[0])
        ok = rec2.get("status") == 200 and not needs_login(page)
    return ok, {"status": rec.get("status"), "accepted": ok, "reply": reply if not ok else None}


def collect(gw, samples, interval, code, say):
    files = {}
    rec, text = gw.request(CGI + "sysinfo.ha")
    found = rec.get("status") == 200 and is_att(text)
    files["about.json"] = {"tool": "capture-att.py 1", "host": gw.host, "found": found,
                           "captured": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
    if not found:
        say("Nothing answered like an AT&T gateway at %s." % gw.host)
        return files
    files["pages/sysinfo.html"] = text
    for p in OPEN_PAGES[1:]:
        rec, text = gw.request(CGI + p)
        files["pages/" + p.replace(".ha", ".html")] = text
    say("Saved the status pages.")
    if code is not None:
        ok, result = login(gw, code, say)
        files["pages/login-result.json"] = result
        if ok:
            for p in LOGIN_PAGES:
                rec, text = gw.request(CGI + p)
                files["pages/" + p.replace(".ha", ".html")] = text
            say("Logged in; saved the event log and the system log.")
        else:
            say("The gateway did not take the access code (HTTP %s). Not trying again, so the login cannot lock." % result.get("status"))
    say("Reading the status %d times, %d s apart..." % (samples, interval))
    for i in range(samples):
        if i:
            time.sleep(interval)
        for p in SAMPLED:
            rec, text = gw.request(CGI + p)
            files["samples/%s-%02d.html" % (p.replace(".ha", ""), i + 1)] = text
        say("  sample %d of %d" % (i + 1, samples))
    return files


# ------------------------------------------------------------------ output

README = """What this is
------------
Pages of an AT&T gateway, saved by Modem Health's capture-att.py to add or
check support for it. Captured: {captured}.

Replaced before saving (each with a stand-in; the same original gets the
same stand-in everywhere): {removed}.

Please look through the files before sharing them, the event and system
logs especially. If you see anything that identifies you or your home (a
name, a device name, an address, an account number), delete it, or tell us
in the issue and don't attach the file.
"""


def write(out, files, redactor, raw_files=None):
    os.makedirs(out, exist_ok=True)
    reqs = files.pop("_requests", [])
    # Label rules first in every page, so their values are known everywhere.
    clean = {}
    for name, c in sorted(files.items(), key=lambda kv: not kv[0].startswith("pages/sysinfo")):
        clean[name] = redactor.page(c) if isinstance(c, str) else c
    clean = {name: (redactor.text(json.dumps(c, indent=2, sort_keys=True)) + "\n" if not isinstance(c, str) else redactor.text(c))
             for name, c in clean.items()}
    clean["requests.json"] = json.dumps(reqs, indent=2) + "\n"
    for name, t in clean.items():
        for s in redactor.secrets:
            if s and s in t:
                clean[name] = t = t.replace(s, "REMOVED")
    about = files.get("about.json", {})
    clean["README.txt"] = README.format(captured=about.get("captured"), removed=", ".join(redactor.summary()) or "nothing")
    for name, t in clean.items():
        path = os.path.join(out, name)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(t)
    zpath = out.rstrip("/") + ".zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for name, t in sorted(clean.items()):
            z.writestr(os.path.join(os.path.basename(out.rstrip("/")), name), t)
    if raw_files is not None:
        rawdir = out.rstrip("/") + "-raw"
        os.makedirs(rawdir, exist_ok=True)
        with open(os.path.join(rawdir, "everything.json"), "w") as f:
            json.dump(raw_files, f, indent=2, default=str)
    return zpath


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="192.168.1.254", help="the gateway's address (default 192.168.1.254)")
    ap.add_argument("--login", action="store_true", help="also log in once and save the event and system logs")
    ap.add_argument("--samples", type=int, default=3)
    ap.add_argument("--interval", type=float, default=30, help="seconds between samples (default 30)")
    ap.add_argument("--timeout", type=float, default=15)
    ap.add_argument("--out", default="att-capture")
    ap.add_argument("--raw", action="store_true", help="also keep the originals (never share them)")
    args = ap.parse_args(argv)
    if args.samples < 1:
        ap.error("--samples must be at least 1")
    code = None
    if args.login:
        code = os.environ.get("ATT_CAPTURE_CODE") if os.environ.get("ATT_CAPTURE_TEST") else None
        if code is None:
            code = getpass.getpass("Device Access Code (on the gateway's label; not shown, not saved): ")
    gw = Gateway(args.host, args.timeout)
    files = collect(gw, args.samples, args.interval, code, lambda s: print(s, flush=True))
    raw = dict(files) if args.raw else None
    files["_requests"] = gw.requests
    r = Redactor()
    if code:
        r.secrets.add(code)
        r.counts["secret"] = 1
    zpath = write(args.out, files, r, raw)
    print("\nSaved %s/ and %s." % (args.out, zpath))
    print("Replaced: %s." % (", ".join(r.summary()) or "nothing"))
    print("Look through the files, then attach the zip to an issue at\nhttps://github.com/chaffed/luci-app-modemhealth/issues")
    return 0 if files.get("about.json", {}).get("found") else 1


if __name__ == "__main__":
    sys.exit(main())
