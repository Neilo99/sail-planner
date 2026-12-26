import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNmea, parseSignalK, groundWind, Onboard } from '../onboard.mjs';
import { kindOf, toStations } from '../scripts/collect.mjs';

const nmea = (b) => { let c = 0; for (const x of b) c ^= x.charCodeAt(0); return `$${b}*${c.toString(16).padStart(2, '0').toUpperCase()}`; };
const near = (a, b, e = 0.1) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);

test('NMEA wind, heading and position', () => {
  assert.deepEqual(parseNmea(nmea('IIMWV,045.0,R,12.0,N,A')), { awa: 45, aws: 12 });
  near(parseNmea(nmea('IIMWV,045.0,R,10.0,M,A')).aws, 19.44);
  assert.equal(parseNmea(nmea('IIMWV,045.0,R,12.0,N,V')), null);
  assert.equal(parseNmea(nmea('IIMWV,,R,,N,A')), null);
  assert.equal(parseNmea('$IIMWV,045.0,R,12.0,N,A*00'), null);
  const r = parseNmea(nmea('GPRMC,120000,A,5231.980,N,00526.520,E,5.0,090.0,261226,,,A'));
  near(r.lat, 52.533, 0.001); near(r.lon, 5.442, 0.001); assert.equal(r.sog, 5);
});
test('boat speed is removed from apparent wind', () => {
  // Motoring north at 6 kn into a 12 kn northerly reads 18 kn on the instrument.
  const up = groundWind({ aws: 18, awa: 0, hdg: 0, sog: 6, cog: 0 }); near(up.speed, 12); near(up.dir % 360, 0);
  const down = groundWind({ aws: 6, awa: 180, hdg: 0, sog: 6, cog: 0 }); near(down.speed, 12); near(down.dir, 180);
  const beam = groundWind({ aws: Math.hypot(10, 5), awa: Math.atan2(10, 5) * 180 / Math.PI, hdg: 0, sog: 5, cog: 0 });
  near(beam.speed, 10); near(beam.dir, 90);
});
test('apparent wind alone is not used while moving or with unknown speed', () => {
  assert.equal(groundWind({ aws: 18, awa: 0 }), null);
  assert.equal(groundWind({ aws: 18, awa: 0, sog: 1.5, cog: 0 }), null);
  assert.equal(groundWind({ aws: 9, awa: 0, sog: 0.1 }).speed, 9);
});
test('10-minute mean and 3-second gust', () => {
  const b = new Onboard(); let t = 1e12;
  assert.equal(b.summary(t).state, 'none');
  for (let i = 0; i < 300; i++, t += 1000) {
    b.update({ sog: 0, hdg: 90 }, t); b.update({ aws: i >= 200 && i < 206 ? 20 : i === 100 ? 60 : 10, awa: 45 }, t);
    if (i === 30) assert.equal(b.summary(t).state, 'warming');
  }
  const s = b.summary(t - 1000);
  assert.equal(s.state, 'live'); near(s.wind.v, 10.37); near(s.dir.v, 135);
  near(s.gust.v, 26.7, 0.1);
  assert.equal(b.summary(t + 60000).state, 'none');
});
test('Signal K values are converted and stale ones dropped', () => {
  const now = Date.parse('2026-12-26T12:00:05Z'), v = (value, timestamp = '2026-12-26T12:00:04Z') => ({ value, timestamp });
  const o = parseSignalK({ environment: { wind: { speedApparent: v(5), angleApparent: v(-Math.PI / 4) } },
    navigation: { headingTrue: v(0, '2026-12-26T11:00:00Z') } }, now);
  near(o.aws, 9.72); near(o.awa, -45); assert.equal('hdg' in o, false);
});
test('gusts filed as wind speed are recognised', () => {
  const meta = (code, text) => ({ Grootheid: { Code: code }, WaardeBepalingsMethode: { Omschrijving: text }, ProcesType: 'meting' });
  assert.equal(kindOf(meta('WINDSHD', '3 sec max windstoot afgelopen 10 min')), 'gust');
  assert.equal(kindOf(meta('WINDSHD', '10 minuut scalair gemiddelde')), 'wind');
  const now = Date.parse('2026-12-26T12:00:00Z');
  const row = (m, v, t = '2026-12-26T12:50:00.000+01:00') => ({ AquoMetadata: m, Locatie: { Code: 'a', Naam: 'A', Lat: 52.6, Lon: 5.4 }, MetingenLijst: [{ Tijdstip: t, Meetwaarde: { Waarde_Numeriek: v } }] });
  const [s] = toStations([row(meta('WINDSHD', 'windstoot'), 10), row(meta('WINDSHD', 'gem'), 5), row(meta('Hm0', ''), 35),
    row(meta('WINDSHD', 'gem'), 9, '1995-12-19T11:00:00.000+01:00'), row(meta('WINDRTG', ''), 999999999)], now);
  near(s.gust.v, 19.44); near(s.wind.v, 9.72); assert.equal(s.wave.v, 0.35); assert.equal(s.dir, undefined);
});
