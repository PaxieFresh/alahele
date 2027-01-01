#!/usr/bin/env python3
"""Puts TheBus's newest timetable into the app, checks it, and leaves the result in a folder. It never publishes anything.

Usage:
    python3 tools/timetable/refresh.py <google_transit.zip | --fetch> <out folder> [--again]

Reads index.html in this repository for the streets, the map and today's timetable. Writes index.html, version.json,
live-stops.json and about.txt to the out folder. Exit 0: a new timetable is ready. Exit 3: nothing new. Anything else:
TheBus's file didn't pass, and the app keeps the timetable it has. --again rebuilds even when nothing is new: from the same
zip it must give the published page exactly (the test for this script).
"""
import base64
import contextlib
import datetime
import gzip
import hashlib
import io
import json
import os
import pathlib
import re
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
ROOT = pathlib.Path(os.environ.get('SITE_ROOT') or HERE.parent.parent)
ZIP = 'https://www.thebus.org/transitdata/production/google_transit.zip'
SLOT = 'b0000000000b'   # stands for the build's own name while it's worked out, as in build.py
HAWAII = datetime.timezone(datetime.timedelta(hours=-10))
sys.path.insert(0, str(HERE))
import make_schedule
import make_walks


def stop(why):
    sys.exit('TheBus\'s file was not used: ' + why)


def fetch(to):
    last = None
    for turn in range(4):
        try:
            req = urllib.request.Request(ZIP, headers={'User-Agent': 'Alahele/1.0 (+https://alahele.app)'})
            with urllib.request.urlopen(req, timeout=180) as r:
                body = r.read()
                size = r.headers.get('Content-Length')
            if size and int(size) != len(body):
                raise OSError('cut off')
            to.write_bytes(body)
            return
        except Exception as e:
            last = e
            time.sleep(20 * (turn + 1))
    stop('it could not be downloaded (%s)' % last)


def slot(page, name):
    m = re.search(r'(<script id="%s-data"[^>]*>)([^<]+)(</script>)' % name, page)
    if not m:
        stop('the page has no %s block' % name)
    return m


def days(d, start):
    """How many trips run on each date from start to the end."""
    end, out = datetime.datetime.strptime(str(d['feed']['to']), '%Y%m%d').date(), {}
    first = datetime.datetime.strptime(str(d['feed']['from']), '%Y%m%d').date()
    trips = {}
    for k in d['runs']['day']:
        trips[k] = trips.get(k, 0) + 1
    day = max(start, first)
    while day <= end:
        key, bit = int(day.strftime('%Y%m%d')), (day.weekday() + 1) % 7
        out[day] = sum(trips.get(i, 0) for i, (_, bits, a, b, add, rem) in enumerate(d['days']) if key in add or (bits >> bit & 1 and a <= key <= b and key not in rem))
        day += datetime.timedelta(1)
    return out


def judge(old, new, today):
    """What would make this timetable wrong to use."""
    bad = []
    if new['feed']['to'] < int(today.strftime('%Y%m%d')):
        bad.append('it has already ended (%s)' % new['feed']['to'])
    for what, a, b in (('stops', len(old['stops']['ids']), len(new['stops']['ids'])), ('routes', len(old['lines']), len(new['lines'])), ('trips', len(old['runs']['id']), len(new['runs']['id']))):
        if not .75 * a <= b <= 1.4 * a:
            bad.append('it has %d %s, and today\'s has %d' % (b, what, a))
    if len(new['stations']) < len(old['stations']):
        bad.append('it has %d Skyline stations, and today\'s has %d' % (len(new['stations']), len(old['stations'])))
    ran, was = days(new, today), days(old, today)
    usual = sorted(was.values() or [1])
    low = [d for d, n in ran.items() if n < .5 * usual[0]]
    if low:
        bad.append('almost nothing runs on %s' % ', '.join(str(d) for d in low[:5]))
    if not all(18.2 < a / 1e6 < 22.5 and -158.5 < o / 1e6 < -157.5 for a, o in zip(new['stops']['lat'], new['stops']['lon'])):
        bad.append('a stop is not on Oʻahu')
    return bad


def main(argv):
    if len(argv) < 2:
        sys.exit(__doc__)
    again, out = '--again' in argv, pathlib.Path(argv[1])
    today = datetime.date.fromisoformat(os.environ['TODAY']) if os.environ.get('TODAY') else datetime.datetime.now(HAWAII).date()
    page = (ROOT / 'index.html').read_text(encoding='utf-8')
    tmp = pathlib.Path(tempfile.mkdtemp())
    zip_path = tmp / 'google_transit.zip'
    if argv[0] == '--fetch':
        fetch(zip_path)
    else:
        zip_path = pathlib.Path(argv[0])
    old = json.loads(gzip.decompress(base64.b64decode(slot(page, 'schedule').group(2))))
    try:
        new = make_schedule.build(str(zip_path))
    except Exception as e:
        stop('it could not be read (%s: %s)' % (type(e).__name__, e))
    if new['feed']['version'] == old['feed']['version'] and new['feed']['to'] == old['feed']['to'] and not again:
        print('Nothing new: TheBus still has the timetable of %s, to %s' % (old['feed']['version'][:10], old['feed']['to']))
        return 3
    bad = judge(old, new, today)
    if bad:
        stop('; '.join(bad))
    # the same steps as by hand, in a folder of their own
    subprocess.run([sys.executable, str(HERE / 'make_schedule.py'), str(zip_path), str(tmp / 'data_schedule.json.gz')], check=True)
    said = subprocess.run([sys.executable, str(HERE / 'check_schedule.py'), str(zip_path), str(tmp / 'data_schedule.json.gz')], capture_output=True, text=True)
    print(said.stdout)
    if said.returncode or not re.search(r'mismatched runs 0\b', said.stdout) or not re.search(r'service calendars \d+ mismatched 0\b', said.stdout):
        stop('the timetable made from it doesn\'t match it. ' + (said.stdout + said.stderr)[-300:])
    (tmp / 'data_map.json.gz').write_bytes(base64.b64decode(slot(page, 'map').group(2)))
    (tmp / 'data_streets.b64').write_text(slot(page, 'streets').group(2).strip())
    (tmp / 'streets_not_walked.json').write_bytes((HERE / 'streets_not_walked.json').read_bytes())
    make_walks.HERE = tmp
    make_walks.main()
    walks = (tmp / 'data_walks.json').read_text(encoding='utf-8').strip()
    first = max(today, datetime.datetime.strptime(str(new['feed']['from']), '%Y%m%d').date())
    out.mkdir(parents=True, exist_ok=True)
    subprocess.run([sys.executable, str(HERE / 'make_live_stops.py'), str(tmp / 'data_schedule.json.gz'), str(out / 'live-stops.json'), str(first)], check=True)
    # into the page
    was = re.search(r"var BUILD = '([0-9a-f]{12})';", page).group(1)
    table = re.search(r'const STOP_WALKS = (\{"made"[^;]*\});', page)
    if not table or page.count(was) < 1:
        stop('the page doesn\'t look as expected')
    page = page.replace(table.group(1), walks)
    m = slot(page, 'schedule')
    page = page[:m.start(2)] + base64.b64encode((tmp / 'data_schedule.json.gz').read_bytes()).decode() + page[m.end(2):]
    page = page.replace(was, SLOT)
    build = hashlib.sha256(page.encode('utf-8')).hexdigest()[:12]
    (out / 'index.html').write_text(page.replace(SLOT, build), encoding='utf-8')
    (out / 'version.json').write_text(json.dumps({'build': build}) + '\n')
    a, b = set(old['stops']['ids']), set(new['stops']['ids'])
    lines = lambda d: {x[1] or x[2] for x in d['lines']}
    day = lambda n: datetime.datetime.strptime(str(n), '%Y%m%d').strftime('%B %-d, %Y')
    starts = new['feed']['from'] > int(today.strftime('%Y%m%d'))
    about = ['TheBus\'s new timetable is ready and passed its checks. Build %s.' % build,
             'It runs %s to %s.' % (day(new['feed']['from']), day(new['feed']['to'])),
             ('DO NOT PUBLISH BEFORE %s: it has no buses before then.' % day(new['feed']['from'])) if starts else 'It covers today, so it can be published any time.',
             '%d trips (was %d), %d stops: %d new, %d gone.' % (len(new['runs']['id']), len(old['runs']['id']), len(b), len(b - a), len(a - b)),
             'New routes: %s. Gone: %s.' % (', '.join(sorted(lines(new) - lines(old))) or 'none', ', '.join(sorted(lines(old) - lines(new))) or 'none')]
    (out / 'about.txt').write_text('\n'.join(about) + '\n', encoding='utf-8')
    print('\n'.join(about))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
