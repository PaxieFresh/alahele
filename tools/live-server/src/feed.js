// Alahele live server: everything it knows about TheBus.
//
// TheBus's own Web API answers for one stop at a time: the next 25 arrivals, each with its bus's
// position when that bus has GPS and is due within about 45 minutes. Reading a well-chosen set of
// stops (live-stops.json, made from the timetable) therefore shows nearly every bus on O‘ahu.
//
// This file has no Cloudflare in it: the clock and the network are handed in, so every
// failure can be tested. All times are in seconds.

export const API = 'https://api.thebus.org/';
const HST = -10 * 3600;
const KEEP = 170;            // an answer older than this is not shown (the app's own limit is 180)
const ASKED_FOR = 75;        // a stop stays on the list this long after a phone last asked for it
const TIMEOUT = 8;           // seconds to wait for one answer
const AT_ONCE = 6;           // Cloudflare opens at most 6 connections at a time
const CANCELED_FOR = 8 * 60;  // how long a cancellation is trusted without seeing it again
const RUNS_FOR = 90;         // a bus seen with GPS on a trip this recently is running it, whatever another stop says
const LOST_FOR = 600;        // a bus that lost its GPS is still mentioned for this long
const SKEW = 300;            // TheBus's clock may differ from ours by this much
const MAX_CANCELED = 6000;   // more than TheBus runs in a day: even if every trip is canceled, every one is told

export const num = x => { const n = typeof x === 'number' ? x : parseFloat(x); return Number.isFinite(n) ? n : NaN; };

// "12/22/2026", "10:41 AM" or "10:41:07 AM", Hawaii time -> unix seconds, or 0
export function hstTime(date, clock) {
  const d = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(String(date || ''));
  const c = /^\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP])\.?M\.?\s*$/i.exec(String(clock || ''));
  if (!d || !c) return 0;
  const h = Number(c[1]) % 12 + (/p/i.test(c[4]) ? 12 : 0);
  if (Number(c[1]) > 12 || Number(c[2]) > 59) return 0;
  return Date.UTC(Number(d[3]), Number(d[1]) - 1, Number(d[2]), h, Number(c[2]), Number(c[3] || 0)) / 1000 - HST;
}
export function hstStamp(text) {   // "12/22/2026 10:39:00 AM"
  const m = /^\s*(\S+)\s+(.+)$/.exec(String(text || ''));
  return m ? hstTime(m[1], m[2]) : 0;
}

export function goodPlan(p) {
  if (!p || p.v !== 1 || typeof p.stops !== 'string' || !p.plans || !(p.slot > 0) || !(p.pivot >= 0)) return false;
  if (p.stops.split(' ').length < 1000) return false;
  for (const k of ['weekday', 'saturday', 'sunday']) {
    if (!Array.isArray(p.plans[k]) || p.plans[k].length !== 1440 / p.slot) return false;
  }
  return Object.values(p.plans).every(l => Array.isArray(l) && l.length === 1440 / p.slot && l.every(s => typeof s === 'string'));
}

// One answer from TheBus -> { at, rows } or an Error that says what was wrong
export function readAnswer(text, stop, now) {
  let j;
  const body = String(text || '').replace(/^\ufeff/, '').trim();
  try { j = JSON.parse(body); } catch (e) {
    try { j = JSON.parse(body.replace(/,\s*([}\]])/g, '$1').replace(/[\u0000-\u001f]+/g, ' ')); } catch (e2) { throw new Error('unreadable answer'); }
  }
  if (!j || typeof j !== 'object') throw new Error('unreadable answer');
  const said = Object.keys(j).find(k => /error/i.test(k) && String(j[k] || '').trim());
  if (said) { const err = new Error(String(j[said]).slice(0, 120)); err.key = /\bkey\b|appid|application id/i.test(j[said]); throw err; }
  if (!Array.isArray(j.arrivals)) { if (j.arrivals === null) j.arrivals = []; else throw new Error('no arrivals in the answer'); }
  const stamp = hstStamp(j.timestamp);
  if (stamp && Math.abs(stamp - now) > SKEW) throw new Error('old data (' + Math.round((now - stamp) / 60) + ' min)');
  const rows = [];
  for (const a of j.arrivals) {
    if (!a || typeof a !== 'object') continue;
    const trip = String(a.trip || '').trim(), time = hstTime(a.date, a.stopTime);
    if (!/^[\w.-]{1,24}$/.test(trip) || !time) continue;
    const lat = num(a.latitude), lon = num(a.longitude), bus = String(a.vehicle || '').trim();
    const placed = lat > 21.1 && lat < 21.8 && lon > -158.4 && lon < -157.5;
    rows.push({
      trip, time, route: String(a.route || '').trim().slice(0, 12), canceled: String(a.canceled) === '1',
      gps: String(a.estimated) === '1' && placed && /^[A-Za-z0-9-]{1,10}$/.test(bus), near: String(a.estimated) !== '2',
      bus, lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5,
    });
  }
  return { stop, at: now, rows };
}

export class Feed {
  // get(url, seconds) -> { status, text }; clock() -> seconds
  constructor({ get, clock, key, plan, cap }) {
    this.get = get;
    this.clock = clock;
    this.key = String(key || '').trim();
    this.plan = goodPlan(plan) ? plan : null;
    this.cap = cap > 0 ? cap : 225000;   // TheBus allows 250,000 a day; the rest is a safety margin
    this.reads = new Map();     // stop -> last good answer
    this.asked = new Map();     // stop -> when a phone last asked for it
    this.trips = new Map();     // trip -> { canceled, at, time }
    this.fixes = new Map();     // bus -> { lat, lon, at, moved }
    this.tracked = new Map();   // trip -> its last GPS row
    this.tried = new Map();     // stop -> when it was last tried, good or bad
    this.open = new Map();      // stop -> the request under way
    this.hours = new Map();     // hour number -> calls made
    this.lastOk = 0;
    this.error = '';
    this.streak = 0;            // rounds in a row where nothing worked
    this.waitUntil = 0;
    this.version = 0;
    this.made = null;
    this.moves = { pairs: 0, moved: 0 };
    this.ages = [];
    this.probe = { next: 0, misses: 0 };
  }

  // ---- what may be spent ----
  used(now = this.clock()) {   // calls in the last 24 hours, whatever hour TheBus starts its day
    const h = Math.floor(now / 3600);
    let n = 0;
    for (const [k, v] of this.hours) { if (k > h - 24) n += v; else this.hours.delete(k); }
    return n;
  }
  spend(now) { const h = Math.floor(now / 3600); this.hours.set(h, (this.hours.get(h) || 0) + 1); }
  pace(now = this.clock()) {   // seconds between readings: of the map's stops, and of a stop someone has open
    const share = this.used(now) / this.cap;
    if (share >= 1) return { map: 0, stop: 0 };
    if (share >= 0.95) return { map: 0, stop: 60 };
    if (share >= 0.85) return { map: 80, stop: 45 };
    if (share >= 0.7) return { map: 60, stop: 30 };
    return { map: 40, stop: 30 };
  }

  // ---- which stops ----
  setPlan(p) { if (!goodPlan(p)) return false; this.plan = p; this.known = null; this.slot = null; return true; }
  isStop(id) {
    if (!/^[A-Za-z0-9._-]{1,16}$/.test(id)) return false;
    if (!this.plan) return /^\d{1,5}$/.test(id);
    if (!this.known) this.known = new Set(this.plan.stops.split(' '));
    return this.known.has(id);
  }
  mapStops(now = this.clock()) {
    const p = this.plan;
    if (!p) return [];
    const t = now + HST - p.pivot * 60;                       // the service day starts at the pivot
    const day = new Date(Math.floor(t / 86400) * 86400000);
    const slot = Math.floor((t - Math.floor(t / 86400) * 86400) / 60 / p.slot);
    const key = day.getTime() + '|' + slot;
    if (this.slot && this.slot.key === key) return this.slot.list;
    const ymd = day.toISOString().slice(0, 10).replace(/-/g, '');
    const usual = day.getUTCDay() === 6 ? 'saturday' : day.getUTCDay() === 0 ? 'sunday' : 'weekday';
    const plan = p.plans[(p.special || {})[ymd]] || p.plans[usual];
    const list = plan[slot] ? plan[slot].split(' ') : [];
    this.slot = { key, list };
    return list;
  }
  ask(stops, now = this.clock()) {
    const ok = [];
    for (const s of stops) { if (this.isStop(s) && !ok.includes(s)) { ok.push(s); this.asked.set(s, now); } }
    return ok;
  }
  due(now, max) {
    const pace = this.pace(now), want = new Map();
    if (pace.map) for (const s of this.mapStops(now)) want.set(s, pace.map);
    for (const [s, at] of this.asked) {
      if (now - at > ASKED_FOR) this.asked.delete(s);
      else if (pace.stop) want.set(s, Math.min(want.get(s) || 1e9, pace.stop));
    }
    const list = [];
    for (const [s, every] of want) {
      if (this.open.has(s)) continue;
      const wait = now - (this.tried.get(s) || 0);
      if (wait >= every - 5) list.push([wait / every + (this.asked.has(s) ? 1000 : 0), s]);   // open stops first, then the longest waiting
    }
    return list.sort((a, b) => b[0] - a[0]).slice(0, max).map(x => x[1]);
  }

  // ---- reading ----
  clean(msg) {   // the key never leaves this server, whatever an error message says
    let s = String(msg || '');
    if (this.key) for (const k of [this.key, encodeURIComponent(this.key)]) s = s.split(k).join('KEY');
    return s.replace(/key=[^&\s"']*/gi, 'key=KEY').slice(0, 160);
  }
  read(stop) {
    let p = this.open.get(stop);
    if (!p) { p = this.readOne(stop).finally(() => this.open.delete(stop)); this.open.set(stop, p); }
    return p;
  }
  async readOne(stop) {
    const start = this.clock();
    this.tried.set(stop, start);
    this.spend(start);
    try {
      const res = await this.get(API + 'arrivalsJSON/?key=' + encodeURIComponent(this.key) + '&stop=' + encodeURIComponent(stop), TIMEOUT);
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      this.keep(readAnswer(res.text, stop, this.clock()));
      return true;
    } catch (e) {
      this.error = this.clean(e && e.message || e);
      if (e && e.key) this.badKey = true;
      return false;
    }
  }
  keep(answer) {
    const { stop, at, rows } = answer;
    this.reads.set(stop, answer);
    if (this.onAnswer && this.mapStops(at).includes(stop)) { try { this.onAnswer(answer); } catch (e) { this.scoreError = this.clean(e && e.message || e); } }      // keeping score never gets in the way of live times
    this.lastOk = at;
    this.badKey = false;
    this.version++;
    for (const r of rows) {
      const t = this.trips.get(r.trip);
      const ran = r.gps && !r.canceled ? at : t ? t.ran : 0;      // TheBus can list a trip as canceled at one stop while its bus is on the way to another
      if (!t || at >= t.at) this.trips.set(r.trip, { canceled: r.canceled && !(at - ran < RUNS_FOR), at, ran, time: Math.max(r.time, t ? t.time : 0) });
      if (!r.gps || r.canceled) continue;
      const f = this.fixes.get(r.bus), still = f && f.lat === r.lat && f.lon === r.lon;
      if (f && at - f.at >= 25 && at - f.at <= 120) { this.moves.pairs++; if (!still) this.moves.moved++; if (this.moves.pairs > 20000) { this.moves.pairs /= 2; this.moves.moved /= 2; } }
      if (!f || at >= f.at) this.fixes.set(r.bus, { lat: r.lat, lon: r.lon, at, moved: still ? f.moved : at });
      const was = this.tracked.get(r.trip), far = was && at - was.far.at < 60 && was.far.time > r.time && was.far.stop !== stop ? was.far : { stop, time: r.time, at };
      if (!was || at >= was.at) this.tracked.set(r.trip, { ...r, at, far });   // far: the last stop it was still promised at
    }
  }
  async round(max) {
    const now = this.clock();
    if (now < this.waitUntil) return 0;
    if (!this.key) { this.error = 'THEBUS_KEY is not set'; return 0; }
    let list = this.due(now, max);
    if (this.streak) list = list.slice(0, 2);   // TheBus isn't answering: knock softly
    if (!list.length) return 0;
    let good = 0, i = 0;
    const lane = async () => { while (i < list.length) { if (await this.read(list[i++])) good++; } };
    await Promise.all(Array.from({ length: Math.min(AT_ONCE, list.length) }, lane));
    if (good) { this.streak = 0; this.waitUntil = 0; } else {
      this.streak++;
      this.waitUntil = this.clock() + (this.badKey ? 300 : Math.min(120, 8 * 2 ** Math.min(this.streak, 5)));
    }
    this.tidy(now);
    return good;
  }
  tidy(now) {
    for (const [k, v] of this.reads) if (now - v.at > KEEP) this.reads.delete(k);
    for (const [k, v] of this.tried) if (now - v > 900) this.tried.delete(k);
    for (const [k, v] of this.trips) if (now - v.at > CANCELED_FOR || v.time < now - 3600) this.trips.delete(k);
    for (const [k, v] of this.fixes) if (now - v.at > 3600) this.fixes.delete(k);
    for (const [k, v] of this.tracked) if (now - v.at > LOST_FOR) this.tracked.delete(k);
  }

  // How old is a position really? The arrivals don't say. The older XML lookup of one bus does, if it still works.
  async measure() {
    const now = this.clock();
    if (now < this.probe.next || !this.key || this.streak || this.pace(now).map !== 40) return;
    this.probe.next = now + 300;
    const buses = [...this.fixes].filter(([, f]) => now - f.at < 60).map(([b]) => b);
    if (!buses.length) return;
    this.spend(now);
    try {
      const res = await this.get(API + 'vehicle/?key=' + encodeURIComponent(this.key) + '&num=' + encodeURIComponent(buses[Math.floor(now / 300) % buses.length]), TIMEOUT);
      const last = /<last_message>([^<]+)</i.exec(res.text || ''), stamp = /<timestamp>([^<]+)</i.exec(res.text || '');
      const age = last && stamp ? hstStamp(stamp[1]) - hstStamp(last[1]) : NaN;
      if (res.status !== 200 || !(age > -60 && age < 86400)) throw new Error('no time');
      this.ages.push(Math.max(0, age));
      if (this.ages.length > 60) this.ages.shift();
      this.probe.misses = 0;
    } catch (e) {
      if (++this.probe.misses >= 3) this.probe.next = now + 6 * 3600;
    }
  }

  // ---- what the phones get ----
  fresh(now = this.clock()) { return this.lastOk > 0 && now - this.lastOk < KEEP; }
  picture(now) {   // the island: rebuilt only when something new came in, or every 5 seconds
    if (this.made && this.made.version === this.version && now - this.made.at < 5) return this.made;
    const byBus = new Map(), n = {}, listed = new Map();
    for (const a of this.reads.values()) {
      if (now - a.at > KEEP) continue;
      for (const r of a.rows) {
        if (r.canceled || r.time < now - 90) continue;
        if (!r.gps) { if (r.near && (listed.get(r.trip) || 0) < a.at) listed.set(r.trip, a.at); continue; }
        (n[r.trip] = n[r.trip] || []).push([r.time, a.stop]);
        const b = byBus.get(r.bus);
        if (!b || r.time < b.time) byBus.set(r.bus, r);   // a bus is listed on its later trips too: the soonest arrival is the trip it's on
      }
    }
    // v: [trip, route, lat, lon, heading, when TheBus gave this spot, bus number, when it last moved, 1 if its GPS is lost]
    const v = [], on = new Set();
    for (const [bus, r] of byBus) {
      const f = this.fixes.get(bus);
      if (!f || on.has(r.trip)) continue;
      on.add(r.trip);
      v.push([r.trip, r.route, f.lat, f.lon, null, Math.floor(f.at), bus, Math.floor(f.moved), 0]);
    }
    for (const [trip, was] of this.tracked) {   // had GPS and should still be coming, but TheBus no longer has its position
      if (on.has(trip) || n[trip] || byBus.has(was.bus) || now - was.at > LOST_FOR || (this.trips.get(trip) || {}).canceled) continue;
      const again = this.reads.get(was.far.stop);
      const quiet = (listed.get(trip) || 0) > was.at || (again && again.at > was.far.at && was.far.time > now + 30);   // late buses drop off the list altogether
      if (quiet) v.push([trip, was.route, was.lat, was.lon, null, Math.floor(was.at), was.bus, Math.floor(was.at), 1]);
    }
    for (const trip in n) {   // each trip's three soonest stops are enough to know how late it is
      const o = {};
      for (const [t, s] of n[trip].sort((x, y) => x[0] - y[0]).slice(0, 3)) o[s] = t;
      n[trip] = o;
    }
    const c = [];
    for (const [trip, t] of this.trips) if (t.canceled && now - t.at < CANCELED_FOR && t.time > now - 1800) c.push(trip);
    if (c.length > MAX_CANCELED) c.length = MAX_CANCELED;   // only nonsense could get here
    const list = this.mapStops(now), pace = this.pace(now).map;
    const have = list.filter(s => { const a = this.reads.get(s); return a && now - a.at < pace * 2 + 25; }).length;
    this.made = { version: this.version, at: now, v, n, c, full: pace > 0 && list.length > 0 && have >= list.length * 0.95 ? 1 : 0 };
    return this.made;
  }
  reply(stops, every) {
    const now = this.clock();
    if (!this.fresh(now)) return { ok: false, t: Math.floor(now), every, error: this.badKey || !this.key ? 'not set up' : this.pace(now).stop === 0 ? 'daily limit reached' : 'TheBus is not answering' };
    const p = this.picture(now), n = {};
    for (const k in p.n) n[k] = p.n[k];
    for (const s of stops) {
      const a = this.reads.get(s);
      if (!a || now - a.at > KEEP) continue;
      for (const r of a.rows) if (r.gps && !r.canceled && r.time >= now - 90) n[r.trip] = { ...(n[r.trip] || {}), [s]: r.time };
    }
    return { ok: true, now: Math.floor(now), t: Math.floor(this.lastOk), src: 'thebus', every, full: p.full, v: p.v, n, d: {}, c: p.c, a: [] };
  }
  health() {
    const now = this.clock(), pace = this.pace(now), p = this.fresh(now) ? this.picture(now) : null, ages = [...this.ages].sort((a, b) => a - b);
    return {
      ok: !!p, full: p ? p.full : 0, buses: p ? p.v.filter(x => now - x[5] < 120).length : 0, canceled: p ? p.c.length : 0,
      lastGoodSecondsAgo: this.lastOk ? Math.round(now - this.lastOk) : null, stopsRead: this.reads.size, stopsWanted: this.mapStops(now).length, stopsOpen: this.asked.size,
      calls24h: this.used(now), callsAllowed: this.cap, mapEvery: pace.map, stopEvery: pace.stop,
      movedBetweenReadings: this.moves.pairs >= 20 ? Math.round(100 * this.moves.moved / this.moves.pairs) + '%' : null,
      gpsAgeSeconds: ages.length ? { typical: ages[Math.floor(ages.length / 2)], most: ages[ages.length - 1], checked: ages.length } : null,
      planTo: this.plan ? this.plan.to : null, error: this.error && (!p || this.streak) ? this.error : null,
    };
  }
}
