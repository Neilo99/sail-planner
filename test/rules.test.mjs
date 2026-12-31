import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, isDark, sector, beaufort, compass, summariseBuoys, judge, greenWindows, compareModels, distanceKm, squallArea, squallHours, GREEN, ORANGE, RED } from '../rules.js';

const lvl = (wind, gust, dir) => classify({ wind, gust, dir }).level;
const NOW = 1.8e12, pos = { lat: 52.533, lon: 5.442 };
const m = (v, min = 5) => ({ v, t: NOW - min * 60000 });
const st = (o) => ({ code: 'x', name: 'X', lat: 52.55, lon: 5.44, ...o });
const hrs = (wind = 10, gust = 14, dir = 135) => Array.from({ length: 12 }, (_, i) => ({ t: NOW + i * 36e5, wind, gust, dir }));

test('novice range from E, SE, S is green', () => {
  for (const d of [90, 135, 180]) for (const w of [8, 11, 14]) assert.equal(lvl(w, 17, d), GREEN);
});
test('SW is green up to 14, orange above', () => {
  assert.equal(lvl(14, 17, 225), GREEN); assert.equal(lvl(15, 17, 225), ORANGE);
});
test('NW to NE is never green, red above 12', () => {
  for (const d of [315, 0, 360, 45]) { assert.equal(lvl(12, 15, d), ORANGE); assert.equal(lvl(12.5, 15, d), RED); }
});
test('steady 17 is red from anywhere', () => {
  for (let d = 0; d < 360; d += 15) assert.equal(lvl(17, 17.5, d), RED);
});
test('gusts and light wind', () => {
  assert.equal(lvl(12, 18, 135), ORANGE); assert.equal(lvl(12, 22, 135), RED); assert.equal(lvl(5, 7, 135), ORANGE);
});
test('missing data is never green', () => {
  assert.equal(lvl(undefined, 10, 135), null); assert.equal(lvl(10, undefined, 135), ORANGE); assert.equal(lvl(10, 12, null), null);
});
test('sector, compass and Beaufort', () => {
  assert.equal(sector(270), 'west'); assert.equal(sector(-10), 'north'); assert.equal(compass(359), 'N');
  assert.deepEqual([0, 8, 14, 16, 17, 22].map(beaufort), [0, 3, 4, 4, 5, 6]);
});
test('buoys: radius, staleness and strongest reading', () => {
  assert.equal(summariseBuoys([st({ lat: 52.85, wind: m(30) })], pos, NOW).live, false);
  assert.equal(summariseBuoys([st({ wind: m(30, 90) })], pos, NOW).live, false);
  const b = summariseBuoys([st({ wind: m(9) }), st({ name: 'Y', wind: m(12), gust: m(16) })], pos, NOW);
  assert.equal(b.wind, 12); assert.equal(b.windAt, 'Y'); assert.equal(b.breach, false);
});
test('buoy limits are 15 mean and 18 gust', () => {
  const br = (w, g) => summariseBuoys([st({ wind: m(w), gust: m(g) })], pos, NOW).breach;
  assert.equal(br(15, 18), false); assert.equal(br(15.1, 16), true); assert.equal(br(12, 18.1), true);
});
test('a breach changes the colour now, then fades', () => {
  const b = summariseBuoys([st({ wind: m(15.5), gust: m(17) })], pos, NOW);
  const j = judge(hrs(), b);
  assert.ok(j[0].level >= ORANGE && j[2].level >= ORANGE); assert.equal(j[11].level, GREEN);
  assert.equal(judge(hrs(15, 17), b)[0].level, RED, 'orange goes to red');
});
test('buoys at 17 steady is red', () => {
  assert.equal(judge(hrs(), summariseBuoys([st({ wind: m(17) })], pos, NOW))[0].level, RED);
});
test('calm buoys never improve the forecast', () => {
  assert.equal(judge(hrs(18, 24), summariseBuoys([st({ wind: m(5), gust: m(6) })], pos, NOW))[0].level, RED);
});
test('measured direction can worsen the current hour', () => {
  assert.equal(judge(hrs(13, 16), summariseBuoys([st({ wind: m(13), dir: m(0) })], pos, NOW))[0].level, RED);
});
test('marine forecast of 5 turns the next 24 hours red', () => {
  const two = Array.from({ length: 48 }, (_, i) => ({ t: NOW + i * 36e5, wind: 10, gust: 14, dir: 135 }));
  const j = judge(two, { live: false }, { marineFive: true });
  assert.ok(j.slice(0, 24).every((h) => h.level === RED)); assert.ok(j.slice(24).every((h) => h.level === GREEN));
});
test('live readings never reach beyond six hours', () => {
  const two = Array.from({ length: 48 }, (_, i) => ({ t: NOW + i * 36e5, wind: 10, gust: 14, dir: 135 }));
  const j = judge(two, summariseBuoys([st({ wind: m(25), gust: m(30), dir: m(0) })], pos, NOW));
  assert.equal(j[0].level, RED); assert.ok(j.slice(6).every((h) => h.level === GREEN && h.wind === 10));
});
test('green windows skip dark and non-green hours', () => {
  const j = hrs().map((h, i) => ({ ...h, level: i === 6 ? ORANGE : GREEN, dark: i < 3 }));
  assert.deepEqual(greenWindows(j), [{ start: 3, length: 3 }, { start: 7, length: 5 }]);
  assert.deepEqual(greenWindows([]), []);
});
test('distance', () => assert.ok(Math.abs(distanceKm({ lat: 52, lon: 5 }, { lat: 53, lon: 5 }) - 111.2) < 0.5));
test('an inland or onboard reading does not replace the lake mast', () => {
  const lake = st({ name: 'Mast', lat: 52.65, wind: m(20) });
  for (const o of [{ inland: true }, { onboard: true }]) {
    const b = summariseBuoys([st({ ...o, wind: m(9) }), lake], pos, NOW);
    assert.equal(b.wind, 20); assert.equal(b.near.find((s) => s.name === 'Mast').beyond, true);
  }
  assert.equal(summariseBuoys([st({ wind: m(9) }), lake], pos, NOW).wind, 9);
});
test('a nearby post without gusts does not hide the nearest gust reading', () => {
  const b = summariseBuoys([st({ name: 'Post', lat: 52.63, wind: m(19) }), st({ name: 'Mast', lat: 52.65, wind: m(22), gust: m(28) })], pos, NOW);
  assert.equal(b.wind, 22); assert.equal(b.gust, 28);
});
test('above 12 kn from WNW through N to ENE edges is red, forecast or measured', () => {
  for (let d = 0; d < 360; d++) {
    const north = d >= 292.5 || d < 67.5;
    assert.equal(lvl(12.1, 15, d) === RED, north, `forecast ${d}`);
    const j = judge(hrs(12.5, 15, 135), summariseBuoys([st({ wind: m(12.5), gust: m(15), dir: m(d) })], pos, NOW));
    for (const i of [0, 1, 2]) assert.equal(j[i].level === RED, north, `measured ${d}, hour ${i}`);
    assert.equal(j[3].level, GREEN);
  }
});
test('sunrise and sunset at Lelystad, within 6 minutes', () => {
  // Almanac times (UTC) for about 52.5 N, 5.4 E.
  for (const [rise, set] of [['2026-12-21T07:47Z', '2026-12-21T15:28Z'], ['2026-06-21T03:17Z', '2026-06-21T20:03Z']]) {
    const r = Date.parse(rise), s = Date.parse(set), six = 6 * 60000;
    assert.equal(isDark(r - six, pos), true); assert.equal(isDark(r + six, pos), false);
    assert.equal(isDark(s - six, pos), false); assert.equal(isDark(s + six, pos), true);
  }
});

test('model comparison: agreement, worse, and missing data left out', () => {
  const end = NOW + 4 * 36e5, noGust = hrs().map((h, i) => (i === 2 ? { ...h, gust: null } : h));
  const o = compareModels(hrs(), [{ name: 'same', hours: hrs(12) }, { name: 'north', hours: hrs(14, 17, 0) }, { name: 'gap', hours: noGust }, { name: 'short', hours: hrs().slice(0, 3) }], NOW, end);
  assert.equal(o.base, GREEN); assert.equal(o.count, 2);
  assert.deepEqual(o.same.map((x) => x.name), ['same']); assert.deepEqual(o.worse, [{ name: 'north', level: RED }]);
  const none = compareModels([], [{ name: 'a', hours: hrs(20) }], NOW, end);
  assert.equal(none.base, null); assert.equal(none.worse.length, 0);
  assert.equal(compareModels(hrs(), [{ name: 'a', hours: hrs() }], 0, 0).count, 0);
});
const T0 = 1.8e12 - (1.8e12 % 36e5), S0 = T0 / 1000;
const squallData = (levels, extra = {}) => ({ made: S0 - 3600, checked: S0, warnings: [], areas: { 'ijs-south': levels.map((l, i) => [S0 + i * 3600, l, 25, 'I']) }, ...extra });
const south = squallArea(pos);
const risks = (d, b = null, now = T0) => squallHours(d, b, south, now)?.map((x) => x.risk) ?? null;
test('squalls: possible is orange, likely is red, and they never improve a colour', () => {
  const calm = Array.from({ length: 3 }, (_, i) => ({ t: T0 + i * 36e5, wind: 10, gust: 14, dir: 135 }));
  const map = new Map(squallHours(squallData([0, 1, 2]), null, south, T0).map((x) => [x.t, x.risk]));
  assert.deepEqual(judge(calm, null, { squalls: map }).map((h) => h.level), [GREEN, ORANGE, RED]);
  assert.deepEqual(judge(calm, null, { squalls: map })[2].reasons, ['Squalls likely']);
  assert.deepEqual(judge(calm, null).map((h) => h.level), [GREEN, GREEN, GREEN]);
  const rough = judge(calm.map((h) => ({ ...h, wind: 20, gust: 25 })), null, { squalls: map });
  assert.deepEqual(rough.map((h) => h.level), [RED, RED, RED]);
  assert.ok(!rough[1].reasons.includes('Squalls possible') && rough[2].reasons.includes('Squalls likely'));
});
test('squalls: bulletin raises to possible, a storm warning to likely, old data gives nothing', () => {
  const iso = (h) => new Date(T0 + h * 36e5).toISOString();
  const bulletin = { periods: [{ from: iso(1), to: iso(2), areas: [{ text: 'showers, risk of hail' }] }] };
  assert.deepEqual(risks(squallData([0, 0, 0]), bulletin), [0, 1, 0]);
  const warn = (what) => squallData([0, 0, 0], { warnings: [{ what, start: S0 + 7200, end: S0 + 9000, areas: { 'ijs-south': 'yellow' } }] });
  assert.deepEqual(risks(warn('onweersbuien')), [0, 0, 2]);
  assert.deepEqual(risks(warn('mist')), [0, 0, 0]);
  assert.equal(risks(squallData([0]), null, T0 + 25 * 36e5), null);
  assert.equal(risks(undefined), null);
});
test('squall area: nearest one, none far away', () => {
  assert.equal(south.id, 'ijs-south'); assert.equal(squallArea({ lat: 53.2, lon: 5.4 }).id, 'wadden'); assert.equal(squallArea({ lat: 51.9, lon: 4.4 }), null);
});
