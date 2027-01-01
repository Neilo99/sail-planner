"""Reads KNMI's marine bulletin (English) and the Dutch NAVTEX messages. Writes bulletin.json and navtex.json
into the folder given. The files already there are kept when a read fails, and older NAVTEX messages carry over.
Prints what is new. Exit codes: 0 both read, 3 one failed (its old file is kept), 1 both failed."""
import html, json, re, sys, urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
UTC = timezone.utc
NOW = datetime.now(UTC)
AREAS = ['IJsselmeer', 'Marken']
iso = lambda t: t.strftime('%Y-%m-%dT%H:%M:%SZ')
DAYS = 'Monday Tuesday Wednesday Thursday Friday Saturday Sunday'.split()

def get(url):
    r = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Cache-Control': 'no-cache'})
    return urllib.request.urlopen(r, timeout=60).read()

def clean(s):
    return re.sub(r'\s+([,.])', r'\1', re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', s)))).strip()

def bulletin(page):
    stamp = lambda s: datetime.strptime(s, '%d %B %Y %H:%M').replace(tzinfo=UTC)
    issued = stamp(re.search(r'Issued:\s*(\d+ \w+ \d{4} \d\d:\d\d) UTC', page)[1])
    if not timedelta(0) <= NOW - issued + timedelta(minutes=5) < timedelta(hours=14): raise ValueError(f'issued {issued}, not current')
    def when(day, hm):  # the first such weekday and hour from 12 h before issue
        t = issued.replace(hour=int(hm[:2]), minute=int(hm[3:])) - timedelta(days=1)
        while DAYS[t.weekday()] != day or t < issued - timedelta(hours=12): t += timedelta(days=1)
        return t
    def blocks(part):
        found = {}
        for names, text in re.findall(r'<p><i>(.*?)</i><br>(.*?)</p>', part, re.S):
            for a in AREAS:
                if a in names.split(): found[a] = clean(text)
        return found
    parts = re.split(r'<h2>(.*?)</h2>', page)
    warn, periods = {}, []
    for head, body in zip(parts[1::2], parts[2::2]):
        if 'warning' in head.lower(): warn = blocks(body)
        m = re.search(r'valid from (\w+) (\d\d:\d\d) to (\w+) (\d\d:\d\d) UTC', head)
        if not m: continue
        got = blocks(body)
        out = []
        for a in AREAS:
            # Gusts can be given in knots ("gusts up to 30 knots"): those are not Beaufort forces.
            forces = [int(n) for n in re.findall(r'\d+', re.sub(r'\d+(?:\s*(?:-|to)\s*\d+)?\s*(?:knots?|kts?|kn)\b', '', re.split(r'visibility', got[a])[0]))]
            if not forces or not all(0 < n <= 12 for n in forces): raise ValueError(f'{a}: no wind force in "{got[a]}"')
            out.append({'name': a, 'max': max(forces), 'text': got[a]})
        start, end = when(m[1], m[2]), when(m[3], m[4])
        if end <= start: end += timedelta(days=7)
        if end - start > timedelta(hours=24): raise ValueError('odd period ' + head)
        periods.append({'from': iso(start), 'to': iso(end), 'areas': out})
    if len(periods) < 2 or any(a['to'] != b['from'] for a, b in zip(periods, periods[1:])): raise ValueError('periods missing or not joined')
    if 'warning' not in page.lower(): raise ValueError('no warning section')
    nxt = re.search(r'issued at \w+ (\d+ \w+ \d{4} \d\d)[.:](\d\d) UTC', page)
    return {'issued': iso(issued), 'next': iso(stamp(f'{nxt[1]}:{nxt[2]}')) if nxt else None, 'warning': warn, 'periods': periods}

NEAR = re.compile(r'IJSSEL|YSSEL|WADDEN|LELYSTAD|HARLINGEN|DEN OEVER|KORNWERD|MARKERM|VLIELAND|TERSCHELLING|AFSLUIT|DEN HELDER|STORTEMELK|INSHORE')
def navtex(pages, before):
    keep, bad, last = {}, {}, None
    for m in (before or {}).get('area', []) + (before or {}).get('sea', []): keep[m['id']] = m
    for date, page in pages:
        for chunk in re.split(r'-{40,}', html.unescape(re.sub(r'<br\s*/?>', '\n', page))):
            t = re.search(r'\[(\d{8})-(\d\d:\d\d:\d\d)\]', chunk)
            h = re.search(r'ZCZC (\S+)', chunk)
            if not t or not h or t[1] != date: continue   # another date: last week's page
            at = datetime.strptime(t[1] + t[2], '%Y%m%d%H:%M:%S').replace(tzinfo=UTC)
            last = max(last or at, at)
            code = re.sub(r'[{}]', '', h[1])
            if not re.match(r'P[A-Z_]', code) or code[1] in 'EL' and 'MSI' not in chunk: continue  # E is the North Sea forecast
            body = re.sub(r'[ \t]+', ' ', re.sub(r'<[^>]+>', '', chunk.split('---', 1)[-1]))
            body = '\n'.join(x.strip() for x in body.split('NNNN')[0].splitlines() if x.strip())
            if re.search(r'ISRAEL|HAIFA|ASHDOD|0?3[2-5][ -]\d\d\.?\d*E', body): continue   # Haifa uses the letter P too
            msi = re.search(r'MSI (\d+/\d+)', body)
            messy = 'Too Many' in body or 'Corrupted' in body   # still shown if it names our area
            if (msi or code[1] in 'BD') and (not messy or NEAR.search(body)):
                key = 'MSI ' + msi[1] if msi else code
                keep[key] = {'id': key, 'heard': iso(at), 'text': re.sub(r'^(\d{6} UTC.*\n)?(MSI \d+/\d+ *\n)?', '', body, count=1)}
                bad = {k: v for k, v in bad.items() if k != code}
            else: bad[code] = at
    if last is None: raise ValueError('no messages with the expected date')
    old = lambda m: NOW - datetime.fromisoformat(m['heard'].replace('Z', '+00:00'))
    cancelled = {'MSI ' + n for m in keep.values() for part in re.findall(r'CANCEL[^\n]*', m['text']) for n in re.findall(r'\d+/\d+', part)}
    msgs = [m for m in keep.values() if m['id'] not in cancelled and old(m) < timedelta(hours=72 if m['id'].startswith('MSI') else 12)]
    def near(m):
        if NEAR.search(m['text'].upper()): return True
        for a, b, c, d in re.findall(r'(\d\d)-(\d\d(?:\.\d+)?) ?N\s+(\d{3})-(\d\d(?:\.\d+)?) ?E', m['text']):
            if 52.25 < int(a) + float(b) / 60 < 53.6 and 4.65 < int(c) + float(d) / 60 < 6.4: return True
        return False
    msgs.sort(key=lambda m: m['heard'], reverse=True)
    if not msgs and not bad: raise ValueError('no Dutch messages at all')
    return {'heard': iso(last), 'area': [m for m in msgs if near(m)], 'sea': [m for m in msgs if not near(m)],
            'unreadable': sorted({k for k, v in bad.items() if NOW - v < timedelta(hours=24)})}

def main():
    failed = 0
    def step(name, make, show):
        nonlocal failed
        f = OUT / name
        try: old = json.loads(f.read_text())
        except Exception: old = None
        try: new = make(old)
        except Exception as e:
            failed += 1; print(f'FAILED {name}: {type(e).__name__}: {e}'); return
        f.write_text(json.dumps(new, ensure_ascii=False, indent=1)); show(old, new)
    def b(old, new):
        print(('NEW' if not old or old.get('issued') != new['issued'] else 'SAME'), 'bulletin issued', new['issued'], '| next', new['next'], '| warning', new['warning'] or 'none')
        for p in new['periods']:
            for a in p['areas']: print(' ', p['from'], a['name'], 'max', a['max'], '-', a['text'])
    def n(old, new):
        ids = lambda x: [[m['id'] for m in x.get(k, [])] for k in ('area', 'sea')] if x else None
        print('NEW' if ids(old) is None or list(map(sorted, ids(old))) != list(map(sorted, ids(new))) else 'SAME', 'NAVTEX to', new['heard'], '| area', [m['id'] + ': ' + m['text'] for m in new['area']], '| sea', ids(new)[1], '| unreadable', new['unreadable'])
    step('bulletin.json', lambda o: bulletin(get('https://www.knmi.nl/nederland-nu/maritiem/coastal-waters').decode()), b)
    def nav(o):
        pages = []
        for d in (NOW - timedelta(days=1), NOW):
            pages.append((d.strftime('%Y%m%d'), get(f'https://www.qsl.net/pa2ohh/navtex/{d.isoweekday() % 7}navtexall.htm').decode('cp1252', 'replace')))
        return navtex(pages, o)
    step('navtex.json', nav, n)
    sys.exit([0, 3, 1][failed])
if __name__ == '__main__': main()
