// Sailing rules for Deko Marina, Lelystad. Pure functions: no network, no DOM.
// Speeds are in knots, directions in degrees the wind blows FROM.

export const LIMITS = {
  idealMin: 8, // below this: light, may need the engine
  idealMax: 14, // top of the novice range (Bft 4)
  gustMax: 18, // green needs gusts below this
  gustRed: 22, // gusts from here up: stay in (Bft 6)
  northMax: 12, // NW to NE: stay in above this
  steadyRed: 17, // steady Bft 5 from anywhere: stay in
  buoyWind: 15, // live reading above this makes the forecast one step worse
  buoyGust: 18,
  buoyRadiusKm: 10,
  buoyFallbackKm: 25, // with no live lake mast inside the radius, use the nearest one up to here
  buoyStaleMin: 60, // older readings are shown but not used
};

export const GREEN = 0, ORANGE = 1, RED = 2;

const POINTS = ['N','NNE','NE','ENE','E','ESE','SE','SSE','S','SSW','SW','WSW','W','WNW','NW','NNW'];
export const compass = (deg) => POINTS[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];

const BFT = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
export const beaufort = (kn) => {
  const i = BFT.findIndex((top) => Math.round(kn) < top);
  return i === -1 ? 12 : i;
};

// good: E, SE, S | southwest | west | north: NW, N, NE
export function sector(deg) {
  const d = ((deg % 360) + 360) % 360;
  if (d >= 67.5 && d <= 202.5) return 'good';
  if (d > 202.5 && d <= 247.5) return 'southwest';
  if (d > 247.5 && d < 292.5) return 'west';
  return 'north';
}

export function classify({ wind, gust, dir }) {
  const L = LIMITS, reasons = [];
  let level = GREEN;
  const add = (l, text) => { level = Math.max(level, l); reasons.push({ level: l, text }); };

  if (![wind, dir].every(Number.isFinite)) return { level: null, reasons: ['No wind data'] };
  const s = sector(dir);

  if (wind >= L.steadyRed) add(RED, 'Steady Bft 5 or more');
  else if (wind > L.idealMax) add(ORANGE, `Above ${L.idealMax} kn`);
  else if (wind < L.idealMin) add(ORANGE, 'Light wind, may need the engine');

  if (!Number.isFinite(gust)) add(ORANGE, 'No gust data');
  else if (gust >= L.gustRed) add(RED, `Gusts ${L.gustRed} kn or more`);
  else if (gust >= L.gustMax) add(ORANGE, `Gusts ${L.gustMax} kn or more`);

  if (s === 'north') {
    if (wind > L.northMax) add(RED, `Onshore wind above ${L.northMax} kn: steep chop, lee shore`);
    else add(ORANGE, 'Onshore wind: watch for chop');
  }
  if (s === 'west') add(ORANGE, 'West wind: less shelter');

  // Most serious reasons first, and only those that explain the colour.
  const why = reasons.filter((r) => r.level === level).map((r) => r.text);
  if (!why.length) why.push(s === 'southwest' ? 'Good strength, partly sheltered by the dike' : 'Good strength, offshore wind');
  return { level, reasons: why };
}

export function distanceKm(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

// Is the sun below the horizon? Good to a few minutes, which is enough for hourly planning.
export function isDark(t, { lat, lon }) {
  const r = Math.PI / 180, d = t / 864e5 - 10957.5; // days since noon, 1 January 2000 UTC
  const g = (357.529 + 0.98560028 * d) * r;
  const l = (280.459 + 0.98564736 * d + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * r;
  const tilt = 23.439 * r, decl = Math.asin(Math.sin(tilt) * Math.sin(l));
  const ra = Math.atan2(Math.cos(tilt) * Math.sin(l), Math.cos(l));
  const hour = (280.46062 + 360.98564737 * d + lon) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(decl) + Math.cos(lat * r) * Math.cos(decl) * Math.cos(hour)) < -0.833 * r;
}

export const fresh = (m, now) => m && Number.isFinite(m.v) &&
  now - m.t <= LIMITS.buoyStaleMin * 60000 && m.t - now <= 10 * 60000;

// Which stations count: everything within 10 km. Inland and onboard readings cannot stand in
// for the open lake, so with no live lake mast in range the nearest one is added.
export function summariseBuoys(stations, pos, now) {
  const all = stations.map((s) => ({ ...s, km: distanceKm(pos, s) })).sort((a, b) => a.km - b.km);
  const near = all.filter((s) => s.km <= LIMITS.buoyRadiusKm);
  const lakeWind = (s) => !s.inland && !s.onboard && fresh(s.wind, now);
  const addNearest = (test) => {
    if (near.some(test)) return;
    const s = all.find((x) => x.km > LIMITS.buoyRadiusKm && x.km <= LIMITS.buoyFallbackKm && test(x));
    if (s && !near.includes(s)) near.push({ ...s, beyond: true });
  };
  addNearest(lakeWind);
  addNearest((s) => !s.inland && !s.onboard && fresh(s.gust, now)); // many lake posts have no gusts
  const waves = all.find((s) => s.km <= LIMITS.buoyFallbackKm && fresh(s.wave, now)) ?? null;
  const best = (key) => near.filter((s) => fresh(s[key], now))
    .reduce((m, s) => (!m || s[key].v > m[key].v ? s : m), null);
  const w = best('wind'), g = best('gust');
  const wind = w ? w.wind.v : null, gust = g ? g.gust.v : null;
  return {
    live: Boolean(w || g), near, waves, wind, gust,
    lake: near.some(lakeWind),
    windAt: w?.name ?? null, gustAt: g?.name ?? null,
    dir: w && fresh(w.dir, now) ? w.dir.v : null,
    breach: (wind ?? 0) > LIMITS.buoyWind || (gust ?? 0) > LIMITS.buoyGust,
  };
}

// How much of the "buoys are stronger than forecast" difference is carried into each hour.
const CARRY = [1, 1, 1, 0.75, 0.5, 0.25];
const BREACH_HOURS = 3;
const MARINE_HOURS = 24; // today's KNMI marine forecast says little about the day after

// ---- Squalls ---------------------------------------------------------------

export const SQUALL_WORDS = ['unlikely', 'possible', 'likely']; // risk 0, 1, 2. Possible is at least orange, likely is red.
const SQUALL_MAX_AGE = 25 * 36e5;
const STORMY = /onweer|thunder|waterho|waterspout|windho|squall/i, BULLETIN_STORM = /thunder|hail|squall|severe gust|waterspout/i;
// The areas squalls.py works out. The same points are listed there.
const AREAS = [
  { id: 'ijs-south', name: 'IJsselmeer south, off Lelystad', lat: 52.65, lon: 5.35 },
  { id: 'ijs-north', name: 'IJsselmeer north', lat: 52.95, lon: 5.3 },
  { id: 'wadden', name: 'Western Waddenzee, off Harlingen', lat: 53.2, lon: 5.25 },
];
export function squallArea(pos) {
  const a = AREAS.map((x) => ({ ...x, km: distanceKm(pos, x) })).sort((p, q) => p.km - q.km)[0];
  return a.km <= 40 ? a : null;
}

// Squall risk by hour: [{t, risk, model, src}], or null when there is no recent squall forecast.
// The model sets the risk. Thunder or hail in KNMI's marine bulletin makes it at least possible,
// and a KNMI thunderstorm or waterspout warning makes it likely.
export function squallHours(data, bulletin, area, now) {
  const rows = area && data?.areas?.[area.id];
  if (!rows || !(now - data.made * 1000 < SQUALL_MAX_AGE)) return null;
  const warned = (data.warnings ?? []).filter((w) => w.areas[area.id] && STORMY.test(w.what));
  const said = area.id === 'wadden' ? [] : (bulletin?.periods ?? []).filter((p) => p.areas.some((a) => BULLETIN_STORM.test(a.text)));
  const during = (from, to, t) => from < t + 36e5 && to > t;
  return rows.map(([s, model, , src]) => {
    const t = s * 1000;
    let risk = model;
    if (said.some((p) => during(Date.parse(p.from), Date.parse(p.to), t))) risk = Math.max(risk, 1);
    if (warned.some((w) => during(w.start * 1000, w.end * 1000, t))) risk = 2;
    return { t, risk, model, src };
  });
}

// hours: [{t, wind, gust, dir, dark}] from the current hour onward.
// squalls: a Map from hour to squall risk, or null to leave squalls out of the colour.
export function judge(hours, buoys, { marineFive = false, squalls = null } = {}) {
  const base = hours[0];
  const over = (obs, fc) => (buoys?.live && Number.isFinite(obs) && Number.isFinite(fc) ? Math.max(0, obs - fc) : 0);
  const dw = base ? over(buoys?.wind, base.wind) : 0;
  const dg = base ? over(buoys?.gust, base.gust) : 0;

  return hours.map((h, i) => {
    const k = CARRY[i] ?? 0;
    const wind = h.wind + dw * k;
    // A gust is never lower than the mean wind.
    const gust = Number.isFinite(h.gust) ? Math.max(h.gust + dg * k, wind) : h.gust;
    const plain = classify(h);
    let out = classify({ wind, gust, dir: h.dir });
    if (i < BREACH_HOURS && buoys?.live && Number.isFinite(buoys.dir)) {
      const seen = classify({ wind, gust, dir: buoys.dir });
      if (seen.level > out.level) out = { level: seen.level, reasons: [`Measured wind is ${compass(buoys.dir)}`, ...seen.reasons] };
    }
    let { level, reasons } = out;
    if (level !== null && buoys?.live && buoys.breach && i < BREACH_HOURS) {
      const bumped = Math.min(RED, plain.level + 1);
      if (bumped > level) level = bumped;
      reasons = ['Live readings are over the limit', ...reasons.filter((r) => !r.startsWith('Good strength'))];
    }
    if (level !== null && marineFive && i < MARINE_HOURS) { level = RED; reasons = ['KNMI marine forecast: steady Bft 5']; }
    const risk = squalls?.get(h.t) ?? 0;
    if (level !== null && risk > 0) {
      const l = risk === 2 ? RED : ORANGE;
      if (l > level) { level = l; reasons = []; }
      if (l === level) reasons = [...reasons, `Squalls ${SQUALL_WORDS[risk]}`];
    }
    return { ...h, wind, gust, level, reasons, raised: k > 0 && (dw * k >= 0.5 || dg * k >= 0.5) };
  });
}

// Compare raw forecasts for one trip. An hour without wind, direction or gusts leaves that model out,
// so missing data never counts as agreement. The result informs; it never changes the colour.
export function compareModels(main, others, from, to) {
  const span = (to - from) / 36e5;
  const rate = (hours) => {
    const trip = hours.filter((h) => h.t >= from && h.t < to);
    const full = span > 0 && trip.length === span && trip.every((h) => [h.wind, h.dir, h.gust].every(Number.isFinite));
    return full ? Math.max(...trip.map((h) => classify(h).level)) : null;
  };
  const base = rate(main);
  const rated = others.map((o) => ({ name: o.name, level: rate(o.hours) })).filter((o) => o.level !== null);
  const pick = (test) => (base === null ? [] : rated.filter((o) => test(o.level)));
  return { base, count: rated.length, same: pick((l) => l === base), worse: pick((l) => l > base), better: pick((l) => l < base) };
}

// Every unbroken run of green daylight hours.
export function greenWindows(judged) {
  const out = [];
  let open = false;
  judged.forEach((h, i) => {
    const ok = h.level === GREEN && !h.dark;
    if (ok && open) out.at(-1).length++;
    else if (ok) out.push({ start: i, length: 1 });
    open = ok;
  });
  return out;
}
