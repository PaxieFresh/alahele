// Sign-ups to test the Android app.
//
//   POST   /testers         a sign-up from alahele.app/testers
//   GET    /testers         the owner's page: it asks for the list password
//   GET    /testers/list    the list            } both need the list password,
//   DELETE /testers/one?id= takes one person off } sent in the Authorization header
//
// Settings: TESTERS_KEY, a secret, set once in Cloudflare. Until it's set, sign-ups are kept but nobody can read them.
// It has its own storage, so nothing here can touch the live bus data.

import { DurableObject } from 'cloudflare:workers';

const HOMES = ['https://alahele.app', 'https://www.alahele.app'];
const RIDES = ['daily', 'weekly', 'monthly', 'rarely'];
const MOST = 1000;          // people on the list
const PER_HOUR = 10;        // sign-ups an hour from one network address (a family or a bus's Wi-Fi can share one)
const GUESSES = 10;         // wrong list passwords an hour from one address
const HOUR_ALL = { add: 60, wrong: 60 };   // the same from everywhere together. Kept in storage, so waiting for the server to sleep doesn't start it over
const BIGGEST = 4000;       // characters in one sign-up

const head = origin => ({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin', ...(origin ? { 'access-control-allow-origin': origin } : {}) });
const json = (body, status, origin) => new Response(JSON.stringify(body), { status, headers: head(origin) });
const line = (v, most) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim().slice(0, most);

export function clean(b) {   // what's kept of a sign-up, or the first answer that's wrong
  if (!b || typeof b !== 'object' || Array.isArray(b)) return { wrong: 'name' };
  const out = { name: line(b.name, 60), email: line(b.email, 120), phone: line(b.phone, 60), ride: line(b.ride, 10), routes: line(b.routes, 120) };
  if (!out.name) return { wrong: 'name' };
  if (!/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>".]{2,}$/.test(out.email)) return { wrong: 'email' };
  if (!RIDES.includes(out.ride)) return { wrong: 'ride' };
  if (b.ok !== true) return { wrong: 'ok' };
  return { out };
}

async function same(a, b) {   // compares without giving away how much matched
  const h = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0;
  for (let i = 0; i < 32; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export async function testers(req, env, url, origin) {
  const ours = HOMES.includes(origin), cors = ours ? origin : '';
  try {
    const box = () => env.TESTERS.get(env.TESTERS.idFromName('android'), { locationHint: 'wnam' }), ip = req.headers.get('CF-Connecting-IP') || '';
    if (url.pathname === '/testers' && req.method === 'OPTIONS') return new Response(null, { status: ours ? 204 : 403, headers: ours ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'Origin' } : {} });
    if (url.pathname === '/testers' && req.method === 'POST') {
      if (!ours) return json({ ok: false, error: 'only for alahele.app' }, 403);
      if (Number(req.headers.get('Content-Length')) > BIGGEST * 4) return json({ ok: false, error: 'too long' }, 413, cors);
      const text = await req.text();
      if (text.length > BIGGEST) return json({ ok: false, error: 'too long' }, 413, cors);
      let b = null;
      try { b = JSON.parse(text); } catch (e) { return json({ ok: false, error: 'not readable' }, 400, cors); }
      if (b && b.website) return json({ ok: true }, 200, cors);      // a robot filled the box people can't see
      const c = clean(b);
      if (c.wrong) return json({ ok: false, field: c.wrong }, 400, cors);
      const r = await box().add(c.out, ip);
      return json(r.ok ? { ok: true } : { ok: false, error: r.error }, r.status, cors);
    }
    if (url.pathname === '/testers' && req.method === 'GET') return new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" } });
    const list = url.pathname === '/testers/list' && req.method === 'GET', off = url.pathname === '/testers/one' && req.method === 'DELETE';
    if (!list && !off) return json({ ok: false, error: 'not found' }, 404);
    if (!env.TESTERS_KEY) return json({ ok: false, error: 'no password is set yet' }, 503);
    if (await box().tooMany(ip)) return json({ ok: false, error: 'too many tries' }, 429);
    const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
    let given = '';
    try { given = m ? decodeURIComponent(m[1]) : ''; } catch (e) { given = ''; }
    if (!given || !(await same(given, env.TESTERS_KEY))) { await box().guessed(ip); return json({ ok: false, error: 'wrong password' }, 401); }
    if (list) return json({ ok: true, people: await box().list() }, 200);
    return json({ ok: await box().remove(Number(url.searchParams.get('id'))) }, 200);
  } catch (e) {
    return json({ ok: false, error: 'the server had a problem' }, 503, cors);
  }
}

export class Testers extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, phone TEXT NOT NULL, ride TEXT NOT NULL, routes TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS tries (what TEXT PRIMARY KEY, hour INTEGER NOT NULL, n INTEGER NOT NULL)');   // how many, never who
    this.seen = { at: Date.now(), adds: new Map(), wrong: new Map() };   // addresses stay in memory, for an hour at most
  }

  hour() { if (Date.now() - this.seen.at > 3600000) this.seen = { at: Date.now(), adds: new Map(), wrong: new Map() }; return this.seen; }

  all(what) { const r = this.sql.exec('SELECT hour, n FROM tries WHERE what = ?', what).toArray()[0]; return r && r.hour === Math.floor(Date.now() / 3600000) ? r.n : 0; }

  count(what) { this.sql.exec('INSERT INTO tries (what, hour, n) VALUES (?, ?, ?) ON CONFLICT(what) DO UPDATE SET hour = excluded.hour, n = excluded.n', what, Math.floor(Date.now() / 3600000), this.all(what) + 1); }

  add(p, ip) {
    const s = this.hour(), n = (s.adds.get(ip) || 0) + 1;
    if (n > PER_HOUR || this.all('add') >= HOUR_ALL.add) return { ok: false, status: 429, error: 'too many' };
    s.adds.set(ip, n);
    this.count('add');
    const email = p.email.toLowerCase(), had = this.sql.exec('SELECT id FROM people WHERE email = ?', email).toArray().length;
    if (!had && this.sql.exec('SELECT COUNT(*) AS n FROM people').one().n >= MOST) return { ok: false, status: 507, error: 'full' };
    // signing up twice keeps one row, with the newest answers
    this.sql.exec('INSERT INTO people (at, email, name, phone, ride, routes) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO UPDATE SET name = excluded.name, phone = excluded.phone, ride = excluded.ride, routes = excluded.routes', Date.now(), email, p.name, p.phone, p.ride, p.routes);
    return { ok: true, status: 200 };
  }

  tooMany(ip) { return (this.hour().wrong.get(ip) || 0) >= GUESSES || this.all('wrong') >= HOUR_ALL.wrong; }

  guessed(ip) { const w = this.hour().wrong; w.set(ip, (w.get(ip) || 0) + 1); this.count('wrong'); }

  list() { return this.sql.exec('SELECT id, at, name, email, phone, ride, routes FROM people ORDER BY id DESC').toArray(); }

  remove(id) { if (!Number.isInteger(id)) return false; const n = this.sql.exec('SELECT id FROM people WHERE id = ?', id).toArray().length; this.sql.exec('DELETE FROM people WHERE id = ?', id); return n > 0; }
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta content="width=device-width, initial-scale=1" name="viewport"><title>Testers · Alahele</title>
<style>
:root{--bg:#f3eee4;--card:#fff;--ink:#14302f;--soft:#3d5a59;--teal:#0f5257;--line:#cfdcd9;--edge:#6d8b89;--bad:#a3271a;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#071f21;--card:#0d2c2f;--ink:#e8f3f2;--soft:#b5cecc;--teal:#8fd6d0;--line:#1f4a4d;--edge:#6fa3a0;--bad:#ffb4a6;--on:#071f21}}
*{box-sizing:border-box}body{background:var(--bg);color:var(--ink);font:17px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;margin:0;overflow-wrap:anywhere}main{margin:0 auto;max-width:44rem;padding:1.5rem 1.1rem 3rem}
h1{color:var(--teal);font-size:1.7rem;margin:0 0 1rem}label{display:block;font-weight:600;margin-bottom:.3rem}input{background:var(--card);border:1.5px solid var(--edge);border-radius:11px;color:var(--ink);font:inherit;min-height:50px;padding:.5rem .85rem;width:100%}
button{background:var(--teal);border:0;border-radius:11px;color:var(--on);cursor:pointer;font:inherit;font-weight:700;margin:.8rem .5rem 0 0;min-height:48px;padding:.5rem 1.2rem}button.off{background:none;border:1.5px solid var(--edge);color:var(--ink);font-weight:600}
:focus-visible{outline:3px solid var(--teal);outline-offset:2px}li{background:var(--card);border:1px solid var(--line);border-radius:14px;list-style:none;margin:0 0 .8rem;padding:1rem}ul{margin:1rem 0 0;padding:0}li b{font-size:1.1rem}li p{margin:.15rem 0 0}.s{color:var(--soft)}#say{font-weight:600;margin:1rem 0 0}.bad{color:var(--bad)}[hidden]{display:none!important}
</style></head><body><main><h1>Android testers</h1>
<form id="f"><label for="k">List password</label><input autocomplete="current-password" id="k" type="password"><button>Open the list</button></form>
<div hidden id="tools"><button id="again" type="button">Refresh</button><button class="off" id="emails" type="button">Copy all emails</button><button class="off" id="csv" type="button">Download as a spreadsheet</button></div>
<p aria-live="polite" id="say" role="status"></p><ul id="l"></ul></main>
<script>
(function(){'use strict';
var $=function(i){return document.getElementById(i)},key='',people=[],RIDE={daily:'Most days',weekly:'About once a week',monthly:'A few times a month',rarely:'Rarely'};
function say(t,b){$('say').textContent=t;$('say').className=b?'bad':''}
function ask(path,method){return fetch(path,{method:method||'GET',headers:{Authorization:'Bearer '+encodeURIComponent(key)}}).then(function(r){return r.json().then(function(j){if(!j.ok&&r.status!==200)throw new Error(r.status===401?'That password isn\\u2019t right.':r.status===429?'Too many tries. Wait an hour.':r.status===503?'The list isn\\u2019t ready: '+j.error+'.':'Something went wrong. Try again.');return j})})}
function when(t){return new Date(t).toLocaleString([], {dateStyle:'medium',timeStyle:'short'})}
function row(tag,text,c){var e=document.createElement(tag);e.textContent=text;if(c)e.className=c;return e}
function draw(){var l=$('l');l.textContent='';people.forEach(function(p){var li=document.createElement('li'),b=row('button','Remove','off');li.appendChild(row('b',p.name));li.appendChild(row('p',p.email));li.appendChild(row('p',(p.phone||'Phone not given')+' \\u00b7 '+(RIDE[p.ride]||p.ride)+(p.routes?' \\u00b7 Routes: '+p.routes:'')));li.appendChild(row('p',when(p.at),'s'));b.type='button';b.setAttribute('aria-label','Remove '+p.name);var sure=false;b.onclick=function(){if(!sure){sure=true;b.textContent='Tap again to remove for good';setTimeout(function(){sure=false;b.textContent='Remove'},5000);return}ask('/testers/one?id='+p.id,'DELETE').then(function(){return load()}).catch(function(e){say(e.message,true)})};li.appendChild(b);l.appendChild(li)});say(people.length===1?'1 person has signed up.':people.length+' people have signed up.')}
function load(){return ask('/testers/list').then(function(j){people=j.people;$('f').hidden=true;$('tools').hidden=false;draw()})}
$('f').onsubmit=function(e){e.preventDefault();key=$('k').value;if(!key){say('Type the list password.',true);return}say('Opening\\u2026');load().then(function(){$('k').value=''}).catch(function(e){say(e.message==='Failed to fetch'?'No connection. Try again.':e.message,true)})};
$('again').onclick=function(){load().catch(function(e){say(e.message,true)})};
$('emails').onclick=function(){var t=people.map(function(p){return p.email}).join(', ');(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){say('Copied '+people.length+' emails.')},function(){say(t)})};
$('csv').onclick=function(){function q(v){v=String(v);if(/^[=+\\-@\\t\\r]/.test(v))v="'"+v;return '"'+v.replace(/"/g,'""')+'"'}var t='\\ufeff'+[['Signed up','Name','Email','Phone','Rides','Routes']].concat(people.map(function(p){return[when(p.at),p.name,p.email,p.phone,RIDE[p.ride]||p.ride,p.routes]})).map(function(r){return r.map(q).join(',')}).join('\\r\\n'),a=document.createElement('a');a.href=URL.createObjectURL(new Blob([t],{type:'text/csv'}));a.download='Alahele testers.csv';document.body.appendChild(a);a.click();a.remove()};
})();
</script></body></html>`;
