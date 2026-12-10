#!/usr/bin/env python3
"""tools/capture-att.py against tests/fake_att.py: it keeps the gateway safe
(reads only its allowed pages, logs in at most once and never after a
refusal) and leaves nothing identifying in what it saves; the redactor
replaces addresses and serials and keeps everything that only looks like
one (times, versions, counters).

Run: python3 tests/capture_att.test.py
"""
import importlib.util
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TOOL = os.path.join(ROOT, "tools", "capture-att.py")
OUT = os.path.join(ROOT, ".test-out", "capture-att")
CODE = "2345678901"
FAIL = 0

spec = importlib.util.spec_from_file_location("capture_att", TOOL)
cap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cap)


def ok(cond, name):
    global FAIL
    if not cond:
        FAIL += 1
    print(("ok   " if cond else "FAIL ") + name)
    return cond


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def ctl(port, path):
    with urllib.request.urlopen("http://127.0.0.1:%d/_control/%s" % (port, path), timeout=5) as r:
        return json.loads(r.read())


def run(port, *extra, code=None):
    out = os.path.join(OUT, "run")
    shutil.rmtree(OUT, ignore_errors=True)
    os.makedirs(OUT)
    env = dict(os.environ)
    if code is not None:
        env.update(ATT_CAPTURE_TEST="1", ATT_CAPTURE_CODE=code)
    p = subprocess.run([sys.executable, "-I", TOOL, "--host", "127.0.0.1:%d" % port, "--samples", "2", "--interval", "0",
                        "--out", out] + list(extra), capture_output=True, text=True, env=env, timeout=60)
    files = {}
    for d, _, names in os.walk(out):
        for n in names:
            with open(os.path.join(d, n), encoding="utf-8") as f:
                files[os.path.relpath(os.path.join(d, n), out)] = f.read()
    return p, files, out


# ------------------------------------------------------------- the redactor
r = cap.Redactor()
page = """<tr><th scope="row">Serial Number</th><td class="col2">R95VZ1234567</td></tr>
<tr><th scope="row">MAC Address</th><td class="col2">a0:b1:c2:d3:e4:f5</td></tr>
<tr><th scope="row">Broadband IPv4 Address</th><td class="col2">99.31.4.17</td></tr>
<tr><th scope="row">Global Unicast IPv6 Address</th><td class="col2">2600:1700:4a1:e0::</td></tr>
<tr><th scope="row">Link Local Address</th><td class="col2">fe80::a2b1:c2ff:fed3:e4f5</td></tr>
<tr><th scope="row">Vendor SN</th><td>Unavailable</td></tr>
<tr><th scope="row">Software Version</th><td class="col2">5.33.5</td></tr>
<tr><th scope="row">Time Since Last Reboot</th><td class="col2">00:06:51:24</td></tr>
<tr><th scope="row">Current Date/Time</th><td class="col2">2026-12-09T16:03:26</td></tr>
<tr><th scope="row">Hardware Version</th><td class="col2">02002300460053</td></tr>
<tr><th scope="row">Receive Bytes</th><td class="col2">3888368571</td></tr>
<p>Event: WAN up, address 99.31.4.17, gateway 99.31.4.1, LAN host 192.168.1.64, mac A0-B1-C2-D3-E4-F5</p>
<input type="hidden" name="nonce" value="8f2c9e0d1a2b3c4d" />"""
out = r.page(page)
for real in ("R95VZ1234567", "a0:b1:c2:d3:e4:f5", "A0:B1:C2:D3:E4:F5", "A0-B1-C2-D3-E4-F5", "99.31.4.17", "99.31.4.1",
             "2600:1700:4a1:e0::", "fe80::a2b1:c2ff:fed3:e4f5", "8f2c9e0d1a2b3c4d"):
    ok(real not in out, "redactor: replaces %s" % real)
for kept in ("5.33.5", "00:06:51:24", "2026-12-09T16:03:26", "02002300460053", "3888368571", "192.168.1.64", "Unavailable"):
    ok(kept in out, "redactor: keeps %s" % kept)
ok(out.count("00:00:5E:00:53:01") == 2 and "192.0.2." in out, "redactor: the same original gets the same stand-in")
ok(r.page(out) == out, "redactor: a second pass changes nothing (stand-ins are left alone)")

# ------------------------------------------------------------- the allow-list
for p in ("restart.ha", "reset.ha", "update.ha", "home.ha", "devices.ha", "wconfig.ha", "wconfig_unified.ha", "logs.ha", "nattable.ha"):
    ok("/cgi-bin/" + p not in cap.ALLOWED, "never allowed: " + p)
try:
    cap.Gateway("127.0.0.1:1", 1).request("/cgi-bin/restart.ha")
    ok(False, "a path outside the list raises before any request")
except RuntimeError:
    ok(True, "a path outside the list raises before any request")

# ------------------------------------------------------------- against the fake
port = free_port()
srv = subprocess.Popen([sys.executable, os.path.join(HERE, "fake_att.py"), "--port", str(port), "--code", CODE])
try:
    for _ in range(50):
        try:
            ctl(port, "reset")
            break
        except OSError:
            time.sleep(0.1)

    p, files, out = run(port)
    log = ctl(port, "log")
    ok(p.returncode == 0, "no login: finds the gateway")
    ok({"pages/sysinfo.html", "pages/broadbandstatistics.html", "pages/fiberstat.html"} <= set(files), "no login: saves the three status pages")
    ok(sum(1 for f in files if f.startswith("samples/")) == 4, "no login: saves the samples")
    ok(all(e["method"] == "GET" for e in log["log"]) and log["forbidden"] == 0 and log["logins"] == 0,
       "no login: only GETs of allowed pages, no login")
    ok(not any("events" in e["path"] or "syslog" in e["path"] for e in log["log"]), "no login: never asks for the logs")
    ok(os.path.exists(out + ".zip") and len(zipfile.ZipFile(out + ".zip").namelist()) == len(files), "no login: the zip holds the same files")

    ctl(port, "reset")
    p, files, out = run(port, "--login", code=CODE)
    log = ctl(port, "log")
    ok(log["logins"] == 1 and log["forbidden"] == 0, "login: exactly one login, nothing forbidden")
    ok("pages/events.html" in files and "Event Log" in files["pages/events.html"], "login: saves the event log")
    ok("pages/syslog.html" in files, "login: saves the system log")
    ok(not any(CODE in t for t in files.values()), "login: the access code is in no saved file")
    ok(CODE not in p.stdout + p.stderr, "login: nor in the output")
    ok(not any(cap.hashlib.md5(CODE.encode()).hexdigest()[:12] in t for t in files.values()), "login: no hash of it either")

    ctl(port, "reset")
    p, files, out = run(port, "--login", code="9999999999")
    log = ctl(port, "log")
    ok(log["logins"] == 1 and log["refused"] == 1, "wrong code: one attempt, not retried")
    ok("pages/events.html" not in files and "did not take the access code" in p.stdout, "wrong code: says so and saves no logs")
    ok("9999999999" not in json.dumps(files), "wrong code: the code is in no saved file")
finally:
    srv.terminate()

print("\nall checks passed" if not FAIL else "\n%d check(s) failed" % FAIL)
sys.exit(1 if FAIL else 0)
