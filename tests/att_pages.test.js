/*
 * An AT&T gateway's pages (#56), in a real LuCI and in the GL.iNet panel's
 * stand-in, driven by a real browser: the Overview and the Report of a
 * generated AT&T history (tests/gen.js: makeAtt, with markup in the model
 * name and the duplex). Screenshots are left in .test-out/att/.
 *
 * Run: node tests/att_pages.test.js (what it needs: see tests/webrig.js).
 */
var fs = require('fs'), path = require('path');
var rig = require('./webrig.js');
var ok = rig.ok;
var SHOTS = path.join(rig.ROOT, '.test-out', 'att');

async function main() {
	fs.mkdirSync(SHOTS, { recursive: true });
	var r = await rig.start({
		make: function(now) { return rig.gen.makeAtt(now, 3, { hostile: true }); },
		setup: [
			'uci set modemhealth.main.modem_type=att',
			'uci set modemhealth.main.host=192.168.1.254',
			'uci commit modemhealth',
			'cp /tests/gl/panel.html /www/gl-panel.html',
			'cp /tests/gl/rpc.lua /www/cgi-bin/gl-rpc && chmod 755 /www/cgi-bin/gl-rpc'
		]
	});
	try {
		var page = r.page;
		await page.goto(rig.WEB + '/cgi-bin/luci/admin/services/modemhealth/overview');
		await page.fill('input[name=luci_username]', 'root');
		await page.fill('input[name=luci_password]', rig.ROOT_PW);
		await Promise.all([ page.waitForNavigation(), page.press('input[name=luci_password]', 'Enter') ]);
		r.watch();

		/* ------------------------------------------------------ LuCI Overview */
		await page.waitForSelector('#mh-wan', { timeout: 60000 });
		var view = await page.innerText('#view');
		var wan = await page.innerText('#mh-wan');
		ok(/Broadband connection\s+Up/.test(wan) && /WAN link\s+Up/.test(wan) && /Connection source\s+ETHERNET/.test(wan) && /Link speed\s+1000 Mbit\/s/.test(wan),
			'overview: the WAN link at the last check (connection, link, source, speed)');
		ok(/Packets received \/ sent\s+[\d,. ]+ \/ [\d,. ]+/.test(wan), 'overview: the counters since the previous check');
		ok(/Gateway/.test(view) && /AT&T gateway/.test(view) && /Lightspeed/.test(view) && !/Downstream channels|4G and 5G radios/.test(view),
			'overview: names the AT&T gateway; no cable channels or radios');
		ok(!/needs your modem's password/.test(view) && !await page.locator('#mh-restart').count() && /cannot restart this gateway/.test(view),
			'overview: no password asked for, no Restart button');
		ok(/reports no signal levels/.test(view), 'overview: says the gateway reports no signal levels');
		ok(/WAN link speed/.test(view) && /Errors and drops per check/.test(view) && await page.locator('svg.mh-chart').count() >= 2,
			'overview: link speed and error/drop charts');
		/* The spell with the line down was 30 hours ago: the last 7 days. */
		await page.selectOption('#view select.cbi-input-select', '7');
		await page.waitForFunction(function() {
			var h = document.querySelectorAll('.mh-summary h3');
			return h.length > 1 && h[1].textContent === 'Last 7 days' && document.querySelector('#mh-wan');
		}, null, { timeout: 60000 });
		view = await page.innerText('#view');
		ok(/Broadband connection Down \(was Up\)/.test(view) && /WAN link speed changed: 100 Mbps full to 1000 Mbps full/.test(view)
			&& /Connection lost/.test(view) && /Gateway events/.test(view), 'overview: the connection and speed changes in the gateway\'s events');
		ok(/line down, at least/.test(view) && /Gateway restarted at/.test(view), 'overview: the outage while the line was down (the gateway still answering), and the gateway restart');
		ok(await page.locator('button:has-text("WAN link")').count() === 1, 'overview: the WAN link downloads as CSV');
		await page.screenshot({ path: path.join(SHOTS, 'overview.png'), fullPage: true });

		/* ------------------------------------------------------- LuCI Settings */
		await page.goto(rig.WEB + '/cgi-bin/luci/admin/services/modemhealth/settings');
		await page.waitForSelector('select[id$="modem_type"]', { timeout: 60000 });
		ok(await page.locator('select[id$="modem_type"]').inputValue() === 'att', 'settings: AT&T is a choice, and the saved one is shown');

		/* --------------------------------------------------------- LuCI Report */
		await page.goto(rig.WEB + '/cgi-bin/luci/admin/services/modemhealth/report');
		await page.waitForSelector('#mh-report-frame');
		var RF = page.frameLocator('#mh-report-frame'), rt = '';
		for (var i = 0; i < 120 && !/How this was measured/.test(rt); i++) {
			rt = await RF.locator('body').innerText().catch(function() { return ''; });
			await rig.sleep(500);
		}
		ok(/AT&T gateway/.test(rt) && !/CableLabs|Teltonika/.test(rt), 'report: an AT&T gateway report, citing neither DOCSIS nor 4G/5G grades');
		await page.screenshot({ path: path.join(SHOTS, 'report.png'), fullPage: true });

		/* ---------------------------------------------- the GL panel stand-in */
		await page.goto(rig.WEB + '/gl-panel.html');
		var F = page.frameLocator('iframe[title="Modem Health"]');
		await F.locator('#mh-wan').waitFor({ timeout: 60000 });
		var gv = await F.locator('body').innerText();
		ok(/WAN link speed/.test(gv) && /AT&T gateway/.test(gv) && !/needs your modem's password/.test(gv),
			'panel: the same Overview, with the WAN link and its charts, and no password asked for');
		await page.screenshot({ path: path.join(SHOTS, 'panel.png'), fullPage: true });

		ok(await page.evaluate(function() { return window.__xss === undefined; }) &&
			await F.locator('body').evaluate(function() { return window.__xss === undefined; }), 'markup in the model or the duplex never runs');
		ok(r.problems.length === 0, 'no script errors' + (r.problems.length ? ': ' + r.problems.join(' | ') : ''));
	} catch (e) {
		rig.failed(e);
	} finally {
		await r.stop();
	}
	rig.finish(SHOTS);
}

main();
