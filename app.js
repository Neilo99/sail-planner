import { LIMITS, GREEN, ORANGE, RED, beaufort, compass, isDark, sector, distanceKm, summariseBuoys, judge, greenWindows, classify, compareModels, squallArea, squallHours, SQUALL_WORDS } from './rules.js?v=ddbb84cb';

const MARINA = { lat: 52.533, lon: 5.442 };
const OPEN_LAKE = { lat: 52.6, lon: 5.48 }; // IJsselmeer, about 8 km out: rougher than the harbour forecast
const KN = 1.943844, MIN = 60000, HOUR = 60 * MIN, FORECAST_EVERY = 10 * MIN, MASTS_EVERY = 2 * MIN, POSTS_EVERY = 5 * MIN, NOTICES_EVERY = 10 * MIN, MODELS_EVERY = HOUR;
// Second opinions, shown beside the KNMI model. They never change the colour.
const MODELS = { meteofrance_seamless: 'Météo-France', dwd_icon_seamless: 'DWD (Germany)', ukmo_seamless: 'UK Met Office', ecmwf_ifs: 'ECMWF (Europe)' };
const INLAND = new Set([6269, 6273, 6249]); // Lelystad airport, Marknesse, Berkhout
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const $ = (id) => document.getElementById(id);

const state = {
  mode: 'marina', gps: null, gpsError: null, watch: null,
  forecast: null, forecastAt: 0, forecastPos: null, forecastError: null,
  models: null, modelsAt: 0, modelsPos: null,
  knmi: { list: [], ok: false }, rws: { list: [], ok: false }, notices: {}, noticesOk: null, onboard: { state: 'off' },
  lastLevel: null, worse: null, pick: null, hours: [], plan: { from: 0, to: 0 }, leave: null, range: 48,
};

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private browsing */ } },
};
const nlTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' });
const nlDay = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', weekday: 'short', day: 'numeric' });
const dayTime = (t) => (nlDay.format(t) === nlDay.format(Date.now()) ? nlTime.format(t) : `${nlDay.format(t)}, ${nlTime.format(t)}`);
const AHEAD = 48, FETCH = 56; // a few spare hours, so an ageing forecast still covers 48
const nlDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());

async function getJson(url, headers) {
  const r = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// ---- Forecast -------------------------------------------------------------

async function openMeteo(points, models) {
  const q = new URLSearchParams({
    latitude: points.map((p) => p.lat.toFixed(2)).join(','), longitude: points.map((p) => p.lon.toFixed(2)).join(','),
    hourly: 'wind_speed_10m,wind_direction_10m,wind_gusts_10m',
    wind_speed_unit: 'kn', timeformat: 'unixtime', forecast_hours: String(FETCH), models,
  });
  const j = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
  return (Array.isArray(j) ? j : [j]).map((p) => p.hourly);
}

// With several models in one answer, each name ends in the model it came from.
function windiest(places, suffix = '') {
  return places[0].time.map((t, i) => {
    // Use whichever place has the stronger wind, and the higher gust of the two.
    const at = places.map((h) => ({ wind: h[`wind_speed_10m${suffix}`]?.[i], dir: h[`wind_direction_10m${suffix}`]?.[i], gust: h[`wind_gusts_10m${suffix}`]?.[i] }))
      .filter((x) => Number.isFinite(x.wind) && Number.isFinite(x.dir));
    if (!at.length) return null;
    const top = at.reduce((a, b) => (b.wind > a.wind ? b : a));
    const gusts = at.map((x) => x.gust).filter(Number.isFinite);
    return { t: t * 1000, wind: top.wind, dir: top.dir, gust: gusts.length ? Math.max(...gusts) : null };
  }).filter(Boolean);
}

async function knmiForecast(points) {
  const hours = windiest(await openMeteo(points, 'knmi_seamless'));
  if (hours.length < 12) throw new Error('Incomplete forecast');
  return { hours, main: true, source: 'KNMI model via Open-Meteo' };
}

// Backup. It has no gusts here, so it can never give a green hour.
async function metNorway(p) {
  const j = await getJson(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${p.lat.toFixed(2)}&lon=${p.lon.toFixed(2)}`);
  const hours = j.properties.timeseries.map((x) => {
    const d = x.data.instant.details;
    return { t: Date.parse(x.time), wind: d.wind_speed * KN, dir: d.wind_from_direction,
      gust: Number.isFinite(d.wind_speed_of_gust) ? d.wind_speed_of_gust * KN : null };
  }).slice(0, FETCH);
  // Further out this service gives one value per 6 hours; keep the hourly part only.
  const gap = hours.findIndex((h, i) => i && h.t - hours[i - 1].t > HOUR);
  if (gap > 0) hours.length = gap;
  return { hours, source: 'MET Norway backup, without gusts' };
}

const forecastPoints = () => (state.mode === 'marina' ? [MARINA, OPEN_LAKE] : [position()]);

async function loadForecast() {
  const p = position();
  const points = forecastPoints();
  try {
    let f;
    try { f = await knmiForecast(points); } catch (e) {
      // A recent KNMI forecast with gusts beats a fresh backup without them.
      const near = state.forecastPos && distanceKm(state.forecastPos, p) < 5;
      if (near && state.forecast.main && Date.now() - state.forecastAt < 2 * HOUR) throw e;
      f = await metNorway(points.at(-1));
    }
    // Judge light at the middle of each hour.
    for (const h of f.hours) h.dark = isDark(h.t + HOUR / 2, p);
    Object.assign(state, { forecast: f, forecastAt: Date.now(), forecastPos: p, forecastError: null });
  } catch (e) { state.forecastError = e.message; }
}

// A separate request, so trouble here never touches the main forecast.
async function loadModels() {
  const p = position();
  try {
    const places = await openMeteo(forecastPoints(), Object.keys(MODELS).join(','));
    const list = Object.entries(MODELS).map(([id, name]) => ({ name, hours: windiest(places, `_${id}`) })).filter((m) => m.hours.length);
    if (!list.length) throw new Error('No other models');
    Object.assign(state, { models: list, modelsAt: Date.now(), modelsPos: p });
  } catch { due.models = Date.now() - MODELS_EVERY + 10 * MIN; } // keep the last ones and try again soon
}

// ---- Live readings --------------------------------------------------------

// Buienradar gives Dutch clock time without a zone.
function dutchTime(s) {
  const guess = Date.parse(`${s}Z`);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(guess).map((x) => [x.type, x.value]));
  return guess - (Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}Z`) - Math.floor(guess / MIN) * MIN);
}

async function loadKnmi() {
  try {
    const j = await getJson('https://data.buienradar.nl/2.0/feed/json');
    state.knmi = { ok: true, list: j.actual.stationmeasurements.map((s) => {
      const t = dutchTime(s.timestamp), m = (v, k = 1) => (Number.isFinite(v) ? { v: v * k, t } : null);
      return { code: s.stationid, name: s.stationname.replace(/^Meetstation /, ''), lat: s.lat, lon: s.lon, inland: INLAND.has(s.stationid),
        wind: m(s.windspeed, KN), gust: m(s.windgusts, KN), dir: m(s.winddirectiondegrees) };
    }).filter((s) => s.wind) };
  } catch { state.knmi.ok = false; }
}

async function loadRws() {
  try {
    let d;
    if (LOCAL) d = await getJson('api/buoys');
    else {
      const owner = location.hostname.split('.')[0], repo = location.pathname.split('/')[1];
      try { d = await getJson(`https://api.github.com/repos/${owner}/${repo}/contents/buoys.json?ref=data`, { Accept: 'application/vnd.github.raw+json' }); }
      catch { d = await getJson(`https://raw.githubusercontent.com/${owner}/${repo}/data/buoys.json`); }
    }
    state.rws = { ok: true, list: d.stations };
  } catch { state.rws.ok = false; }
}

// Squall risk, KNMI's marine bulletin and NAVTEX, collected by a GitHub Action (see scripts/notices).
async function loadNotices() {
  const [owner, repo] = LOCAL ? ['neilo99', 'sail-planner'] : [location.hostname.split('.')[0], location.pathname.split('/')[1]];
  const got = await Promise.all(['squalls', 'bulletin', 'navtex'].map((n) =>
    getJson(`https://raw.githubusercontent.com/${owner}/${repo}/notices/${n}.json`).then((d) => { state.notices[n] = d; return true; }, () => false)));
  state.noticesOk = got.every(Boolean); // what loaded before stays, and shows its own age
}

async function loadOnboard() {
  if (!LOCAL) return;
  try { state.onboard = await getJson('api/onboard'); } catch { state.onboard = { state: 'none' }; }
}

// ---- Position -------------------------------------------------------------

function boatFix() {
  const o = state.onboard.position;
  if (o && Date.now() - o.t < 2 * MIN) return { ...o, from: 'boat instruments' };
  return state.gps && { ...state.gps, from: 'this device' };
}
const position = () => (state.mode === 'boat' && boatFix()) || MARINA;

function setMode(mode) {
  if (mode === state.mode) return;
  state.mode = mode; state.gpsError = null; state.lastLevel = null; state.worse = null;
  $('mode-marina').setAttribute('aria-pressed', mode === 'marina');
  $('mode-boat').setAttribute('aria-pressed', mode === 'boat');
  if (state.watch !== null) { navigator.geolocation.clearWatch(state.watch); state.watch = null; }
  state.gps = null;
  if (mode === 'boat') {
    if (!navigator.geolocation) state.gpsError = 'This device has no GPS';
    else state.watch = navigator.geolocation.watchPosition((p) => {
      state.gps = { lat: p.coords.latitude, lon: p.coords.longitude, t: p.timestamp }; state.gpsError = null; moved();
    }, (e) => { state.gpsError = e.code === 1 ? 'Location permission is off' : 'No GPS position yet'; render(); },
    { enableHighAccuracy: true, maximumAge: 30000, timeout: 30000 });
  }
  loadForecast().then(render); loadModels().then(render);
  render();
}

let moving = false;
async function moved() {
  if (!moving && state.forecastPos && distanceKm(state.forecastPos, position()) > 2) {
    moving = true; await Promise.all([loadForecast(), loadModels()]); moving = false;
  }
  render();
}

// ---- Drawing --------------------------------------------------------------

const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const NS = 'http://www.w3.org/2000/svg';
function svg(path, cls) {
  const s = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); if (cls) s.setAttribute('class', cls);
  p.setAttribute('d', path); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor');
  p.setAttribute('stroke-width', '2.6'); p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
  s.append(p); return s;
}
const LOOK = {
  [GREEN]: { cls: 'green', word: 'Go', head: 'Take the boat out', icon: 'M4 13l5 5L20 6' },
  [ORANGE]: { cls: 'orange', word: 'Maybe', head: 'Maybe OK', icon: 'M12 4v10M12 19.5v.1' },
  [RED]: { cls: 'red', word: 'Stay in', head: 'Stay in the berth', icon: 'M6 6l12 12M18 6L6 18' },
};
const kn = (v) => (Number.isFinite(v) ? String(Math.round(v)) : '–');

function render() {
  const now = Date.now(), pos = position(), boat = state.mode === 'boat';
  const list = [...state.knmi.list, ...state.rws.list];
  const o = state.onboard;
  // The instrument is at the boat, so it only counts when the app follows the boat.
  if (boat && o.state === 'live') list.push({ code: 'onboard', name: 'Your wind instrument', lat: pos.lat, lon: pos.lon, onboard: true, wind: o.wind, gust: o.gust, dir: o.dir });
  const live = summariseBuoys(list, pos, now);

  let marine = null;
  try { const m = JSON.parse(store.get('marine')); if (m?.date === nlDate()) marine = m.value; } catch { /* unset */ }
  $('marine').value = marine ?? '';

  const start = Math.floor(now / HOUR) * HOUR;
  const area = squallArea(pos), squalls = squallHours(state.notices.squalls, state.notices.bulletin, area, now);
  const count = store.get('squalls') !== 'off';
  $('sq-count').checked = count;
  const usable = state.forecast && now - state.forecastAt < 6 * HOUR;
  const hours = usable ? judge(state.forecast.hours.filter((h) => h.t >= start).slice(0, AHEAD), live, { marineFive: marine === 'five', squalls: count && squalls ? new Map(squalls.map((x) => [x.t, x.risk])) : null }) : [];
  const trip = +$('trip').value;
  if (state.leave !== null && state.leave <= start) { state.leave = null; state.lastLevel = null; }
  const found = state.leave === null ? 0 : hours.findIndex((h) => h.t === state.leave);
  const from = Math.max(0, found);
  const plan = found < 0 ? [] : hours.slice(from, from + trip);
  state.plan = { from, to: from + plan.length };
  leaveOptions(hours);

  const fix = boat && boatFix();
  $('place').textContent = !boat ? 'Harbour and open lake 8 km out, whichever is windier'
    : fix ? `Boat at ${fix.lat.toFixed(3)} N, ${fix.lon.toFixed(3)} E from ${fix.from}` : `${state.gpsError ?? 'Finding your position'}. Showing Deko Marina.`;

  state.hours = hours;
  $('updated').textContent = state.checkedAt ? `Updates by itself. Live wind checked ${nlTime.format(state.checkedAt)}.` : '';
  const models = usableModels(now, pos);
  const main = usable && state.forecast.main ? state.forecast.hours : [];
  const opinion = compareModels(main, models, plan[0]?.t ?? 0, plan.length ? plan.at(-1).t + HOUR : 0);
  verdict(plan, trip);
  const risk = squallTrip(squalls, start, trip);
  alerts({ risk, area, count, opinion, live, marine, fix, boat, now, plan, trip });
  drawTiles(live, now);
  drawChart();
  drawHours(hours);
  drawModels(hours, main, models, opinion);
  drawStations(live, now);
  drawSqualls(risk, area, now);
  drawNavtex(now);
  drawMaps();
}

// Rebuilt only when the hours change, so an open menu is not closed by an update.
function leaveOptions(hours) {
  const box = $('leave'), key = `${hours[0]?.t}-${hours.length}`;
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    const groups = new Map();
    for (const h of hours.slice(1)) {
      const day = nlDay.format(h.t), o = el('option', '', `${day}, ${nlTime.format(h.t)}`); o.value = h.t;
      if (!groups.has(day)) { const g = el('optgroup'); g.label = day; groups.set(day, g); }
      groups.get(day).append(o);
    }
    const now = el('option', '', 'Now'); now.value = '';
    box.replaceChildren(now, ...groups.values());
  }
  box.value = state.leave ?? '';
}

function setLeave(t) {
  Object.assign(state, { leave: t, pick: null, lastLevel: null, worse: null });
  render();
  // Bring the trip into view: widen the chart if needed, then scroll to it on a small screen.
  if (state.plan.to > state.range) setRange(state.plan.to > 24 ? 48 : 24);
  const box = $('chart'), shown = Math.min(state.range, state.hours.length);
  if (shown) box.scrollLeft = (box.scrollWidth / shown) * Math.max(0, state.plan.from - 2);
}

function verdict(plan, trip) {
  const box = $('verdict'), later = state.leave !== null;
  const level = plan.length && plan.every((h) => h.level !== null) ? Math.max(...plan.map((h) => h.level)) : null;
  const look = LOOK[level];
  box.className = `verdict ${look?.cls ?? 'none'}`;
  $('v-icon').replaceChildren(...(look ? [svg(look.icon)] : []));
  if (!look) {
    $('v-word').textContent = state.forecastError || state.forecast ? 'No forecast' : 'Loading';
    $('v-why').textContent = state.forecastError || state.forecast ? 'The forecast could not be loaded. Do not plan from this page.' : '';
    $('v-tip').textContent = ''; return;
  }
  const worst = plan.find((h) => h.level === level);
  $('v-word').textContent = look.head;
  const span = `${dayTime(plan[0].t)} to ${nlTime.format(plan.at(-1).t + HOUR)}`;
  $('v-why').textContent = level === GREEN ? `${worst.reasons[0]}${later ? `, ${span}` : ` for the next ${trip} hours`}.`
    : `${later ? `Trip ${span}. ` : ''}${worst === plan[0] && !later ? 'Now' : `From ${dayTime(worst.t)}`}: ${worst.reasons.join('. ')}.`;
  $('v-tip').textContent = level !== RED && sector(plan[0].dir) === 'good' && plan[0].wind >= LIMITS.idealMin
    ? 'Offshore wind: rougher further out, and the way home is upwind. Reef early.' : '';
  if (!state.settled) return; // first load: the sources arrive one by one
  if (state.lastLevel !== null && level > state.lastLevel) {
    state.worse = `Changed from ${LOOK[state.lastLevel].cls} to ${look.cls} at ${nlTime.format(Date.now())}`;
    navigator.vibrate?.([300, 150, 300]);
  } else if (state.lastLevel !== null && level < state.lastLevel) state.worse = null;
  state.lastLevel = level;
}

function alerts({ risk, area, count, opinion, live, marine, fix, boat, now, plan, trip }) {
  const a = [];
  if (state.worse) a.push(state.worse);
  if (!live.lake && (state.knmi.ok || state.rws.ok)) a.push('No live wind from the lake right now. The colour rests on the forecast.');
  if (!state.knmi.ok && !state.rws.ok && state.forecastAt) a.push('Live readings could not be loaded. The colour rests on the forecast.');
  if (state.forecastError && state.forecast) a.push(`Forecast not updated since ${nlTime.format(state.forecastAt)}`);
  if (state.forecast?.source.startsWith('MET')) a.push('Backup forecast in use. It has no gusts, so no hour can turn green.');
  if (fix && now - fix.t > 5 * MIN) a.push(`Your position is ${Math.round((now - fix.t) / MIN)} minutes old`);
  if (plan.length && plan.length < trip) a.push(`The forecast only covers the first ${plan.length} hours of this trip`);
  if (plan.length && plan[0].t - now > 12 * HOUR) a.push('This is a plan, not a final go. Forecasts change, so check again on the day.');
  if (opinion.worse.length) a.push(`${opinion.worse.length} of ${opinion.count} other weather models ${opinion.worse.length === 1 ? 'is' : 'are'} less favourable than KNMI for this trip`);
  if (area && state.noticesOk !== null && !risk.level && !risk.full) a.push('No recent squall forecast for this trip. The colour does not allow for squalls.');
  else if (risk.level && !count) a.push(`Squalls ${SQUALL_WORDS[risk.level]} during this trip. They are not counted in the colour.`);
  if (plan.some((h) => h.dark)) a.push('Part of this trip is in the dark');
  if (!marine) a.push('Check the KNMI marine forecast before you go, and set the result below.');
  if (state.onboard.state === 'none') a.push('No usable data from your wind instrument');
  if (state.onboard.state === 'warming') a.push(`Wind instrument connected, averaging for ${state.onboard.secondsLeft} more seconds`);
  if (state.onboard.state === 'live' && !boat) a.push('Switch to Boat position to include your wind instrument');
  const box = $('alerts');
  if (box.dataset.now !== a.join('|')) { box.dataset.now = a.join('|'); box.replaceChildren(...a.map((t) => el('li', '', t))); }
}

function drawTiles(live, now) {
  const s = (key, at) => live.near.find((x) => x.name === at)?.[key];
  const ago = (m) => (m ? `${Math.max(0, Math.round((now - m.t) / MIN))} min ago` : '');
  const w = s('wind', live.windAt), g = s('gust', live.gustAt), wave = live.waves;
  const short = (name) => name.replace(/^(Markermeer|IJsselmeer),? /, '').replace(/ IJsselmeer$/, '');
  // Name, value, then two short lines, so all four tiles line up.
  const tiles = [
    ['Wind', w ? `${kn(live.wind)} kn` : '–', w ? `Bft ${beaufort(live.wind)}, ${short(live.windAt)}` : 'No live reading', ago(w), live.wind > LIMITS.buoyWind],
    ['Gusts', g ? `${kn(live.gust)} kn` : '–', g ? short(live.gustAt) : 'No live reading', ago(g), live.gust > LIMITS.buoyGust],
    ['From', live.dir !== null ? compass(live.dir) : '–', live.dir !== null ? { good: 'Offshore wind', southwest: 'Partly sheltered', west: 'Less shelter', north: 'Onshore wind' }[sector(live.dir)] : 'No live reading', live.dir !== null ? ago(s('dir', live.windAt)) : ''],
    ['Waves', wave ? `${wave.wave.v.toFixed(2)} m` : '–', wave ? `${short(wave.name)}, ${wave.km.toFixed(0)} km` : 'No live reading', wave ? ago(wave.wave) : ''],
  ];
  $('tiles').replaceChildren(...tiles.map(([name, big, where, when, over]) => {
    const d = el('div', over ? 'over' : ''), dt = el('dt', '', name);
    if (over) dt.append(el('b', '', 'Over limit'));
    d.append(dt, el('dd', 'big', big), el('dd', 'note', where), el('dd', 'note', when || '\u00a0')); return d;
  }));
}

function drawChart() {
  const hours = state.hours.slice(0, state.range), box = $('chart'), room = box.clientWidth;
  if (!hours.length || !room) { box.replaceChildren(); $('readout').textContent = ''; return; }
  const L = 30, R = 6, T = 46, H = 170, slot = Math.max(19, (room - L - R) / hours.length), W = L + R + slot * hours.length;
  const top = Math.max(25, Math.ceil((Math.max(...hours.map((h) => Math.max(h.wind, h.gust ?? 0))) + 3) / 5) * 5);
  const x = (i) => L + slot * (i + 0.5), y = (v) => T + H - (v / top) * H;
  const make = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };
  const root = make('svg', { viewBox: `0 0 ${W} 310`, width: W, height: 310 });
  hours.forEach((h, i) => { if (h.dark) root.append(make('rect', { class: 'night', x: x(i) - slot / 2, y: T - 10, width: slot, height: H + 10 })); });
  root.append(make('rect', { class: 'band', x: L, width: W - L - R, y: y(LIMITS.idealMax), height: y(LIMITS.idealMin) - y(LIMITS.idealMax) }));
  for (let v = 0; v <= top; v += 5) {
    root.append(make('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    if (v % 10 === 0) root.append(make('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, v));
  }
  root.append(make('text', { x: 0, y: T - 8 }, 'kn'));
  const { from, to } = state.plan;
  if (to > from && from < hours.length) root.append(make('rect', { class: 'trip', x: x(from) - slot / 2 + 1, y: 31, width: slot * (Math.min(to, hours.length) - from) - 2, height: 4, rx: 2 }));
  const path = (key) => { let pen = 'M'; return hours.map((h, i) => { if (!Number.isFinite(h[key])) { pen = 'M'; return ''; } const p = `${pen}${x(i)} ${y(h[key])}`; pen = 'L'; return p; }).join(''); };
  root.append(make('path', { class: 'gustline', d: path('gust') }), make('path', { class: 'wind', d: path('wind') }));
  // Label by clock hour so midnight and noon always show when space is tight.
  const step = slot >= 38 ? 1 : slot >= 24 ? 2 : 3;
  hours.forEach((h, i) => {
    const cx = x(i), clock = nlTime.format(h.t), label = i === 0 || +clock.slice(0, 2) % step === 0;
    const newDay = i > 0 && nlDay.format(h.t) !== nlDay.format(hours[i - 1].t);
    root.append(make('rect', { class: `f${h.level}`, x: cx - slot / 2 + 1, y: 2, width: slot - 2, height: 26, rx: 4 }));
    if (LOOK[h.level]) root.append(make('path', { class: `i${h.level}`, d: LOOK[h.level].icon, transform: `translate(${cx - 7.2} 7.8) scale(.6)` }));
    if (slot >= 30) root.append(make('circle', { class: 'dot', cx, cy: y(h.wind), r: 4.5 }));
    root.append(make('path', { class: 'arrow', d: 'M0-7V7M-4.5 2.5L0 7L4.5 2.5', transform: `translate(${cx} ${T + H + 20}) rotate(${h.dir})` }));
    if (newDay) root.append(make('line', { class: 'day', x1: cx - slot / 2, x2: cx - slot / 2, y1: T - 10, y2: 306 }));
    // "Now" is wider than a narrow column, so its neighbour gives way.
    const crowded = i > 0 && i * slot < 38;
    if (label && !crowded) {
      if (slot >= 24) root.append(make('text', { x: cx, y: T + H + 47, 'text-anchor': 'middle' }, compass(h.dir)));
      root.append(make('text', { class: 'strong', x: cx, y: T + H + 66, 'text-anchor': 'middle' }, i ? clock.slice(0, slot < 38 ? 2 : 5) : 'Now'));
    }
    const left = hours.length - i;
    if ((i === 0 && !hours.slice(1, 4).some((n) => nlDay.format(n.t) !== nlDay.format(h.t))) || (newDay && left * slot > 60)) root.append(make('text', { class: 'strong', x: cx - slot / 2 + 4, y: T + H + 88 }, nlDay.format(h.t)));
    const hit = make('rect', { class: `hit${i === picked() ? ' on' : ''}`, x: cx - slot / 2, y: 0, width: slot, height: 310, rx: 4 });
    hit.onpointerenter = hit.onclick = () => {
      state.pick = h.t;
      root.querySelectorAll('.hit').forEach((r, k) => r.setAttribute('class', `hit${k === i ? ' on' : ''}`)); readout();
    };
    root.append(hit);
  });
  const scrolled = box.scrollLeft;
  box.setAttribute('aria-label', `Wind for the next ${hours.length} hours. The same figures are listed under Hour by hour.`);
  box.replaceChildren(root); box.scrollLeft = scrolled; readout();
}

// The hour under the pointer, or the start of the trip.
function picked() {
  const i = state.hours.findIndex((h) => h.t === state.pick);
  return i >= 0 ? i : state.plan.from;
}

function readout() {
  const h = state.hours[picked()];
  if (!h) return;
  $('readout').textContent = `${dayTime(h.t)}: ${LOOK[h.level]?.head ?? 'No data'}. ${compass(h.dir)} ${kn(h.wind)} kn (Bft ${beaufort(h.wind)}), gusts ${kn(h.gust)} kn. ${h.reasons.join('. ')}.${h.raised ? ' Raised to match live readings.' : ''}${h.dark ? ' Dark.' : ''}`;
}

function drawHours(hours) {
  const top = Math.max(30, ...hours.map((h) => Math.max(h.wind, h.gust ?? 0))), pct = (v) => `${(v / top) * 100}%`;
  let day = null;
  $('hours').replaceChildren(...hours.slice(0, state.range).flatMap((h) => {
    const row = el('div', 'hour'), look = LOOK[h.level];
    const time = el('div', 'time', nlTime.format(h.t)); if (h.dark) time.append(el('small', '', 'dark'));
    const chip = el('div', `chip ${look?.cls ?? 'none'}`); if (look) chip.append(svg(look.icon)); chip.append(look?.word ?? 'No data');
    const track = el('div', 'track'); track.setAttribute('aria-hidden', 'true');
    const bar = el('i'); bar.style.width = pct(h.wind); track.append(bar);
    for (const v of [LIMITS.idealMin, LIMITS.idealMax]) { const u = el('u'); u.style.left = pct(v); track.append(u); }
    if (Number.isFinite(h.gust)) { const g = el('b'); g.style.left = pct(h.gust); track.append(g); }
    const num = el('div', 'num'), arrow = svg('M12 3v18M6 15l6 6 6-6', 'dir'); arrow.style.transform = `rotate(${h.dir}deg)`;
    num.append(arrow, ` ${compass(h.dir)} ${kn(h.wind)} kn`, el('small', '', `gust ${kn(h.gust)}, Bft ${beaufort(h.wind)}`));
    row.append(time, chip, track, num, el('div', 'why', h.reasons.join('. ') + (h.raised ? '. Raised to match live readings' : '')));
    const today = nlDay.format(h.t), head = today === day ? [] : [el('h3', 'dayname', today)];
    day = today;
    return [...head, row];
  }));
  $('ahead').textContent = `Next ${hours.length ? Math.min(state.range, hours.length) : state.range} hours`;
  $('window').textContent = hours.length ? `${state.forecast.source}, updated ${dayTime(state.forecastAt)}.` : '';
  drawWindows(hours);
}

function drawWindows(hours) {
  const list = greenWindows(hours).map((w) => ({ t: w.start ? hours[w.start].t : null, text: `${dayTime(hours[w.start].t)} to ${nlTime.format(hours[w.start].t + w.length * HOUR)}` }));
  const box = $('windows'), key = hours.length ? JSON.stringify(list) : 'none';
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  if (!hours.length) { box.replaceChildren(); return; }
  if (!list.length) { box.replaceChildren(el('span', 'muted', `No green daylight hours in the next ${hours.length} hours`)); return; }
  box.replaceChildren(el('span', 'muted', 'Green in daylight:'), ...list.map((w) => {
    const b = el('button', '', w.text); b.title = 'Plan a trip from this time'; b.onclick = () => { setLeave(w.t); scrollTo({ top: 0, behavior: 'smooth' }); }; return b;
  }));
}

const usableModels = (now, pos) => (state.models && now - state.modelsAt < 6 * HOUR && distanceKm(state.modelsPos, pos) < 5 ? state.models : []);

// Forecasts as issued, without live readings, so the models are compared like for like.
function drawModels(judged, main, models, o) {
  const cols = judged.slice(0, state.range), { from, to } = state.plan, box = $('models');
  const names = (list) => list.map((m) => `${m.name} (${LOOK[m.level].cls})`).join(', ');
  $('models-note').textContent = !models.length ? 'The other weather models are not available right now. The colours above do not depend on them.'
    : o.base === null || !o.count ? 'There is not enough data to compare this trip.'
    : [`For your trip, KNMI's forecast is ${LOOK[o.base].cls}. ${o.same.length} of ${o.count} other models agree.`,
      o.worse.length ? `Less favourable: ${names(o.worse)}.` : '', o.better.length ? `More favourable: ${names(o.better)}.` : ''].join(' ').trim();
  box.hidden = !models.length || !cols.length;
  if (box.hidden) return;
  const head = el('tr'), corner = el('th', '', 'Wind, kn'); corner.scope = 'col'; head.append(corner);
  cols.forEach((h, i) => { const c = el('th', i >= from && i < to ? 'trip' : '', nlTime.format(h.t).slice(0, 2)); c.scope = 'col'; c.title = dayTime(h.t); head.append(c); });
  const rows = [...(main.length ? [{ name: 'KNMI', hours: main }] : []), ...models].map((m) => {
    const at = new Map(m.hours.map((h) => [h.t, h])), tr = el('tr'), name = el('th', '', m.name); name.scope = 'row'; tr.append(name);
    for (const c of cols) {
      const h = at.get(c.t), full = h && Number.isFinite(h.gust), level = full ? classify(h).level : null;
      const td = el('td', LOOK[level]?.cls ?? 'none', h ? kn(h.wind) : '–');
      td.title = h ? `${m.name}, ${dayTime(h.t)}: ${full ? LOOK[level].head : 'not rated, no gust data'}. ${compass(h.dir)} ${kn(h.wind)} kn, gusts ${kn(h.gust)} kn` : 'No data';
      tr.append(td);
    }
    return tr;
  });
  const table = $('model-table'); table.tHead.replaceChildren(head); table.tBodies[0].replaceChildren(...rows);
}

function drawStations(live, now) {
  const rows = live.near.filter((s) => s.wind || s.gust || s.wave);
  const waveOnly = live.waves && !rows.some((r) => r.code === live.waves.code);
  if (waveOnly) rows.push(live.waves);
  const cell = (m, f) => (m ? f(m.v) : '–');
  $('stations').tBodies[0].replaceChildren(...rows.map((s) => {
    const used = waveOnly && s === live.waves ? ['wave'] : ['wind', 'gust', 'wave'];
    const t = Math.max(...used.map((k) => s[k]?.t ?? 0)), age = Math.max(0, Math.round((now - t) / MIN));
    const tr = el('tr', age > LIMITS.buoyStaleMin ? 'old' : ''), name = el('td', '', s.name);
    const notes = [s.onboard ? `on board, ${state.onboard.minutes}-minute average` : `${s.km.toFixed(1)} km`];
    if (s.inland) notes.push('inland'); if (s.beyond) notes.push('nearest on the lake'); if (used.length === 1) notes.push('nearest waves');
    if (age > LIMITS.buoyStaleMin) notes.push('too old, not used');
    name.append(el('small', '', notes.join(', ')));
    const waves = el('td', '', cell(s.wave, (v) => `${v.toFixed(2)} m`)); if (s.swell) waves.append(el('small', '', `swell ${s.swell.v.toFixed(2)} m`));
    tr.append(name, el('td', '', cell(s.wind, (v) => `${kn(v)} kn`)), el('td', '', cell(s.gust, (v) => `${kn(v)} kn`)), el('td', '', cell(s.dir, compass)), waves, el('td', '', `${age} min ago`));
    return tr;
  }));
  $('live-note').textContent = live.live
    ? `Strongest reading: ${kn(live.wind)} kn${live.gust !== null ? `, gusts ${kn(live.gust)} kn` : ''}. Limits are ${LIMITS.buoyWind} kn and ${LIMITS.buoyGust} kn in gusts.`
    : 'No recent readings nearby.';
}

// ---- Squalls and NAVTEX ----------------------------------------------------

function squallTrip(squalls, start, trip) {
  const from = state.leave ?? start, hours = (squalls ?? []).filter((x) => x.t >= from && x.t < from + trip * HOUR);
  return { hours, full: hours.length === trip, level: hours.length ? Math.max(...hours.map((x) => x.risk)) : null };
}

const PHENOMENA = { onweersbuien: 'thunderstorms', windstoten: 'severe gusts', waterhozen: 'waterspouts', mist: 'fog', 'zware regen': 'heavy rain', sneeuw: 'snow', gladheid: 'ice', hitte: 'heat', kou: 'cold' };
function drawSqualls({ hours, full, level }, area, now) {
  const data = state.notices.squalls, words = ['Low', 'Possible', 'Likely'];
  $('sq-say').textContent = state.noticesOk === null ? 'Loading.' : !area ? 'There is no squall forecast for this position.'
    : level === null || (!full && level === 0) ? 'Can’t say: no recent squall forecast for this trip.'
    : [`Squalls ${SQUALL_WORDS[level]} on this trip${level && hours.some((h) => h.risk !== level) ? `, first at ${dayTime(hours.find((h) => h.risk === level).t)}` : ''}.`,
      level === 2 ? 'Expect sudden gusts well above the average wind.' : '', full ? '' : 'Part of the trip has no squall forecast.'].join(' ').trim();
  $('sq-hours').replaceChildren(...hours.map((h) => {
    const d = el('div', LOOK[h.risk].cls, nlTime.format(h.t)); d.append(el('span', '', words[h.risk])); return d;
  }));
  const notes = [];
  if (hours.some((h) => h.risk === 1 && h.model === 0)) notes.push('KNMI’s marine bulletin mentions thunder or hail, which raises the low hours to possible.');
  if (area && data) {
    const old = now - data.checked * 1000 > 25 * HOUR, active = (data.warnings ?? []).filter((w) => w.areas[area.id] && w.end * 1000 > now);
    if (!data.warnings || old) notes.push('KNMI’s colour-code warnings could not be read lately. Check them in the KNMI app.');
    else if (!active.length) notes.push(`No KNMI colour-code warning when checked ${dayTime(data.checked * 1000)}.`);
    for (const w of active) notes.push(`KNMI code ${w.areas[area.id]}: ${PHENOMENA[w.what.toLowerCase()] ?? w.what}, ${dayTime(w.start * 1000)} to ${dayTime(w.end * 1000)}.`);
    if (data.made) notes.push(`Squall forecast for ${area.name}, made ${dayTime(data.made * 1000)}.`);
  }
  $('sq-note').textContent = notes.join(' ');
}

function drawNavtex(now) {
  const n = state.notices.navtex;
  if (!n) { $('nav-say').textContent = state.noticesOk === null ? 'Loading.' : 'The NAVTEX messages did not load.'; return; }
  const heard = Date.parse(n.heard), bad = n.unreadable.length, many = n.area.length;
  $('nav-say').textContent = [now - heard > 25 * HOUR ? 'Out of date.' : '',
    many ? `${many} message${many > 1 ? 's' : ''} for the IJsselmeer or Waddenzee.` : 'No readable message for the IJsselmeer or Waddenzee.',
    `Listened up to ${dayTime(heard)}.`, bad ? `${bad} Dutch message${bad > 1 ? 's' : ''} could not be read (${n.unreadable.join(', ')}).` : ''].filter(Boolean).join(' ');
  const key = JSON.stringify([n.area, n.sea]), box = $('nav-area');
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  const item = (m) => { const li = el('li'); li.append(el('b', '', m.id), el('p', 'msg', m.text), el('small', 'muted', `Heard ${dayTime(Date.parse(m.heard))}`)); return li; };
  box.replaceChildren(...n.area.map(item));
  $('nav-sea').replaceChildren(...n.sea.map(item));
  $('nav-more').hidden = !n.sea.length;
  $('nav-sum').textContent = `Dutch North Sea messages (${n.sea.length})`;
}

// ---- Map -------------------------------------------------------------------

// Ready-made maps from Buienradar and Windy. Both get a position rounded to about 1 km.
const RADAR_WIDTH = 550; // the radar comes in a fixed size, so it is scaled to fit
const MAPS = {
  radar: { every: 5 * MIN, src: (lat, lon) => `https://gadgets.buienradar.nl/gadget/zoommap/?lat=${lat}&lng=${lon}&overname=2&zoom=8&naam=${state.mode === 'boat' ? 'Boat' : 'Lelystad'}&size=3&voor=1` },
  wind: { every: HOUR, src: (lat, lon) => `https://embed.windy.com/embed.html?type=map&location=coordinates&metricWind=kt&metricTemp=%C2%B0C&zoom=9&overlay=wind&product=ecmwf&level=surface&lat=${lat}&lon=${lon}` },
};
// Loaded again only when due, so a map does not flicker or lose its place while in use.
function drawMaps() {
  if (document.hidden) return;
  const p = position(), lat = p.lat.toFixed(2), lon = p.lon.toFixed(2), now = Date.now();
  for (const [kind, m] of Object.entries(MAPS)) {
    const last = m.drawn;
    if (last && last.mode === state.mode && now - last.at < m.every && distanceKm(last.p, p) < 5) continue;
    m.drawn = { mode: state.mode, at: now, p };
    $(`map-${kind}`).src = m.src(lat, lon);
    if (kind === 'wind') $('windy').href = `https://www.windy.com/?${lat},${lon},9`;
  }
}
const fitRadar = () => { const f = $('map-radar'); f.style.transform = `scale(${f.parentElement.clientWidth / RADAR_WIDTH})`; };

// ---- Start ----------------------------------------------------------------

const due = { models: 0, notices: 0, forecast: 0, masts: 0, posts: 0 };
async function update(force) {
  const now = Date.now(), jobs = [];
  const every = (key, ms, load) => { if (force || now - due[key] >= ms) { due[key] = now; jobs.push(load()); } };
  every('forecast', FORECAST_EVERY, loadForecast);
  every('masts', MASTS_EVERY, () => loadKnmi().then(() => { if (state.knmi.ok) state.checkedAt = Date.now(); }));
  every('posts', POSTS_EVERY, loadRws);
  every('notices', NOTICES_EVERY, loadNotices);
  if (force || now - due.models >= MODELS_EVERY) { due.models = now; loadModels().then(render); } // extra, so nothing waits for it
  if (force) jobs.push(loadOnboard());
  if (!jobs.length) return render();
  // Each source draws as soon as it arrives, so a slow one never holds up the rest.
  await Promise.all(jobs.map((p) => p.then(render)));
  state.settled = true;
  render();
}
$('mode-marina').onclick = () => setMode('marina');
$('mode-boat').onclick = () => setMode('boat');
const setRange = (h) => {
  state.range = h;
  for (const b of $('range').children) b.setAttribute('aria-pressed', +b.dataset.h === h);
  render();
};
$('range').onclick = (e) => { const h = +e.target.dataset.h; if (h) { store.set('range', h); setRange(h); } };
$('leave').onchange = () => setLeave($('leave').value ? +$('leave').value : null);
$('trip').value = store.get('trip') ?? '4';
$('trip').onchange = () => { store.set('trip', $('trip').value); state.lastLevel = null; state.worse = null; render(); };
$('sq-count').onchange = (e) => { store.set('squalls', e.target.checked ? 'on' : 'off'); state.lastLevel = null; state.worse = null; render(); };
$('marine').onchange = () => { store.set('marine', JSON.stringify({ date: nlDate(), value: $('marine').value })); render(); };
setInterval(() => update(false), 30000);
if (LOCAL) setInterval(() => loadOnboard().then(() => (state.mode === 'boat' ? moved() : render())), 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) update(false); });
addEventListener('online', () => update(true));
addEventListener('resize', () => { drawChart(); fitRadar(); });
fitRadar();
setRange([12, 24, 48].includes(+store.get('range')) ? +store.get('range') : 48);
update(true);
