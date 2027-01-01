"""Walking distances between stops where people change buses, along real streets.

Usage:
    python3 tools/make_walks.py [--check]

Reads data_streets.b64 (make_layers.py), data_schedule.json.gz (make_schedule.py) and data_map.json.gz (freeways), and
writes data_walks.json: for each pair of stops within 400 m of each other, the walk between them in tens of metres.
Pairs with no walk under 560 m (a freeway or a stream in between) are left out, so nobody is sent across.
A stop is named for its own street first. Where the nearest street is a different one that is a long way round from it (a
house lane behind the stop, say), "at" gives the point on its own street to use instead: [lat, lon of the stop in
millionths, lat, lon of the point in hundred-thousandths].
Run it again whenever the schedule or the streets change: build.py stops if this file doesn't match them.
The rules are the ones in src/walk.js. Change both together. --check compares the file with a fresh run.
"""
import base64
import gzip
import hashlib
import heapq
import json
import math
import pathlib
import re
import sys

HERE = pathlib.Path(__file__).resolve().parent.parent
NO_WALK = {'Pali Hwy': (21.3455, 21.374), 'Likelike Hwy': (21.355, 21.392)}
LANE_COST, SNAP_M, FAR_M, STRAY_M, CELL = 1.5, 250, 450, 100, 0.0025
NEAR_M, WALK_M = 400, 560
OWN_M, ROUND_M = 30, 120   # a stop's own street is this close, and the nearest street is this far from it on foot
SAME = {'BL': 'BLVD', 'HY': 'HWY', 'AV': 'AVE', 'LP': 'LOOP', 'PKY': 'PKWY'}
LAT_M, LON_M = 110574, 111320 * math.cos(math.radians(21.45))


def flat(a, b):
    return math.hypot((b[0] - a[0]) * LAT_M, (b[1] - a[1]) * LON_M)


def street(name):
    words = re.sub('[^A-Z0-9 ]', '', name.upper().replace('KAMEHAMEHA HWY', 'KAM HWY')).split()
    return ' '.join(SAME.get(w, w) for w in words if w not in ('N', 'S', 'E', 'W', 'NO', 'SO'))


def polyline(text):
    out, i, v = [], 0, [0, 0]
    while i < len(text):
        for part in (0, 1):
            shift = acc = 0
            while True:
                b = ord(text[i]) - 63
                i += 1
                acc |= (b & 31) << shift
                shift += 5
                if b < 32:
                    break
            v[part] += ~(acc >> 1) if acc & 1 else acc >> 1
        out.append((v[0] / 1e5, v[1] / 1e5))
    return out


def fingerprint():
    """The files this was made from: build.py checks it."""
    h = hashlib.sha256((HERE / 'data_streets.b64').read_bytes().strip())
    st = json.load(gzip.open(HERE / 'data_schedule.json.gz'))['stops']
    h.update(json.dumps([st['ids'], st['lat'], st['lon'], st['names']]).encode())
    return h.hexdigest()[:16]


class Net:
    def __init__(self):
        raw = json.loads(gzip.decompress(base64.b64decode((HERE / 'data_streets.b64').read_text())))
        self.edges, self.at, self.grid, self.fwy, self.names = [], {}, {}, [], []
        for r in raw['w']:
            name, la, lo, pts = raw['n'][r[1]], 0, 0, []
            for i in range(2, len(r), 2):
                la += r[i]
                lo += r[i + 1]
                pts.append((la / 1e5, lo / 1e5))
            if r[0] in (6, 9):   # ramps, and highways with no walking: never walked, never cut across
                self.fwy += zip(pts, pts[1:])
                continue
            if r[0] == 5:   # scraps joined to nothing
                continue
            shut, cost = NO_WALK.get(name), 1 if name else LANE_COST
            for p, q in zip(pts, pts[1:]):
                if p == q or (shut and max(p[0], q[0]) > shut[0] and min(p[0], q[0]) < shut[1]):
                    continue
                e, m = len(self.edges), flat(p, q)
                self.edges.append((p, q, m, m * cost, bool(name)))
                self.names.append(street(name))
                self.at.setdefault(p, []).append((q, e))
                self.at.setdefault(q, []).append((p, e))
                parts = math.ceil(m / 100)
                for c in {self.cell(p[0] + (q[0] - p[0]) * k / parts, p[1] + (q[1] - p[1]) * k / parts) for k in range(parts + 1)}:
                    self.grid.setdefault(c, []).append(e)
        roads = json.load(gzip.open(HERE / 'data_map.json.gz'))['roads']
        self.main = [s for line in roads['motorway'] for s in zip(polyline(line), polyline(line)[1:])]
        self.fwy += self.main

    @staticmethod
    def cell(la, lo):
        return math.floor((la - 21) / CELL), math.floor((lo + 159) / CELL)

    def crosses(self, a, b, lines=None):
        side = lambda p, q, r: (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
        for p, q in lines or self.fwy:
            if min(p[0], q[0]) > max(a[0], b[0]) or max(p[0], q[0]) < min(a[0], b[0]) or min(p[1], q[1]) > max(a[1], b[1]) or max(p[1], q[1]) < min(a[1], b[1]):
                continue
            if side(p, q, a) * side(p, q, b) < 0 and side(a, b, p) * side(a, b, q) < 0:
                return True
        return False

    def snap(self, p):
        return self.snap_within(p, SNAP_M, 1) or self.snap_within(p, FAR_M, 2) or self.snap_within(p, STRAY_M, 1, True)

    def snap_within(self, p, most, cells, anyway=False):
        ci, cj = self.cell(*p)
        found, span = [], range(-cells, cells + 1)
        for e in {e for i in span for j in span for e in self.grid.get((ci + i, cj + j), ())}:
            a, b, _, _, named = self.edges[e]
            vx, vy = (b[1] - a[1]) * LON_M, (b[0] - a[0]) * LAT_M
            t = min(1, max(0, ((p[1] - a[1]) * LON_M * vx + (p[0] - a[0]) * LAT_M * vy) / (vx * vx + vy * vy)))
            s = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            d = flat(p, s)
            if d <= most:
                found.append((d + (0 if named else 20), e, t, s, d))
        for _, e, t, s, d in sorted(found):
            if anyway or d < 15 or not self.crosses(p, s):   # under 15 m, the "freeway" is a bridge overhead
                return e, t, d
        return None

    def own_street(self, p, name, near):
        """The point on the stop's own street, when the nearest street is the wrong one."""
        want = street(re.split(r'\s\+\s', name)[0])
        if not near or self.names[near[0]] == want:
            return None
        ci, cj = self.cell(*p)
        best = None
        for e in sorted({e for i in (-1, 0, 1) for j in (-1, 0, 1) for e in self.grid.get((ci + i, cj + j), ())}):
            if self.names[e] != want:
                continue
            a, b, *_ = self.edges[e]
            vx, vy = (b[1] - a[1]) * LON_M, (b[0] - a[0]) * LAT_M
            t = min(1, max(0, ((p[1] - a[1]) * LON_M * vx + (p[0] - a[0]) * LAT_M * vy) / (vx * vx + vy * vy)))
            s = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            d = flat(p, s)
            if best is None or d < best[0]:
                best = (d, e, t, s)
        if not best or best[0] > OWN_M or self.crosses(p, best[3]):
            return None
        m = self.between(near, self.reach(near, 3000), (best[1], best[2], best[0]))
        return (round(best[3][0] * 1e5), round(best[3][1] * 1e5)) if m is None or m > ROUND_M else None

    def snap_to(self, p, at):
        """Where a stop meets its own street: the same as toStreet() with a stop's own point."""
        q = at[0] / 1e5, at[1] / 1e5
        s = self.snap_within(q, 12, 1)
        if not s:
            sys.exit('no street at %s' % (q,))
        a, b, *_ = self.edges[s[0]]
        return s[0], s[1], flat(p, (a[0] + (b[0] - a[0]) * s[1], a[1] + (b[1] - a[1]) * s[1]))

    def reach(self, src, limit):
        e, t, d = src
        a, b, m, c, _ = self.edges[e]
        best, heap = {}, []
        for v, k in ((a, t), (b, 1 - t)):
            heapq.heappush(heap, (d + c * k, d + m * k, v))
        while heap:
            c0, m0, v = heapq.heappop(heap)
            if v in best:
                continue
            best[v] = (c0, m0)
            if m0 > limit:
                continue
            for w, k in self.at[v]:
                if w not in best:
                    heapq.heappush(heap, (c0 + self.edges[k][3], m0 + self.edges[k][2], w))
        return best

    def between(self, src, best, dst):
        e, t, d = dst
        a, b, m, c, _ = self.edges[e]
        out = [(best[v][0] + c * k + d, best[v][1] + m * k + d) for v, k in ((a, t), (b, 1 - t)) if v in best]
        if src[0] == e:
            out.append((src[2] + c * abs(src[1] - t) + d, src[2] + m * abs(src[1] - t) + d))
        return min(out)[1] if out else None


def unchecked(net):
    """Places where a walk could cross a freeway that nobody has checked is a real bridge or underpass."""
    known = [(a / 1e5, o / 1e5) for a, o in json.loads((HERE / 'streets_not_walked.json').read_text(encoding='utf-8'))['crossings']]
    out = []
    for p, q, m, _, _ in net.edges:
        if not net.crosses(p, q, net.main):
            continue
        n = max(1, math.ceil(m / 10))
        if not any(flat((p[0] + (q[0] - p[0]) * k / n, p[1] + (q[1] - p[1]) * k / n), x) < 25 for k in range(n + 1) for x in known if abs(x[0] - p[0]) < .01):
            out.append('%.5f,%.5f' % p)
    return out


def main():
    net = Net()
    new = unchecked(net)
    if new:
        sys.exit('%d places where a street crosses a freeway are not in streets_not_walked.json. Check each is a bridge or an underpass: %s' % (len(new), new[:10]))
    st = json.load(gzip.open(HERE / 'data_schedule.json.gz'))['stops']
    stops = [(a / 1e6, o / 1e6) for a, o in zip(st['lat'], st['lon'])]
    snaps, own = [net.snap(p) for p in stops], []
    for i, p in enumerate(stops):
        at = net.own_street(p, st['names'][i], snaps[i])
        if at:
            snaps[i] = net.snap_to(p, at)
            own.append([st['lat'][i], st['lon'][i], *at])
    lost = [st['names'][i] for i, s in enumerate(snaps) if not s]
    cells = {}
    for i, p in enumerate(stops):
        cells.setdefault((math.floor(p[0] / .005), math.floor(p[1] / .005)), []).append(i)
    rows, pairs, cut, longer = [], 0, 0, []
    for i, p in enumerate(stops):
        c = math.floor(p[0] / .005), math.floor(p[1] / .005)
        near = sorted(j for x in (-1, 0, 1) for y in (-1, 0, 1) for j in cells.get((c[0] + x, c[1] + y), ()) if j > i and flat(p, stops[j]) <= NEAR_M)
        best = net.reach(snaps[i], WALK_M) if near and snaps[i] else {}
        row = []
        for j in near:
            crow = flat(p, stops[j])
            m = crow if crow < 30 else net.between(snaps[i], best, snaps[j]) if snaps[i] and snaps[j] else None
            pairs += 1
            if m is None or m > WALK_M:
                cut += 1
                continue
            longer.append(m / max(crow, 1))
            row += [j - i, round(m / 10)]
        rows.append(row)
    longer.sort()
    out = json.dumps({'made': fingerprint(), 'at': own, 'w': rows}, separators=(',', ':')) + '\n'
    path = HERE / 'data_walks.json'
    if '--check' in sys.argv:
        sys.exit(0 if path.read_text() == out else 'data_walks.json is out of date: run tools/make_walks.py')
    path.write_text(out)
    print('%d stops, %d not near a street %s' % (len(stops), len(lost), lost[:5]))
    print('%d stops use their own street instead of the nearest one' % len(own))
    print('%d pairs of stops within %d m: %d have a walk under %d m, %d do not and are no longer offered' % (pairs, NEAR_M, pairs - cut, WALK_M, cut))
    print('real walk against a straight line: middle %.2f times, one in ten over %.2f; %d KB' % (longer[len(longer) // 2], longer[len(longer) * 9 // 10], len(out) // 1024))


if __name__ == '__main__':
    main()
