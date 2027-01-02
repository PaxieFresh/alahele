#!/usr/bin/env python3
"""Looks at Alahele from outside, the way a phone does, and fails when something is wrong, so GitHub sends an email.

Usage: python3 tools/outside/watch.py [--state FILE]     (from the top of the repository, .github/workflows/watch.yml runs it)

What it checks:
  1. The site answers, and is the version in this repository. So is the copy on GitHub Pages.
  2. Every file the site needs is there and whole: icons, the address list, the offline worker, the Android app.
  3. The live server reads TheBus: new readings, no error, room left in the day's allowance.
  4. About as many buses show as the timetable has on the road.
  5. Closed stops on TheBus's own page are known to the live server.
  6. The timetable isn't about to run out.
A problem has to be there twice, minutes apart. The same problem is emailed once, then every 12 hours until it's gone.
It reads no keys and sends nothing about anyone.
"""
import base64
import datetime
import gzip
import hashlib
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

ROOT = pathlib.Path(os.environ.get('WATCH_ROOT') or pathlib.Path(__file__).resolve().parents[2])
SITE = os.environ.get('WATCH_SITE', 'https://alahele.app')
COPY = os.environ.get('WATCH_COPY', 'https://paxiefresh.github.io/alahele')
LIVE = os.environ.get('WATCH_LIVE', 'https://live.alahele.app')
BUS = os.environ.get('WATCH_BUS', 'https://www.thebus.org')
PAUSE = float(os.environ.get('WATCH_PAUSE', '1'))           # tests run the waits faster
NOW = os.environ.get('WATCH_NOW')                            # tests: a time in seconds
AGENT = 'Alahele/1.0 (+https://alahele.app)'
AGAIN = 12 * 3600
HAWAII = datetime.timezone(datetime.timedelta(hours=-10))
SKIP = ('.git', '.github', '.watch', 'tools', '_headers', '.nojekyll', 'README.md', '_redirects', 'CNAME')


def now():
    return float(NOW) if NOW else time.time()


def get(address, headers=None, seconds=30):
    """(status, body). Status 0 and the reason when nothing answered."""
    for turn in range(3):
        try:
            req = urllib.request.Request(address, headers={'User-Agent': AGENT, 'Cache-Control': 'no-cache', **(headers or {})})
            with urllib.request.urlopen(req, timeout=seconds) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 429:
                return e.code, e.read()
            last = (e.code, b'')
        except Exception as e:   # no answer, cut off, a bad certificate
            last = (0, str(getattr(e, 'reason', e)).encode())
        time.sleep(5 * PAUSE * (turn + 1))
    return last


def why(status, body):
    return 'answered %d' % status if status else 'did not answer (%s)' % body.decode('utf-8', 'replace')[:80]


def build_of(page):
    m = re.search(r"var BUILD = '([0-9a-f]{12})'", page)
    return m and m.group(1)


def version(base, name):
    """The page and version.json agree, and are what is in the repository."""
    want = json.loads((ROOT / 'version.json').read_text())['build']
    status, body = get(base + '/')
    if status != 200:
        return ['%s %s' % (name, why(status, body))]
    page = body.decode('utf-8', 'replace')
    if not page.rstrip().endswith('</html>'):
        return ['%s: the page is cut off' % name]
    got = build_of(page)
    status, body = get(base + '/version.json?' + str(int(now())))
    try:
        said = json.loads(body)['build']
    except Exception:
        return ['%s: version.json can\'t be read, so phones can\'t see updates' % name]
    if got != want or said != want:
        return ['%s has version %s (version.json says %s), but %s was published' % (name, got, said, want)]
    return []


def files():
    out = []
    for path in sorted(ROOT.rglob('*')):
        rel = path.relative_to(ROOT)
        if not path.is_file() or rel.parts[0] in SKIP or rel.name in ('index.html', 'version.json', '404.html'):
            continue
        address = SITE + '/' + '/'.join(rel.parts)
        if rel.suffix == '.html':
            address = address[:-5]
        status, body = get(address)
        if status != 200:
            out.append('%s %s' % (rel, why(status, body)))
        elif rel.suffix != '.html' and hashlib.sha256(body).digest() != hashlib.sha256(path.read_bytes()).digest():
            out.append('%s is not the file that was published' % rel)
        elif rel.suffix == '.html' and b'</html>' not in body:
            out.append('%s is cut off' % rel)
    try:   # what the Android app's download needs
        app = json.loads((ROOT / 'app/app.json').read_text())
        if not (ROOT / 'app' / app['file']).is_file():
            out.append('app/app.json names a file that isn\'t there, so the Android download fails')
        file = json.loads((ROOT / 'addresses.json').read_text())
        if not any((ROOT / v).is_file() for v in file.values() if isinstance(v, str) and v.startswith('addr-')):
            out.append('addresses.json names a list that isn\'t there')
    except Exception as e:
        out.append('app.json or addresses.json can\'t be read (%s)' % type(e).__name__)
    return out


def timetable():
    page = (ROOT / 'index.html').read_text(encoding='utf-8')
    m = re.search(r'<script id="schedule-data"[^>]*>([^<]+)<', page)
    return json.loads(gzip.decompress(base64.b64decode(m.group(1))))


def on_the_road(d, at):
    """Buses the timetable has out right now."""
    t = datetime.datetime.fromtimestamp(at, HAWAII)
    runs, n = d['runs'], 0
    length = [sum(g) for g in d['gaps']]
    for back in (0, 1):   # a service day runs past midnight
        day = t.date() - datetime.timedelta(back)
        key, bit, minute = int(day.strftime('%Y%m%d')), (day.weekday() + 1) % 7, t.hour * 60 + t.minute + back * 1440
        on = {i for i, (_, bits, a, b, add, rem) in enumerate(d['days']) if key in add or (bits >> bit & 1 and a <= key <= b and key not in rem)}
        for k in range(len(runs['id'])):
            if runs['day'][k] in on and d['lines'][d['paths'][runs['path'][k]][0]][3] == 'bus' and runs['dep'][k] <= minute <= runs['dep'][k] + length[runs['gap'][k]]:
                n += 1
    return n


def live(d, facts):
    """Wakes the live server as a phone would, then looks at what it has."""
    plan = json.loads((ROOT / 'live-stops.json').read_text())
    busy = re.search(r'\b\d{1,5}\b', plan['plans']['weekday'][60]).group(0)
    got = None
    for turn in range(6):
        status, body = get(LIVE + '/live?s=' + busy, {'Origin': SITE if SITE.startswith('https://alahele') else 'https://alahele.app'})
        try:
            got = json.loads(body)
        except Exception:
            got = None
        if status == 200 and got and got.get('ok') and len(got.get('v') or []) and turn > 1:
            break
        time.sleep(20 * PAUSE)
    want = on_the_road(d, now())
    facts.append('%d buses in the timetable right now' % want)
    if not got:
        return ['The live server %s, so nobody has live times' % why(status, body)]
    status, body = get(LIVE + '/health')
    try:
        h = json.loads(body)
    except Exception:
        return ['The live server\'s health page %s' % why(status, body)]
    out, buses = [], h.get('buses') or 0
    facts.append('%d buses live, %s of %s calls used' % (buses, h.get('calls24h'), h.get('callsAllowed')))
    if h.get('error'):
        out.append('The live server says: ' + str(h['error'])[:160])
    if want >= 15 and not (got.get('ok') and h.get('ok')):
        out.append('The live server has nothing from TheBus, with %d buses in the timetable' % want)
    elif want >= 40 and buses < want * .2:
        out.append('Only %d buses are live, with %d in the timetable' % (buses, want))
    if (h.get('calls24h') or 0) > .85 * (h.get('callsAllowed') or 250000):
        out.append('TheBus\'s daily allowance is nearly used: %s of %s' % (h['calls24h'], h['callsAllowed']))
    if h.get('planTo') != plan['to']:
        out.append('The live server reads stops for a timetable that ends %s, and the site\'s ends %s' % (h.get('planTo'), plan['to']))
    n = h.get('notices') or {}
    if n.get('error'):
        out.append('Notices of closed stops: ' + str(n['error'])[:160])
    elif n.get('readSecondsAgo') is None or n['readSecondsAgo'] > 5400:
        out.append('Notices of closed stops haven\'t been read for %s minutes' % (round((n.get('readSecondsAgo') or 0) / 60) or 'many'))
    return out + closed(got, facts)


def closed(got, facts):
    """Stops TheBus's page calls closed that none of our notices mention."""
    status, body = get(BUS + '/Updates/ServiceDisruption.asp')
    if status != 200:
        facts.append('TheBus\'s closure page %s' % why(status, body))   # their site, not ours: said, not emailed
        return []
    text = re.sub(r'\s+', ' ', re.sub(r'<[^>]+>', ' ', body.decode('utf-8', 'replace')))
    theirs = set(re.findall(r'\b[Nn]o (?:\w+ )?[Ss]ervice\b[^#]{0,120}[Ss]top\s*#\s*(\d{1,5})', text)) | set(re.findall(r'[Ss]top\s*#\s*(\d{1,5})\)?,? (?:will be|is) closed', text))
    ours = {str(s[0]) for x in got.get('xn') or [] for s in x[5]}
    missing = sorted(theirs - ours, key=int)
    facts.append('%d stops closed on TheBus\'s page, %d missing from ours' % (len(theirs), len(missing)))
    if theirs and not ours:
        return ['TheBus lists %d closed stops and the app knows none' % len(theirs)]
    if len(missing) >= 3 and len(missing) > len(theirs) * .3:
        return ['TheBus\'s page has closed stops the app doesn\'t know: ' + ', '.join(missing[:10])]
    return []


def ending(d):
    to = str(d['feed']['to'])
    left = (datetime.date(int(to[:4]), int(to[4:6]), int(to[6:])) - datetime.datetime.fromtimestamp(now(), HAWAII).date()).days
    day = '%d/%d' % (int(to[4:6]), int(to[6:]))
    if left < 0:
        return ['The timetable ended %s. The app needs the new one now' % day]
    if left <= 3:
        return ['The timetable ends %s, in %d days, and the new one isn\'t published' % (day, left)]
    if left <= 14:
        return ['The timetable ends %s. Under two weeks left' % day]
    return []


def look(facts):
    parts = [('site', lambda: version(SITE, 'alahele.app')), ('copy', lambda: version(COPY, 'The copy on GitHub Pages')), ('files', files),
             ('live', lambda: live(timetable(), facts)), ('ends', lambda: ending(timetable()))]
    out = {}
    for key, check in parts:
        try:
            out[key] = check()
        except Exception as e:   # a check that breaks is a problem too, never a pass
            out[key] = ['The %s check itself failed: %s %s' % (key, type(e).__name__, str(e)[:120])]
    return out


def main(argv):
    state_file = pathlib.Path(argv[argv.index('--state') + 1]) if '--state' in argv else None
    facts = []
    first = look(facts)
    found = [(k, p) for k, v in first.items() for p in v]
    if found:   # a publish under way, or a hiccup, is over by the second look
        time.sleep((420 if any(k in ('site', 'copy', 'files') for k, _ in found) else 120) * PAUSE)
        facts = []
        second = look(facts)
        found = [(k, p) for k, v in second.items() for p in v if first[k]]
    try:
        told = json.loads(state_file.read_text()) if state_file and state_file.exists() else {}
    except Exception:
        told = {}
    at, new, keep = now(), [], {}
    for key, text in found:
        mark = key + ':' + re.sub(r'\d+', '#', text)   # the same problem with other numbers in it
        last = told.get(mark, 0)
        fresh = at - last >= AGAIN
        keep[mark] = at if fresh else last
        if fresh and mark not in [m for m, _ in new]:
            new.append((mark, text))
    if state_file:
        state_file.parent.mkdir(parents=True, exist_ok=True)
        state_file.write_text(json.dumps(keep))
    lines = ['# ' + ('Alahele has a problem' if found else 'Alahele is working')]
    lines += ['- **%s**' % t + ('' if any(t == x for _, x in new) else ' (already emailed)') for _, t in found]
    lines += ['', *('- ' + f for f in facts), '', 'Checked ' + datetime.datetime.fromtimestamp(at, HAWAII).strftime('%b %-d, %-I:%M %p') + ' Hawaiʻi time.']
    print('\n'.join(lines))
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as f:
            f.write('\n'.join(lines) + '\n')
    for _, t in new:
        print('::error title=Alahele::' + t)
    return 1 if new else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
