// How right are the live times? This keeps score, for buses only.
//
// Each forecast TheBus gives for a bus at a stop is remembered until that bus really passes the stop, which is
// worked out from its own GPS and not from the forecast. The difference goes into counts by route and hour.
// Nothing about riders is kept: not who asked, not where from, and not which stop anyone had open. Only the stops
// the server reads for the map are scored (feed.js, mapStops), and the counts don't say which stop they came from.
//
// The passing time is good to about a minute: GPS positions come every 40 seconds or so, and TheBus gives whole minutes.
// No Cloudflare in here: the clock and the readings are handed in, so every case can be tested. All times in seconds.

const HST = -10 * 3600;
export const LEADS = [5, 10, 20, 30];      // minutes ahead a forecast is scored at
const LEAD_OFF = 75;                       // a forecast counts for a lead when it was given within this many seconds of it
const BESIDE = 70;                         // metres: this close to the stop, the bus passed it
const LEG = 150;                           // seconds: two positions further apart than this don't tell when it passed
const STEP = 2500;                         // metres: a jump longer than this between two positions is a GPS slip
const AROUND = 360;                        // a passing counts only within 6 minutes of the last forecast
const SETTLE = 150;                        // wait this long after the last forecast's time before scoring
export const MOST = 10;                    // minutes: anything further off is counted at the edge
const MAX_OPEN = 20000, MAX_MARKS = 6000;
const LAT_M = 110574, LON_M = 111320 * Math.cos(21.45 * Math.PI / 180);
export const dayOf = t => new Date((t + HST - 9000) * 1000).toISOString().slice(0, 10);      // the service day turns over at 2:30 AM
const hourOf = t => new Date((t + HST) * 1000).getUTCHours();
const safe = r => (/^[A-Za-z0-9]{1,8}$/.test(r) ? r : '?');

// "31917,12376 ...": hundred-thousandths of a degree north of 21 and east of -159, in the order of plan.stops
export function places(plan) {
  const out = new Map();
  if (!plan || typeof plan.at !== 'string' || typeof plan.stops !== 'string') return out;
  const ids = plan.stops.split(' '), at = plan.at.split(' ');
  if (ids.length !== at.length) return out;
  ids.forEach((id, i) => {
    const m = /^(-?\d+),(-?\d+)$/.exec(at[i]);
    if (m) out.set(id, [+m[1] * 1e-5 * LAT_M, +m[2] * 1e-5 * LON_M]);
  });
  return out;
}
export const metres = (lat, lon) => [(lat - 21) * LAT_M, (lon + 159) * LON_M];

// The closest a straight leg comes to a stop: [metres, how far along it]
export function closest(a, b, p) {
  const vx = b[1] - a[1], vy = b[0] - a[0], len = vx * vx + vy * vy;
  const k = len ? Math.min(1, Math.max(0, ((p[1] - a[1]) * vx + (p[0] - a[0]) * vy) / len)) : 0;
  return [Math.hypot(a[0] + vy * k - p[0], a[1] + vx * k - p[1]), k];
}

const blank = () => ({ v: 1, r: {}, h: {}, c: {}, lost: 0, seen: 0 });
const good = d => !!d && d.v === 1 && [d.r, d.h, d.c].every(x => x && typeof x === 'object');

export class Accuracy {
  constructor() {
    this.open = new Map();     // trip|stop -> { route, bus, f: { lead: time }, tt, last, seen, best }
    this.byBus = new Map();    // bus -> the keys of its open forecasts
    this.spots = new Map();    // bus -> its last place { p, at }
    this.marks = new Map();    // trip -> { route, at, time, ran, before }: marked canceled
    this.days = new Map();     // day -> counts
    this.dirty = new Set();
    this.setPlan(null);
  }
  setPlan(plan) { this.where = places(plan); }

  day(t) {
    const k = dayOf(t);
    if (!this.days.has(k)) this.days.set(k, blank());
    this.dirty.add(k);
    return this.days.get(k);
  }
  load(k, d) { if (good(d)) this.days.set(k, d); }

  // One answer from TheBus: { stop, at, rows } (feed.js, readAnswer)
  take({ stop, at, rows }) {
    const here = this.where.get(stop);
    for (const r of rows) {
      const mark = this.marks.get(r.trip);
      if (r.canceled) {
        if (!mark && this.marks.size < MAX_MARKS) this.marks.set(r.trip, { route: r.route, at, time: r.time, ran: false, before: this.ranBefore(r.trip) });
        else if (mark) mark.time = Math.max(mark.time, r.time);
        continue;
      }
      if (!here) continue;
      const key = r.trip + '|' + stop;
      let o = this.open.get(key);
      if (!r.gps) { if (!o && r.time > at + 60 && this.open.size < MAX_OPEN) this.open.set(key, { route: r.route, bus: '', f: {}, tt: r.time, last: 0, seen: at, best: null }); else if (o) o.seen = at; continue; }
      if (!o) { if (this.open.size >= MAX_OPEN) continue; this.open.set(key, o = { route: r.route, bus: '', f: {}, tt: 0, last: 0, seen: at, best: null }); }
      if (o.bus !== r.bus) { this.unlink(o.bus, key); o.bus = r.bus; if (!this.byBus.has(r.bus)) this.byBus.set(r.bus, new Set()); this.byBus.get(r.bus).add(key); }
      o.last = r.time; o.seen = at;
      for (const m of LEADS) {
        const off = Math.abs(r.time - at - m * 60);
        if (off <= LEAD_OFF && (!o.f[m] || off < o.f[m][1])) o.f[m] = [r.time, off];
      }
    }
    for (const r of rows) if (r.gps && !r.canceled) this.move(r, at);
  }
  ranBefore(trip) { for (const [k, o] of this.open) if (o.bus && k.startsWith(trip + '|')) return true; return false; }
  unlink(bus, key) { const s = this.byBus.get(bus); if (s) { s.delete(key); if (!s.size) this.byBus.delete(bus); } }

  move(r, at) {
    const mark = this.marks.get(r.trip);
    if (mark && at > mark.at + 30) mark.ran = true;
    const p = metres(r.lat, r.lon), was = this.spots.get(r.bus);
    if (was && at < was.at) return;
    if (was && was.p[0] === p[0] && was.p[1] === p[1]) { was.still = at; return; }      // the same message from the bus again
    this.spots.set(r.bus, { p, at, still: at });
    if (!was) return;
    const from = was.still, span = at - from, jump = Math.hypot(p[0] - was.p[0], p[1] - was.p[1]);
    if (span > LEG || jump > STEP || jump > 40 * Math.max(span, 30)) return;
    for (const key of this.byBus.get(r.bus) || []) {
      const o = this.open.get(key), here = this.where.get(key.slice(key.indexOf('|') + 1));
      if (!o || !here || !o.last) continue;
      const [d, k] = closest(was.p, p, here), t = from + span * k;
      if (d <= BESIDE && Math.abs(t - o.last) <= AROUND && (!o.best || d < o.best[0] + 10)) o.best = [o.best ? Math.min(d, o.best[0]) : d, t];      // a bus that waits at the stop: when it left
    }
  }

  // Scores every bus that has gone by. Run it every minute or so.
  settle(now) {
    for (const [key, o] of this.open) {
      const due = o.last || o.tt;
      if (now < due + SETTLE || now - o.seen < 60) continue;      // still being promised
      this.open.delete(key); this.unlink(o.bus, key);
      const leads = Object.keys(o.f);
      if (!o.last || (!leads.length && !o.tt)) continue;
      const d = this.day(due);
      if (!o.best) { d.lost++; continue; }      // it was forecast, and its GPS never showed it passing: not scored either way
      d.seen++;
      const t = o.best[1], route = safe(o.route), hour = hourOf(t);
      for (const m of leads) this.count(d, route, hour, m, t - o.f[m][0]);
      if (o.tt) this.count(d, route, hour, 'tt', t - o.tt);
    }
    for (const [trip, m] of this.marks) {
      if (now < m.time + 1800) continue;
      this.marks.delete(trip);
      const d = this.day(m.time), c = d.c[safe(m.route)] = d.c[safe(m.route)] || [0, 0, 0];
      c[0]++; if (m.ran) c[1]++; if (m.before) c[2]++;      // marked, ran after the mark, was already running before it
    }
    for (const [k, s] of this.spots) if (now - s.still > 900) this.spots.delete(k);
  }
  count(d, route, hour, lead, seconds) {      // a forecast says "9:14", so the whole of 9:14 is right: compare from the middle of that minute
    const e = Math.max(-MOST, Math.min(MOST, Math.round((seconds - 30) / 60)));
    for (const [table, k] of [[d.r, route + '|' + lead], [d.h, hour + '|' + lead]]) (table[k] = table[k] || {})[e] = (table[k][e] || 0) + 1;
  }

  // ---- what anyone may read at /accuracy ----
  report(days = 30, now = 0) {
    const from = now ? dayOf(now - days * 86400) : '', all = blank();
    let n = 0, first = '', last = '';
    for (const [k, d] of [...this.days].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      if (k < from) continue;
      if (!d.seen && !Object.keys(d.c).length) continue;
      n++; first = first || k; last = k; all.lost += d.lost; all.seen += d.seen;
      for (const t of ['r', 'h']) for (const q in d[t]) { const to = all[t][q] = all[t][q] || {}; for (const e in d[t][q]) to[e] = (to[e] || 0) + d[t][q][e]; }
      for (const q in d.c) { const to = all.c[q] = all.c[q] || [0, 0, 0]; d.c[q].forEach((x, i) => { to[i] += x; }); }
    }
    const whole = {}, routes = {}, hours = {};
    for (const q in all.r) {
      const [route, lead] = q.split('|'), to = whole[lead] = whole[lead] || {};
      for (const e in all.r[q]) to[e] = (to[e] || 0) + all.r[q][e];
      (routes[route] = routes[route] || {})[lead] = sum(all.r[q]);
    }
    for (const q in all.h) { const [h, lead] = q.split('|'); (hours[h] = hours[h] || {})[lead] = sum(all.h[q]); }
    const marked = Object.values(all.c).reduce((a, c) => a.map((x, i) => x + c[i]), [0, 0, 0]);
    return {
      about: 'How far TheBus’s live times were from when each bus’s GPS passed the stop. Minutes: minus means the bus came before the time given. 5, 10, 20, 30: minutes ahead. tt: the timetable. Good to about a minute. Buses only, nothing about riders.',
      credit: 'Route and arrival data provided by permission of Oahu Transit Services, Inc',
      days: n, from: first, to: last, passings: all.seen, notSeenPassing: all.lost,
      all: Object.fromEntries(Object.entries(whole).map(([k, v]) => [k, sum(v)])), routes, hours,
      canceled: { marked: marked[0], ranAfterTheMark: marked[1], alreadyRunning: marked[2], routes: all.c },
    };
  }
}
export function sum(h) {      // { n, within1, within2, early2 (share that came 2 or more minutes before the time given), middle }
  const e = Object.keys(h).map(Number).sort((a, b) => a - b), n = e.reduce((a, k) => a + h[k], 0), share = f => Math.round(1000 * e.filter(f).reduce((a, k) => a + h[k], 0) / n) / 10;
  let run = 0, middle = 0;
  for (const k of e) { run += h[k]; if (run >= n / 2) { middle = k; break; } }
  return { n, within1: share(k => Math.abs(k) <= 1), within2: share(k => Math.abs(k) <= 2), early2: share(k => k <= -2), middle };
}
