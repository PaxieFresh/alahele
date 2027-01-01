// node tools/timetable/try_page.mjs <folder with the new index.html>
// Opens the page with the new timetable on a phone-sized screen, on its first weekday, Saturday and Sunday, and uses it: the Board has buses, and
// trips across the island are found. playwright has to be installed (PLAYWRIGHT: where, if not here; CHROME: a browser to use).
import fs from 'node:fs'; import http from 'node:http'; import path from 'node:path'; import zlib from 'node:zlib'; import { createRequire } from 'node:module';
const near = createRequire(process.env.PLAYWRIGHT || path.resolve('x.js')); let pw; try { pw = near('playwright-core'); } catch (e) { pw = near('playwright'); } const { chromium } = pw;
const html = fs.readFileSync(path.join(process.argv[2], 'index.html'), 'utf8'), feed = JSON.parse(zlib.gunzipSync(Buffer.from(/<script id="schedule-data"[^>]*>([^<]+)</.exec(html)[1], 'base64'))).feed;
const server = http.createServer((q, r) => { if (q.url.split('?')[0] !== '/') { r.writeHead(404); return r.end(); } r.writeHead(200, { 'content-type': 'text/html' }); r.end(html); });
await new Promise(r => server.listen(0, r));
let n = 0, bad = 0; const ok = (c, what, more) => { n++; if (!c) bad++; console.log((c ? 'ok    ' : 'FAIL  ') + what + (more === undefined ? '' : '  (' + String(more).slice(0, 200) + ')')); };
const ymd = d => d.toISOString().slice(0, 10), day = x => new Date(Date.UTC(Math.floor(x / 1e4), Math.floor(x / 100) % 100 - 1, x % 100)), today = new Date(Date.now() - 36e6), first = new Date(Math.max(day(feed.from), Date.parse(ymd(today))));
const next = want => { for (let i = 0; i < 9; i++) { const d = new Date(+first + i * 864e5); if (want(d.getUTCDay())) return ymd(d); } };
const b = await chromium.launch({ executablePath: process.env.CHROME || undefined, args: ['--no-sandbox'] });
for (const [name, date] of [['a weekday', next(x => x > 1 && x < 6)], ['a Saturday', next(x => x === 6)], ['a Sunday', next(x => x === 0)]]) {
  const c = await b.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce', geolocation: { latitude: 21.2915, longitude: -157.844 }, permissions: ['geolocation'] });
  await c.addInitScript(() => { localStorage.setItem('alaheleHome', '{"lat":21.2915,"lon":-157.844}'); localStorage.setItem('alaheleLiveNews', '1'); });
  const p = await c.newPage(), errors = []; p.on('pageerror', e => errors.push(e.message));
  const run = async k => { for (let i = 0; i < k; i++) { await p.waitForTimeout(150); await p.clock.runFor(300); } };
  try {
    await p.clock.install({ time: Date.parse(date + 'T09:00:00-10:00') }); await p.goto('http://localhost:' + server.address().port + '/'); await run(14);
    const board = await p.evaluate(() => (document.getElementById('homePanel') || {}).innerText || ''), times = board.match(/\d+\s*min|\d+:\d\d/g) || [];
    ok(times.length >= 4, `${name}, ${date}: the Board has buses`, times.length + ' times');
    for (const to of ['pearl harbor', 'kailua beach', 'honolulu airport', 'north shore']) {
      await p.locator('#whereBtn').first().click({ timeout: 5000 }); await p.fill('#ppQuery', to); await run(4); await p.locator('#ppChoices .pp-choice').first().click({ timeout: 5000 }); await run(12);
      const k = await p.locator('.pp-opt').count(); ok(k > 0, `${name}: a trip to ${to}`, k + ' ways'); await p.locator('#ppClose').first().click({ timeout: 5000 }); await run(3);
    }
  } catch (e) { ok(false, name + ' ran to the end', e.message); }
  ok(!errors.length, name + ': no errors in the page', errors[0] || 'none'); await c.close();
}
await b.close(); server.close(); console.log(`\n${n - bad} of ${n} passed`); process.exit(bad ? 1 : 0);
