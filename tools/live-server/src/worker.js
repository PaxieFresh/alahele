// Alahele live server (Cloudflare Worker).
//
//   GET /live?s=131,600&x=1ab   live buses, live times, canceled trips, and TheBus's notices of detours and closed
//                         stops, for Alahele's own pages only (x: the notices the phone already has)
//   GET /health           is it working, and how much of the day's allowance is used (no secrets)
//   GET /accuracy         how far TheBus's live times were from when the buses really came (accuracy.js), counts only
//   /testers              sign-ups to test the Android app (testers.js), kept apart from everything above
//
// Settings: THEBUS_KEY, a secret, set once in Cloudflare. It is never in this code or in a reply.
// It reads TheBus while someone has the app open, and for two hours a day to keep score (study.js); never more than DAILY_CAP times in 24 hours.
// If TheBus or this server stops, the app says so and shows the timetable.

import { DurableObject } from 'cloudflare:workers';
import { Feed, goodPlan } from './feed.js';
import { Notices } from './notices.js';
import { Accuracy, dayOf } from './accuracy.js';
import { studying, nextStudy } from './study.js';
import { testers } from './testers.js';
export { Testers } from './testers.js';
import PLAN from '../../../live-stops.json';   // published with the site

const HOMES = ['https://alahele.app', 'https://www.alahele.app', 'https://paxiefresh.github.io'];
const FRIENDS = ['e307f785f4249d6f5c954cb8392350270c77454e852fbe9bdd7875753bdc3657'];   // other sites allowed to show the live buses, as SHA-256 fingerprints of their address
const PREVIEW = /^https:\/\/[a-z0-9-]+\.alahele-app\.pages\.dev$/;
const PLAN_URLS = ['https://alahele.app/live-stops.json', 'https://paxiefresh.github.io/alahele/live-stops.json'];
const TICK = 10000;            // the reading loop, in ms
const IDLE = 180000;           // stop reading this long after the last phone asked
const PER_RUN = 44;            // Cloudflare's free plan allows 50 outside calls per run
const NOTICES_PER_RUN = 24;    // of those, when it's time to read TheBus's notices
const MAX_STOPS = 8;           // stops one phone may ask for
const PER_MINUTE = 300;        // requests a minute from one network address (many phones can share one)
const REQUESTS_A_DAY = 90000;  // of the free plan's 100,000
const STUDY_SHARE = 0.4;       // keeping score stops for the day when riders have used this much of the allowance
const KEEP_DAYS = 120;         // days of counts kept

const checked = new Map();     // addresses looked up before, so each is worked out once
async function allowed(o) {
  if (HOMES.includes(o) || PREVIEW.test(o)) return true;
  if (!o || o.length > 200) return false;
  if (!checked.has(o)) {
    if (checked.size > 500) checked.clear();
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(o)));
    checked.set(o, FRIENDS.includes([...d].map(b => b.toString(16).padStart(2, '0')).join('')));
  }
  return checked.get(o);
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const json = (body, status, origin) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status,
  headers: {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin',
    ...(origin ? { 'access-control-allow-origin': origin } : {}),
  },
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = req.headers.get('Origin') || '';
    if (url.pathname === '/testers' || url.pathname.startsWith('/testers/')) return testers(req, env, url, origin);
    let ours = false;
    try {
      ours = await allowed(origin);
      if (req.method === 'OPTIONS') return new Response(null, { status: ours ? 204 : 403, headers: ours ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400', vary: 'Origin' } : {} });
      if (req.method !== 'GET') return json({ ok: false, error: 'not found' }, 404);
      const hub = () => env.HUB.get(env.HUB.idFromName('oahu'), { locationHint: 'wnam' });
      if (url.pathname === '/health') return json(await hub().health(), 200);
      if (url.pathname === '/accuracy') return json(await hub().accuracy(), 200);
      if (url.pathname !== '/live') return json({ ok: false, error: 'not found' }, 404);
      if (!ours) return json({ ok: false, error: 'only for alahele.app' }, 403);
      const stops = (url.searchParams.get('s') || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX_STOPS);
      const out = await hub().live(stops, req.headers.get('CF-Connecting-IP') || '', (url.searchParams.get('x') || '').slice(0, 12));
      return json(out.body, out.status, origin);
    } catch (e) {
      return json({ ok: false, every: 60, error: 'the live server had a problem' }, 503, ours ? origin : '');
    }
  },
};

// "2026.11.13(2612_v7…)": the day TheBus made this timetable
const madeOn = feed => { const m = /^(\d{4})\.(\d\d)\.(\d\d)/.exec(String(feed || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], 10) / 1000 : 0; };

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.feed = new Feed({
      key: env.THEBUS_KEY, plan: PLAN, cap: Number(env.DAILY_CAP) || 0, clock: () => Date.now() / 1000,
      get: async (address, seconds) => {
        const res = await fetch((env.TEST_API || '') ? address.replace('https://api.thebus.org/', env.TEST_API) : address,
          { signal: AbortSignal.timeout(seconds * 1000), headers: { 'user-agent': 'Alahele/1.0 (+https://alahele.app)', accept: 'application/json, text/xml' }, redirect: 'manual' });
        return { status: res.status, text: await res.text() };
      },
    });
    this.notices = new Notices({
      clock: () => Date.now() / 1000, timetableFrom: madeOn(PLAN.feed),
      get: async (address, seconds) => {
        const res = await fetch((env.TEST_SITE || '') ? address.replace('https://www.thebus.org', env.TEST_SITE) : address,
          { signal: AbortSignal.timeout(seconds * 1000), headers: { 'user-agent': 'Alahele/1.0 (+https://alahele.app)', accept: 'text/html' }, redirect: 'manual' });
        return { status: res.status, bytes: await res.arrayBuffer() };
      },
    });
    this.studyNow = ms => (env.SCORE === 'off' ? false : env.SCORE === 'always' || studying(ms));      // SCORE: off or always, for tests and for turning it off in Cloudflare
    this.studyNext = ms => (env.SCORE === 'always' ? ms + TICK : nextStudy(ms));
    this.score = new Accuracy();
    this.score.setPlan(this.feed.plan);
    this.feed.onAnswer = a => this.score.take(a);
    this.wanted = 0;      // when a phone last asked
    this.settled = 0;
    this.alarmAt = 0;
    this.saved = 0;
    this.planAt = 0;
    this.day = { n: 0, k: '' };
    this.minute = { at: 0, by: new Map() };
    ctx.blockConcurrencyWhile(async () => {
      try {
        const s = await ctx.storage.get(['hours', 'plan', 'day', 'notices']);
        if (Array.isArray(s.get('hours'))) this.feed.hours = new Map(s.get('hours'));
        if (s.get('day')) this.day = s.get('day');
        this.notices.load(s.get('notices'));
        const p = s.get('plan');
        if (goodPlan(p) && p.to > PLAN.to) { this.feed.setPlan(p); this.score.setPlan(p); }
        for (const [k, d] of await ctx.storage.list({ prefix: 'score:' })) this.score.load(k.slice(6), d);
        if (!(await ctx.storage.getAlarm())) await ctx.storage.setAlarm(this.studyNext(Date.now()));      // so keeping score starts even if nobody opens the app
      } catch (e) { this.feed.error = 'could not read saved settings'; }
    });
  }

  async live(stops, ip, has) { const out = await this.answer(stops, ip); return { status: out.status, body: this.withNotices(out.body, has) }; }

  // The notices go out once; after that only their mark does, until something changes
  withNotices(body, has) {
    const n = this.notices;
    if (!n.okAt) return body;
    const j = typeof body === 'string' ? JSON.parse(body) : body;
    return JSON.stringify({ ...j, x: n.stamp, xt: Math.floor(n.okAt), ...(has === n.stamp ? {} : { xn: n.out() }) });
  }

  async answer(stops, ip) {
    const now = Date.now(), f = this.feed;
    if (now - this.minute.at > 60000) this.minute = { at: now, by: new Map() };   // addresses are forgotten every minute
    const n = (this.minute.by.get(ip) || 0) + 1;
    this.minute.by.set(ip, n);
    if (n > PER_MINUTE) return { status: 429, body: JSON.stringify({ ok: false, every: 60, error: 'too many requests' }) };
    const k = new Date(now).toISOString().slice(0, 10);
    if (this.day.k !== k) this.day = { n: 0, k };
    this.day.n++;
    this.wanted = now;
    const ok = f.ask(stops);
    if (this.alarmAt < now - 30000) { this.alarmAt = now + TICK; await this.ctx.storage.setAlarm(this.alarmAt); }
    const s = now / 1000, first = [];
    if (!f.fresh(s) || s - f.lastOk > 75) first.push(this.work());                              // nobody was looking: start with this phone's stops
    else if (f.pace(s).stop && !f.streak) for (const id of ok.slice(0, 3)) { const a = f.reads.get(id); if (!a || s - a.at > 75) first.push(f.read(id)); }
    if (first.length) await Promise.race([Promise.allSettled(first), wait(6000)]);
    return { status: 200, body: JSON.stringify(f.reply(ok, this.every())) };
  }

  every() {   // seconds until a phone should ask again: longer when the day's free requests run short
    const day = 86400000, gone = Math.max(0.02, (Date.now() % day) / day), heading = this.day.n / gone;
    return Math.round(Math.min(120, Math.max(30, 30 * heading / REQUESTS_A_DAY)));
  }

  work() {
    if (!this.busy) this.busy = this.feed.round(PER_RUN).finally(() => { this.busy = null; });
    return this.busy;
  }

  async alarm() {
    const now = Date.now();
    this.alarmAt = 0;
    const study = this.studyNow(now) && this.feed.used(now / 1000) < this.feed.cap * STUDY_SHARE;
    if (now - this.wanted > IDLE && !study) {                        // nobody is looking: rest until it's time to keep score again
      await this.ctx.storage.setAlarm(this.studyNext(now));
      await this.save();
      return;
    }
    this.alarmAt = now + TICK;
    await this.ctx.storage.setAlarm(this.alarmAt);                  // first, so a problem below can't stop the loop
    try {
      if (this.notices.due()) {
        const good = await this.notices.refresh(NOTICES_PER_RUN);
        if (good) await this.ctx.storage.put('notices', this.notices.save());
        await this.feed.round(PER_RUN - NOTICES_PER_RUN);
      } else await this.work();
      await this.feed.measure();
      if (now - this.settled > 60000) { this.settled = now; this.score.settle(now / 1000); }
      if (now - this.saved > 60000) await this.save();
      if (now - this.planAt > 6 * 3600000) await this.newPlan(now);
    } catch (e) { this.feed.error = this.feed.clean(e && e.message || e); }
  }

  async save() {
    this.saved = Date.now();
    await this.ctx.storage.put({ hours: [...this.feed.hours], day: this.day });
    for (const k of this.score.dirty) { const d = this.score.days.get(k); if (d) await this.ctx.storage.put('score:' + k, d); }
    this.score.dirty.clear();
    const old = dayOf(Date.now() / 1000 - KEEP_DAYS * 86400);
    for (const k of [...this.score.days.keys()]) if (k < old) { this.score.days.delete(k); await this.ctx.storage.delete('score:' + k); }
  }

  // The stop plan comes with the app's timetable, so publishing a new timetable updates this server too.
  async newPlan(now) {
    this.planAt = now - 5.5 * 3600000;   // if it fails, try again in half an hour
    for (const u of PLAN_URLS) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) continue;
        const p = await res.json();
        if (!goodPlan(p)) continue;
        this.planAt = now;
        if (this.feed.plan && p.feed === this.feed.plan.feed && p.to === this.feed.plan.to) return;
        this.feed.setPlan(p);
        this.score.setPlan(p);
        try { await this.ctx.storage.put('plan', p); } catch (e) { /* too big to keep: it is read again next time */ }
        return;
      } catch (e) { /* try the next address */ }
    }
  }

  async accuracy() { return this.score.report(30, Date.now() / 1000); }
  async health() { return { ...this.feed.health(), studying: this.studyNow(Date.now()), scoreError: this.feed.scoreError || null, notices: this.notices.health(), requestsToday: this.day.n, phonesAskEvery: this.every(), lastPhoneSecondsAgo: this.wanted ? Math.round((Date.now() - this.wanted) / 1000) : null }; }
}
