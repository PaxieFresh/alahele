"""Alahele schedule maker.

Turns TheBus's published GTFS zip into the compact schedule that Alahele embeds.

Usage:
    python3 make_schedule.py <google_transit.zip> <out.json.gz>

Format "alahele-schedule/1" (JSON, gzip):
  feed      {version, from, to, tz, publisher, url}
  days      [[service_id, week_bits, from, to, [added dates], [removed dates]]]
            week_bits: bit 0 = Sunday ... bit 6 = Saturday
  lines     [[route_id, short_name, long_name, "bus"|"rail", color]]
  stops     {ids:[], names:[], lat:[micro-degrees], lon:[micro-degrees]}
  stations  [[stop_index, name, area]]  Skyline stations, west to east
  tracks    [[shape_id, encoded polyline (precision 1e5)]]
  paths     [[line_index, direction, track_index, [stop_index...], [metres along track...]]]
  signs     [headsign text]
  gaps      [[minutes between consecutive stops...]]  shared timing profiles
  runs      {id:[], path:[], day:[], dep:[], gap:[], sign:[], block:[]}
            dep = minutes after midnight of the service day at the first stop
  dwell     [[run_index, stop_position, minutes waiting]]  where departure > arrival
"""
import csv
import gzip
import io
import json
import math
import sys
import zipfile

# Skyline stations: official Hawaiian name and the area each one serves.
# Keyed by TheBus stop_id; verified against the GTFS names, which carry both.
STATION_NAMES = {
    '10047': ('Kualakaʻi', 'East Kapolei'),
    '10046': ('Keoneʻae', 'UH–West Oʻahu'),
    '10045': ('Honouliuli', 'Hoʻopili'),
    '10044': ('Hōʻaeʻae', 'West Loch'),
    '10043': ('Pouhala', 'Waipahu Transit Center'),
    '10056': ('Hālaulani', 'Leeward Community College'),
    '10053': ('Waiawa', 'Pearl Highlands'),
    '10054': ('Kalauao', 'Pearlridge'),
    '10055': ('Hālawa', 'Aloha Stadium'),
    '10033': ('Makalapa', 'Joint Base Pearl Harbor–Hickam'),
    '10032': ('Lelepaua', 'Daniel K. Inouye International Airport'),
    '10031': ('Āhua', 'Lagoon Drive'),
    '10030': ('Kahauiki', 'Kalihi Transit Center'),
}


def read_table(zf, name):
    with zf.open(name) as raw:
        text = io.TextIOWrapper(raw, encoding='utf-8-sig', newline='')
        yield from csv.DictReader(text)


def to_minutes(hms):
    h, m, s = hms.split(':')
    if s != '00':
        raise ValueError('time with seconds: ' + hms)
    return int(h) * 60 + int(m)


def metres(a, b):
    """Equirectangular distance in metres between (lat, lon) points."""
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    dy = (b[0] - a[0]) * 111_195.0
    dx = (b[1] - a[1]) * 111_195.0 * k
    return math.sqrt(dx * dx + dy * dy)


def encode_polyline(points):
    """Standard encoded-polyline text for [(lat, lon)], precision 1e5."""
    out = []
    plat = plon = 0
    for lat, lon in points:
        ilat = int(round(lat * 1e5))
        ilon = int(round(lon * 1e5))
        for delta in (ilat - plat, ilon - plon):
            v = ~(delta << 1) if delta < 0 else delta << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1f)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        plat, plon = ilat, ilon
    return ''.join(out)


def thin(points, tolerance_m):
    """Drop points that sit within tolerance of the line between kept neighbours."""
    if len(points) < 3:
        return list(points)
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        first, last = stack.pop()
        a, b = points[first], points[last]
        worst, worst_i = -1.0, -1
        for i in range(first + 1, last):
            d = offset_from_segment(points[i], a, b)
            if d > worst:
                worst, worst_i = d, i
        if worst > tolerance_m:
            keep[worst_i] = True
            stack.append((first, worst_i))
            stack.append((worst_i, last))
    return [p for p, k in zip(points, keep) if k]


def local_xy(p, origin):
    k = math.cos(math.radians(origin[0]))
    return ((p[1] - origin[1]) * 111_195.0 * k, (p[0] - origin[0]) * 111_195.0)


def offset_from_segment(p, a, b):
    px, py = local_xy(p, a)
    bx, by = local_xy(b, a)
    span = bx * bx + by * by
    t = 0.0 if span == 0 else max(0.0, min(1.0, (px * bx + py * by) / span))
    return math.hypot(px - t * bx, py - t * by)


def along_track(track, stops_ll, minutes):
    """Metres along the track for each stop.

    Each stop gets a few candidate spots where the track passes near it; a short
    dynamic program picks one spot per stop so positions never go backwards and
    stay close to where the timetable says the bus should be by then.
    """
    cum = [0.0]
    for i in range(1, len(track)):
        cum.append(cum[-1] + metres(track[i - 1], track[i]))
    total = cum[-1]
    t0, t1 = minutes[0], minutes[-1]
    options = []
    for stop in stops_ll:
        hits = []
        for i in range(len(track) - 1):
            a, b = track[i], track[i + 1]
            px, py = local_xy(stop, a)
            bx, by = local_xy(b, a)
            span = bx * bx + by * by
            t = 0.0 if span == 0 else max(0.0, min(1.0, (px * bx + py * by) / span))
            hits.append((math.hypot(px - t * bx, py - t * by), cum[i] + t * (cum[i + 1] - cum[i])))
        nearest = min(h[0] for h in hits)
        limit = max(60.0, nearest + 40.0)
        picks = []
        for k, (d, pos) in enumerate(hits):
            if d > limit:
                continue
            left = hits[k - 1][0] if k else float('inf')
            right = hits[k + 1][0] if k + 1 < len(hits) else float('inf')
            if d <= left and d <= right:
                picks.append((d, pos))
        options.append(picks or [min(hits)])
    # cost = distance off the track + a light pull toward the timetable position
    best = []
    for n, picks in enumerate(options):
        frac = 0.0 if t1 == t0 else (minutes[n] - t0) / (t1 - t0)
        expect = frac * total
        row = []
        for d, pos in picks:
            here = d + 0.03 * abs(pos - expect)
            if n == 0:
                row.append((here, pos, -1))
                continue
            choice = None
            for j, (cost, prev_pos, _) in enumerate(best[-1]):
                step = cost + here + (0 if pos >= prev_pos - 1 else 5000)
                if choice is None or step < choice[0]:
                    choice = (step, pos, j)
            row.append(choice)
        best.append(row)
    k = min(range(len(best[-1])), key=lambda j: best[-1][j][0])
    result = [0.0] * len(options)
    for n in range(len(options) - 1, -1, -1):
        result[n] = best[n][k][1]
        k = best[n][k][2]
    for n in range(1, len(result)):
        result[n] = max(result[n], result[n - 1])
    return [round(x, 1) for x in result]


def build(zip_path):
    zf = zipfile.ZipFile(zip_path)
    info = next(read_table(zf, 'feed_info.txt'))
    feed = {
        'version': info['feed_version'],
        'from': int(info['feed_start_date']),
        'to': int(info['feed_end_date']),
        'tz': next(read_table(zf, 'agency.txt'))['agency_timezone'],
        'publisher': info['feed_publisher_name'],
        'url': 'https://www.thebus.org/transitdata/production/google_transit.zip',
    }

    # service calendar
    days, day_index = [], {}
    for row in read_table(zf, 'calendar.txt'):
        bits = 0
        for n, name in enumerate(['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']):
            if row[name] == '1':
                bits |= 1 << n
        day_index[row['service_id']] = len(days)
        days.append([row['service_id'], bits, int(row['start_date']), int(row['end_date']), [], []])
    for row in read_table(zf, 'calendar_dates.txt'):
        sid = row['service_id']
        if sid not in day_index:
            day_index[sid] = len(days)
            days.append([sid, 0, 0, 0, [], []])
        entry = days[day_index[sid]]
        (entry[4] if row['exception_type'] == '1' else entry[5]).append(int(row['date']))
    for entry in days:
        entry[4].sort()
        entry[5].sort()

    # lines
    lines, line_index = [], {}
    for row in read_table(zf, 'routes.txt'):
        kind = 'bus' if row['route_type'] == '3' else 'rail'
        line_index[row['route_id']] = len(lines)
        lines.append([row['route_id'], row['route_short_name'].strip(), row['route_long_name'].strip(), kind, row['route_color'].strip().lower()])

    # stops
    stop_rows = list(read_table(zf, 'stops.txt'))
    stop_index = {}
    stops = {'ids': [], 'names': [], 'lat': [], 'lon': []}
    stop_ll = []
    for row in stop_rows:
        stop_index[row['stop_id']] = len(stops['ids'])
        lat, lon = float(row['stop_lat']), float(row['stop_lon'])
        stops['ids'].append(row['stop_id'])
        stops['names'].append(row['stop_name'].strip())
        stops['lat'].append(int(round(lat * 1e6)))
        stops['lon'].append(int(round(lon * 1e6)))
        stop_ll.append((lat, lon))

    # tracks (only shapes that trips use)
    trips = list(read_table(zf, 'trips.txt'))
    used_shapes = {t['shape_id'] for t in trips}
    raw_shapes = {}
    for row in read_table(zf, 'shapes.txt'):
        sid = row['shape_id']
        if sid in used_shapes:
            raw_shapes.setdefault(sid, []).append((int(row['shape_pt_sequence']), float(row['shape_pt_lat']), float(row['shape_pt_lon'])))
    tracks, track_index, track_points = [], {}, []
    for sid in sorted(raw_shapes, key=lambda s: (len(s), s)):
        pts = [(lat, lon) for _, lat, lon in sorted(raw_shapes[sid])]
        dedup = [pts[0]] + [p for prev, p in zip(pts, pts[1:]) if p != prev]
        slim = thin(dedup, 1.5)
        track_index[sid] = len(tracks)
        tracks.append([sid, encode_polyline(slim)])
        # positions are measured on the same rounded points the app decodes
        track_points.append([(round(a, 5), round(b, 5)) for a, b in slim])

    # stop times per trip
    per_trip = {}
    for row in read_table(zf, 'stop_times.txt'):
        per_trip.setdefault(row['trip_id'], []).append((int(row['stop_sequence']), row['stop_id'], to_minutes(row['arrival_time']), to_minutes(row['departure_time'])))

    signs, sign_index = [], {}
    paths, path_index = [], {}
    gaps, gap_index = [], {}
    runs = {'id': [], 'path': [], 'day': [], 'dep': [], 'gap': [], 'sign': [], 'block': []}
    dwell = []
    for t in sorted(trips, key=lambda t: (line_index[t['route_id']], t['direction_id'], t['trip_id'])):
        seq = sorted(per_trip.get(t['trip_id'], []))
        if not seq:
            continue
        stop_list = tuple(stop_index[s] for _, s, _, _ in seq)
        key = (line_index[t['route_id']], int(t['direction_id'] or 0), track_index[t['shape_id']], stop_list)
        if key not in path_index:
            path_index[key] = len(paths)
            along = along_track(track_points[key[2]], [stop_ll[i] for i in stop_list], [a for _, _, a, _ in seq])
            paths.append([key[0], key[1], key[2], list(stop_list), along])
        first = seq[0][3]
        steps = []
        clock = first
        for n, (_, _, arr, dep) in enumerate(seq):
            if n == 0:
                continue
            steps.append(arr - clock)
            clock = dep
        gkey = tuple(steps)
        if gkey not in gap_index:
            gap_index[gkey] = len(gaps)
            gaps.append(list(gkey))
        sign = t['trip_headsign'].strip()
        if sign not in sign_index:
            sign_index[sign] = len(signs)
            signs.append(sign)
        run = len(runs['id'])
        runs['id'].append(t['trip_id'])
        runs['path'].append(path_index[key])
        runs['day'].append(day_index[t['service_id']])
        runs['dep'].append(first)
        runs['gap'].append(gap_index[gkey])
        runs['sign'].append(sign_index[sign])
        runs['block'].append(t['block_id'])
        for n, (_, _, arr, dep) in enumerate(seq):
            if n and dep != arr:
                dwell.append([run, n, dep - arr])

    # Skyline stations, ordered along the longest rail path
    stations = []
    rail_lines = {i for i, l in enumerate(lines) if l[3] == 'rail'}
    rail_paths = [p for p in paths if p[0] in rail_lines]
    if rail_paths:
        longest = max(rail_paths, key=lambda p: len(p[3]))
        order = list(longest[3])
        first_lon = stop_ll[order[0]][1]
        last_lon = stop_ll[order[-1]][1]
        if first_lon > last_lon:
            order.reverse()
        for si in order:
            sid = stops['ids'][si]
            name, area = STATION_NAMES.get(sid, (stops['names'][si].title(), ''))
            stations.append([si, name, area])

    return {
        'fmt': 'alahele-schedule/1',
        'feed': feed,
        'days': days,
        'lines': lines,
        'stops': stops,
        'stations': stations,
        'tracks': tracks,
        'paths': paths,
        'signs': signs,
        'gaps': gaps,
        'runs': runs,
        'dwell': dwell,
    }


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    data = build(sys.argv[1])
    raw = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    with open(sys.argv[2], 'wb') as f:
        f.write(gzip.compress(raw, 9, mtime=0))
    r = data['runs']
    print('schedule', data['feed']['version'], data['feed']['from'], '-', data['feed']['to'])
    print('lines', len(data['lines']), 'stops', len(data['stops']['ids']), 'stations', len(data['stations']),
          'tracks', len(data['tracks']), 'paths', len(data['paths']), 'runs', len(r['id']),
          'timing profiles', len(data['gaps']), 'dwell', len(data['dwell']))
    print('json KB', len(raw) // 1024, 'gzip KB', len(gzip.compress(raw, 9)) // 1024)


if __name__ == '__main__':
    main()
