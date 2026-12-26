// Collects wind and wave readings around the IJsselmeer and Markermeer from Rijkswaterstaat.
// Their service refuses calls from web pages, so this runs in GitHub Actions or in local.mjs.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const API = 'https://ddapi20-waterwebservices.rijkswaterstaat.nl';
const BOX = { south: 52.25, north: 53.12, west: 4.95, east: 5.95 };
const KN = 1.943844;
const MAX_AGE_H = 3;
const CODES = ['WINDSHD', 'WINDST', 'WINDRTG', 'Hm0', 'HTE3'];
// KNMI masts: the page reads these from Buienradar, which is fresher and has gusts.
const KNMI = new Set(['houtribdijk.ijsselmeer', 'wijdenes', 'berkhout', 'marknesse', 'stavoren.ijsselmeer', 'lelystad.vliegveld']);

async function post(path, body) {
  const r = await fetch(API + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90000),
  });
  if (r.status === 204) return {};
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}

export async function findStations() {
  const c = await post('/METADATASERVICES/OphalenCatalogus', { CatalogusFilter: { Grootheden: true, ProcesTypes: true } });
  const wanted = new Set(c.AquoMetadataLijst.filter((m) => CODES.includes(m.Grootheid?.Code)).map((m) => m.AquoMetadata_MessageID));
  const ids = new Set(c.AquoMetadataLocatieLijst.filter((x) => wanted.has(x.AquoMetaData_MessageID)).map((x) => x.Locatie_MessageID));
  return c.LocatieLijst.filter((l) => ids.has(l.Locatie_MessageID) && !KNMI.has(l.Code) &&
    l.Lat > BOX.south && l.Lat < BOX.north && l.Lon > BOX.west && l.Lon < BOX.east).map((l) => l.Code);
}

// Some gust series are filed under the wind-speed code; only the method text tells them apart.
export function kindOf(meta) {
  const code = meta.Grootheid?.Code;
  const text = `${meta.WaardeBepalingsMethode?.Omschrijving ?? ''} ${meta.Parameter_Wat_Omschrijving ?? ''}`.toLowerCase();
  if (code === 'WINDST' || (code === 'WINDSHD' && text.includes('windstoot'))) return 'gust';
  return { WINDSHD: 'wind', WINDRTG: 'dir', Hm0: 'wave', HTE3: 'swell' }[code] ?? null;
}

const RANGE = { wind: [0, 60], gust: [0, 80], dir: [0, 360], wave: [0, 500], swell: [0, 500] };

export function toStations(list, now) {
  const out = new Map();
  for (const w of list) {
    if (w.AquoMetadata.ProcesType && w.AquoMetadata.ProcesType !== 'meting') continue;
    const kind = kindOf(w.AquoMetadata);
    if (!kind) continue;
    for (const m of w.MetingenLijst ?? []) {
      const raw = m.Meetwaarde?.Waarde_Numeriek, t = Date.parse(m.Tijdstip);
      if (!Number.isFinite(raw) || raw < RANGE[kind][0] || raw > RANGE[kind][1]) continue;
      if (!(now - t <= MAX_AGE_H * 36e5) || m.WaarnemingMetadata?.Kwaliteitswaardecode === '99') continue;
      const v = kind === 'dir' ? raw : kind === 'wave' || kind === 'swell' ? raw / 100 : raw * KN;
      const s = out.get(w.Locatie.Code) ?? { code: w.Locatie.Code, name: w.Locatie.Naam, lat: w.Locatie.Lat, lon: w.Locatie.Lon };
      const old = s[kind];
      // Newest wins; for the same moment (measured at different heights) take the stronger.
      if (!old || t > old.t || (t === old.t && v > old.v)) s[kind] = { v: Math.round(v * 100) / 100, t };
      out.set(s.code, s);
    }
  }
  return [...out.values()];
}

let codes = null;
export async function collect() {
  codes ??= await findStations();
  if (!codes.length) { codes = null; throw new Error('No stations found in the catalogue'); }
  const r = await post('/ONLINEWAARNEMINGENSERVICES/OphalenLaatsteWaarnemingen', {
    AquoPlusWaarnemingMetadataLijst: CODES.map((Code) => ({ AquoMetadata: { Grootheid: { Code } } })),
    LocatieLijst: codes.map((Code) => ({ Code })),
  });
  return { generated: Date.now(), source: 'Rijkswaterstaat', stations: toStations(r.WaarnemingenLijst ?? [], Date.now()) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const data = await collect();
  if (!data.stations.length) throw new Error('No recent readings returned');
  await writeFile(process.argv[2] ?? 'buoys.json', JSON.stringify(data));
  console.log(`${data.stations.length} stations: ${data.stations.map((s) => s.code).join(', ')}`);
}
