#!/usr/bin/env python3
"""Backend test for AT&T gateways (#54): the real `modemhealth check`, in an
OpenWrt 23.05 container, against tests/fake_att.py (redacted pages of a real
BGW620-700). Checks detection, what is stored for a good check, the WAN
counters (change since the previous check, after a restart, across a 32-bit
wrap), events for the link going down and coming back, a speed change and
IPv6, the switch from another modem, every kind of failure, Test connection,
Restart (not supported), the data reply, and that the backend asks the
gateway for nothing but its two open status pages.

Needs docker and python3. Run: python3 tests/backend_att.test.py
"""
import csv
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGE = "modemhealth-test-openwrt"
PORT = 18791
failures = []


def check(cond, what):
    print(("ok   " if cond else "FAIL ") + what)
    if not cond:
        failures.append(what)


def config(host, data_dir, modem_type="auto"):
    return "\n".join(["config modemhealth 'main'", "\toption modem_type '%s'" % modem_type, "\toption host '%s'" % host,
                      "\toption username 'admin'", "\toption timeout '3'", "\toption ping_host 'att'",
                      "\toption data_dir '%s'" % data_dir, ""])


def rows(d, kind):
    out = []
    folder = os.path.join(d, kind)
    if os.path.isdir(folder):
        for name in sorted(os.listdir(folder)):
            with open(os.path.join(folder, name)) as f:
                out += list(csv.DictReader(f))
    return out


def q(**kw):
    from urllib.parse import urlencode
    return urlencode(kw)


def main():
    subprocess.run(["docker", "build", "-q", "--platform", "linux/amd64", "-t", IMAGE, os.path.join(ROOT, "tests", "openwrt")],
                   check=True, stdout=subprocess.DEVNULL)
    fake = subprocess.Popen([sys.executable, os.path.join(ROOT, "tests", "fake_att.py"), "--bind", "0.0.0.0", "--port", str(PORT)],
                            stdout=subprocess.DEVNULL)
    os.makedirs(os.path.join(ROOT, ".test-out"), exist_ok=True)
    out = tempfile.mkdtemp(prefix="att-", dir=os.path.join(ROOT, ".test-out"))
    try:
        for _ in range(50):
            try:
                socket.create_connection(("127.0.0.1", PORT), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.1)
        host = "att:%d" % PORT

        def ctl(what):
            return "curl -s 'http://att:%d/_control/%s' >/dev/null" % (PORT, what)

        steps = []

        def scenario(name, cfg, before=":", command="modemhealth check", keep=False, save=None):
            data = "/out/%s/data" % name
            steps.append("mkdir -p /out/%s" % name)
            if not keep:
                steps.append("rm -rf /var/run/modemhealth")
            with open(os.path.join(out, name + ".uci"), "w") as f:
                f.write(cfg.replace("DATA", data))
            steps.append("cp /out/%s.uci /etc/config/modemhealth; touch -d '2000-01-01 00:00:00' /etc/config/modemhealth" % name)
            steps.append(before)
            steps.append("%s > /out/%s/%s 2>&1; echo $? > /out/%s/exit" % (command, name, save or "output.txt", name))

        cfg = config(host, "DATA")
        # 1. Detection and a first check.
        scenario("line", cfg, ctl("reset"))
        steps.append("cp /var/run/modemhealth/device /out/line/ 2>/dev/null")
        # 2. Five minutes later: the counters have moved on.
        scenario("line", cfg, ctl("set?later=1") + "; " + ctl("later?seconds=300"), keep=True, save="out2.txt")
        # 3. The link goes down (the gateway still answers).
        scenario("line", cfg, ctl("later?seconds=300") + "; " + ctl("set?" + q(**{"Broadband Connection": "Down", "Line State": "Down"})),
                 keep=True, save="out3.txt")
        # 4. Back, at 100 Mbps, without IPv6.
        scenario("line", cfg, ctl("later?seconds=300") + "; " + ctl("set?" + q(**{"Broadband Connection": "Up", "Line State": "Up",
                 "Current Speed (Mbps)": "100", "Status": "Unavailable"})), keep=True, save="out4.txt")
        # 5. Back to 1000 Mbps.
        scenario("line", cfg, ctl("later?seconds=300") + "; " + ctl("set?" + q(**{"Current Speed (Mbps)": "1000", "Status": "Available"})),
                 keep=True, save="out5.txt")
        # 6. The gateway restarted: up one minute, counters from zero.
        scenario("line", cfg, ctl("later?seconds=300") + "; " + ctl("set?" + q(**{"Time Since Last Reboot": "00:00:01:00",
                 "Receive Packets": "500", "Transmit Packets": "4294967000"})), keep=True, save="out6.txt")
        # 7. The transmit counter wraps at 2^32.
        scenario("line", cfg, ctl("later?seconds=300") + "; " + ctl("set?" + q(**{"Time Since Last Reboot": "00:00:06:00",
                 "Receive Packets": "900", "Transmit Packets": "100"})), keep=True, save="out7.txt")
        steps.append("modemhealth data 0 > /out/line/data.json; modemhealth status > /out/line/status.json")
        steps.append("modemhealth restart > /out/line/restart.json; echo $? > /out/line/restart_exit")
        # 8. After a switch from a SURFboard: its uptime in "last" is no restart.
        scenario("switch", config(host, "DATA", "att"), ctl("reset") + "; mkdir -p /out/switch/data; "
                 "printf 'type=surfboard\\nmodel=S34\\n' > /out/switch/data/modem.txt; "
                 "echo \"$(( $(date +%s) - 300 )) 9999999\" > /out/switch/data/last")
        # 9. Failures.
        scenario("http_500", config(host, "DATA", "att"), ctl("reset") + "; " + ctl("set?status=500"))
        scenario("not_att", config(host, "DATA", "att"), ctl("reset") + "; " + ctl("set?garbage=1"))
        scenario("timeout", config(host, "DATA", "att"), ctl("reset") + "; " + ctl("set?hang=1"))
        scenario("unreachable", config("att:18799", "DATA", "att"), ctl("reset"))
        scenario("auto_not_att", config(host, "DATA"), ctl("reset") + "; " + ctl("set?garbage=1"))
        steps.append("cat /var/run/modemhealth/device > /out/auto_not_att/device 2>/dev/null")
        # 10. Test connection with the typed address.
        scenario("test", config("192.168.100.1", "DATA"), ctl("reset"), command="MH_HOST=%s modemhealth test" % host)
        # 11. Test connection with the type chosen on the page, before it is saved.
        scenario("test_type", config(host, "DATA", "surfboard"), ":", command="MH_TYPE=att modemhealth test")
        steps.append("curl -s http://att:%d/_control/log > /out/fake_log.json" % PORT)

        script = ["set -u", "cp -R /pkg/. /", "mkdir -p /www && cp -R /htdocs/. /www/", "chmod 755 /usr/bin/modemhealth",
                  "mkdir -p /var/run /var/state"] + steps
        subprocess.run(["docker", "run", "--rm", "--platform", "linux/amd64", "--add-host", "att:host-gateway",
                        "-v", os.path.join(ROOT, "luci-app-modemhealth", "root") + ":/pkg:ro",
                        "-v", os.path.join(ROOT, "luci-app-modemhealth", "htdocs") + ":/htdocs:ro",
                        "-v", out + ":/out", IMAGE, "sh", "-c", "\n".join(script)], check=True, timeout=600)

        def o(name, f="output.txt"):
            p = os.path.join(out, name, f)
            return open(p).read() if os.path.exists(p) else ""

        d = os.path.join(out, "line", "data")
        rd = rows(d, "readings")
        wan = rows(d, "wan")
        ev = rows(d, "events")
        check(o("line", "device").strip() == "att", "detect: an AT&T gateway is found and remembered")
        first = rd[0] if rd else {}
        check(first.get("result") == "ok" and first.get("model") == "BGW620-700" and first.get("firmware") == "5.33.5"
              and first.get("connectivity") == "Up" and first.get("uptime_s") == str(6 * 3600 + 51 * 60 + 24),
              "good check: model, firmware, broadband connection and uptime stored (%s)" % first)
        check(first.get("modem_time") == "2026-12-09 16:03:26" and first.get("clock_offset_s", "").lstrip("-").isdigit(),
              "good check: the gateway's clock and the offset from the router's")
        check(first.get("ds_channels") == "" and first.get("network_access") == "" and first.get("reboot") == "0",
              "good check: the cable-only columns stay empty")
        w = wan[0] if wan else {}
        check(w.get("source") == "ETHERNET" and w.get("line") == "Up" and w.get("speed_mbps") == "1000" and w.get("duplex") == "full"
              and w.get("ipv6") == "Available", "good check: the WAN link stored (%s)" % w)
        check(w.get("rx_packets") == "" and w.get("tx_drops") == "", "first check: counter changes unknown (empty), never guessed")
        w = wan[1] if len(wan) > 1 else {}
        check(w.get("rx_packets") == "2424" and w.get("tx_packets") == "1950" and w.get("tx_drops") == "0" and w.get("rx_errors") == "0",
              "second check: the change in each counter since the first (%s)" % w)
        check(o("line", "out2.txt").startswith("ok:") and not [e for e in ev if int(e["first_seen_ts"]) <= int(rd[1]["ts"])] if len(rd) > 1 else False,
              "nothing changed: no event")
        msgs = [(e["level"], e["message"]) for e in ev]
        check(len(rd) > 2 and rd[2]["result"] == "ok" and rd[2]["connectivity"] == "Down" and wan[2]["line"] == "Down",
              "link down: still a good reading (the gateway answered), connection Down")
        check(("Critical", "Broadband connection Down (was Up)") in msgs and ("Critical", "WAN link Down (was Up)") in msgs,
              "link down: an event for the connection and for the link (%s)" % msgs)
        check(("Notice", "Broadband connection up again (was Down)") in msgs and ("Notice", "WAN link up again (was Down)") in msgs
              and ("Notice", "IPv6 Available to Unavailable") in msgs, "back up: events for the connection, the link and IPv6")
        check(not [m for m in msgs if "speed changed: 1000" in m[1]], "no speed-change event while the link was down")
        check(("Warning", "WAN link speed changed: 100 Mbps full to 1000 Mbps full") in msgs and ("Notice", "IPv6 Unavailable to Available") in msgs,
              "speed change: an event with the old and new speed")
        r6 = rd[5] if len(rd) > 5 else {}
        w6 = wan[5] if len(wan) > 5 else {}
        check(r6.get("reboot") == "1" and r6.get("boot_ts", "").isdigit() and "restarted" in o("line", "out6.txt"),
              "restart: found from the gateway's uptime")
        check(w6.get("rx_packets") == "500", "after a restart: the change is the new count (%s)" % w6.get("rx_packets"))
        w7 = wan[6] if len(wan) > 6 else {}
        check(len(rd) > 6 and rd[6].get("reboot") == "0" and w7.get("tx_packets") == str(100 + 2 ** 32 - 4294967000) and w7.get("rx_packets") == "400",
              "32-bit wrap: counted across it, not taken for a reset (%s)" % w7)
        info = dict(l.split("=", 1) for l in open(os.path.join(d, "modem.txt")).read().splitlines() if "=" in l) if os.path.exists(os.path.join(d, "modem.txt")) else {}
        check(info.get("type") == "att" and info.get("model") == "BGW620-700" and info.get("maker") == "COMMSCOPE"
              and info.get("network") == "Lightspeed" and info.get("source") == "ETHERNET" and info.get("mac") == "00:00:5E:00:53:01",
              "modem.txt names the gateway (%s)" % info)
        try:
            data = json.loads(o("line", "data.json"))
            status = json.loads(o("line", "status.json"))
        except ValueError as e:
            data, status = {}, {}
            check(False, "data and status are JSON: %s" % e)
        check(data.get("wan", "").startswith("ts,source,line,speed_mbps") and data["wan"].count("\n") == len(wan) + 1,
              "data reply: the WAN rows with their header")
        check(status.get("modem", {}).get("type") == "att", "status names the device type")
        try:
            r = json.loads(o("line", "restart.json"))
        except ValueError:
            r = {}
        check(r == {"ok": False, "device": "att", "reason": "restart_not_supported"} and o("line", "restart_exit").strip() == "1"
              and not os.path.exists(os.path.join(d, "restarts.csv")), "restart: not supported, nothing sent, nothing recorded (%s)" % r)

        rd = rows(os.path.join(out, "switch", "data"), "readings")
        check(rd and rd[0]["result"] == "ok" and rd[0]["reboot"] == "0", "after a switch from another modem: the first check is no restart")

        for name, reason in (("http_500", "http_500"), ("not_att", "not_a_supported_device"), ("timeout", "timeout"), ("unreachable", "unreachable")):
            rd = rows(os.path.join(out, name, "data"), "readings")
            check(len(rd) == 1 and rd[0]["result"] == "failed" and rd[0]["reason"] == reason and o(name, "exit").strip() == "1"
                  and not rows(os.path.join(out, name, "data"), "wan"),
                  "%s: stored as failed with reason %s, no WAN row (%s)" % (name, reason, rd[0] if rd else o(name)))
        check(o("auto_not_att", "device").strip() != "att", "detect: a page that is not an AT&T gateway's is not taken for one")

        try:
            t = json.loads(o("test"))
        except ValueError:
            t = {}
        check(t == {"ok": True, "type": "att", "model": "BGW620-700", "firmware": "5.33.5", "connection": "Up", "line": "Up",
                    "speed": 1000, "duplex": "full"}, "test connection: names the gateway and its link (%s)" % t)

        try:
            t = json.loads(o("test_type"))
        except ValueError:
            t = {}
        check(t.get("ok") is True and t.get("type") == "att", "test connection: the type chosen on the page wins over the saved one (%s)" % t)

        log = json.load(open(os.path.join(out, "fake_log.json"))) if os.path.exists(os.path.join(out, "fake_log.json")) else {}
        # The log was reset before the last scenario; read the whole run's from the fake too.
        live = json.load(urllib.request.urlopen("http://127.0.0.1:%d/_control/log" % PORT))
        paths = sorted(set(e["method"] + " " + e["path"] for e in live["log"] + log.get("log", [])))
        check(paths and set(paths) <= {"GET /cgi-bin/sysinfo.ha", "GET /cgi-bin/broadbandstatistics.ha"} and live["logins"] == 0 and live["forbidden"] == 0,
              "the backend asks the gateway for nothing but its two open status pages (%s)" % paths)
    finally:
        fake.terminate()
        subprocess.run(["docker", "run", "--rm", "-v", out + ":/out", IMAGE, "sh", "-c", "rm -rf /out/*"], stdout=subprocess.DEVNULL)
        shutil.rmtree(out, ignore_errors=True)
    print("\nall checks passed" if not failures else "\n%d check(s) failed" % len(failures))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
