#!/usr/bin/env python3
"""Chooses the stops the live server reads, so that together they show every running bus.

TheBus answers for one stop at a time: the next 25 arrivals, each with its bus's position when
the bus has GPS and is due within about 45 minutes. This picks, for every ten minutes of a weekday,
a Saturday and a Sunday, the fewest stops whose answers list nearly every bus on the road.

  python3 tools/make_live_stops.py data_schedule.json.gz ../site/live-stops.json

Run it again whenever the schedule changes. It checks its own answer on every date left in the
schedule and stops if any ten minutes of any day would show too few buses.
"""
import bisect
import collections
import datetime
import gzip
import heapq
import json
import sys

AHEAD = 43        # minutes ahead that TheBus gives positions for (44 seen on 12/22, one to spare)
LISTED = 22       # arrivals counted per answer (25 seen, three to spare)
SLOT = 10         # minutes per slot
PIVOT = 150       # the day turns over at 2:30 AM, after the last buses and before the first
NEED = ((0, 0.975), (10, 0.93))   # (minutes late, share of the buses on the road that must show), at every moment
FLOOR = 0.96      # what every single date must reach with a finished plan, in every slot


def load(path):
    d = json.load(gzip.open(path))
    runs, paths, gaps, lines = d['runs'], d['paths'], d['gaps'], d['lines']
    dwell = collections.defaultdict(dict)
    for r, pos, extra in d['dwell']:
        dwell[r][pos] = extra
    clocks = []
    for r in range(len(runs['id'])):
        path = paths[runs['path'][r]]
        if lines[path[0]][3] != 'bus':
            clocks.append(None)
            continue
        t, out = runs['dep'][r], [runs['dep'][r]]
        extra = dwell.get(r, {})
        for i, g in enumerate(gaps[runs['gap'][r]]):
            t += g
            out.append(t)
            t += extra.get(i + 1, 0)
        clocks.append((path[3], out))
    return d, clocks


def dates(d, start=None):
    f, t = str(d['feed']['from']), str(d['feed']['to'])
    day = datetime.date(int(f[:4]), int(f[4:6]), int(f[6:]))
    end = datetime.date(int(t[:4]), int(t[4:6]), int(t[6:]))
    day = max(day, start) if start else day
    while day <= end:
        yield day
        day += datetime.timedelta(1)


def services(d, day):
    y = day.year * 10000 + day.month * 100 + day.day
    return tuple(i for i, (_, bits, a, b, add, drop) in enumerate(d['days'])
                 if y in add or (a <= y <= b and y not in drop and bits >> day.weekday() & 1))


class Day:
    """One kind of service day: every bus trip's clock and every stop's arrivals in order."""

    def __init__(self, d, clocks, on):
        on = set(on)
        self.trips, times = {}, collections.defaultdict(list)
        for r, c in enumerate(clocks):
            if c is None or d['runs']['day'][r] not in on:
                continue
            self.trips[r] = c
            for s, t in zip(*c):
                times[s].append(t)
        self.times = {s: sorted(v) for s, v in times.items()}

    def seen(self, now, late):
        """{trip on the road: the stops whose answer would show its bus}"""
        out, before = {}, {}
        for r, (stops, t) in self.trips.items():
            if not t[0] + late <= now < t[-1] + late:
                continue
            got = set()
            for k in range(bisect.bisect_right(t, now - late), len(t)):
                due = t[k] + late
                if due > now + AHEAD:
                    break
                s = stops[k]
                v = self.times[s]
                if s not in before:
                    before[s] = bisect.bisect_left(v, now)
                if bisect.bisect_right(v, due) - before[s] <= LISTED:
                    got.add(s)
            out[r] = got
        return out


def moments(slot):
    base = PIVOT + slot * SLOT
    return [base, base + SLOT // 2, base + SLOT - 1]


def make_plan(days):
    """The fewest stops, for each slot, that meet NEED at every moment of every day given."""
    plan = []
    for slot in range(1440 // SLOT):
        cover = collections.defaultdict(list)   # stop -> [(group, bus)]
        short = []                              # group -> how many more buses it needs
        for day in days:
            for now in moments(slot):
                for late, share in NEED:
                    seen = day.seen(now, late)
                    g = len(short)
                    can = sum(1 for v in seen.values() if v)
                    short.append(min(can, -int(-share * len(seen) // 1)))
                    for r, stops in seen.items():
                        for s in stops:
                            cover[s].append((g, r))
        done, chosen = set(), []
        gain = {s: sum(short[g] > 0 for g, _ in v) for s, v in cover.items()}
        heap = [(-n, s) for s, n in gain.items()]
        heapq.heapify(heap)
        while heap and any(n > 0 for n in short):
            was, s = heapq.heappop(heap)
            fresh = [x for x in cover[s] if x not in done and short[x[0]] > 0]
            if not fresh:
                continue
            if heap and len(fresh) < -heap[0][0]:
                heapq.heappush(heap, (-len(fresh), s))
                continue
            chosen.append(s)
            for x in cover[s]:
                if x not in done:
                    done.add(x)
                    short[x[0]] -= 1
        plan.append(chosen)
    return plan


def shares(day, plan):
    """For every slot, the smallest share of the buses on the road that the plan shows."""
    out = []
    for slot, chosen in enumerate(plan):
        chosen, low, count = set(chosen), 1.0, 0
        for now in moments(slot):
            seen = day.seen(now, 0)
            if seen:
                low = min(low, sum(1 for v in seen.values() if v & chosen) / len(seen))
                count = max(count, len(seen))
        out.append((low, count))
    return out


def good(rows):
    # with a handful of buses out, one bus is a big share: allow one or two missing
    return all(low >= FLOOR or (1 - low) * n <= 2.01 for low, n in rows)


def where(st):
    """Where each stop is, in the order of 'stops', in hundred-thousandths of a degree from 21 N, 159 W (accuracy.js)."""
    return ' '.join('%d,%d' % (round(a / 10) - 2100000, round(o / 10) + 15900000) for a, o in zip(st['lat'], st['lon']))


def main(argv):
    if len(argv) not in (3, 4):
        sys.exit(__doc__)
    d, clocks = load(argv[1])
    start = datetime.date.fromisoformat(argv[3]) if len(argv) == 4 else datetime.date.today()
    kinds, when = {}, {}
    for day in dates(d, start):
        when[day] = on = services(d, day)
        kinds.setdefault(on, []).append(day)
    if not when:
        sys.exit('The schedule has ended: make a fresh one first')
    built = {on: Day(d, clocks, on) for on in kinds}
    groups = {'weekday': [], 'saturday': [], 'sunday': []}
    for on, ds in kinds.items():
        names = collections.Counter('saturday' if x.weekday() == 5 else 'sunday' if x.weekday() == 6 else 'weekday' for x in ds)
        groups[names.most_common(1)[0][0]].append((len(ds), built[on]))
    # the most usual days shape the plan; the others are checked against it below
    plans = {name: make_plan([day for _, day in sorted(v, key=lambda x: -x[0])[:4]]) for name, v in groups.items() if v}
    special, worst = {}, (1, None)
    for on, ds in kinds.items():
        usual = 'saturday' if ds[0].weekday() == 5 else 'sunday' if ds[0].weekday() == 6 else 'weekday'
        best = None
        for name in [usual] + [x for x in plans if x != usual]:   # its own kind of day first
            rows = shares(built[on], plans[name]) if name in plans else [(0, 99)]
            if good(rows):
                best = name
                break
        if not best:   # a day unlike the rest gets its own plan
            best = ds[0].strftime('d%Y%m%d')
            plans[best] = make_plan([built[on]])
            rows = shares(built[on], plans[best])
            if not good(rows):
                sys.exit('No plan shows enough buses on %s' % ds[0])
        for low, n in rows:
            if n >= 20 and low < worst[0]:
                worst = (low, ds[0])
        for x in ds:
            if best != ('saturday' if x.weekday() == 5 else 'sunday' if x.weekday() == 6 else 'weekday'):
                special[x.strftime('%Y%m%d')] = best
    ids = d['stops']['ids']
    out = {'v': 1, 'feed': d['feed']['version'], 'to': d['feed']['to'], 'pivot': PIVOT, 'slot': SLOT, 'special': special,
           'plans': {name: [' '.join(ids[s] for s in stops) for stops in plan] for name, plan in plans.items()},
           'stops': ' '.join(ids), 'at': where(d['stops'])}
    text = json.dumps(out, separators=(',', ':'))
    open(argv[2], 'w', encoding='utf-8').write(text)
    for name, plan in plans.items():
        print('%-10s most stops at once %3d   calls a day if read every 40 s, all day %6d' % (name, max(map(len, plan)), sum(map(len, plan)) * SLOT * 60 // 40))
    print('%d dates checked. Special days: %s' % (len(when), special or 'none'))
    print('Fewest buses shown in any ten minutes with 20 or more out: %.1f%% (%s)' % (100 * worst[0], worst[1]))
    print('%s written, %d KB, %d KB zipped' % (argv[2], len(text) // 1024, len(gzip.compress(text.encode())) // 1024))


if __name__ == '__main__':
    main(sys.argv)
