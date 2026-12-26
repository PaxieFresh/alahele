"""Alahele address list: turns the City's Address Points into the small file the app searches.

Usage:
    python3 tools/make_addresses.py <site_dir> --fetch            # read the City's server (used by the weekly job)
    python3 tools/make_addresses.py <site_dir> --from <file.json> # a saved copy ({"fields": [...], "rows": [...]})

Source: City and County of Honolulu, Honolulu Land Information System (HOLIS), "Address Points"
(Cadastral_2020 FeatureServer layer 3), public. The City does not guarantee the data's accuracy.

Writes into <site_dir>:
    addr-<first 12 hex of its SHA-256>.json   the list (one line, about 3 MB; served compressed)
    addresses.json                           {"file", "count", "streets", "cityEdit", "built", "checked"}
Keeps the previous list file (so a phone that has not seen the new addresses.json can still finish its
download) and removes older ones. Writes nothing if a check fails, so the app keeps the last good list.
Exit code 0 = list written or unchanged (addresses.json "checked" is always refreshed), 1 = a check failed.

File format (version 1):
    {"v": 1, "base": [21.2, -158.3], "cities": [...], "streets": [[name, entries], ...]}
    entries = "number,lat,lon[,city];..." sorted by number. lat/lon are signed base-36 steps of 0.00001
    degree from the entry before (the first from "base"); city is a base-36 index into "cities", given
    only when it changes.
"""
import datetime
import hashlib
import json
import pathlib
import re
import sys
import time
import urllib.parse
import urllib.request

LAYER = 'https://services.arcgis.com/tNJpAOha4mODLkXz/arcgis/rest/services/Cadastral_2020/FeatureServer/3'
FIELDS = ['objectid', 'houseprfx', 'housenumber', 'housesuffx', 'streetname', 'full_number', 'zip', 'city']
BASE = (21.2, -158.3)
STEP = 1e-5
BOX = (21.2, 21.8, -158.35, -157.6)          # lat min, lat max, lon min, lon max (Oʻahu with a margin)
MIN_COUNT = 150000                           # the City had 205,018 on 2026-12-18
MAX_SWING = 0.10                             # a week's change bigger than 10% is held back for a person to look at
KNOWN = [('530', 'S KING ST', 21.30495, -157.85652)]   # Honolulu Hale: must be in the list, within 150 m
DISPLAY = {'LP': 'Loop', 'CIR': 'Cir', 'BLVD': 'Blvd', 'PKWY': 'Pkwy', 'HWY': 'Hwy', 'KAM': 'Kamehameha'}
ROMAN = {'I', 'II', 'III', 'IV', 'V', 'VI'}


def b36(n):
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    if n == 0:
        return '0'
    sign, n, out = '-' if n < 0 else '', abs(n), ''
    while n:
        n, r = divmod(n, 36)
        out = digits[r] + out
    return sign + out


def fetch_all():
    rows, offset = [], 0
    count = json.load(urllib.request.urlopen(LAYER + '/query?where=1%3D1&returnCountOnly=true&f=json', timeout=60))['count']
    while True:
        q = urllib.parse.urlencode({'where': '1=1', 'outFields': ','.join(FIELDS), 'orderByFields': 'objectid',
                                    'resultOffset': offset, 'resultRecordCount': 2000, 'outSR': 4326, 'f': 'json'})
        page = None
        for attempt in range(5):
            try:
                page = json.load(urllib.request.urlopen(LAYER + '/query?' + q, timeout=90))
                if 'error' in page:
                    raise RuntimeError(page['error'])
                break
            except Exception as err:            # a slow or busy server: wait and try again
                print('retry', offset, err)
                time.sleep(5 * (attempt + 1))
                page = None
        if page is None:
            sys.exit('could not read the City server at offset %d' % offset)
        for f in page['features']:
            a, g = f['attributes'], f.get('geometry') or {}
            rows.append([a.get(k) for k in FIELDS] + [g.get('x'), g.get('y')])
        if not page.get('exceededTransferLimit') and len(page['features']) < 2000:
            break
        offset += len(page['features'])
    info = json.load(urllib.request.urlopen(LAYER + '?f=json', timeout=60))
    edit = (info.get('editingInfo') or {}).get('lastEditDate')
    edit = datetime.datetime.fromtimestamp(edit / 1000, datetime.timezone.utc).strftime('%Y-%m-%d') if edit else ''
    if len(rows) != count:
        sys.exit('the City server said %d addresses but gave %d' % (count, len(rows)))
    return rows, edit


def street_name(raw):
    words = raw.upper().split()
    out = []
    for i, w in enumerate(words):
        if i == 0 and w == 'KAM':
            out.append('Kamehameha')
        elif i == len(words) - 1 and w in DISPLAY:
            out.append(DISPLAY[w])
        elif w in ROMAN:
            out.append(w)
        elif re.fullmatch(r'\d+(ST|ND|RD|TH)', w):
            out.append(w.lower())
        else:
            out.append(w[:1] + w[1:].lower())
    return ' '.join(out)


def area_name(raw):
    a = re.sub(r'\s*/\s*', ' / ', (raw or '').strip())
    if not a or a.upper().replace(' ', '') in ('N/A', 'NA', 'NONE'):
        return ''
    if a.isupper() or a.islower():
        a = ' '.join(w[:1] + w[1:].lower() for w in a.split(' '))
        a = re.sub(r'([/-])(\w)', lambda m: m.group(1) + m.group(2).upper(), a)
    if a.startswith('Honolulu / '):
        a = a[len('Honolulu / '):] + ', Honolulu'
    return a


def number_of(prefix, num, suffix):
    if num is None:
        return None
    n = str(int(num)) + (suffix or '').strip().upper()
    p = (prefix or '').strip()
    return (p + '-' + n) if p else n


def sort_key(n):
    m = re.fullmatch(r'(?:(\d+)-)?(\d+)([A-Z]*)', n)
    return (int(m.group(1) or 0), int(m.group(2)), m.group(3)) if m else (0, 0, n)


def build(rows):
    groups = {}
    for r in rows:
        _, prefix, num, suffix, street, _, zipc, city, lon, lat = r
        n = number_of(prefix, num, suffix)
        if not n or not street or lat is None or lon is None:
            continue
        if not (BOX[0] < lat < BOX[1] and BOX[2] < lon < BOX[3]):
            continue
        area = area_name(city)
        key = (street.upper().strip(), n, area)
        g = groups.setdefault(key, [0.0, 0.0, 0])
        g[0] += lat
        g[1] += lon
        g[2] += 1
    cities, city_ix, streets = [], {}, {}
    for (street, n, area), (la, lo, k) in groups.items():
        if area not in city_ix:
            city_ix[area] = len(cities)
            cities.append(area)
        streets.setdefault(street, []).append((sort_key(n), n, la / k, lo / k, city_ix[area]))
    out = []
    for street in sorted(streets):
        items = sorted(streets[street])
        parts, plat, plon, pcity = [], round(BASE[0] / STEP), round(BASE[1] / STEP), -1
        for _, n, la, lo, c in items:
            ila, ilo = round(la / STEP), round(lo / STEP)
            part = '%s,%s,%s' % (n, b36(ila - plat), b36(ilo - plon))
            if c != pcity:
                part += ',' + b36(c)
            parts.append(part)
            plat, plon, pcity = ila, ilo, c
        out.append([street_name(street), ';'.join(parts)])
    return {'v': 1, 'base': list(BASE), 'cities': cities, 'streets': out}, len(groups)


def decode(pack):
    """Reads the file back the way the app does, so the checks test what phones will see."""
    base_la, base_lo = round(pack['base'][0] / STEP), round(pack['base'][1] / STEP)
    seen, total = {}, 0
    for name, enc in pack['streets']:
        la, lo, c = base_la, base_lo, -1
        for part in enc.split(';'):
            f = part.split(',')
            la += int(f[1], 36)
            lo += int(f[2], 36)
            if len(f) > 3:
                c = int(f[3], 36)
            seen.setdefault((f[0], name.upper()), []).append((la * STEP, lo * STEP, pack['cities'][c]))
            total += 1
    return seen, total


def metres(a, b):
    import math
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return 111320 * math.hypot(a[0] - b[0], (a[1] - b[1]) * k)


def main(argv):
    if len(argv) < 3:
        sys.exit(__doc__)
    site = pathlib.Path(argv[1])
    site.mkdir(parents=True, exist_ok=True)
    meta_path = site / 'addresses.json'
    old = json.loads(meta_path.read_text()) if meta_path.exists() else None
    if '--fetch' in argv:
        rows, edit = fetch_all()
    else:
        saved = json.loads(pathlib.Path(argv[argv.index('--from') + 1]).read_text())
        rows = saved['rows']
        edit = (saved.get('layerLastEdit') or '')[:10]
    problems = []
    if len(rows) < MIN_COUNT:
        problems.append('only %d addresses (expected at least %d)' % (len(rows), MIN_COUNT))
    pack, count = build(rows)
    if old and old.get('count') and abs(count - old['count']) / old['count'] > MAX_SWING:
        problems.append('count moved from %d to %d (more than %d%%)' % (old['count'], count, MAX_SWING * 100))
    back, total = decode(pack)
    if total != count:
        problems.append('file reads back %d addresses, not %d' % (total, count))
    for n, street, lat, lon in KNOWN:
        hits = back.get((n, street_name(street).upper()))
        if not hits:
            problems.append('%s %s is missing' % (n, street))
        elif min(metres((lat, lon), h[:2]) for h in hits) > 150:
            problems.append('%s %s moved %.0f m' % (n, street, min(metres((lat, lon), h[:2]) for h in hits)))
    now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%MZ')
    if problems:
        print('NOT UPDATED (the app keeps the last good list):')
        for p in problems:
            print('  - ' + p)
        sys.exit(1)
    body = json.dumps(pack, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    name = 'addr-%s.json' % hashlib.sha256(body).hexdigest()[:12]
    if old and old.get('file') == name:
        old['checked'] = now
        meta_path.write_text(json.dumps(old) + '\n')
        print('unchanged', name, count)
        return
    (site / name).write_bytes(body)
    keep = {name, old.get('file') if old else None}
    for f in site.glob('addr-*.json'):
        if f.name not in keep:
            f.unlink()
    meta = {'file': name, 'count': count, 'streets': len(pack['streets']), 'cityEdit': edit, 'built': now, 'checked': now}
    meta_path.write_text(json.dumps(meta) + '\n')
    print('written', name, count, 'addresses', len(pack['streets']), 'streets', len(body) // 1024, 'KB')


if __name__ == '__main__':
    main(sys.argv)
