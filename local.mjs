// Runs the dashboard on your laptop and adds the boat's own wind instrument.
//   node local.mjs                               dashboard only
//   node local.mjs --udp 2000                    NMEA 0183 broadcast by a gateway
//   node local.mjs --tcp 192.168.4.1:PORT        NMEA 0183 from a gateway over TCP
//   node local.mjs --signalk http://localhost:3000
import { createServer } from 'node:http';
import { createSocket } from 'node:dgram';
import { connect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { collect } from './scripts/collect.mjs';
import { Onboard, parseNmea, parseSignalK } from './onboard.mjs';

const { values: opt } = parseArgs({ options: {
  port: { type: 'string', default: '8080' }, udp: { type: 'string' }, tcp: { type: 'string' }, signalk: { type: 'string' },
} });
const boat = new Onboard();
const instrument = Boolean(opt.udp || opt.tcp || opt.signalk);
const line = (l) => boat.update(parseNmea(l), Date.now());
const say = (() => { let last; return (m) => { if (m !== last) console.log(last = m); }; })();

if (opt.udp) {
  createSocket({ type: 'udp4', reuseAddr: true }).on('message', (b) => b.toString('latin1').split(/\r?\n/).forEach(line))
    .on('error', (e) => { console.error(`UDP: ${e.message}`); process.exit(1); })
    .bind(+opt.udp, () => say(`Listening for instruments on UDP port ${opt.udp}`));
}
if (opt.tcp) {
  const i = opt.tcp.lastIndexOf(':'), host = opt.tcp.slice(0, i), port = +opt.tcp.slice(i + 1);
  if (i < 1 || !port) { console.error('Use --tcp host:port'); process.exit(1); }
  const open = () => {
    let buf = '';
    const s = connect(port, host, () => say(`Connected to instruments at ${opt.tcp}`));
    s.setTimeout(30000, () => s.destroy());
    s.on('data', (b) => { const p = (buf + b.toString('latin1')).split(/\r?\n/); buf = p.pop().slice(-1000); p.forEach(line); });
    s.on('error', (e) => say(`Instruments: ${e.message}, retrying`));
    s.on('close', () => setTimeout(open, 5000));
  };
  open();
}
if (opt.signalk) {
  const url = `${opt.signalk.replace(/\/$/, '')}/signalk/v1/api/vessels/self`;
  const poll = async () => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      boat.update(parseSignalK(await r.json(), Date.now()), Date.now());
      say('Connected to Signal K');
    } catch (e) { say(`Signal K: ${e.message}, retrying`); }
    setTimeout(poll, 1000);
  };
  poll();
}

let cache = null, pending = null;
const buoys = async () => {
  if (cache && Date.now() - cache.generated < 5 * 60000) return cache;
  pending ??= collect().then((d) => (cache = d)).finally(() => { pending = null; });
  return pending;
};

const FILES = { '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/rules.js': ['rules.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/boat.jpg': ['boat.jpg', 'image/jpeg'], '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'] };

createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (path === '/api/onboard') return json(200, instrument ? boat.summary(Date.now()) : { state: 'off' });
  if (path === '/api/buoys') return buoys().then((d) => json(200, d), (e) => json(502, { error: e.message }));
  if (!FILES[path]) return json(404, { error: 'Not found' });
  const [name, type] = FILES[path];
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
  res.end(await readFile(new URL(name, import.meta.url)));
}).on('error', (e) => { console.error(e.message); process.exit(1); })
  .listen(+opt.port, '127.0.0.1', () => console.log(`Open http://localhost:${opt.port}`));
