// Turns the boat's instrument data into wind over the ground, as a 10-minute mean and gust.
const RAD = Math.PI / 180, KN = 1.943844;
const DEFAULT_VARIATION = 2.5; // degrees east around Lelystad, used if no instrument sends it
const norm = (d) => ((d % 360) + 360) % 360;
const num = (x) => (x === '' || x === undefined || x === null || !Number.isFinite(+x) ? null : +x);
const UNIT = { N: 1, M: KN, K: 1 / 1.852 };

export function checksumOk(line) {
  const m = /^[$!]([^*]*)\*([0-9A-Fa-f]{2})\s*$/.exec(line);
  if (!m) return false;
  let c = 0;
  for (const ch of m[1]) c ^= ch.charCodeAt(0);
  return c === parseInt(m[2], 16);
}

const coord = (v, h) => {
  if (!v || !h) return null;
  const d = Math.floor(+v / 100), x = d + (+v - d * 100) / 60;
  return h === 'S' || h === 'W' ? -x : x;
};

// Returns the fields one NMEA 0183 sentence carries, or null.
export function parseNmea(line) {
  line = line.trim().replace(/^\\[^\\]*\\/, '');
  const at = line.search(/[$!]/);
  line = at < 0 ? '' : line.slice(at);
  if (!checksumOk(line)) return null;
  const f = line.slice(1, line.indexOf('*')).split(','), type = f[0].slice(-3), o = {};
  const set = (k, v) => { if (v !== null && Number.isFinite(v)) o[k] = v; };
  if (type === 'MWV' && f[5] === 'A' && UNIT[f[4]] && num(f[1]) !== null && num(f[3]) !== null) {
    if (f[2] === 'R') { set('awa', num(f[1])); set('aws', num(f[3]) * UNIT[f[4]]); }
    else if (f[2] === 'T') { set('tws', num(f[3]) * UNIT[f[4]]); set('twa', num(f[1])); }
  } else if (type === 'MWD') {
    set('twd', num(f[1])); set('gws', num(f[5]) ?? (num(f[7]) === null ? null : num(f[7]) * KN));
  } else if (type === 'HDT') set('hdg', num(f[1]));
  else if (type === 'HDG') {
    set('hdm', num(f[1]) === null ? null : num(f[1]) + (num(f[2]) ?? 0) * (f[3] === 'W' ? -1 : 1));
    if (num(f[4]) !== null) set('variation', num(f[4]) * (f[5] === 'W' ? -1 : 1));
  } else if (type === 'HDM') set('hdm', num(f[1]));
  else if (type === 'VTG') { set('cog', num(f[1])); set('sog', num(f[5])); }
  else if (type === 'RMC' && f[2] === 'A') {
    set('lat', coord(f[3], f[4])); set('lon', coord(f[5], f[6])); set('sog', num(f[7])); set('cog', num(f[8]));
  } else if (type === 'GLL' && f[6] === 'A') { set('lat', coord(f[1], f[2])); set('lon', coord(f[3], f[4])); }
  else if (type === 'GGA' && num(f[6])) { set('lat', coord(f[2], f[3])); set('lon', coord(f[4], f[5])); }
  return Object.keys(o).length ? o : null;
}

// Signal K: the /signalk/v1/api/vessels/self document. Stale values are skipped.
export function parseSignalK(doc, now) {
  const get = (path) => {
    const n = path.split('.').reduce((x, k) => x?.[k], doc);
    if (n?.value === undefined || n.value === null) return null;
    return n.timestamp && now - Date.parse(n.timestamp) > 10000 ? null : n.value;
  };
  const o = {};
  const put = (k, path, scale) => { const v = get(path); if (Number.isFinite(v)) o[k] = v * scale; };
  put('aws', 'environment.wind.speedApparent', KN); put('awa', 'environment.wind.angleApparent', 1 / RAD);
  put('gws', 'environment.wind.speedOverGround', KN); put('twd', 'environment.wind.directionTrue', 1 / RAD);
  put('tws', 'environment.wind.speedTrue', KN);
  put('hdg', 'navigation.headingTrue', 1 / RAD); put('hdm', 'navigation.headingMagnetic', 1 / RAD);
  put('variation', 'navigation.magneticVariation', 1 / RAD);
  put('sog', 'navigation.speedOverGround', KN); put('cog', 'navigation.courseOverGroundTrue', 1 / RAD);
  const p = get('navigation.position');
  if (Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude)) { o.lat = p.latitude; o.lon = p.longitude; }
  return Object.keys(o).length ? o : null;
}

// Wind over the ground from whatever is available. Never returns raw apparent wind while moving.
export function groundWind(s) {
  const heading = s.hdg ?? (Number.isFinite(s.hdm) ? s.hdm + (s.variation ?? DEFAULT_VARIATION) : null) ??
    (s.sog > 2 && Number.isFinite(s.cog) ? s.cog : null);
  if (Number.isFinite(s.aws) && Number.isFinite(s.awa) && Number.isFinite(s.sog)) {
    if (s.sog < 0.5) return { speed: s.aws, dir: heading === null ? null : norm(heading + s.awa) };
    if (heading !== null && Number.isFinite(s.cog)) {
      // Direction the air comes from, as a vector, minus the boat's own headwind.
      const a = (heading + s.awa) * RAD, c = s.cog * RAD;
      const n = s.aws * Math.cos(a) - s.sog * Math.cos(c), e = s.aws * Math.sin(a) - s.sog * Math.sin(c);
      return { speed: Math.hypot(n, e), dir: norm(Math.atan2(e, n) / RAD) };
    }
  }
  if (Number.isFinite(s.gws)) return { speed: s.gws, dir: s.twd ?? null };
  if (Number.isFinite(s.tws)) {
    const dir = s.twd ?? (heading !== null && Number.isFinite(s.twa) ? norm(heading + s.twa) : null);
    return { speed: s.tws, dir };
  }
  return null;
}

const WINDOW = 10 * 60000, FIELD_AGE = 10000, GUST_SPAN = 3000, MIN_SPAN = 2 * 60000;

export class Onboard {
  fields = {}; samples = [];

  update(o, now) {
    if (!o) return;
    for (const [k, v] of Object.entries(o)) this.fields[k] = { v, t: now };
    if (!['aws', 'gws', 'tws'].some((k) => k in o)) return;
    const live = {};
    for (const [k, x] of Object.entries(this.fields)) if (now - x.t <= FIELD_AGE || k === 'variation') live[k] = x.v;
    const w = groundWind(live), last = this.samples.at(-1);
    if (w && w.speed < 120 && !(last && now - last.t < 900)) this.samples.push({ t: now, ...w });
    while (this.samples.length && now - this.samples[0].t > WINDOW) this.samples.shift();
  }

  // Averages match how buoys and forecasts report: 10-minute mean, 3-second gust.
  summary(now) {
    const s = this.samples.filter((x) => now - x.t <= WINDOW), last = s.at(-1);
    const { lat, lon } = this.fields;
    const position = lat && lon && now - lat.t < 60000 ? { lat: lat.v, lon: lon.v, t: lat.t } : null;
    if (!last || now - last.t > 30000) return { state: 'none', position };
    const span = last.t - s[0].t;
    if (span < MIN_SPAN) return { state: 'warming', secondsLeft: Math.ceil((MIN_SPAN - span) / 1000), position };
    const mean = s.reduce((a, x) => a + x.speed, 0) / s.length;
    let gust = 0, from = 0;
    for (let i = 0; i < s.length; i++) {
      while (s[i].t - s[from].t >= GUST_SPAN) from++;
      const part = s.slice(from, i + 1);
      gust = Math.max(gust, part.reduce((a, x) => a + x.speed, 0) / part.length);
    }
    const d = s.filter((x) => x.dir !== null);
    const dir = d.length ? norm(Math.atan2(d.reduce((a, x) => a + Math.sin(x.dir * RAD), 0), d.reduce((a, x) => a + Math.cos(x.dir * RAD), 0)) / RAD) : null;
    return { state: 'live', minutes: Math.round(span / 60000), wind: { v: mean, t: last.t }, gust: { v: gust, t: last.t }, dir: dir === null ? null : { v: dir, t: last.t }, position };
  }
}
