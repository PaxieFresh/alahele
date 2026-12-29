// Detours and closed stops, read from TheBus's own notices.
//
// TheBus has no data feed for these. It publishes each one as a page on thebus.org, written by hand, with the
// stop numbers in it. This file finds the notices, reads their dates, routes and stops, and is careful about what
// it claims: a stop is called closed only when the notice says so about that very stop number. Anything less certain
// is passed on as a link to TheBus's notice. Only the facts are kept, never TheBus's own text.
//
// Since December 2026 most closed stops are on one page, Service Disruptions, with the whole text of each on the page
// itself (disruptions() below). The older pages are still read, because TheBus may use them again.
//
// No Cloudflare in here: the clock and the network are handed in, so every case can be tested.

export const SITE = 'https://www.thebus.org';
export const LIST = '/Updates/ServiceDisruption.asp';
export const PAGES = [LIST, '/RiderAlerts_Listing.asp', '/Updates/BusStopMod.asp', '/Updates/EventsShortTerm.asp', '/Updates/LongTermDetours.asp', '/Updates/ServiceChange.asp'];
const NEEDED = [LIST, '/RiderAlerts_Listing.asp'];      // without these two the news isn't complete; the others are mostly empty now and may go away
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

// ---- the Service Disruptions page: every closure in full, one paragraph each ----
//   <p><b>October 6, 2026 07:30pm - BUS STOP CLOSURE-QUEEN STREET/MILILANI STREET</b><br>Route(s) 4, 6, 7.<br>No
//   Westbound Service at Queen St/Mililani St (Bus Stop #326) from 7:30 p.m. to 4:30 a.m., Monday through Thursday, ...</p>
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAYS = 0b0111110, EVERY_DAY = 0b1111111;
const HOURS = /\bfrom\s+(\d{1,2})(?::(\d\d))?\s*([ap])\.?\s?m\.?\s*(?:to|until|through|thru|[-–—])\s*(\d{1,2})(?::(\d\d))?\s*([ap])\.?\s?m\.?/i;
export function hours(text) {   // closed only for part of the day: [from minute, to minute, days as bits, Sunday first], or null
  const m = HOURS.exec(text);
  if (!m) return null;
  const min = (h, mm, p) => (+h % 12 + (/p/i.test(p) ? 12 : 0)) * 60 + +(mm || 0), a = min(m[1], m[2], m[3]), b = min(m[4], m[5], m[6]);
  if (+m[1] < 1 || +m[1] > 12 || +m[4] < 1 || +m[4] > 12 || a === b) return null;
  const near = text.slice(m.index, m.index + m[0].length + 60), DN = '(sun|mon|tue|wed|thu|fri|sat)[a-z]*';
  const r = new RegExp('\\b' + DN + '\\s*(?:to|through|thru|[-–—])\\s*' + DN + '(?!,?\\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))', 'i').exec(near);
  let days = EVERY_DAY;
  if (/\bweek\s?days?\b/i.test(near)) days = WEEKDAYS;
  else if (/\bweekends?\b/i.test(near)) days = 0b1000001;
  else if (r) { days = 0; for (let i = DAYS.indexOf(r[1].toLowerCase()), z = DAYS.indexOf(r[2].toLowerCase()); ; i = (i + 1) % 7) { days |= 1 << i; if (i === z) break; } }
  return [a, b, days];
}
const GO = /\b(?:please\s+(?:board|use|walk|go)|passengers?\s+(?:may|can|should)|(?:you\s+)?may\s+board|board\s+and\s+alight|board\s+(?:buses\s+)?at)\b/i;
const ON_DAY = new RegExp('\\bon\\s+' + DATE, 'i');
const ROAD = /\broad(?:way)?\s+clos|\bstreet\s+clos|\blanes?\s+clos|\bdetour|\bre-?rout/i;
const PORTABLE = /\bportables?\b|\btemporary\s+(?:bus\s+)?(?:stop|terminus)\b/i;
function spot(s) {   // where the portable stop is, in our own words
  const far = /(\d{1,4})\s*(?:ft|feet|foot)\.?\s*(prior|before|after|past)\b\s*(?:to\s+)?(.{0,80})/i.exec(s);
  if (far) return 'a temporary stop ' + far[1] + ' ft ' + (/prior|before/i.test(far[2]) ? 'before ' : 'after ') + (/\bintersection\b/i.test(far[3]) ? 'the corner' : 'it');
  const at = /\blocated\s+(?:at|on)\s+(.+)$/i.exec(s);
  const p = at ? squash(at[1].replace(/\([^)]*\)/g, ' ').replace(/,\s*across\b.*$/i, '').replace(/[.\s]+$/, '')).replace(/\s*\/\s*/g, ' & ') : '';
  return isPlace(p) ? p : '';
}
const code36 = s => { let h = 5381; for (const c of s) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; return h.toString(36); };
export function disruptions(html) {   // null when the page isn't what it should be
  const page = String(html || '').replace(/[\u0091\u0092]/g, '’').replace(/[\u0093\u0094]/g, '"').replace(/[\u0096\u0097]/g, '–'), start = page.search(/<h[1-3]\b[^>]*>(?:\s|<[^>]*>)*[^<]{0,40}Service Disruptions/i);
  if (start < 0) return null;
  const rest = page.slice(start), stopAt = rest.search(/<aside\b|<footer\b/i), s = stopAt > 0 ? rest.slice(0, stopAt) : rest, out = [], ids = new Set();
  for (const part of s.split(/<p\b[^>]*>(?=\s*<(?:b|strong)\b)/i).slice(1)) {
    const m = /^\s*<(b|strong)\b[^>]*>([\s\S]*?)<\/\1>([\s\S]*)$/i.exec(part);
    if (!m) continue;
    const head = squash(letters(m[2].replace(/<[^>]*>/g, ' '))), lines = plain(m[3]);
    const h = new RegExp('^' + DATE + CLOCK + '\\s*[-–—:]\\s*(.+)$', 'i').exec(head), first = lines.findIndex(l => /^routes?\b|^route\(s\)/i.test(l));
    const title = squash(h ? h[10] : head), which = first < 0 ? [] : routes('Routes ' + lines[first].replace(/^routes?(?:\(s\))?\s*:?\s*/i, '').replace(/\bline\b/ig, '')), body = lines.filter((l, i) => i !== first).join(' ');
    if (!title || !body) continue;
    const windowed = hours(body), clean = body.replace(HOURS, ' '), y = (/\b(20\d\d)\b/.exec(head + ' ' + body) || [])[1], one = ONE.exec(clean), until = UNTIL.exec(clean);
    const from = h ? when(h.slice(1, 10), y) : one ? when(one.slice(1, 10), y) : 0, to = until && !/until\s+further/i.test(clean) ? when(until.slice(1, 7).concat([undefined, undefined, undefined]), y, true)
      : !until && !/\bfurther\s+notice|\bstart|\bbegin|\beffective\b/i.test(clean) && ON_DAY.test(clean) ? when(ON_DAY.exec(clean).slice(1, 7).concat([undefined, undefined, undefined]), y, true) : 0;      // "on Tuesday, December 29, 2026": that day only
    const cut = GO.exec(body), told = cut ? body.slice(0, cut.index) : body, then = cut ? body.slice(cut.index) : '';
    const hit = [...new Map(numbers(told).map(f => [f.id, f])).values()], instead = numbers(then).map(f => f.id).find(i => !hit.some(f => f.id === i)) || '', shut = /\bclos|\bno\b.{0,60}\bservice\b|\bnot\b.{0,20}\bserv/i.test(title + ' ' + told), road = ROAD.test(title);
    const portable = PORTABLE.test(then), ways = portable ? then.split(/\band\s+(?=(?:north|south|east|west)bound\b)/i) : [];
    const st = shut ? hit.map(f => {
      const way = (/.*\b((?:north|south|east|west)bound)\b/i.exec(told.slice(0, f.at + 1)) || [])[1], mine = ways.length > 1 ? ways.find(w => way && new RegExp('\\b' + way + '\\b', 'i').test(w)) || '' : then;
      return portable ? [f.id, 'moved', [], spot(mine).slice(0, 90), ''] : [f.id, 'closed', road ? which : [], '', instead];
    }) : [];
    let id = 'd' + code36(head + '|' + which.join());
    while (ids.has(id)) id += 'a';
    ids.add(id);
    const kind = st.some(x => x[1] === 'closed') ? 'closed' : st.length ? 'moved' : which.length && ROAD.test(title + ' ' + told) ? 'detour' : 'info';
    out.push({ id, kind, title: name(title.replace(/\s+[-–—]\s+|\s*[–—]\s*|(?<=\bCLOSURE)-/g, ' – ')), url: SITE + LIST, routes: which, stops: st, from, to, listed: true, ...(windowed && st.length ? { hours: windowed } : {}) });
  }
  if (!out.length && /\bstop\s*#\s*\d/i.test(plain(s).join(' '))) return null;      // stops on the page, and none could be read: the page changed
  return out;
}

const OLD = 400 * 86400;         // a notice with no end, more than a year on, is how things are now
export function inForce(n, now, ahead = 0) { return n.from <= now + ahead && (n.to ? n.to > now : n.listed || n.from > now - OLD); }

// ---- keeping them up to date ----
const EVERY = 600, RETRY = 120, REREAD = 6 * 3600, GIVE_UP = 36 * 3600;
export class Notices {
  // get(url, seconds) -> { status, bytes }; clock() -> seconds
  constructor({ get, clock, timetableFrom }) { this.get = get; this.clock = clock; this.timetableFrom = timetableFrom || 0; this.list = new Map(); this.pages = {}; this.okAt = 0; this.nextAt = 0; this.error = ''; this.busy = null; this.stamp = ''; }
  load(s) {
    if (!s || s.v !== 5 || !Array.isArray(s.list)) return;
    this.list = new Map(s.list.map(n => [n.id, n])); this.pages = s.pages || {}; this.okAt = s.okAt || 0; this.mark();
  }
  save() { return { v: 5, list: [...this.list.values()], pages: this.pages, okAt: this.okAt }; }
  mark() { let h = 5381; for (const n of this.out()) for (const c of JSON.stringify(n)) h = (h * 33 ^ c.charCodeAt(0)) >>> 0; this.stamp = h.toString(36); }
  due() { return !this.busy && this.clock() >= this.nextAt; }
  // most: how many outside calls this run may still make
  refresh(most = 20) { if (!this.busy) this.busy = this.run(most).finally(() => { this.busy = null; }); return this.busy; }
  async run(most) {
    const now = this.clock();
    let calls = 0, good = 0, bad = '';
    const fetchText = async url => { calls++; const r = await this.get(url, 10); if (r.status !== 200) throw new Error('HTTP ' + r.status); return decode(r.bytes); };
    const found = new Map(), pages = {}, whole = new Map(), ready = new Set();
    for (const p of PAGES) {
      try {
        const text = await fetchText(SITE + p);
        if (p === LIST) {
          const all = disruptions(text);
          if (!all) throw new Error('page changed');
          pages[p] = all.map(n => n.id); good++; ready.add(p);
          for (const n of all) whole.set(n.id, { ...n, name: n.title, readAt: now });
          continue;
        }
        const items = listing(text);
        if (!items) throw new Error('page changed');
        ready.add(p);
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
    for (const [id, n] of whole) next.set(id, n);
    if (good) { this.list = next; this.pages = pages; }
    if (NEEDED.every(p => ready.has(p))) this.okAt = now;
    this.error = bad;
    this.nextAt = now + (left ? 15 : bad ? RETRY : EVERY);
    this.mark();
    return good;
  }
  // [id, kind, title, url, [route codes], [[stop, how, [routes], where it moved, stop to use instead]], from, to, [from minute, to minute, days] when it's only part of the day]
  out() {
    const now = this.clock();
    if (this.okAt && now - this.okAt > GIVE_UP) return [];       // too old to trust: say nothing rather than something wrong
    return [...this.list.values()].filter(n => n && inForce(n, now, 14 * 86400))
      .sort((a, b) => (a.kind === 'info') - (b.kind === 'info') || b.from - a.from)
      .map(n => [n.id, n.kind, n.title, n.url, n.routes, n.stops, n.from, n.to, ...(n.hours ? [n.hours] : [])]);
  }
  health() { const o = this.out(), now = this.clock(); return { notices: o.length, closedStops: o.reduce((a, n) => a + n[5].filter(s => s[1] === 'closed').length, 0), readSecondsAgo: this.okAt ? Math.round(now - this.okAt) : null, error: this.error || null }; }
}
