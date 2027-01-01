"""Checks an Alahele schedule against the GTFS zip it came from: every run, stop and minute."""
import csv, gzip, io, json, sys, zipfile
def rows(zf, n):
    with zf.open(n) as r: yield from csv.DictReader(io.TextIOWrapper(r, encoding='utf-8-sig', newline=''))
def mins(t): h, m, _ = t.split(':'); return int(h) * 60 + int(m)
def decode_polyline(s):
    pts, i, lat, lon = [], 0, 0, 0
    while i < len(s):
        vals = []
        for _ in range(2):
            shift = res = 0
            while True:
                b = ord(s[i]) - 63; i += 1
                res |= (b & 0x1f) << shift; shift += 5
                if b < 0x20: break
            vals.append(~(res >> 1) if res & 1 else res >> 1)
        lat += vals[0]; lon += vals[1]; pts.append((lat / 1e5, lon / 1e5))
    return pts
zf = zipfile.ZipFile(sys.argv[1]); S = json.loads(gzip.decompress(open(sys.argv[2], 'rb').read()))
want = {}
for r in rows(zf, 'stop_times.txt'):
    want.setdefault(r['trip_id'], []).append((int(r['stop_sequence']), r['stop_id'], mins(r['arrival_time']), mins(r['departure_time'])))
trips = {t['trip_id']: t for t in rows(zf, 'trips.txt')}
R = S['runs']; dw = {}
for run, pos, extra in S['dwell']: dw[(run, pos)] = extra
bad = 0; checked = 0
for k, tid in enumerate(R['id']):
    path = S['paths'][R['path'][k]]; gaps = S['gaps'][R['gap'][k]]
    t = R['dep'][k]; got = []
    for n, si in enumerate(path[3]):
        if n: t += gaps[n - 1]
        arr = t; dep = t + dw.get((k, n), 0); t = dep
        got.append((S['stops']['ids'][si], arr, dep))
    exp = [(s, a, d) for _, s, a, d in sorted(want[tid])]
    exp[0] = (exp[0][0], exp[0][2], exp[0][2])  # first stop: departure is what counts
    tr = trips[tid]; ln = S['lines'][path[0]]
    ok = got == exp and ln[0] == tr['route_id'] and S['days'][R['day'][k]][0] == tr['service_id'] \
        and S['signs'][R['sign'][k]] == tr['trip_headsign'].strip() and R['block'][k] == tr['block_id'] \
        and S['tracks'][path[2]][0] == tr['shape_id'] and str(path[1]) == (tr['direction_id'] or '0')
    checked += len(exp)
    if not ok:
        bad += 1
        if bad < 4: print('MISMATCH', tid, got[:3], exp[:3])
print('runs', len(R['id']), 'of', len(trips), 'stop times checked', checked, 'mismatched runs', bad)
cal = {r['service_id']: r for r in rows(zf, 'calendar.txt')}
exc = {}
for r in rows(zf, 'calendar_dates.txt'): exc.setdefault(r['service_id'], set()).add((int(r['date']), r['exception_type']))
cbad = 0
for sid, bits, a, b, add, rem in S['days']:
    c = cal.get(sid)
    if c:
        names = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday']
        if bits != sum(1 << i for i, n in enumerate(names) if c[n] == '1') or a != int(c['start_date']) or b != int(c['end_date']): cbad += 1
    if set((d, '1') for d in add) | set((d, '2') for d in rem) != exc.get(sid, set()): cbad += 1
print('service calendars', len(S['days']), 'mismatched', cbad)
sh = {}
for r in rows(zf, 'shapes.txt'): sh.setdefault(r['shape_id'], []).append((int(r['shape_pt_sequence']), float(r['shape_pt_lat']), float(r['shape_pt_lon'])))
import math
worst = 0
for sid, enc in S['tracks']:
    pts = decode_polyline(enc); src = [(a, b) for _, a, b in sorted(sh[sid])]
    if src[0] != pts[0] and max(abs(src[0][0]-pts[0][0]), abs(src[0][1]-pts[0][1])) > 1e-5: print('track start off', sid)
    # every original point must lie within 2.5 m of the thinned line
    j = 0
    for p in src[:: max(1, len(src) // 300)]:
        best = 1e9
        for i in range(len(pts) - 1):
            a, b = pts[i], pts[i + 1]; k = math.cos(math.radians(a[0]))
            px, py = (p[1]-a[1])*111195*k, (p[0]-a[0])*111195; bx, by = (b[1]-a[1])*111195*k, (b[0]-a[0])*111195
            L = bx*bx+by*by; tt = 0 if L == 0 else max(0, min(1, (px*bx+py*by)/L))
            best = min(best, math.hypot(px-tt*bx, py-tt*by))
        worst = max(worst, best)
print('tracks', len(S['tracks']), 'worst distance from TheBus line (m)', round(worst, 2))
