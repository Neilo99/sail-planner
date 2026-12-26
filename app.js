import { LIMITS, GREEN, ORANGE, RED, beaufort, compass, sector, distanceKm, summariseBuoys, judge, bestWindow } from './rules.js';

const MARINA = { lat: 52.533, lon: 5.442 };
const OPEN_LAKE = { lat: 52.6, lon: 5.48 }; // IJsselmeer, about 8 km out: rougher than the harbour forecast
const KN = 1.943844, MIN = 60000, HOUR = 60 * MIN, FORECAST_EVERY = 10 * MIN, MASTS_EVERY = 2 * MIN, POSTS_EVERY = 5 * MIN;
const INLAND = new Set([6269, 6273, 6249]); // Lelystad airport, Marknesse, Berkhout
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
const $ = (id) => document.getElementById(id);

const state = {
  mode: 'marina', gps: null, gpsError: null, watch: null,
  forecast: null, forecastAt: 0, forecastPos: null, forecastError: null,
  knmi: { list: [], ok: false }, rws: { list: [], ok: false }, onboard: { state: 'off' },
  lastLevel: null, worse: null, pick: 0, hours: [],
};

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private browsing */ } },
};
const nlTime = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit' });
const nlDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' }).format(new Date());

async function getJson(url, headers) {
  const r = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

// ---- Forecast -------------------------------------------------------------

async function openMeteo(points) {
  const q = new URLSearchParams({
    latitude: points.map((p) => p.lat.toFixed(2)).join(','), longitude: points.map((p) => p.lon.toFixed(2)).join(','),
    hourly: 'wind_speed_10m,wind_direction_10m,wind_gusts_10m,is_day',
    wind_speed_unit: 'kn', timeformat: 'unixtime', forecast_hours: '14', models: 'knmi_seamless',
  });
  const j = await getJson(`https://api.open-meteo.com/v1/forecast?${q}`);
  const places = (Array.isArray(j) ? j : [j]).map((p) => p.hourly);
  const hours = places[0].time.map((t, i) => {
    // Use whichever place has the stronger wind, and the higher gust of the two.
    const at = places.map((h) => ({ wind: h.wind_speed_10m[i], dir: h.wind_direction_10m[i], gust: h.wind_gusts_10m[i] }))
      .filter((x) => Number.isFinite(x.wind) && Number.isFinite(x.dir));
    if (!at.length) return null;
    const top = at.reduce((a, b) => (b.wind > a.wind ? b : a));
    const gusts = at.map((x) => x.gust).filter(Number.isFinite);
    return { t: t * 1000, wind: top.wind, dir: top.dir, gust: gusts.length ? Math.max(...gusts) : null, dark: places[0].is_day[i] === 0 };
  }).filter(Boolean);
  if (hours.length < 12) throw new Error('Incomplete forecast');
  return { hours, main: true, source: 'KNMI model via Open-Meteo' };
}

// Backup. It has no gusts here, so it can never give a green hour.
async function metNorway(p) {
  const j = await getJson(`https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=${p.lat.toFixed(2)}&lon=${p.lon.toFixed(2)}`);
  const hours = j.properties.timeseries.map((x) => {
    const d = x.data.instant.details;
    return { t: Date.parse(x.time), wind: d.wind_speed * KN, dir: d.wind_from_direction,
      gust: Number.isFinite(d.wind_speed_of_gust) ? d.wind_speed_of_gust * KN : null,
      dark: (x.data.next_1_hours?.summary?.symbol_code ?? '').endsWith('_night') };
  }).slice(0, 14);
  return { hours, source: 'MET Norway backup, without gusts' };
}

async function loadForecast() {
  const p = position();
  const points = state.mode === 'marina' ? [MARINA, OPEN_LAKE] : [p];
  try {
    let f;
    try { f = await openMeteo(points); } catch (e) {
      // A recent KNMI forecast with gusts beats a fresh backup without them.
      const near = state.forecastPos && distanceKm(state.forecastPos, p) < 5;
      if (near && state.forecast.main && Date.now() - state.forecastAt < 2 * HOUR) throw e;
      f = await metNorway(points.at(-1));
    }
    Object.assign(state, { forecast: f, forecastAt: Date.now(), forecastPos: p, forecastError: null });
  } catch (e) { state.forecastError = e.message; }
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
  loadForecast().then(render);
  render();
}

let moving = false;
async function moved() {
  if (!moving && state.forecastPos && distanceKm(state.forecastPos, position()) > 2) {
    moving = true; await loadForecast(); moving = false;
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
  const usable = state.forecast && now - state.forecastAt < 6 * HOUR;
  const hours = usable ? judge(state.forecast.hours.filter((h) => h.t >= start).slice(0, 12), live, { marineFive: marine === 'five' }) : [];
  const trip = +$('trip').value;

  const fix = boat && boatFix();
  $('place').textContent = !boat ? 'Harbour and open lake 8 km out, whichever is windier'
    : fix ? `Boat at ${fix.lat.toFixed(3)} N, ${fix.lon.toFixed(3)} E from ${fix.from}` : `${state.gpsError ?? 'Finding your position'}. Showing Deko Marina.`;

  state.hours = hours;
  $('updated').textContent = state.checkedAt ? `Updates by itself. Live wind checked ${nlTime.format(state.checkedAt)}.` : '';
  verdict(hours, trip, live);
  alerts({ live, marine, fix, boat, now, plan: hours.slice(0, trip) });
  drawTiles(live, now);
  drawChart();
  drawHours(hours);
  drawStations(live, now);
}

function verdict(hours, trip, live) {
  const box = $('verdict'), plan = hours.slice(0, trip);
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
  $('v-why').textContent = level === GREEN ? `${worst.reasons[0]} for the next ${trip} hours.`
    : `${worst === plan[0] ? 'Now' : `From ${nlTime.format(worst.t)}`}: ${worst.reasons.join('. ')}.`;
  $('v-tip').textContent = level !== RED && sector(plan[0].dir) === 'good' && plan[0].wind >= LIMITS.idealMin
    ? 'Offshore wind: rougher further out, and the way home is upwind. Reef early.' : '';
  if (!state.settled) return; // first load: the sources arrive one by one
  if (state.lastLevel !== null && level > state.lastLevel) {
    state.worse = `Changed from ${LOOK[state.lastLevel].cls} to ${look.cls} at ${nlTime.format(Date.now())}`;
    navigator.vibrate?.([300, 150, 300]);
  } else if (state.lastLevel !== null && level < state.lastLevel) state.worse = null;
  state.lastLevel = level;
}

function alerts({ live, marine, fix, boat, now, plan }) {
  const a = [];
  if (state.worse) a.push(state.worse);
  if (!live.lake && (state.knmi.ok || state.rws.ok)) a.push('No live wind from the lake right now. The colour rests on the forecast.');
  if (!state.knmi.ok && !state.rws.ok && state.forecastAt) a.push('Live readings could not be loaded. The colour rests on the forecast.');
  if (state.forecastError && state.forecast) a.push(`Forecast not updated since ${nlTime.format(state.forecastAt)}`);
  if (state.forecast?.source.startsWith('MET')) a.push('Backup forecast in use. It has no gusts, so no hour can turn green.');
  if (fix && now - fix.t > 5 * MIN) a.push(`Your position is ${Math.round((now - fix.t) / MIN)} minutes old`);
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
  const tiles = [
    ['Wind now', w ? `${kn(live.wind)} kn` : '–', w ? `Bft ${beaufort(live.wind)}, ${live.windAt}, ${ago(w)}` : 'No live reading', live.wind > LIMITS.buoyWind],
    ['Gusts now', g ? `${kn(live.gust)} kn` : '–', g ? `${live.gustAt}, ${ago(g)}` : 'No live reading', live.gust > LIMITS.buoyGust],
    ['From', live.dir !== null ? compass(live.dir) : '–', live.dir !== null ? { good: 'Offshore, flatter water', southwest: 'Partly sheltered', west: 'Less shelter', north: 'Onshore, lee shore' }[sector(live.dir)] : 'No live reading'],
    ['Waves', wave ? `${wave.wave.v.toFixed(2)} m` : '–', wave ? `${wave.swell ? `Swell ${wave.swell.v.toFixed(2)} m, ` : ''}${wave.name}, ${wave.km.toFixed(0)} km away, ${ago(wave.wave)}` : 'No live reading'],
  ];
  $('tiles').replaceChildren(...tiles.map(([name, big, note, over]) => {
    const d = el('div', over ? 'over' : ''), dd = el('dd', 'big', big);
    d.append(el('dt', '', over ? `${name}: over limit` : name), dd, el('small', '', note)); return d;
  }));
}

function drawChart() {
  const hours = state.hours, box = $('chart'), W = box.clientWidth;
  if (!hours.length || !W) { box.replaceChildren(); $('readout').textContent = ''; return; }
  const L = 30, R = 6, T = 46, H = 170, slot = (W - L - R) / hours.length;
  const top = Math.max(25, Math.ceil((Math.max(...hours.map((h) => Math.max(h.wind, h.gust ?? 0))) + 3) / 5) * 5);
  const x = (i) => L + slot * (i + 0.5), y = (v) => T + H - (v / top) * H;
  const make = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); if (text !== undefined) e.textContent = text; return e; };
  const root = make('svg', { viewBox: `0 0 ${W} 290`, height: 290 });
  root.append(make('rect', { class: 'band', x: L, width: W - L - R, y: y(LIMITS.idealMax), height: y(LIMITS.idealMin) - y(LIMITS.idealMax) }));
  for (let v = 0; v <= top; v += 5) {
    root.append(make('line', { class: 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    if (v % 10 === 0) root.append(make('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, v));
  }
  root.append(make('text', { x: 0, y: T - 8 }, 'kn'));
  const path = (key) => { let pen = 'M'; return hours.map((h, i) => { if (!Number.isFinite(h[key])) { pen = 'M'; return ''; } const p = `${pen}${x(i)} ${y(h[key])}`; pen = 'L'; return p; }).join(''); };
  root.append(make('path', { class: 'gustline', d: path('gust') }), make('path', { class: 'wind', d: path('wind') }));
  hours.forEach((h, i) => {
    const cx = x(i), sparse = slot < 38 && i % 2;
    root.append(make('rect', { class: `f${h.level}`, x: cx - slot / 2 + 1, y: 2, width: slot - 2, height: 26, rx: 4 }));
    if (LOOK[h.level]) root.append(make('path', { class: `i${h.level}`, d: LOOK[h.level].icon, transform: `translate(${cx - 8} 7) scale(.67)` }));
    root.append(make('circle', { class: 'dot', cx, cy: y(h.wind), r: 4.5 }));
    root.append(make('path', { class: 'arrow', d: 'M0-8V8M-5 3L0 8L5 3', transform: `translate(${cx} ${T + H + 20}) rotate(${h.dir})` }));
    if (!sparse) {
      root.append(make('text', { x: cx, y: T + H + 47, 'text-anchor': 'middle' }, compass(h.dir)));
      root.append(make('text', { class: 'strong', x: cx, y: T + H + 66, 'text-anchor': 'middle' }, i ? nlTime.format(h.t).slice(0, slot < 38 ? 2 : 5) : 'Now'));
    }
    const hit = make('rect', { class: `hit${i === state.pick ? ' on' : ''}`, x: cx - slot / 2, y: 0, width: slot, height: 290, rx: 4 });
    hit.onpointerenter = hit.onclick = () => {
      state.pick = i;
      root.querySelectorAll('.hit').forEach((r, k) => r.setAttribute('class', `hit${k === i ? ' on' : ''}`)); readout();
    };
    root.append(hit);
  });
  box.setAttribute('aria-label', `Wind for the next ${hours.length} hours. The same figures are listed under Hour by hour.`);
  box.replaceChildren(root); readout();
}

function readout() {
  const h = state.hours[state.pick] ?? state.hours[0];
  if (!h) return;
  $('readout').textContent = `${nlTime.format(h.t)}: ${LOOK[h.level]?.head ?? 'No data'}. ${compass(h.dir)} ${kn(h.wind)} kn (Bft ${beaufort(h.wind)}), gusts ${kn(h.gust)} kn. ${h.reasons.join('. ')}.${h.raised ? ' Raised to match live readings.' : ''}${h.dark ? ' Dark.' : ''}`;
}

function drawHours(hours) {
  const top = Math.max(30, ...hours.map((h) => Math.max(h.wind, h.gust ?? 0))), pct = (v) => `${(v / top) * 100}%`;
  $('hours').replaceChildren(...hours.map((h) => {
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
    return row;
  }));
  const w = bestWindow(hours), text = !hours.length ? '' : w ? `Best daylight window: ${nlTime.format(hours[w.start].t)} to ${nlTime.format(hours[w.start].t + w.length * HOUR)}. ` : 'No green daylight hours. ';
  $('window').textContent = hours.length ? `${text}${state.forecast.source}, updated ${nlTime.format(state.forecastAt)}.` : '';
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

// ---- Start ----------------------------------------------------------------

const due = { forecast: 0, masts: 0, posts: 0 };
async function update(force) {
  const now = Date.now(), jobs = [];
  const every = (key, ms, load) => { if (force || now - due[key] >= ms) { due[key] = now; jobs.push(load()); } };
  every('forecast', FORECAST_EVERY, loadForecast);
  every('masts', MASTS_EVERY, () => loadKnmi().then(() => { if (state.knmi.ok) state.checkedAt = Date.now(); }));
  every('posts', POSTS_EVERY, loadRws);
  if (force) jobs.push(loadOnboard());
  if (!jobs.length) return render();
  // Each source draws as soon as it arrives, so a slow one never holds up the rest.
  await Promise.all(jobs.map((p) => p.then(render)));
  state.settled = true;
  render();
}
$('mode-marina').onclick = () => setMode('marina');
$('mode-boat').onclick = () => setMode('boat');
$('trip').value = store.get('trip') ?? '4';
$('trip').onchange = () => { store.set('trip', $('trip').value); state.lastLevel = null; state.worse = null; render(); };
$('marine').onchange = () => { store.set('marine', JSON.stringify({ date: nlDate(), value: $('marine').value })); render(); };
setInterval(() => update(false), 30000);
if (LOCAL) setInterval(() => loadOnboard().then(() => (state.mode === 'boat' ? moved() : render())), 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) update(false); });
addEventListener('online', () => update(true));
addEventListener('resize', drawChart);
update(true);
