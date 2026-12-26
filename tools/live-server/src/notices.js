// Detours and closed stops, read from TheBus's own notices.
//
// TheBus has no data feed for these. It publishes each one as a page on thebus.org, written by hand, with the
// stop numbers in it. This file finds the notices, reads their dates, routes and stops, and is careful about what
// it claims: a stop is called closed only when the notice says so about that very stop number. Anything less certain
// is passed on as a link to TheBus's notice. Only the facts are kept, never TheBus's own text.
//
// No Cloudflare in here: the clock and the network are handed in, so every case can be tested.

export const SITE = 'https://www.thebus.org';
export const PAGES = ['/RiderAlerts_Listing.asp', '/Updates/BusStopMod.asp', '/Updates/EventsShortTerm.asp', '/Updates/LongTermDetours.asp', '/Updates/ServiceChange.asp'];
const HST = -10 * 3600;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', bull: '•', middot: '·', okina: 'ʻ', hellip: '…', frac12: '½', deg: '°' };
const squash = s => s.replace(/[\s\u00a0\u200b]+/g, ' ').trim();

export function decode(bytes) {   // the site mixes UTF-8 and Windows text
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch (e) { return new TextDecoder('windows-1252').decode(b); }
}
function letters(s) {
  return s.replace(/&(?:#(\d{1,6})|#x([0-9a-f]{1,5})|([a-z]\w{1,8}));/gi, (all, d, h, n) => {
    if (n) return NAMED[n.toLowerCase()] !== undefined ? NAMED[n.toLowerCase()] : all;
    const c = d ? Number(d) : parseInt(h, 16);
    return c > 31 && c < 0x10ffff && !(c >= 0xd800 && c < 0xe000) ? String.fromCodePoint(c === 160 ? 32 : c) : ' ';
  });
}
export function plain(html) {   // a page as lines of text, one for each paragraph
  const s = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!\[[^>]*>/g, ' ')
    .replace(/<(style|script|title|xml|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/[\r\n]+/g, ' ').replace(/<\/?(?:p|div|li|tr|h\d|br|ul|ol|table|td|blockquote)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '');
  return letters(s).split('\n').map(squash).filter(Boolean);
}

// The notices a page lists. null when the page isn't what it should be: no news is not the same as no answer.
export function listing(html) {
  const s = String(html || '');
  if (!/<h[1-3]\b[^>]*>(?:\s|<[^>]*>)*[^<]{0,80}(Rider Alerts|Bus Stop Modif|Detour Information|Service Changes)/i.test(s)) return null;      // its lists use h1 or h2
  const out = [], seen = new Set();
  const re = /<a\b[^>]*?\bhref\s*=\s*["']?([^"'\s>]*HTMLFILE\/TheBus\/Files\/(\d{10,24})\/[^"'\s>]+\.html?)["']?[^>]*>([\s\S]*?)<\/a>/gi;
  for (let m; (m = re.exec(s));) {
    const title = squash(letters(m[3].replace(/<[^>]*>/g, ' ')));
    if (!title || seen.has(m[2])) continue;
    seen.add(m[2]);
    out.push({ id: m[2], title, url: SITE + '/HTMLFILE/TheBus/Files/' + m[2] + '/' + m[1].split('/').pop() });
  }
  return out;
}

// ---- dates, always Hawaii time ----
const DAY = '(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day,?\\s+)?';
const DATE = DAY + '(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:,?\\s+(20\\d\\d))?|(\\d{1,2})\\/(\\d{1,2})\\/(20\\d\\d|\\d\\d))';
const CLOCK = '(?:[,\\s]+(?:at\\s+|from\\s+)?(\\d{1,2})(?::(\\d{2}))?\\s*([ap])\\.?\\s?m\\.?)?';
function when(g, year, late) {   // the groups of one DATE + CLOCK -> unix seconds
  let y, mo, d;
  if (g[0]) { mo = MONTHS.indexOf(g[0].toLowerCase()); d = +g[1]; y = +(g[2] || year); } else { mo = +g[3] - 1; d = +g[4]; y = +g[5]; if (y < 100) y += 2000; }
  if (!(mo >= 0 && mo < 12 && d >= 1 && d <= 31 && y >= 2015 && y < 2100)) return 0;
  const day = Date.UTC(y, mo, d) / 1000 - HST;
  if (new Date((day + HST) * 1000).getUTCDate() !== d) return 0;
  if (g[6]) { const h = +g[6]; if (h < 1 || h > 12) return day; return day + (h % 12 + (/p/i.test(g[8]) ? 12 : 0)) * 3600 + +(g[7] || 0) * 60; }
  return late ? day + 27 * 3600 : day;      // "until June 16" lasts through that service day, which ends about 3 AM
}
const RANGE = new RegExp(DATE + CLOCK + '\\s*(?:to|through|thru|until|and ending|[-–—])\\s*(?:on\\s+)?' + DATE + CLOCK, 'i');
const ONE = new RegExp(DATE + CLOCK, 'i');
const UNTIL = new RegExp('\\b(?:until|through|thru|ending|ends)\\s+(?:on\\s+)?' + DATE + CLOCK, 'i');
const SINGLE = new RegExp('(?:^|[.:]\\s*)(?:on|will be on)\\s+' + DATE + CLOCK + '(?!\\s*(?:to|through|thru|until|[-–—])\\s)', 'i');
export function dates(title, lines) {   // { from, to }: to is 0 when TheBus gives no end
  const body = lines.join('. '), y = (/\b(20\d\d)\b/.exec(title + ' ' + body) || [])[1];
  let m = RANGE.exec(body);
  const t = RANGE.exec(title);
  if (t) {
    const r = { from: when(t.slice(1, 10), y), to: when(t.slice(10, 19), y, true) };
    if (m) { const b = { from: when(m.slice(1, 10), y), to: when(m.slice(10, 19), y, true) }; if (b.from && Math.abs(b.from - r.from) < 86400 && Math.abs(b.to - r.to) < 2 * 86400) return b; }
    if (r.from && r.to >= r.from) return r;
  }
  if (m) { const r = { from: when(m.slice(1, 10), y), to: when(m.slice(10, 19), y, true) }; if (r.from && r.to >= r.from) return r; }
  const shown = title.match(/\b\d{1,2}\/\d{1,2}\/(?:20)?\d\d\b/g) || [];        // "New Year’s Eve Operations, 12/31/2026": that day and no other
  if (shown.length && /\b(?:eve|day|holiday|parade|marathon|festival|run|walk|\d+k|ride|race|bon dance)\b/i.test(title) && !/\b(?:clos|relocat|detours?\b|until further)/i.test(title)) {
    const at = (x, late) => when(ONE.exec(x).slice(1, 10), y, late), from = at(shown[0]), to = at(shown[shown.length - 1], true);
    if (from && to > from) return { from, to };
  }
  const u = UNTIL.exec(body), first = ONE.exec(body), named = ONE.exec(title);
  const from = first ? when(first.slice(1, 10), y) : named ? when(named.slice(1, 10), y) : 0;
  if (u && !/until further notice/i.test(body)) { const to = when(u.slice(1, 10), y, true); if (to > from) return { from: first && first.index < u.index ? from : named ? when(named.slice(1, 10), y) : 0, to }; }
  m = SINGLE.exec(body);
  if (m && !/\beffective\b/i.test(body)) { const day = when(m.slice(1, 7).concat([undefined, undefined, undefined]), y); if (day) return { from: day, to: day + 27 * 3600 }; }
  return { from, to: 0 };
}

// ---- routes ----
const CODE = '(?:PH\\d{1,2}|W[123]|\\d{1,3}[A-Z]?|[ACEUW])';
export function routes(text) {   // "Routes 2, 13, & 151", "Route 1L", "W Line"
  const out = new Set();
  const re = new RegExp('\\b(?:routes?|lines?)\\s+((?:' + CODE + ')(?:(?:\\s*(?:,|&|\\/|and|or)\\s*)+(?:route\\s+)?(?:' + CODE + ')\\b)*)(?![\\w:])', 'gi');
  for (let m; (m = re.exec(text));) for (const c of m[1].toUpperCase().match(new RegExp('\\b' + CODE + '\\b', 'g')) || []) out.add(c);
  for (let m, r2 = /\b([ACEUW])[ -]line\b/gi; (m = r2.exec(text));) out.add(m[1].toUpperCase());
  return [...out];
}

// ---- stops ----
const CLOSED = /\bclos(?:ed|ure|ing|es)\b|\bdiscontinu|\beliminat|\bremoved\b|\bout of service\b|\bno (?:bus )?service (?:at|to)\b|\bnot be (?:in )?serv|\bnot serve|\bwill not stop\b|\bbypass|\bskipped\b|\bunavailable\b/i;
const MOVED = /\brelocat|\bmoved\b|\bshifted\b/i;
const OPEN = /\bre-?open|\brestor|\bresum|\bcontinue to be served\b|\bremain(?:s)? (?:open|in service)\b|\bnew (?:bus )?stop\b|\bcourtesy (?:bus )?stop\b/i;
const OTHER = /\b(?:use|nearest|closest|alternate|alternative|instead|board at|go to|walk to|next (?:available )?(?:bus )?stop)\b/i;
const HEAD = /^[^#\d]{3,70}:$/;
const NUMBER = /(?:\b(?:bus\s+)?stops?\s*(?:no\.?|number|id)?\s*#?\s*|#\s*)(\d{1,4})\b(?!\s*(?:st|nd|rd|th|am|pm|:\d|\/\d|min|feet|ft|%))((?:\s*(?:,|&|and|-|–|to)\s*#?\s*\d{1,4}\b(?!\s*(?:\/|:|am|pm|routes?)))*)/gi;
function numbers(line) {   // [{ id, at }]
  const out = [];
  NUMBER.lastIndex = 0;
  for (let m; (m = NUMBER.exec(line));) {
    if (!/#|stop/i.test(m[0])) continue;
    out.push({ id: String(+m[1]), at: m.index });
    for (const x of m[2].match(/\d{1,4}/g) || []) out.push({ id: String(+x), at: m.index });
  }
  return out;
}
const PLACE = /\b(?:relocat\w*|moved)\s+(?:temporarily\s+)?to\b:?\s*(.*)$/i;
const isPlace = p => p.length >= 6 && p.length <= 90 && /[A-Za-z]{3}/.test(p) && !/[.!?]\s+[A-Z]/.test(p);
// What a notice says about each stop: [[stop, 'closed' | 'moved' | 'named', [routes it's about, or none for all], where it moved, stop to use instead], ...]
export function stops(lines) {
  const got = new Map(), rank = { named: 0, moved: 1, closed: 2 };
  const put = (id, how, only) => {
    const was = got.get(id);
    if (!was || rank[how] > rank[was.how]) got.set(id, { how, only, place: was ? was.place : '', use: was ? was.use : '' });
    else if (was.how === how && !was.only.length !== !only.length) was.only = [];
    else if (was.how === how) was.only = [...new Set([...was.only, ...only])];
  };
  let mode = '', about = [], placeNext = false;
  const instead = ids => { for (const a of about) { const x = got.get(a), u = ids.find(i => i !== a); if (x && u && !x.use && x.how !== 'named') x.use = u; } };
  const placed = p => { p = squash(p.replace(/[.\s]+$/, '')); if (isPlace(p)) for (const a of about) { const x = got.get(a); if (x && x.how === 'moved' && !x.place) x.place = p; } };
  for (const line of lines) {
    const found = numbers(line), says = CLOSED.test(line) ? 'closed' : MOVED.test(line) ? 'moved' : '';
    const other = OTHER.exec(line), open = OPEN.test(line), to = PLACE.exec(line);
    if (!found.length) {
      if (placeNext) { placeNext = false; placed(line); continue; }
      if (HEAD.test(line) || /\bfollowing (?:bus )?stops?\b/i.test(line)) {
        if (/\bwill be:?$/i.test(line) && other) mode = 'other';                    // "Nearest bus stop will be:"
        else { mode = open ? 'open' : other ? 'other' : says || (/\bmodified\b/i.test(line) ? '' : mode === 'other' ? '' : mode); about = []; }
        continue;
      }
      if (mode === 'other') continue;
      if (says && !open && !other && about.length) for (const id of about) put(id, says, /\broutes?\b/i.test(line) ? routes(line) : []);   // "will be closed until further notice."
      if (says === 'moved' && to && !open) { if (to[1]) placed(to[1]); else placeNext = true; }
      continue;
    }
    placeNext = false;
    const mine = other ? found.filter(f => f.at < other.index) : found;           // "closed: use stop 54" is about the stop before "use"
    const rest = other ? found.filter(f => f.at >= other.index).map(f => f.id) : [];
    if (mode === 'other' && !says) { mode = ''; instead(found.map(f => f.id)); continue; }
    if (!mine.length) { instead(rest); continue; }
    about = (to ? mine.filter(f => f.at < to.index) : mine).map(f => f.id);        // "stop 12 relocated to stop 14"
    const how = open && !says ? 'named' : says || (mode === 'closed' || mode === 'moved' ? mode : 'named');
    for (const id of about) put(id, how, how === 'closed' && /\bserv\w*\s+by\s+routes?\b/i.test(line) ? routes(line) : []);
    instead(rest);
    if (how === 'moved' && to) { if (to[1]) placed(to[1].replace(/\s*\.\s.*$/, '')); else placeNext = true; }
    if (open && !says) about = [];
  }
  return [...got].map(([id, x]) => [id, x.how, x.how === 'closed' ? x.only : [], x.how === 'moved' ? x.place.slice(0, 90) : '', x.use]);
}

// ---- whole routes that don't run on a day: "Route PH8 will not operate." ----
// Only plain statements count. One with "except" in it, or about routes it doesn't name, is left as a link to TheBus's own words.
const NOT_RUN = /\bwill (?:not (?:operate|run|be operating)|be cancell?ed)\b|\b(?:is|are) cancell?ed\b/i;
const BASE = /\bexpress (?:bus )?service to (?:joint base )?pearl harbor(?:[ -–]*hickam)?/i;
export function notRunning(lines) {
  const out = new Set(), whole = [];
  for (const l of lines) {      // a sentence broken over two lines: "Route PH8 (Makalapa-Pearl Harbor)" / "will not operate."
    const k = whole.length - 1;
    if (k >= 0 && /^[a-z]/.test(l) && !/[.!?:]$/.test(whole[k])) whole[k] += ' ' + l; else whole.push(l);
  }
  for (const line of whole) for (const part of line.split(/(?<=[.!?])\s+(?=[A-Z])/)) {
    const m = NOT_RUN.exec(part);
    if (!m || /\bexcept|\bunless|\bonly\b|\bsome\b|\btrips?\b|\bstops?\b|\bif\b|\bbetween\b|\bfrom\b/i.test(part)) continue;
    const before = part.slice(0, m.index), named = routes(before);
    if (named.length) named.forEach(c => out.add(c));
    else if (BASE.test(before)) for (const i of [1, 2, 3, 4, 5, 7, 8]) out.add('PH' + i);      // not PH6: while the base is closed it runs Hawaii Kai-Downtown and never goes there
  }
  return [...out];
}

// ---- one notice: the facts in it, never its text, which belongs to TheBus ----
const NOISE = /^(?:download the transit app|for (?:comments|schedule|route|more|questions)|for\b.*\b(?:questions|information)\b.*(?:call|contact|www)|click here|comments?\/questions|questions\?|contact (?:the )?dts|transit information representatives|project (?:hotline|email)|bus schedule\/route)/i;
const SMALL = new Set(['and', 'or', 'of', 'the', 'to', 'at', 'for', 'on', 'in', 'by', 'from']);
function name(title) {   // a short label for the link
  let t = title.replace(/,?\s*(?:effective\s+)?(?:(?:sun|mon|tues|wednes|thurs|fri|satur)day,?\s+)?\d{1,2}\/\d{1,2}\/\d{2,4}(?:\s*(?:-|–|to|and)\s*\d{1,2}\/\d{1,2}\/\d{2,4})*\s*$/i, '').replace(/^(?:rider alerts?\s*[-–:]\s*)+/i, '').trim() || title;
  if (t === t.toUpperCase() && /[A-Z]{4}/.test(t)) t = t.toLowerCase().replace(/[a-zʻ’']+/g, (w, i) => (i && SMALL.has(w) ? w : w[0].toUpperCase() + w.slice(1)));
  return t.length > 110 ? t.slice(0, 107).replace(/\s+\S*$/, '') + '…' : t;
}
export function read(item, html, timetableFrom = 0) {
  const all = plain(html);
  if (!all.length || /server error|404 - file|not found/i.test(all.slice(0, 3).join(' '))) return null;
  const lines = all.filter(l => !NOISE.test(l)), body = lines.join('\n'), both = item.title + '\n' + body;
  const d = dates(item.title, all), st = stops(lines), has = how => st.some(s => s[1] === how);
  const titled = routes(item.title);
  const back = /\bre-?open|\brestor|\bresum(?:e|es|ed|ption)\b/i.test(item.title);
  const road = /\bdetour|\bre-?rout|\broad(?:way)? clos|\bstreet clos|\blane clos|\bparade\b|\bmarathon\b|\btraffic advisory\b/i.test(both);
  // Lasting changes made before the timetable came out are already in it
  const settled = timetableFrom && !d.to && d.from < timetableFrom && !/\btemporar|\bdetour|\buntil further notice|\bconstruction|\broad ?work|\bproject\b/i.test(both);
  const off = !st.some(s => s[1] !== 'named') && !item.lasting && d.from && d.to && d.to - d.from <= 5 * 86400 ? notRunning([item.title, ...lines]) : [];      // only with its days
  const kind = off.length ? 'off' : back || settled ? 'info' : has('closed') ? 'closed' : has('moved') ? 'moved' : road && !item.lasting ? 'detour' : 'info';
  return { id: item.id, kind, title: name(item.title), url: item.url, routes: off.length ? off : titled.length ? titled : routes(body), stops: kind === 'info' || kind === 'off' ? [] : st.filter(s => s[1] !== 'named'), from: d.from, to: d.to };
}

const OLD = 400 * 86400;         // a notice with no end, more than a year on, is how things are now
export function inForce(n, now, ahead = 0) { return n.from <= now + ahead && (n.to ? n.to > now : n.from > now - OLD); }

// ---- keeping them up to date ----
const EVERY = 600, RETRY = 120, REREAD = 6 * 3600, GIVE_UP = 36 * 3600;
export class Notices {
  // get(url, seconds) -> { status, bytes }; clock() -> seconds
  constructor({ get, clock, timetableFrom }) { this.get = get; this.clock = clock; this.timetableFrom = timetableFrom || 0; this.list = new Map(); this.pages = {}; this.okAt = 0; this.nextAt = 0; this.error = ''; this.busy = null; this.stamp = ''; }
  load(s) {
    if (!s || s.v !== 4 || !Array.isArray(s.list)) return;
    this.list = new Map(s.list.map(n => [n.id, n])); this.pages = s.pages || {}; this.okAt = s.okAt || 0; this.mark();
  }
  save() { return { v: 4, list: [...this.list.values()], pages: this.pages, okAt: this.okAt }; }
  mark() { let h = 5381; for (const n of this.out()) for (const c of JSON.stringify(n)) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; this.stamp = h.toString(36); }
  due() { return !this.busy && this.clock() >= this.nextAt; }
  // most: how many outside calls this run may still make
  refresh(most = 20) { if (!this.busy) this.busy = this.run(most).finally(() => { this.busy = null; }); return this.busy; }
  async run(most) {
    const now = this.clock();
    let calls = 0, good = 0, bad = '';
    const fetchText = async url => { calls++; const r = await this.get(url, 10); if (r.status !== 200) throw new Error('HTTP ' + r.status); return decode(r.bytes); };
    const found = new Map(), pages = {};
    for (const p of PAGES) {
      try {
        const items = listing(await fetchText(SITE + p));
        if (!items) throw new Error('page changed');
        pages[p] = items.map(i => i.id); good++;
        for (const i of items) if (!found.has(i.id)) found.set(i.id, { ...i, lasting: /ServiceChange/.test(p) });
      } catch (e) {
        bad = p + ': ' + String(e && e.message || e).slice(0, 80);
        pages[p] = this.pages[p] || [];                      // keep what that page said last time
        for (const id of pages[p]) if (this.list.has(id) && !found.has(id)) found.set(id, null);
      }
    }
    const next = new Map();
    let left = 0;
    for (const [id, item] of found) {
      const was = this.list.get(id);
      if (!item) { next.set(id, was); continue; }
      if (was && was.name === item.title && now - was.readAt < REREAD) { next.set(id, was); continue; }
      if (calls >= most) { left++; if (was) next.set(id, was); continue; }
      try {
        const n = read(item, await fetchText(item.url), this.timetableFrom);
        if (!n) throw new Error('empty notice');
        next.set(id, { ...n, name: item.title, readAt: now });
      } catch (e) {
        bad = id + ': ' + String(e && e.message || e).slice(0, 80);
        if (was) next.set(id, was); else left++;
      }
    }
    if (good) { this.list = next; this.pages = pages; }
    if (good === PAGES.length) this.okAt = now;
    this.error = bad;
    this.nextAt = now + (left ? 15 : bad ? RETRY : EVERY);
    this.mark();
    return good;
  }
  // [id, kind, title, url, [route codes], [[stop, how, [routes], where it moved, stop to use instead]], from, to]
  out() {
    const now = this.clock();
    if (this.okAt && now - this.okAt > GIVE_UP) return [];       // too old to trust: say nothing rather than something wrong
    return [...this.list.values()].filter(n => n && inForce(n, now, 14 * 86400))
      .sort((a, b) => (a.kind === 'info') - (b.kind === 'info') || b.from - a.from)
      .map(n => [n.id, n.kind, n.title, n.url, n.routes, n.stops, n.from, n.to]);
  }
  health() { const o = this.out(), now = this.clock(); return { notices: o.length, closedStops: o.reduce((a, n) => a + n[5].filter(s => s[1] === 'closed').length, 0), readSecondsAgo: this.okAt ? Math.round(now - this.okAt) : null, error: this.error || null }; }
}
