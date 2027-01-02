"""Hourly squall risk (0 low, 1 possible, 2 likely) and KNMI's weather warnings. Writes squalls.json into the folder given.
Needs: pip install omfiles numpy fsspec s3fs

First two days: DWD ICON-D2 (2 km). A squall line shows up as gusts that are much stronger in one spot than
around it, so the main sign is the strongest gust within about 15 km minus the median there in the same hour.
Later days: ECMWF showers and thunderstorm energy, never more than "possible".
The limits in RULE were set on 88 days (Oct-Dec 2026) against measured wind on the IJsselmeer; see the README.
"""
import json, sys, urllib.request, datetime as dt
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import fsspec, numpy as np, omfiles
HERE = Path(__file__).parent
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else '.')
# Points on open water, not exact positions. rules.js has the same list.
AREAS = [dict(id='ijs-south', lat=52.65, lon=5.35), dict(id='ijs-north', lat=52.95, lon=5.30), dict(id='wadden', lat=53.20, lon=5.25)]
KN, UTC, ECMWF = 1.943844, dt.timezone.utc, 'ecmwf_ifs'
parse = lambda s: dt.datetime.fromisoformat(s.replace('Z', '+00:00'))

def o1280_ix(a):
    """Index of the nearest point on ECMWF's reduced grid, counted from the north pole."""
    n, lat, lon = 1280, a['lat'], a['lon']
    line = int(round((90 - lat) / (180 / (2 * n)) - 0.5))
    count = 20 + 4 * line
    return 2 * line * line + 18 * line + round(lon / 360 * count) % count

ICON = 'dwd_icon_d2_native'
RULE = dict(likely=(14, 30, 1), possible=(8, 25, .2, 100), far=(1, 50))
HOOD = {'ijs-south': 'ijs', 'ijs-north': 'ijs', 'wadden': 'wadden'}
CELLS = json.loads((HERE / 'icon-cells.json').read_text())
B = 'openmeteo/data_run/'
fs = fsspec.filesystem('s3', anon=True, config_kwargs={'max_pool_connections': 20, 'retries': {'max_attempts': 5}})

def load(model, t, names, pick):
    p = f'{B}{model}/{t:%Y/%m/%d/%H%M}Z/'
    times = [parse(x).timestamp() for x in json.loads(fs.cat(p + 'meta.json'))['valid_times']]
    def one(n):
        with fs.open(p + n + '.om', block_size=65536) as f: v = pick(omfiles.OmFileReader(f))
        if v.shape[1] == len(times) - 1: v = np.concatenate([np.full((len(v), 1), np.nan), v], 1)
        if v.shape[1] != len(times): raise ValueError(f'{n}: {v.shape[1]} of {len(times)} hours')
        return v
    with ThreadPoolExecutor(8) as pool: return times, dict(zip(names, pool.map(one, names)))

def newest(model, names, pick, step, cut=0, days=0):  # days: how far a finished run reaches; a run still arriving is shorter
    t = parse(json.loads(fs.cat(f'{B}{model}/latest.json'))['reference_time'])
    if cut: t -= dt.timedelta(hours=t.hour % cut)
    for _ in range(4):
        try:
            got = load(model, t, names, pick)
            if got[0][-1] < t.timestamp() + days * 86400: raise ValueError('run still arriving')
            return t, *got
        except (FileNotFoundError, ValueError) as e: print('  ', model, t, 'not complete:', e); t -= dt.timedelta(hours=step)
    raise RuntimeError(model + ' has no complete run')

def icon_risk(times, v):
    a, b = RULE['likely'], RULE['possible']; out = {}
    for n, t in enumerate(times):
        g, l, s, c = (v[k][:, n] for k in ('wind_gusts_10m', 'lightning_potential', 'showers', 'cape'))
        if not np.isfinite(g).any(): continue
        g = g * KN; top = float(np.nanmax(g)); jump = top - float(np.nanmedian(g)); l, s, c = (float(np.nanmax(x)) for x in (l, s, c))
        lev = 2 if (jump >= a[0] and top >= a[1]) or l >= a[2] else 1 if (jump >= b[0] and top >= b[1]) or (s >= b[2] and c >= b[3]) else 0
        out[int(t)] = [lev, round(top)]
    return out

def risk():
    ids = sorted({i for v in CELLS.values() for i in v}); runs = np.split(np.array(ids), np.where(np.diff(ids) > 40)[0] + 1); pos = {i: n for n, i in enumerate(ids)}
    pick = lambda r: np.concatenate([np.asarray(r[0, slice(int(q[0]), int(q[-1]) + 1), :], dtype=float)[q - q[0]] for q in runs])
    names = ['wind_gusts_10m', 'lightning_potential', 'showers', 'cape']
    it, itimes, iv = newest(ICON, names, pick, 3)
    if dt.datetime.now(UTC) - it > dt.timedelta(hours=18): raise RuntimeError(f'newest storm model run is {it}')
    et, etimes, ev = newest(ECMWF, ['showers', 'cape'], lambda r: np.stack([np.asarray(r[0, o1280_ix(a), :], dtype=float) for a in AREAS]), 12, 12, 8)
    now = dt.datetime.now(UTC).timestamp() // 3600 * 3600; res = {}
    for n, a in enumerate(AREAS):
        rows = [pos[i] for i in CELLS[HOOD[a['id']]]]
        near = icon_risk(itimes, {k: v[rows] for k, v in iv.items()})
        out = []; t = now
        while t <= etimes[-1] and t < now + 9 * 86400:
            around = [near[x] for x in (t - 3600, t, t + 3600) if x in near]  # storms may come an hour early or late
            if int(t) in near: out.append([int(t), max(x[0] for x in around), near[int(t)][1], 'I'])
            else:
                s, c = (ev[k][n] for k in ('showers', 'cape')); ix = [j for j, x in enumerate(etimes) if abs(x - t) <= 3 * 3600 and np.isfinite(s[j])]
                if ix: out.append([int(t), int(max(s[j] for j in ix) >= RULE['far'][0] and max(c[j] for j in ix) >= RULE['far'][1]), None, 'E'])
            t += 3600
        if len(out) < 150: raise RuntimeError('too few hours')
        res[a['id']] = out
    return int(it.timestamp()), int(et.timestamp()), res

def inside(lat, lon, ring):
    hit = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1]):
        if (y1 > lat) != (y2 > lat) and lon < (x2 - x1) * (lat - y1) / (y2 - y1) + x1: hit = not hit
    return hit

ORDER = ['yellow', 'orange', 'red']
def warnings(raw):
    """KNMI's own warnings (the same as in its app) for our points. Raises on anything it does not understand."""
    out = []
    for e in raw['warning_events']:
        for p in e['periods']:
            a, b = (dt.datetime.fromisoformat(p[k].replace('Z', '+00:00')).timestamp() for k in ('starts_at', 'ends_at'))
            hit = {}
            for part in p['parts']:
                if part['level'] not in ORDER: continue   # green parts are not warnings
                polys = part['geometry']['coordinates']
                if part['geometry']['type'] == 'Polygon': polys = [polys]
                for ar in AREAS:
                    if any(inside(ar['lat'], ar['lon'], q[0]) and not any(inside(ar['lat'], ar['lon'], h) for h in q[1:]) for q in polys):
                        hit[ar['id']] = max(hit.get(ar['id'], 'yellow'), part['level'], key=ORDER.index)
            if hit: out.append(dict(what=str(e['phenomenon']), start=int(a), end=int(b), areas=hit))
    return out

if __name__ == '__main__':
    f = OUT / 'squalls.json'; code = 0
    try: old = json.loads(f.read_text())
    except Exception: old = {}
    try: icon, ec, areas = risk(); new = dict(made=int(dt.datetime.now(UTC).timestamp()), icon=icon, ecmwf=ec, areas=areas)
    except Exception as e: print('FAILED squall risk:', type(e).__name__, e); code = 3; new = {k: old[k] for k in ('made', 'icon', 'ecmwf', 'areas') if k in old}
    try:
        r = urllib.request.Request('https://www.knmi.nl/api/v1/weather-warnings', headers={'User-Agent': 'Mozilla/5.0'})
        new['warnings'] = warnings(json.loads(urllib.request.urlopen(r, timeout=60).read())); new['checked'] = int(dt.datetime.now(UTC).timestamp())
    except Exception as e: print('FAILED KNMI warnings:', type(e).__name__, e); code = 3; new['warnings'] = None; new['checked'] = None
    f.write_text(json.dumps(new, separators=(',', ':')))
    W = ['low', 'possible', 'likely']; tz = __import__('zoneinfo').ZoneInfo('Europe/Amsterdam')
    for a, rows in new.get('areas', {}).items():
        d = {}
        for t, lev, *_ in rows: l = dt.datetime.fromtimestamp(t, tz); d.setdefault(l.strftime('%a %d %b'), []).append((lev, l.hour))
        print('SQUALLS', a, '|', '; '.join(f"{k} {W[max(v)[0]]}" + (f" ({min(h for x, h in v if x == max(v)[0])}:00-{max(h for x, h in v if x == max(v)[0])}:00)" if max(v)[0] else '') for k, v in d.items()))
    print('KNMI WARNINGS for our areas:', new['warnings'] if new['warnings'] is not None else 'NOT READ')
    print('SQUALLS CHANGED' if old.get('warnings') != new['warnings'] or any([r[:2] for r in rows] != [r[:2] for r in old.get('areas', {}).get(a, []) if r[0] >= rows[0][0]][:len(rows)] for a, rows in new.get('areas', {}).items()) else 'SQUALLS SAME')
    sys.exit(code)
