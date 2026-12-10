'use strict';
'require baseclass';
'require modemhealth.common as mh';

/*
 * Modem Health - the report for the ISP.
 *
 * build() turns a digest of a period (common.js: loadDigest) into one
 * self-contained HTML document: no scripts, no outside files, charts as
 * inline SVG. The Report page shows it in a frame, the same text is the
 * file to download, and it prints to PDF as it stands.
 *
 * The report is evidence, so it is cautious: a check that failed is listed
 * and counted as unknown, never as a fault of the line; an outage is said
 * to have lasted "at least" what the checks prove; every limit names its
 * source. Everything that comes from the modem, the stored files or the
 * settings goes through esc(). A literal percent sign in a string passed
 * to .format() is written %%.
 *
 * SPDX-License-Identifier: MIT
 */

var H = mh.health, esc = mh.esc;

/* Less than this much time between the first and the last check, and the
 * report calls itself preliminary (Modem Health's own rule of thumb). */
var PRELIMINARY_S = 72 * 3600;

var PERIODS = [ [ '1', _('Last 24 hours') ], [ '7', _('Last 7 days') ], [ '30', _('Last 30 days') ],
	[ 'all', _('Everything stored') ], [ 'custom', _('Custom dates…') ] ];

var KIND = {
	sync_loss: [ _('loss of downstream sync'), _('losses of downstream sync') ],
	t3: [ _('T3 time-out'), _('T3 time-outs') ],
	t4: [ _('T4 time-out'), _('T4 time-outs') ],
	t2: [ _('T2 time-out'), _('T2 time-outs') ],
	t6: [ _('T6 time-out'), _('T6 time-outs') ],
	mdd_loss: [ _('lost-MDD time-out'), _('lost-MDD time-outs') ]
};
var KIND_ORDER = [ 'sync_loss', 't4', 't3', 't2', 't6', 'mdd_loss' ];
/* A gateway has no event log: these are written by Modem Health. */
KIND.cell_change = [ _('tower change'), _('tower changes') ];
KIND.radio_lost = [ _('lost 4G or 5G connection'), _('lost 4G or 5G connections') ];
var GW_ORDER = [ 'radio_lost', 'cell_change' ];
/* An AT&T gateway's, written by Modem Health from its status pages. A
 * lost connection and a lost link found at the same check are one loss
 * (health.periodVerdict: wan_lost). */
KIND.wan_lost = [ _('lost broadband connection or WAN link'), _('lost broadband connections or WAN links') ];
KIND.link_speed = [ _('WAN link speed change'), _('WAN link speed changes') ];
var ATT_ORDER = [ 'wan_lost', 'link_speed' ];
/* Limits that apply only to one kind of device. An AT&T gateway reports
 * no signal, so only these apply to it. */
var CABLE_ONLY = /^(ds_|us_|t3_|t4_|sync_loss_)/, GATEWAY_ONLY = /^(lte_|nr_|cell_changes_|radio_drops_)/, ATT_ONLY = /^wan_/;
var ATT_LIMITS = /^(wan_drops_per_day|outages_per_day|reboots_per_day|share_readings_failing)$/;
/* Their names for an AT&T gateway, where health.js's are a modem's. */
var ATT_LABEL = { reboots_per_day: _('Gateway restarts'), share_readings_failing: _('Checks that found the connection or WAN link down') };
/* An AT&T gateway's WAN counters (common.js: WAN_COUNTERS). */
var COUNTER = { rx_packets: _('Packets received'), tx_packets: _('Packets sent'), rx_drops: _('Receive drops'), tx_drops: _('Transmit drops'),
	rx_errors: _('Receive errors'), tx_errors: _('Transmit errors'), collisions: _('Collisions') };
var COUNTERS = [ 'rx_packets', 'tx_packets', 'rx_drops', 'tx_drops', 'rx_errors', 'tx_errors', 'collisions' ];

var LEVEL = { good: _('good'), marginal: _('acceptable, outside the good range'), bad: _('out of spec'), unknown: _('unknown') };

/* -------------------------------------------------------------- period -- */

function localDay(s, end) {
	var m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s || '');
	if (!m) return null;
	return Math.floor(new Date(+m[1], m[2] - 1, +m[3], end ? 23 : 0, end ? 59 : 0, end ? 59 : 0).getTime() / 1000);
}

/* The period a choice stands for, as { from, to } in epoch seconds.
 * now: the router's clock; historyDays: how long the router keeps history. */
function periodWindow(period, now, fromDate, toDate, historyDays) {
	if (period === 'custom') {
		var a = localDay(fromDate, false), b = localDay(toDate, true);
		if (a == null) a = now - 7 * 86400;
		if (b == null || b > now) b = now;
		return { from: Math.min(a, b), to: b };
	}
	if (period === 'all')
		return { from: now - (+historyDays || 90) * 86400, to: now };
	return { from: now - (+period || 7) * 86400, to: now };
}

/* -------------------------------------------------------------- helpers -- */

function n(count, one, many) {
	return '%d %s'.format(count, count === 1 ? one : many);
}

function pct(part, of) {
	if (!of) return '0%';
	var p = part / of * 100;
	return (p > 0 && p < 0.1 ? '<0.1' : p >= 99.95 && part < of ? '>99.9' : p.toFixed(p < 10 ? 1 : 0)) + '%';
}

function day(ts) { return mh.fmtTime(ts).slice(0, 10); }
function clock(ts) { return mh.isoTime(ts).slice(11); }

function zone(ts) {
	var off = -new Date(ts * 1000).getTimezoneOffset(), a = Math.abs(off);
	return 'UTC%s%s:%s'.format(off < 0 ? '−' : '+', (a / 60 < 10 ? '0' : '') + Math.floor(a / 60), (a % 60 < 10 ? '0' : '') + a % 60);
}

function range(r, scale, unit) {
	var f = function(v) { return String(+(v * (scale || 1)).toFixed(2)); };
	if (!r || (r[0] == null && r[1] == null)) return '–';
	if (r[0] == null && r[1] === 0) return _('none');
	var u = unit ? ' ' + unit : '';
	if (r[0] == null) return _('up to %s').format(f(r[1])) + u;
	if (r[1] == null) return _('%s or more').format(f(r[0])) + u;
	return '%s to %s'.format(f(r[0]), f(r[1])) + u;
}

function table(head, rows, cls) {
	return '<table class="' + (cls || '') + '"><thead><tr>' + head.map(function(h) { return '<th>' + esc(h) + '</th>'; }).join('') +
		'</tr></thead><tbody>' + rows.map(function(r) {
			return '<tr' + (r.cls ? ' class="' + r.cls + '"' : '') + '>' + (r.cells || r).map(function(c) {
				return '<td>' + (c && c.html != null ? c.html : esc(c == null ? '' : c)) + '</td>';
			}).join('') + '</tr>';
		}).join('') + '</tbody></table>';
}

function list(items) {
	return '<ul>' + items.map(function(i) { return '<li>' + esc(i) + '</li>'; }).join('') + '</ul>';
}

function legend(items) {
	return '<p class="legend">' + items.map(function(i) {
		return '<span><i style="background:' + esc(i.color) + (i.faint ? ';opacity:.35' : '') + '"></i>' + esc(i.name) + '</span>';
	}).join('') + '</p>';
}

/* Points reduced to at most `max` slots of equal length, each holding
 * agg() of its values (or nothing: a gap). -> { points, width } */
function slots(points, from, to, max, agg) {
	if (points.length <= max) return { points: points, width: null };
	var w = Math.max((to - from) / max, 1), box = [], i;
	for (i = 0; i < max; i++) box.push([]);
	points.forEach(function(p) {
		var k = Math.floor((p[0] - from) / w);
		if (p[1] != null && k >= 0 && k < max) box[k].push(p[1]);
	});
	return { points: box.map(function(v, k) { return [ from + (k + 0.5) * w, v.length ? agg(v) : null ]; }), width: w };
}
function lowest(a) { return Math.min.apply(null, a); }
function highest(a) { return Math.max.apply(null, a); }
function total(a) { return a.reduce(function(s, v) { return s + v; }, 0); }

/* ---------------------------------------------------------------- style -- */

var css = [
	'@page{margin:16mm 14mm}',
	':root{color-scheme:light}',
	'body{font:14px/1.5 -apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:#1c1c1e;background:#fff;margin:0 auto;padding:24px 28px;max-width:960px}',
	'h1{font-size:24px;line-height:1.25;margin:0 0 4px}',
	'h2{font-size:18px;margin:28px 0 8px;padding-bottom:4px;border-bottom:2px solid #1c1c1e;break-after:avoid}',
	'h3{font-size:15px;margin:18px 0 6px;break-after:avoid}',
	'p{margin:6px 0}',
	'.sub{color:#555;margin:0 0 14px}',
	'.box{border:1px solid #c9c9c9;border-radius:6px;padding:10px 14px;margin:12px 0;break-inside:avoid}',
	'.box.failing{border-color:#b3261e;background:#fbeeed}',
	'.box.degraded{border-color:#b7791f;background:#fff7e5}',
	'.box.healthy{border-color:#2e7d4f;background:#edf7f0}',
	'.box.unknown,.box.prelim{border-color:#8a8a8a;background:#f3f4f6}',
	'.box h3{margin-top:0}',
	'ul{margin:6px 0 6px 20px;padding:0}',
	'li{margin:2px 0}',
	'table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13px}',
	'th,td{text-align:left;vertical-align:top;padding:4px 8px;border-bottom:1px solid #dcdcdc}',
	'th{background:#f3f4f6;font-weight:600}',
	'tr{break-inside:avoid}',
	'table.kv th{width:15em;background:none}',
	'tr.total td{font-weight:600;border-top:2px solid #1c1c1e}',
	'table.days th:first-child,table.days td:first-child{white-space:nowrap}',
	'.bad{color:#b3261e;font-weight:600}',
	'.marginal{color:#8a5a00;font-weight:600}',
	'.note{color:#555;font-size:13px}',
	'figure{margin:14px 0;break-inside:avoid}',
	'figcaption{font-weight:600;margin-bottom:2px}',
	'.mh-chart{display:block;max-width:100%;height:auto}',
	'.legend{font-size:12px;margin:2px 0}',
	'.legend span{display:inline-block;margin-right:14px}',
	'.legend i{display:inline-block;width:18px;height:8px;border-radius:2px;margin-right:5px}',
	'.times{font-size:12px;margin:2px 0 8px}',
	'.times strong{font-weight:600}',
	'.statement{white-space:pre-wrap;border-left:3px solid #8a8a8a;padding:4px 12px;margin:8px 0}',
	'footer{margin-top:28px;padding-top:8px;border-top:1px solid #c9c9c9;color:#555;font-size:12px}',
	'a{color:#1f5fae}',
	'@media print{body{padding:0;max-width:none}a{color:inherit;text-decoration:none}}'
].join('\n');

/* --------------------------------------------------------------- report -- */

/* build(G, o)
 * G: a digest (common.js: loadDigest), analysed.
 * o: {
 *   modem:   { model, firmware, mac, docsis }   (from the router's status)
 *   sub:     { isp, subscriber, account, address } (from Settings)
 *   notes:   the subscriber's statement, in their words
 *   changed: [ { key, limit } ]  limits the owner changed (health.applySettings)
 *   interval: minutes between checks; ping_host: what is pinged
 *   generated: when (epoch s, the router's clock); version: Modem Health's
 *   times: false leaves out the list of every event's time
 * }
 * With ISPy's speed tests in the digest (G.speedTests), the report gains a
 * section that sets them against the line's problems.
 * -> { body, page(), findings: [ { level, text } ], preliminary, level } */
function build(G, o) {
	o = o || {};
	var L = G.limits || H.LIMITS, R = G.readings || [], modem = o.modem || {}, sub = o.sub || {};
	var good = R.filter(function(r) { return r.result === 'ok'; }), failed = R.filter(function(r) { return r.result !== 'ok'; });
	var first = R.length ? +R[0].ts : null, last = R.length ? +R[R.length - 1].ts : null;
	var covered = first != null ? last - first : 0;
	var P = G.period || { level: 'unknown', reasons: [], counts: { events: {} }, hours: 0 }, counts = P.counts, ev = counts.events || {};
	/* Restarts Modem Health made, and the modem restarts and outages they
	 * caused (health.ownRestarts): listed, never held against the line. */
	var allOutages = G.outages || [], allReboots = G.reboots || [], regs = G.reregistrations || [];
	var outages = allOutages.filter(function(x) { return !x.byModemHealth; }), reboots = allReboots.filter(function(r) { return !r.byModemHealth; });
	var ownOutages = allOutages.filter(function(x) { return x.byModemHealth; }), ownReboots = allReboots.filter(function(r) { return r.byModemHealth; });
	var made = (G.restarts || []).filter(function(x) { return x.result === 'ok'; }), tried = (G.restarts || []).filter(function(x) { return x.result !== 'ok'; });
	var autoMade = made.filter(function(x) { return x.trigger !== 'manual'; });
	var hours = P.hours || 0, days = hours / 24;
	var preliminary = R.length > 0 && covered < PRELIMINARY_S;
	var interval = o.interval || G.interval || 5;
	var disruptive = (G.events || []).filter(function(e) { return H.DISRUPTIVE[e.kind]; });
	/* Three kinds of device: a cable modem, a T-Mobile 5G gateway and an
	 * AT&T gateway. by(cable, tmobile, att) picks what is said for this one.
	 * A period where no check read an AT&T gateway is told by modem.txt. */
	var kind = G.att || (!G.gateway && modem.type === 'att' && !Object.keys(G.channels || {}).length) ? 'att' : G.gateway ? 'tmobile' : 'cable';
	var gw = kind === 'tmobile', att = kind === 'att';
	var by = function(cable, tmobile, attText) { return att ? attText : gw ? tmobile : cable; };
	var dev = gw || att ? _('gateway') : _('modem'), DEV = gw || att ? _('Gateway') : _('Modem');
	var ORDER = by(KIND_ORDER, GW_ORDER, ATT_ORDER);
	var WAN = G.wan || { n: 0, down: 0, speeds: {}, duplex: {}, ipv6: {}, counted: 0 };
	var rate = function(count) {
		return days >= 1 ? _(' (%.1f a day on average)').format(count / days) : '';
	};

	/* ------------------------------------------------------ 1 findings */
	var findings = [], say = function(level, text) { findings.push({ level: level, text: text }); };
	var failing = counts.failing || 0, degraded = counts.degraded || 0, judged = good.length;
	var unc = 0, corr = 0, uncKnown = false;
	good.forEach(function(r) {
		if (r.agg && r.agg.unc != null) { unc += r.agg.unc; uncKnown = true; }
		if (r.agg && r.agg.corr != null) corr += r.agg.corr;
	});

	if (outages.length) {
		var least = total(outages.map(function(x) { return x.minS || 0; }));
		say('bad', _('%s with no internet connection, %s in total at the least.').format(n(outages.length, _('outage'), _('outages')), mh.fmtDuration(least)));
	}
	ORDER.forEach(function(k) {
		if (!ev[k]) return;
		/* No limit judges a link speed change: a remark, not a fault. */
		var level = (P.reasons.filter(function(r) { return r.kind === k; })[0] || {}).level || (k === 't3' || k === 'cell_change' ? 'good' : k === 'link_speed' ? 'marginal' : 'bad');
		say(level, n(ev[k], KIND[k][0], KIND[k][1]) + rate(ev[k]) + (gw || att ? _(', seen at the checks.') : _(' in the modem\'s own log.')));
	});
	if (regs.length)
		say('marginal', _('The modem had to register with the ISP\'s network again %s without being restarted.').format(n(regs.length, _('time'), _('times'))));
	if (reboots.length)
		say((P.reasons.filter(function(r) { return r.kind === 'reboot'; })[0] || {}).level || 'marginal',
			(made.length ? _('The %s restarted %s on its own.') : _('The %s restarted %s.')).format(dev, n(reboots.length, _('time'), _('times'))));
	if (made.length || tried.length)
		say('info', _('Modem Health restarted the %s %s (%s automatically, %s by hand)%s. %s and %s that followed them are listed in section 3 but not held against the line. Restarts can hide a fault for a while; they do not fix it.')
			.format(dev, n(made.length, _('time'), _('times')), autoMade.length, made.length - autoMade.length,
				tried.length ? _('; %s could not be made').format(n(tried.length, _('more attempt'), _('more attempts'))) : '',
				n(ownReboots.length, _('%s restart').format(dev), _('%s restarts').format(dev)), n(ownOutages.length, _('outage'), _('outages'))));
	if (failing)
		say('bad', by(_('%s of the %s that read the modem (%s) found at least one value out of spec.'),
			_('%s of the %s that read the gateway (%s) found the signal below the acceptable range, or no radio connected.'),
			_('%s of the %s that read the gateway (%s) found its broadband connection or WAN link down.'))
			.format(failing, n(judged, _('check'), _('checks')), pct(failing, judged)));
	if (degraded)
		say('marginal', by(_('%s of the %s that read the modem (%s) found a value outside the good range but within spec.'),
			_('%s of the %s that read the gateway (%s) found the signal outside the good range but acceptable.'),
			_('%s of the %s that read the gateway (%s) found a value outside the good range.'))
			.format(degraded, n(judged, _('check'), _('checks')), pct(degraded, judged)));
	if (uncKnown && unc > 0)
		say('info', _('The modem counted %s uncorrectable codewords (data that was lost and had to be sent again) and %s corrected ones. These are reported, not judged: no published limit exists for them.')
			.format(mh.fmtInt(unc), mh.fmtInt(corr)));
	var lossy = [ 'rx_errors', 'tx_errors', 'rx_drops', 'tx_drops', 'collisions' ].filter(function(k) { return WAN[k] > 0; });
	if (att && lossy.length)
		say('info', _('The gateway\'s WAN link counters in this period (section 4): %s. These are reported, not judged: no published limit exists for them.')
			.format(lossy.map(function(k) { return '%s: %s'.format(COUNTER[k], mh.fmtInt(WAN[k])); }).join(', ')));
	if (failed.length)
		say('info', _('%s could not read the %s and %s counted as unknown, not as a fault of the line.')
			.format(n(failed.length, _('check'), _('checks')), dev, failed.length === 1 ? _('is') : _('are')));
	/* ISPy's speed tests, lined up with the above (null: ISPy has none). */
	var ST = G.speedTests || null, sc = ST ? ST.counts : null, win = ST ? Math.round(ST.windowS / 60) : 0;
	if (ST && sc.slow.total)
		say('info', (att ? _('%d of %s started within %d minutes of a line problem the gateway recorded%s%s (section 5).')
			: _('%d of %s started within %d minutes of a line problem the modem recorded%s%s (section 5).')).format(sc.slow.problem,
			n(sc.slow.total, _('slow speed test'), _('slow speed tests')), win,
			sc.slow.unknown ? (att ? _(' (for %d it is not known: no check read the gateway then)')
				: _(' (for %d it is not known: no check read the modem then)')).format(sc.slow.unknown) : '',
			sc.fine.total ? _('; so did %d of %s').format(sc.fine.problem, n(sc.fine.total, _('test that was not slow'), _('tests that were not slow'))) : ''));

	var problems = findings.filter(function(f) { return f.level === 'bad' || f.level === 'marginal'; }).length;
	var level = P.level, headline;
	if (!R.length) {
		level = 'unknown';
		headline = _('No checks are stored for this period, so nothing can be said about the line.');
	}
	else if (!judged) {
		level = 'unknown';
		headline = _('None of the %s in this period could read the %s, so the line could not be judged.').format(n(R.length, _('check'), _('checks')), dev);
	}
	else if (level === 'failing')
		headline = _('The line had faults in this period.');
	else if (level === 'degraded')
		headline = _('The line worked in this period, with values outside the recommended range.');
	else if (!problems) {
		level = 'healthy';
		headline = failed.length
			? _('No problems found in the %s that read the %s.').format(n(judged, _('check'), _('checks')), dev)
			: by(_('No problems found. Every one of the %s found the signal within the good range, and the modem logged no outage, time-out or loss of sync.'),
				_('No problems found. Every one of the %s found the signal within the good range, with no outage, tower change or lost radio held against the line.'),
				_('No problems found. Every one of the %s found the broadband connection and the WAN link up, with no outage or lost connection held against the line.'))
				.format(n(judged, _('check'), _('checks')));
	}
	else
		headline = _('The line worked in this period, with the remarks below.');

	var mark = function(lv, text) {
		return lv === 'bad' || lv === 'marginal' ? '<span class="' + lv + '">' + esc(text) + '</span>' : esc(text);
	};
	var summary = '<div class="box ' + esc(level) + '"><h3>' + esc(headline) + '</h3>' +
		(findings.length ? '<ul>' + findings.map(function(f) { return '<li>' + mark(f.level, f.text) + '</li>'; }).join('') + '</ul>' : '') + '</div>' +
		(preliminary ? '<div class="box prelim"><strong>' + esc(_('Preliminary.')) + '</strong> ' +
			esc(_('The checks in this report span only %s. A line can look better or worse over a few hours than it is; Modem Health asks for at least three days before a report is relied on.')
				/* Rounded down: "3 d 0 h" would contradict the sentence. */
				.format(covered < 3600 ? mh.fmtDuration(covered) : n(Math.floor(covered / 3600), _('hour'), _('hours')))) + '</div>' : '');

	/* ------------------------------------------------- 2 modem and line */
	var reasons = {};
	failed.forEach(function(r) { reasons[r.reason || '?'] = (reasons[r.reason || '?'] || 0) + 1; });
	/* An AT&T gateway: its network type and connection source, as its
	 * status page names them ("Lightspeed", "ETHERNET"). */
	var attKind = [ modem.network ? _('AT&T %s').format(modem.network) : _('AT&T gateway'),
		!modem.source ? '' : /^ethernet$/i.test(modem.source) ? _('Ethernet WAN') : _('%s WAN').format(modem.source) ];
	var kv = [
		[ DEV, [ modem.model ].concat(by([ modem.docsis ], [ _('T-Mobile 5G Home Internet gateway') ], attKind)).filter(Boolean).join(' · ') || _('not read yet') ],
		[ _('Firmware'), modem.firmware || '–' ],
		[ gw || att ? _('Gateway MAC address') : _('Modem MAC address'), modem.mac || '–' ]
	];
	if (sub.isp) kv.push([ _('Provider'), sub.isp ]);
	if (sub.subscriber) kv.push([ _('Subscriber'), sub.subscriber ]);
	if (sub.account) kv.push([ _('Account number'), sub.account ]);
	if (sub.address) kv.push([ _('Service address'), sub.address ]);
	kv.push([ _('Period of this report'), '%s to %s'.format(mh.fmtTime(G.since), mh.fmtTime(G.until)) ]);
	kv.push([ _('First and last check in it'), first != null ? '%s to %s (%s)'.format(mh.fmtTime(first), mh.fmtTime(last), mh.fmtDuration(covered)) : _('none') ]);
	kv.push([ _('Checks made'), n(R.length, _('check'), _('checks')) + _(', one every %d minutes').format(interval) ]);
	kv.push([ gw || att ? _('Checks that could not read the gateway') : _('Checks that could not read the modem'), failed.length
		? '%d (%s)'.format(failed.length, Object.keys(reasons).sort().map(function(k) { return '%s: %d'.format(k, reasons[k]); }).join(', '))
		: '0' ]);
	kv.push([ _('Times in this report'), _('%s, the time zone of the device that made it').format(zone(o.generated || G.until)) ]);
	var line = '<table class="kv"><tbody>' + kv.map(function(r) { return '<tr><th>' + esc(r[0]) + '</th><td>' + esc(r[1]) + '</td></tr>'; }).join('') + '</tbody></table>';

	/* --------------------------------------------------------- 3 events */
	var byDay = {}, dayOf = function(ts) {
		var k = day(ts);
		return byDay[k] || (byDay[k] = { day: k, checks: 0, failed: 0, failing: 0, degraded: 0, kinds: {}, regs: 0, restarts: 0, outages: 0, unc: 0, times: {} });
	};
	R.forEach(function(r) {
		var d = dayOf(+r.ts);
		d.checks++;
		if (r.result !== 'ok') d.failed++;
		else if (r.verdict.level === H.FAILING) d.failing++;
		else if (r.verdict.level === H.DEGRADED) d.degraded++;
		if (r.agg && r.agg.unc != null) d.unc += r.agg.unc;
	});
	var stamp = function(d, what, ts) { (d.times[what] = d.times[what] || []).push(clock(ts)); };
	/* An AT&T gateway's connection and link lost at the same check: one
	 * loss, as the period counts it (health.periodVerdict). */
	var lostAtCheck = {};
	disruptive.forEach(function(e) {
		var k = e.kind;
		if (att && (k === 'wan_down' || k === 'link_down')) {
			if (lostAtCheck[e.first_seen_ts || e.ts]) return;
			lostAtCheck[e.first_seen_ts || e.ts] = 1;
			k = 'wan_lost';
		}
		var d = dayOf(e.ts); d.kinds[k] = (d.kinds[k] || 0) + 1; stamp(d, k, e.ts);
	});
	regs.forEach(function(r) { var ts = r.events[0].ts, d = dayOf(ts); d.regs++; stamp(d, 'reg', ts); });
	reboots.forEach(function(r) { var ts = +r.boot_ts || +r.ts, d = dayOf(ts); d.restarts++; stamp(d, 'restart', ts); });
	outages.forEach(function(x) { var d = dayOf(x.start); d.outages++; stamp(d, 'outage', x.start); });
	var dayList = Object.keys(byDay).sort().map(function(k) { return byDay[k]; });
	var sum = function(f) { return total(dayList.map(f)); };
	var z = function(v) { return v ? String(v) : '–'; };
	var dayRow = function(d, label) {
		var k = d.kinds;
		if (att) return [ label, d.checks, z(d.failed), z(d.failing), z(d.outages), z(k.wan_lost), z(k.link_speed), z(d.restarts) ];
		if (gw) return [ label, d.checks, z(d.failed), z(d.failing), z(d.degraded), z(d.outages), z(k.cell_change), z(k.radio_lost), z(d.restarts) ];
		return [ label, d.checks, z(d.failed), z(d.failing), z(d.degraded), z(d.outages), z(k.sync_loss), z(k.t3), z(k.t4),
			z((k.t2 || 0) + (k.t6 || 0) + (k.mdd_loss || 0)), z(d.regs), z(d.restarts), uncKnown ? mh.fmtInt(d.unc) : '–' ];
	};
	var totals = { checks: R.length, failed: failed.length, failing: failing, degraded: degraded, outages: outages.length,
		kinds: ev, regs: regs.length, restarts: reboots.length, unc: unc };
	var dayTable = table(by([ _('Day'), _('Checks'), _('Could not read'), _('Out of spec'), _('Outside good range'), _('Outages'),
		_('Losses of sync'), _('T3'), _('T4'), _('Other time-outs'), _('Re-registrations'), _('Restarts'), _('Uncorrectable') ],
		[ _('Day'), _('Checks'), _('Could not read'), _('Below acceptable'), _('Outside good range'), _('Outages'), _('Tower changes'), _('Lost 4G/5G'), _('Restarts') ],
		[ _('Day'), _('Checks'), _('Could not read'), _('Connection or link down'), _('Outages'), _('Lost connection or link'), _('Link speed changes'), _('Restarts') ]),
		dayList.map(function(d) { return dayRow(d, d.day); }).concat(dayList.length > 1 ? [ { cls: 'total', cells: dayRow(totals, _('Total')) } ] : []), 'days');

	var outageTable = allOutages.length ? table([ _('First check that found it down'), _('What did not answer'), _('Lasted at least'), _('Lasted at most'), _('Checks that found it down') ],
		allOutages.map(function(x) {
			return [ mh.fmtTime(x.start) + (x.byModemHealth ? _(' (after a restart by Modem Health; not counted)') : ''),
				x.kind === 'line_down' ? _('The internet; the %s still answered').format(dev) : _('The internet and the %s').format(dev),
				mh.fmtDuration(x.minS), x.ongoing ? _('still down at the last check') : (x.maxS != null ? mh.fmtDuration(x.maxS) : _('unknown')), x.checks ];
		})) : '<p>' + esc(_('No outage: at every check that could ping, the internet host answered.')) + '</p>';

	var TRIGGER = { manual: _('by hand'), down: _('automatically: no connection'), signal: _('automatically: bad signal') };
	var restartsHtml = (G.restarts || []).length ? '<h3>' + esc(_('Restarts by Modem Health')) + '</h3>' +
		table([ _('Time'), _('Why'), _('Result') ], G.restarts.map(function(x) {
			return [ mh.fmtTime(x.ts), (TRIGGER[x.trigger] || x.trigger) + (x.detail ? ' – ' + x.detail : ''),
				x.result === 'ok' ? _('restarted') : _('not restarted (%s)').format(x.fail_reason || '?') ];
		})) + '<p class="note">' + esc(_('Restarts Modem Health made are told apart from those the %s made on its own: a %s restart that began within 5 minutes of one, and an outage that began within 15 minutes after one, are listed but not held against the line. An outage already going on at the restart is the line\'s and is counted.').format(dev, dev)) + '</p>' : '';

	var what = { reg: _('Re-registration'), restart: _('%s restart').format(DEV), outage: _('Outage found') };
	var timesHtml = '';
	if (o.times !== false) {
		var withTimes = dayList.filter(function(d) { return Object.keys(d.times).length; });
		timesHtml = '<h3>' + esc(_('Every event, with its time')) + '</h3>' + (withTimes.length ? withTimes.map(function(d) {
			return '<p class="times"><strong>' + esc(d.day) + '</strong><br>' + ORDER.concat([ 'reg', 'restart', 'outage' ]).filter(function(k) { return d.times[k]; }).map(function(k) {
				var name = KIND[k] ? KIND[k][0].charAt(0).toUpperCase() + KIND[k][0].slice(1) : what[k];
				return esc('%s (%d): %s'.format(name, d.times[k].length, d.times[k].join(', ')));
			}).join('<br>') + '</p>';
		}).join('') : '<p>' + esc(_('None in this period.')) + '</p>');
	}
	var failedHtml = failed.length ? '<h3>' + esc(gw || att ? _('Checks that could not read the gateway') : _('Checks that could not read the modem')) + '</h3>' +
		(failed.length <= 60
			? table([ _('Time'), _('Why') ], failed.map(function(r) { return [ mh.fmtTime(+r.ts), mh.failedText(r.reason) ]; }))
			: '<p>' + esc(_('%d checks; their number per day is in the table above, and each one is in the exported data.').format(failed.length)) + '</p>') : '';

	/* --------------------------------------------------------- 4 signal */
	var tallies = Object.keys(G.channels || {}).map(function(k) { return G.channels[k]; });
	var isOfdm = function(t) { return /OFDM/.test(t.modulation || ''); };
	var latestRows = G.latest ? G.latest.verdict.channels.map(function(v) { return v.channel; }) : [];
	var usCount = latestRows.filter(function(c) { return c.dir === 'us' && !/OFDM/.test(c.modulation || ''); }).length ||
		tallies.filter(function(t) { return t.dir === 'us' && !isOfdm(t); }).length || 1;
	var usLimit = H.limitsFor({ dir: 'us', modulation: 'SC-QAM' }, usCount, L).power;
	var extremes = function(list, lo, hi) {
		var a = list.map(function(t) { return t[lo]; }).filter(function(v) { return v != null; });
		var b = list.map(function(t) { return t[hi]; }).filter(function(v) { return v != null; });
		return a.length ? [ lowest(a), highest(b) ] : null;
	};
	var group = function(dir, ofdm) { return tallies.filter(function(t) { return t.dir === dir && isOfdm(t) === ofdm; }); };
	var measured = [];
	var addMeasured = function(limit, ext) {
		if (!ext || !limit) return;
		var worst = H.band(ext[0], limit), w2 = H.band(ext[1], limit);
		if (w2 === 'bad' || (w2 === 'marginal' && worst === 'good')) worst = w2;
		measured.push({ cells: [ limit.label, String(ext[0]), String(ext[1]), range(limit.good, 1, limit.unit), range(limit.marginal, 1, limit.unit),
			{ html: mark(worst, gw && worst === 'bad' ? _('below the acceptable range') : LEVEL[worst]) } ] });
	};
	addMeasured(L.ds_power, extremes(group('ds', false), 'powerMin', 'powerMax'));
	addMeasured(L.ds_snr, extremes(group('ds', false), 'snrMin', 'snrMax'));
	addMeasured(L.ds_power_ofdm, extremes(group('ds', true), 'powerMin', 'powerMax'));
	addMeasured(L.ds_mer_ofdm, extremes(group('ds', true), 'snrMin', 'snrMax'));
	addMeasured(usLimit, extremes(group('us', false), 'powerMin', 'powerMax'));
	addMeasured(L.us_power_ofdma, extremes(group('us', true), 'powerMin', 'powerMax'));
	/* A gateway's radios, the same way. */
	var radioTallies = Object.keys(G.radios || {}).sort().map(function(k) { return G.radios[k]; });
	var techName = function(t) { return t === 'nr' ? _('5G (NR)') : _('4G (LTE)'); };
	if (gw) {
		measured = [];
		radioTallies.forEach(function(t) {
			[ 'rsrp', 'rsrq', 'sinr' ].forEach(function(m) {
				if (t[m + 'Min'] != null) addMeasured(L[t.tech + '_' + m], [ t[m + 'Min'], t[m + 'Max'] ]);
			});
		});
	}
	var measuredHtml = measured.length ? table([ _('Value'), _('Lowest seen'), _('Highest seen'), _('Good'), _('Acceptable'), _('Worst seen was') ], measured) +
		'<p class="note">' + esc(gw ? _('Lowest and highest of any radio at any check in the period. A value exactly at a limit is within it.')
			: _('Lowest and highest of any channel at any check in the period. A value exactly at a limit is within it.')) + '</p>' : '';

	var troubled = tallies.filter(function(t) { return t.bad || t.marginal || t.unlocked; })
		.sort(function(a, b) { return b.bad - a.bad || b.marginal - a.marginal || b.unlocked - a.unlocked; });
	var mhz = function(hz) { var v = H.num(hz); return v == null ? '–' : String(+(v / 1e6).toFixed(1)); };
	var span2 = function(a, b) { return a == null ? '–' : (a === b ? String(a) : '%s to %s'.format(a, b)); };
	var worstHtml;
	if (gw) {
		var bandsOf = function(t) { return Object.keys(t.bands).sort(function(a, b) { return t.bands[b] - t.bands[a]; }).join(', ') || '–'; };
		worstHtml = radioTallies.length ? table([ _('Radio'), _('Bands seen'), _('Towers seen'), _('Checks'), _('Below acceptable'), _('Outside good range'),
			_('RSRP, dBm'), _('RSRQ, dB'), _('SINR, dB'), _('RSSI, dBm') ],
			radioTallies.map(function(t) {
				return [ techName(t.tech), bandsOf(t), String(Object.keys(t.cells).length || '–'), t.n,
					t.bad ? '%d (%s)'.format(t.bad, pct(t.bad, t.n)) : '–', t.marginal ? '%d (%s)'.format(t.marginal, pct(t.marginal, t.n)) : '–',
					span2(t.rsrpMin, t.rsrpMax), span2(t.rsrqMin, t.rsrqMax), span2(t.sinrMin, t.sinrMax), span2(t.rssiMin, t.rssiMax) ];
			})) + '<p class="note">' + esc(_('RSSI and the gateway\'s own signal bars are reported, not judged. Towers seen: how many different towers (eNB/gNB and cell) the radio was on in the period.')) + '</p>'
			: '<p>' + esc(_('No 4G or 5G radio was connected at any check.')) + '</p>';
	}
	else worstHtml = troubled.length ? table([ _('Channel'), _('Type'), _('MHz'), _('Checks'), _('Out of spec'), _('Outside good range'), _('Not locked'),
		_('Power, dBmV'), _('SNR/MER, dB'), _('Uncorrectable') ],
		troubled.slice(0, 12).map(function(t) {
			return [ '%s %s'.format(t.dir === 'ds' ? _('Downstream') : _('Upstream'), t.channel_id), t.modulation || '–', mhz(t.freq_hz), t.n,
				t.bad ? '%d (%s)'.format(t.bad, pct(t.bad, t.n)) : '–', t.marginal ? '%d (%s)'.format(t.marginal, pct(t.marginal, t.n)) : '–',
				z(t.unlocked), span2(t.powerMin, t.powerMax), t.dir === 'ds' ? span2(t.snrMin, t.snrMax) : '–', t.dir === 'ds' ? mh.fmtInt(t.unc) : '–' ];
		})) + (troubled.length > 12 ? '<p class="note">' + esc(_('The 12 channels with the most checks out of spec, of %d with any remark.').format(troubled.length)) + '</p>' : '')
		: '<p>' + esc(_('No channel had a value outside the good range at any check.')) + '</p>';

	/* An AT&T gateway's WAN link: what it reported, counted over the checks
	 * that read it. Its counters are the change since the check before. */
	var wanHtml = '';
	if (att) {
		var seen = function(tally, name) {
			var keys = Object.keys(tally).sort(function(a, b) { return tally[b] - tally[a] || (+b || 0) - (+a || 0) || (a < b ? -1 : 1); });
			return keys.length ? keys.map(function(k) { return _('%s at %s').format(name ? name(k) : k, n(tally[k], _('check'), _('checks'))); }).join('; ') : _('not reported');
		};
		var wanRows = [
			[ _('Checks that read the gateway'), String(WAN.n) ],
			[ _('Broadband connection or WAN link down'), WAN.down ? { html: mark('bad', _('at %s (%s)').format(n(WAN.down, _('check'), _('checks')), pct(WAN.down, WAN.n))) } : _('at no check') ],
			[ _('WAN link speed'), seen(WAN.speeds, function(k) { return mh.fmtMbps(+k); }) ],
			[ _('Duplex'), seen(WAN.duplex) ],
			[ _('IPv6'), seen(WAN.ipv6) ]
		];
		wanHtml = '<p>' + esc(_('The gateway reports no signal levels. Its status pages show only whether its broadband connection and its WAN link were up, the link\'s speed and duplex, whether IPv6 was available, and the link\'s packet counters. So no signal is judged here: a check is judged only on whether the connection and the link were up.')) + '</p>' +
			'<table class="kv"><tbody>' + wanRows.map(function(r) {
				return '<tr><th>' + esc(r[0]) + '</th><td>' + (r[1] && r[1].html != null ? r[1].html : esc(r[1])) + '</td></tr>';
			}).join('') + '</tbody></table>' +
			'<h3>' + esc(_('WAN link counters')) + '</h3>' +
			(WAN.counted ? table([ _('Counter'), _('Total in this period') ], COUNTERS.map(function(k) { return [ COUNTER[k], WAN[k] != null ? mh.fmtInt(WAN[k]) : '–' ]; })) +
				'<p class="note">' + esc(_('Added up from the change in the gateway\'s own counters between checks, over the %d of the %s that read the gateway for which that change is known (it is not known for the first check). These counters are reported, not judged: no published limit exists for them.')
					.format(WAN.counted, n(WAN.n, _('check'), _('checks')))) + '</p>'
				: '<p>' + esc(_('No check in this period could tell the change in the gateway\'s counters.')) + '</p>');
	}

	/* The time axis every chart shares, with the outages shaded and a tick
	 * for each stretch that had events. */
	var charts = '', MAX = 350, to = G.until;
	var from = first != null ? Math.max(G.since, first - Math.max((G.until - first) * 0.03, 300)) : G.since;
	var slotW = Math.max((to - from) / 330, 1), marked = {};
	disruptive.forEach(function(e) { var k = Math.floor((e.ts - from) / slotW); marked[k] = (marked[k] || 0) + 1; });
	var marks = Object.keys(marked).map(function(k) {
		return { ts: from + (+k + 0.5) * slotW, color: mh.C.bad, label: _('%s around %s').format(n(marked[k], _('event'), _('events')), mh.fmtTime(from + (+k + 0.5) * slotW)) };
	});
	allReboots.forEach(function(r) { marks.push({ ts: +r.boot_ts || +r.ts, color: '#8e44ad', label: r.byModemHealth ? _('%s restarted by Modem Health').format(DEV) : _('%s restarted').format(DEV) }); });
	var common = { from: from, to: to, marks: marks,
		spans: allOutages.map(function(x) { return { from: x.start - 60, to: (x.end || x.start) + 60, color: mh.C.bad, label: _('Outage, %s').format(mh.fmtTime(x.start)) }; }) };
	var fig = function(title, note, opt, leg) {
		opt.title = title;
		Object.keys(common).forEach(function(k) { if (opt[k] == null) opt[k] = common[k]; });
		return '<figure><figcaption>' + esc(title) + '</figcaption><p class="note">' + esc(note) + '</p>' + legend(leg) + mh.chartSVG(opt) + '</figure>';
	};
	var chartKey = by(_('Red shading: an outage. Red ticks at the top: losses of sync and time-outs. Purple ticks: modem restarts.'),
		_('Red shading: an outage. Red ticks at the top: tower changes and lost radios. Purple ticks: gateway restarts.'),
		_('Red shading: an outage. Red ticks at the top: a lost connection or WAN link, or a link speed change. Purple ticks: gateway restarts.'));
	if (good.length && att) {
		var wpts = function(f) { return R.map(function(r) { var w = r.result === 'ok' && r.agg ? r.agg.wan : null; return [ +r.ts, w ? f(w) : null ]; }); };
		var WW = null, wcut = function(f, agg) {
			var s = slots(wpts(f), from, to, MAX, agg);
			if (s.width) WW = s.width;
			return s.points;
		};
		/* The speed only while the link was up: a link that is down has none. */
		var linkSpeed = wcut(function(w) { return /^up$/i.test(w.line || '') ? w.speed : null; }, lowest);
		var rxErrors = wcut(function(w) { return w.rx_errors; }, total), txDrops = wcut(function(w) { return w.tx_drops; }, total);
		common.gap = Math.max((WW || interval * 60) * 3, 900);
		common.interval = WW || interval * 60;
		var counted = WW ? _('Added up over each %s.').format(mh.fmtDuration(WW)) : _('Counted since the check before.');
		charts = fig(_('WAN link speed (Mbit/s)'), _('The speed the gateway reported for its WAN link at each check, while the link was up.') +
				(WW ? _(' Each point stands for %s: the lowest speed of that stretch.').format(mh.fmtDuration(WW)) : ''),
				{ zero: true, series: [ { name: _('link speed'), color: mh.C.series[0], points: linkSpeed } ] }, [ { name: _('link speed'), color: mh.C.series[0] } ]) +
			fig(_('Receive errors on the WAN link'), _('Packets the gateway received with errors.') + ' ' + counted,
				{ zero: true, series: [ { name: _('receive errors'), color: mh.C.bad, points: rxErrors, bars: true } ] }, [ { name: _('receive errors'), color: mh.C.bad } ]) +
			fig(_('Transmit drops on the WAN link'), _('Packets the gateway dropped when sending.') + ' ' + counted,
				{ zero: true, series: [ { name: _('transmit drops'), color: mh.C.series[1], points: txDrops, bars: true } ] }, [ { name: _('transmit drops'), color: mh.C.series[1] } ]) +
			'<p class="note">' + esc(chartKey + ' ' + _('A break in the line: no check, a check that could not read the gateway, or the link down. The counters are reported, not judged: no published limit exists for them.')) + '</p>';
	}
	else if (good.length && gw) {
		var gpts = function(tech, k) { return R.map(function(r) { var x = r.result === 'ok' && r.agg && r.agg.radio ? r.agg.radio[tech] : null; return [ +r.ts, x ? x[k] : null ]; }); };
		var GW = null, gcut = function(tech, k) {
			var s = slots(gpts(tech, k), from, to, MAX, lowest);
			if (s.width) GW = s.width;
			return s.points;
		};
		var techs = radioTallies.map(function(t, i) { return { tech: t.tech, name: techName(t.tech), color: mh.C.series[i] }; });
		var gbands = function(limit) {
			return limit && limit.good ? [ { lo: limit.marginal[0], hi: limit.marginal[1], color: mh.C.marginal }, { lo: limit.good[0], hi: limit.good[1], color: mh.C.good } ] : [];
		};
		var gseries = function(k) { return techs.map(function(t) { return { name: t.name, color: t.color, points: gcut(t.tech, k) }; }); };
		var rs = gseries('rsrp'), ss = gseries('sinr'), qs = gseries('rsrq');
		common.gap = Math.max((GW || interval * 60) * 3, 900);
		common.interval = GW || interval * 60;
		var gper = GW ? _(' Each point stands for %s: the worst value of that stretch.').format(mh.fmtDuration(GW)) : '';
		var first0 = (techs[0] || { tech: 'nr' }).tech;
		var gleg = techs.map(function(t) { return { name: t.name, color: t.color }; });
		charts = fig(_('Signal power, RSRP (dBm)'), _('How strong the tower\'s signal was at the gateway, per radio.') + gper, { bands: gbands(L[first0 + '_rsrp']), series: rs }, gleg) +
			fig(_('Signal to noise, SINR (dB)'), _('How far the signal stood above interference and noise, per radio.') + gper, { bands: gbands(L[first0 + '_sinr']), series: ss }, gleg) +
			fig(_('Signal quality, RSRQ (dB)'), _('How much of what the gateway received was its own signal, per radio.') + gper, { bands: gbands(L[first0 + '_rsrq']), series: qs }, gleg) +
			'<p class="note">' + esc(_('Green: the good range. Amber: acceptable. Both are Teltonika\'s published guidance: neither 3GPP nor T-Mobile publishes grades for these values.') + ' ' + chartKey + ' ' +
				_('A break in a line: no check, a check that could not read the gateway, or the radio not connected.')) + '</p>';
	}
	else if (good.length) {
		var pts = function(f) { return R.map(function(r) { return [ +r.ts, r.result === 'ok' && r.agg ? f(r.agg) : null ]; }); };
		var W = null, cut = function(f, agg) {
			var s = slots(pts(f), from, to, MAX, agg);
			if (s.width) W = s.width;
			return s.points;
		};
		var series = {
			pmin: cut(function(a) { return a.dsPowerMin; }, lowest), pmax: cut(function(a) { return a.dsPowerMax; }, highest),
			snr: cut(function(a) { return a.snrMin; }, lowest), mer: cut(function(a) { return a.merMin; }, lowest),
			unc: cut(function(a) { return a.unc; }, total)
		};
		var usIds = {};
		tallies.forEach(function(t) { if (t.dir === 'us') usIds[t.channel_id] = t.modulation || ''; });
		var usSeries = Object.keys(usIds).sort(function(a, b) { return a - b; }).map(function(id, i) {
			return { name: '%s %s'.format(usIds[id], id), color: mh.C.series[i % mh.C.series.length], dash: /OFDM/.test(usIds[id]) ? '4 3' : null,
				points: cut(function(a) { return a.us[id] != null ? a.us[id] : null; }, highest) };
		});
		var step = W || interval * 60;
		common.gap = Math.max(step * 3, 900);
		common.interval = step;
		var bands = function(limit) {
			return limit && limit.good ? [ { lo: limit.marginal[0], hi: limit.marginal[1], color: mh.C.marginal }, { lo: limit.good[0], hi: limit.good[1], color: mh.C.good } ] : [];
		};
		var per = W ? _(' Each point stands for %s: the worst value of that stretch.').format(mh.fmtDuration(W)) : '';
		charts = fig(_('Downstream power (dBmV)'), _('Lowest and highest SC-QAM channel at each check.') + per,
				{ bands: bands(L.ds_power), series: [ { name: _('lowest channel'), color: mh.C.series[0], points: series.pmin }, { name: _('highest channel'), color: mh.C.series[1], points: series.pmax } ] },
				[ { name: _('lowest channel'), color: mh.C.series[0] }, { name: _('highest channel'), color: mh.C.series[1] } ]) +
			fig(_('Downstream SNR and MER (dB)'), _('Worst SC-QAM channel (SNR) and worst OFDM channel (MER) at each check.') + per,
				{ bands: bands(L.ds_snr), series: [ { name: _('worst SC-QAM SNR'), color: mh.C.series[0], points: series.snr }, { name: _('worst OFDM MER'), color: mh.C.series[2], points: series.mer, dash: '4 3' } ] },
				[ { name: _('worst SC-QAM SNR'), color: mh.C.series[0] }, { name: _('worst OFDM MER'), color: mh.C.series[2] } ]) +
			fig(_('Upstream power (dBmV)'), _('How hard the modem has to transmit to reach the ISP, per channel. Shaded: the range for %d bonded SC-QAM channels.').format(usCount) + per,
				{ bands: bands(usLimit), series: usSeries }, usSeries.map(function(s) { return { name: s.name, color: s.color }; })) +
			fig(_('Uncorrectable codewords'), W ? _('Lost data across all downstream channels, added up over each %s.').format(mh.fmtDuration(W))
					: _('Lost data across all downstream channels since the check before.'),
				{ zero: true, series: [ { name: _('uncorrectable'), color: mh.C.bad, points: series.unc, bars: true } ] }, [ { name: _('uncorrectable'), color: mh.C.bad } ]) +
			'<p class="note">' + esc(_('Green: the good range. Amber: acceptable.') + ' ' + chartKey + ' ' + _('A break in a line: no check, or a check that could not read the modem.')) + '</p>';
	}

	/* ---------------------------------------------------- 5 speed tests */
	var speedHtml = '';
	if (ST) {
		var groups = [ [ 'slow', _('Slow tests') ], [ 'fine', _('Tests that were not slow') ], [ 'unjudged', _('Tests') ], [ 'failed', _('Tests that did not complete') ] ]
			.filter(function(g) { return sc[g[0]].total; });
		var STATE = {
			outage: _('An outage (no internet)'),
			events: by(_('A loss of sync or time-out in the modem\'s log'), _('A tower change or a lost 4G/5G connection'),
				_('A lost connection or WAN link, or a link speed change')),
			out_of_spec: att ? _('A check that found the connection or WAN link down') : _('A signal value out of spec'),
			marginal: _('A signal value outside the good range, but within spec'),
			clear: att ? _('Nothing: the checks around the test found the connection and the link up') : _('Nothing: the checks around the test found every value good'),
			unknown: att ? _('Not known: no check read the gateway then') : _('Not known: no check read the modem then')
		};
		var across = function(label, key, cls) {
			return { cls: cls, cells: [ label ].concat(groups.map(function(g) { return sc[g[0]][key]; })) };
		};
		var stateRows = [];
		H.LINE_STATES.forEach(function(k) {
			/* An AT&T gateway's checks are never judged "outside the good range". */
			if (att && k === 'marginal') return;
			stateRows.push(across(STATE[k], k));
			if (k === 'out_of_spec') stateRows.push(across(_('A line problem (the three above together)'), 'problem', 'total'));
		});
		stateRows.push(across(_('All tests'), 'total', 'total'));
		var judgedOn = mh.speedDirections(ST), ran = ST.n - sc.failed.total;
		var advertised = [ ST.plan.down ? _('%s download').format(mh.fmtMbps(ST.plan.down)) : '', ST.plan.up ? _('%s upload').format(mh.fmtMbps(ST.plan.up)) : '' ].filter(Boolean).join(', ');
		var intro = _('Speed was measured by ISPy, a separate app on the same router, which ran %s in this period%s.')
			.format(n(ST.n, _('speed test'), _('speed tests')), sc.failed.total ? _(', of which %d did not complete').format(sc.failed.total) : '') + ' ' +
			(advertised
				? _('A test is called slow when its %s speed was below 80%% of the advertised speed set in ISPy (%s).').format(judgedOn, advertised)
				: _('No advertised speed is set in ISPy, so no test is called slow or not slow here.')) + ' ' +
			(att ? _('Each test is set against what the gateway recorded within %d minutes of the moment the test started.')
				: _('Each test is set against what the modem recorded within %d minutes of the moment the test started.')).format(win);
		var speedFacts = [];
		if (advertised && ran) {
			speedFacts.push(sc.slow.total
				? _('%s: %d started within %d minutes of a line problem, %d did not%s.').format(n(sc.slow.total, _('slow test'), _('slow tests')), sc.slow.problem, win,
					sc.slow.total - sc.slow.problem - sc.slow.unknown, sc.slow.unknown ? _(', and for %d it is not known').format(sc.slow.unknown) : '')
				: _('No test was slow.'));
			if (sc.fine.total)
				speedFacts.push(_('%s: %d started within %d minutes of a line problem, %d did not%s.').format(n(sc.fine.total, _('test that was not slow'), _('tests that were not slow')), sc.fine.problem, win,
					sc.fine.total - sc.fine.problem - sc.fine.unknown, sc.fine.unknown ? _(', and for %d it is not known').format(sc.fine.unknown) : ''));
		}
		if (sc.failed.total)
			speedFacts.push(_('%s: %d within %d minutes of a line problem. A test that did not complete is not counted as slow.')
				.format(n(sc.failed.total, _('test that did not complete'), _('tests that did not complete')), sc.failed.problem, win));
		var chart = mh.speedChart(ST, { from: from, to: to, max: MAX });
		var speedFig = fig(chart.percent ? _('Speed tests (percent of the advertised speed)') : _('Speed tests (Mbit/s)'),
			_('Each dot is one test, at the time it started.') + (chart.stretch ? ' ' + _('Where tests are too close together to draw, the slowest of each %s is shown.').format(mh.fmtDuration(chart.stretch)) : '') +
				(chart.before ? ' ' + (att ? _('%s from before the first check of the gateway are in the table but not in this chart.')
					: _('%s from before the first check of the modem are in the table but not in this chart.')).format(n(chart.before, _('test'), _('tests'))) : ''),
			{ zero: true, suffix: chart.chart.suffix, tickStep: chart.chart.tickStep, series: chart.chart.series, bands: chart.chart.bands, marks: marks.concat(chart.chart.marks) }, chart.legend) +
			'<p class="note">' + esc(chartKey + (chart.chart.marks.length ? ' ' + _('Grey ticks at the bottom: speed tests that did not complete.') : '')) + '</p>';
		var slow = ST.tests.filter(function(t) { return t.group === 'slow'; }), SHOWN = 40;
		var speedCell = function(v, share, isSlow) {
			var text = mh.fmtMbps(v) + (share != null ? ' (%d%%)'.format(Math.round(share * 100)) : '');
			return isSlow ? { html: '<span class="bad">' + esc(text) + '</span>' } : text;
		};
		/* What the modem lost at the time of a test: the uncorrectable
		 * codewords of the first check that read the modem after the test
		 * started. They are counted since the check before, so that count
		 * covers the start of the test. Reported, not judged. */
		var lostAt = function(ts) {
			var lo = 0, hi = good.length;
			while (lo < hi) { var mid = (lo + hi) >> 1; if (+good[mid].ts < ts) lo = mid + 1; else hi = mid; }
			var r = good[lo];
			return r && +r.ts <= ts + ST.windowS && r.agg && r.agg.unc != null ? mh.fmtInt(r.agg.unc) : '–';
		};
		var slowHtml = slow.length ? '<h3>' + esc(_('The slow tests')) + '</h3>' +
			table([ _('Test started'), _('Download'), _('Upload'), (att ? _('Within %d minutes, the gateway recorded') : _('Within %d minutes, the modem recorded')).format(win) ].concat(uncKnown ? [ _('Uncorrectable codewords at the next check') ] : []),
				slow.slice(-SHOWN).map(function(t) {
					return [ mh.fmtTime(t.ts), speedCell(t.down, t.downShare, t.slowDown), speedCell(t.up, t.upShare, t.slowUp), STATE[t.line] ].concat(uncKnown ? [ lostAt(t.ts) ] : []);
				}), 'days') + '<p class="note">' + esc((slow.length > SHOWN ? _('The %d most recent of %d slow tests.').format(SHOWN, slow.length) + ' ' : '') +
				_('In brackets: the share of the advertised speed.') + (uncKnown ? ' ' + _('Uncorrectable codewords: data the modem lost, as counted by the first check after the test started. That count runs from the check before it, so it covers the start of the test. It is reported, not judged: no published limit exists for it.') : '') +
				' ' + _('ISPy\'s own report and results file hold every test.')) + '</p>' : '';
		speedHtml = '<p>' + esc(intro) + '</p>' + (speedFacts.length ? list(speedFacts) : '') +
			table([ (att ? _('Within %d minutes of the test, the gateway recorded') : _('Within %d minutes of the test, the modem recorded')).format(win) ].concat(groups.map(function(g) { return g[1]; })), stateRows) +
			'<p class="note">' + esc(att ? _('Each test is counted once, in the first row that applies. A line problem is one of the first three rows.')
				: _('Each test is counted once, in the first row that applies. A line problem is one of the first three rows; a value outside the good range but within spec is shown apart and not counted as one.')) + '</p>' +
			'<p class="note">' + esc(_('This table shows what happened at the same time; that alone does not prove the cause. A test can also be slow because of the home network, the router\'s load or the test server; ISPy\'s own report deals with those.')) + '</p>' +
			speedFig + slowHtml;
	}

	/* ------------------------------------------------- 5 how measured */
	var cited = [], cite = function(keys) {
		return keys.map(function(k) {
			if (cited.indexOf(k) < 0) cited.push(k);
			return '[' + (cited.indexOf(k) + 1) + ']';
		}).join(' ');
	};
	var applies = function(key) { return att ? ATT_LIMITS.test(key) : !(gw ? CABLE_ONLY : GATEWAY_ONLY).test(key) && !ATT_ONLY.test(key); };
	var limitRows = H.limitList(L).filter(function(it) { return applies(it.key); }).map(function(it) {
		var l = it.limit, scale = l.unit === 'share' ? 100 : 1, unit = l.unit === 'share' ? _('percent of checks') : l.unit;
		return [ (att && ATT_LABEL[it.key] || l.label) + (l.default ? _(' (changed by the owner; default: good %s, acceptable %s)').format(range(l.default.good, scale), range(l.default.marginal, scale)) : ''),
			range(l.good, scale, unit), range(l.marginal, scale, unit), cite(l.sources) ];
	});
	if (kind === 'cable') limitRows.push([ L.lock.label, _('locked'), '–', cite(L.lock.sources) ]);
	var sourcesHtml = '<ol class="note">' + cited.map(function(k) {
		var s = H.SOURCES[k];
		return '<li>' + esc(s.title) + (s.url ? ' – <a href="' + esc(s.url) + '">' + esc(s.url) + '</a>' : '') + (s.note ? ' – ' + esc(s.note) : '') + '</li>';
	}).join('') + '</ol>';
	var how = '<p>' + esc(by(_('The customer\'s router logs in to the cable modem\'s own status pages every %d minutes and stores what the modem reports: each channel\'s power, signal-to-noise ratio, lock state and error counters, and the modem\'s event log. At the same check it sends three pings to the modem and three to %s. Nothing is measured by the router itself except those pings.'),
		_('The customer\'s router reads the 5G gateway\'s own status (the same values the gateway\'s web page and app show; no login is needed) every %d minutes and stores what it reports for each 4G and 5G radio: band, signal bars, RSRP, RSRQ, SINR, RSSI and the tower it is connected to, and whether the gateway is registered on the network. At the same check it sends three pings to the gateway and three to %s. Nothing is measured by the router itself except those pings.'),
		_('The customer\'s router reads the AT&T gateway\'s own status pages (the ones that need no login) every %d minutes and stores what they report: whether the broadband connection is up, the WAN link\'s state, speed and duplex, whether IPv6 is available, and the link\'s packet, drop, error and collision counters. At the same check it sends three pings to the gateway and three to %s. Nothing is measured by the router itself except those pings.'))
		.format(interval, o.ping_host || '1.1.1.1')) + '</p>' +
		(gw ? '<p class="note">' + esc(_('No published standard grades these signal values: 3GPP defines only the range a device may report, and T-Mobile publishes no thresholds. The grades used here are Teltonika\'s published recommendations, which Digi\'s agree with; they are a router maker\'s guidance, cited as such.')) + '</p>' : '') +
		(att ? '<p class="note">' + esc(_('The gateway reports no signal levels, so none are judged here. A check is judged only on whether the gateway reported its broadband connection and its WAN link up. Its counters are reported, not judged: no published limit exists for them. No published threshold is known for any of this; the limits below are Modem Health\'s own.')) + '</p>' : '') +
		'<h3>' + esc(_('Limits the values were judged against')) + '</h3>' +
		table([ _('Value'), _('Good'), _('Acceptable'), _('Source') ], limitRows) + sourcesHtml +
		'<p class="note">' + esc(by(_('A value within "good" is good; outside "good" but within "acceptable" is reported as outside the good range; outside "acceptable" is out of spec. A check is out of spec if any channel is. Rates are per day.'),
			_('A value within "good" is good; outside "good" but within "acceptable" is reported as outside the good range; outside "acceptable" is below the acceptable range. A check is below acceptable if any radio is, or if no radio is connected. Rates are per day.'),
			_('A rate within "good" is good; outside "good" but within "acceptable" is reported as outside the good range; outside "acceptable" is a fault. A check finds the connection or WAN link down when the gateway reports either one anything but up. Rates are per day.'))) + '</p>' +
		'<h3>' + esc(_('Where doubt was resolved in the provider\'s favour')) + '</h3>' + list([
			_('A check that could not read the %s is counted as unknown and never as a fault of the line.').format(dev),
			_('An outage is counted from the first to the last check that found the internet unreachable. What happened between two checks is not known, so the shortest duration the checks prove is the one stated.'),
			_('One or two lost pings out of three are not an outage.'),
			_('After more than 30 minutes without a check (the router was off, for example), an outage is not assumed to have gone on.'),
		].concat(by([
			_('Uncorrectable codewords are reported but not judged, because no published limit exists for them.')
		], [
			_('A signal value outside the range 3GPP lets a device report is treated as no reading, not as bad signal.'),
			_('Two tower changes a day are not held against the line: gateways also report brief false changes.')
		], [
			_('The broadband connection and the WAN link lost at the same check count as one loss.'),
			_('The packet, drop, error and collision counters are reported but not judged, because no published limit exists for them. A check whose change since the check before is not known is left out of their totals.')
		])).concat(ST ? [
			_('A speed test is credited, as in ISPy, with the higher of what the test measured and the traffic counted on the router\'s WAN port while it ran. A test that did not complete is not counted as slow, and a test with nothing recorded near it is counted as not known, never as during a line problem.')
		] : [])) +
		'<h3>' + esc(_('What the router can and cannot see')) + '</h3>' + list(att ? [
			_('It sees what the gateway\'s status pages show at each check. Anything that came and went between two checks (a short drop of the connection or the link) is not seen.'),
			_('The gateway keeps no log of line events that can be read: its only log lists blocked network traffic. Connection and link changes are found by comparing each check with the one before.'),
			_('It does not see AT&T\'s side of the line: the levels at AT&T\'s equipment, what the network did, or the cause of a fault.'),
			_('Changes of the connection, the link, its speed and IPv6 are found by comparing one check with the one before.'),
			ST ? _('It does not measure speed itself. The speed tests in section 5 were made by ISPy, a separate app on the same router, and are shown as ISPy recorded them.')
				: _('It does not measure speed.')
		] : gw ? [
			_('It sees what the gateway reports at each check. Anything that came and went between two checks (a short drop, a tower change and back) is not seen: the gateway keeps no event log.'),
			_('It does not see the mobile network\'s side: how busy the tower is, what the network did, or the cause of a fault.'),
			_('Tower and band changes are found by comparing one check with the one before.'),
			ST ? _('It does not measure speed itself. The speed tests in section 5 were made by ISPy, a separate app on the same router, and are shown as ISPy recorded them.')
				: _('It does not measure speed.')
		] : [
			_('It sees what the modem reports at each check. Anything that came and went between two checks is not in the signal figures; the modem\'s event log covers that time.'),
			_('The modem keeps only its last 100 log entries. The router copies new entries at every check, so entries are only lost if more than 100 were written between two checks or while the router was off.'),
			_('Event times are the modem\'s own, corrected by the difference between its clock and the router\'s at the moment the router first saw the entry. The router\'s clock is set from the internet (NTP).'),
			_('It does not see the provider\'s side of the line: the levels at the provider\'s equipment, the cause of a fault, or whether a fault is in the home or in the street.'),
			ST ? _('It does not measure speed itself. The speed tests in section 5 were made by ISPy, a separate app on the same router, and are shown as ISPy recorded them.')
				: _('It does not measure speed.')
		]);

	/* --------------------------------------------------- 6 statement */
	var statement = (o.notes || '').trim()
		? '<h2>' + esc(_('Subscriber\'s statement')) + '</h2><p class="note">' + esc(_('In the subscriber\'s own words.')) + '</p><div class="statement">' + esc(o.notes.trim()) + '</div>' : '';

	var title = by(_('Cable line health report'), _('5G home internet line health report'), _('Internet line health report'));
	var body = '<h1>' + esc(title) + '</h1>' +
		'<p class="sub">' + esc(by(_('%s to %s · measured at the customer\'s cable modem · made %s'), _('%s to %s · measured at the customer\'s 5G gateway · made %s'),
			_('%s to %s · measured at the customer\'s AT&T gateway · made %s')).format(mh.fmtTime(G.since), mh.fmtTime(G.until), mh.fmtTime(o.generated || G.until))) + '</p>' +
		'<h2>' + esc(_('1. Findings')) + '</h2>' + summary +
		'<h2>' + esc(gw || att ? _('2. Gateway and line') : _('2. Modem and line')) + '</h2>' + line +
		'<h2>' + esc(_('3. Outages and events')) + '</h2>' +
		'<h3>' + esc(_('Outages')) + '</h3>' + outageTable + restartsHtml +
		'<h3>' + esc(_('Day by day')) + '</h3>' + (dayList.length ? dayTable : '<p>' + esc(_('No checks in this period.')) + '</p>') +
		'<p class="note">' + esc(by(_('Losses of sync, time-outs (other: T2, T6 and lost MDD) and re-registrations are from the modem\'s own log; restarts are seen from the modem\'s uptime; outages from the pings.'),
			_('Tower changes and lost 4G/5G connections are found by comparing each check with the one before; restarts are seen from the gateway\'s uptime; outages from the pings.'),
			_('Lost connections or WAN links and link speed changes are found by comparing each check with the one before (a lost connection and a lost link at the same check count once); the checks with the connection or link down are those that found it so; restarts are seen from the gateway\'s uptime; outages from the pings.'))) + '</p>' +
		timesHtml + failedHtml +
		(att ? '<h2>' + esc(_('4. WAN link')) + '</h2>' + wanHtml + charts
			: '<h2>' + esc(_('4. Signal')) + '</h2>' + measuredHtml +
			'<h3>' + esc(gw ? _('The 4G and 5G radios') : _('Channels with values outside the good range')) + '</h3>' + worstHtml + charts) +
		(ST ? '<h2>' + esc(_('5. Speed tests and line problems')) + '</h2>' + speedHtml : '') +
		'<h2>' + esc(ST ? _('6. How this was measured') : _('5. How this was measured')) + '</h2>' + how + statement +
		'<footer>' + esc(_('This report states measurements taken by the customer\'s own equipment. It is not legal advice. Made by Modem Health%s (github.com/chaffed/luci-app-modemhealth).').format(o.version ? ' ' + o.version : '')) + '</footer>';

	return {
		body: body, findings: findings, preliminary: preliminary, level: level, headline: headline,
		page: function() {
			return '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
				'<meta name="generator" content="Modem Health (github.com/chaffed/luci-app-modemhealth)">' +
				'<title>' + esc(title) + '</title><style>' + css + '</style></head><body>' + body + '</body></html>\n';
		}
	};
}

/* What is missing for a report the ISP can match to an account. */
function hints(o) {
	var out = [], sub = o.sub || {};
	if (!sub.subscriber || !sub.account)
		out.push(_('Add your name and account number in Settings, so that the provider can match this report to your account.'));
	if (!o.modem || !o.modem.mac)
		out.push(_('The modem has not been read yet, so the report cannot name it.'));
	return out;
}

return baseclass.extend({
	PERIODS: PERIODS, PRELIMINARY_S: PRELIMINARY_S, periodWindow: periodWindow, css: css, build: build, hints: hints
});
