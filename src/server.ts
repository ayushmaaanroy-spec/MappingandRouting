import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { buildGraph } from './graph/extract.ts';
import { loadOrBuild } from './graph/store.ts';
import { Csr } from './graph/csr.ts';
import { TurnTable, isUTurn } from './graph/restrictions.ts';
import { expand } from './graph/expanded.ts';
import { loadOrContract } from './route/ch_store.ts';
import { TurnAwareRouter } from './route/ch_turn.ts';
import { buildInstructions } from './route/instructions.ts';
import { parseLatLon, toFixed, toDeg } from './util/geo.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

const MAX_SEGMENTS = 90_000;

// A road can cross the window without having a junction in it, so roads that
// start this far outside are checked too.
const MARGIN = toFixed(0.05);

function speedFloorFor(spanLon: number): number {
  if (spanLon > 6) return 95;
  if (spanLon > 3) return 80;
  if (spanLon > 1.5) return 60;
  if (spanLon > 0.6) return 45;
  if (spanLon > 0.25) return 35;
  if (spanLon > 0.08) return 25;
  return 0;
}

interface Box { minLat: number; minLon: number; maxLat: number; maxLon: number }

function boxOf(shape: number[]): Box {
  const box = { minLat: Infinity, minLon: Infinity, maxLat: -Infinity, maxLon: -Infinity };
  for (let i = 0; i < shape.length; i += 2) {
    box.minLat = Math.min(box.minLat, shape[i]);
    box.maxLat = Math.max(box.maxLat, shape[i]);
    box.minLon = Math.min(box.minLon, shape[i + 1]);
    box.maxLon = Math.max(box.maxLon, shape[i + 1]);
  }
  return box;
}

// A two way road has an edge for each direction. This gives the same one for both.
function eitherWay(csr: Csr, e: number): number {
  const end = csr.target[e];
  for (let back = csr.offset[end]; back < csr.offset[end + 1]; back++) {
    if (isUTurn(csr, e, back)) return Math.min(e, back);
  }
  return e;
}

// Roads that could cross a window from beyond the margin.
function longRoads(csr: Csr): number[] {
  const long: number[] = [];
  const shape: number[] = [];
  for (let e = 0; e < csr.edgeCount; e++) {
    if (csr.length[e] < 1000) continue; // The margin is more than 1 km up to 78 degrees north.
    shape.length = 0;
    csr.edgeShape(e, shape);
    const box = boxOf(shape);
    if (box.maxLat - box.minLat > MARGIN || box.maxLon - box.minLon > MARGIN) long.push(e);
  }
  return long;
}

export async function startServer(pbfPath: string, port: number): Promise<void> {
  console.log(`\nMapping and Routing viewer\n`);
  const g = await loadOrBuild(pbfPath, buildGraph);
  const csr = new Csr(g);
  const turns = new TurnTable(csr, g.restrictions);
  console.log(`  ${csr.vertexCount.toLocaleString()} junctions, ${csr.edgeCount.toLocaleString()} edges`);

  const ex = expand(csr, turns, 'time');
  const base = pbfPath.replace(/\.osm\.pbf$/, '');
  const ch = await loadOrContract(`${base}.chturn-time`, ex);
  const router = new TurnAwareRouter(csr, turns, ex, ch, 'time');

  // Only this computer can connect. The link has the exact address, because another
  // program can be on the same port under the name localhost.
  viewer(csr, router).listen(port, '127.0.0.1', () => {
    console.log(`\n  http://127.0.0.1:${port}\n`);
  });
}

export function viewer(csr: Csr, router: TurnAwareRouter): Server {
  const long = longRoads(csr);
  const b = csr.bounds();
  const meta = {
    minLat: toDeg(b.minLat), minLon: toDeg(b.minLon),
    maxLat: toDeg(b.maxLat), maxLon: toDeg(b.maxLon),
    vertices: csr.vertexCount, edges: csr.edgeCount,
  };

  const htmlPath = join(HERE, '..', 'web', 'index.html');

  return createServer((req, res) => {
    handle(req, res, csr, long, router, meta, htmlPath).catch((err: unknown) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('internal error');
    });
  });
}

async function handle(
  req: IncomingMessage, res: ServerResponse,
  csr: Csr, long: number[], router: TurnAwareRouter,
  meta: object, htmlPath: string,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(await readFile(htmlPath));
    return;
  }

  if (url.pathname === '/api/meta') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(meta));
    return;
  }

  if (url.pathname === '/api/roads') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(roads(csr, long, url));
    return;
  }

  if (url.pathname === '/api/route') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(route(csr, router, url)));
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
}

// Length and time are 32 bit floats, so 80 km/h can come out as 79.99999.
function speedOf(csr: Csr, e: number): number {
  return csr.time[e] > 0 ? Math.round(csr.length[e] / csr.time[e] * 36) / 10 : 0;
}

// Send the segment count, then coordinates, then road classes.
function roads(csr: Csr, long: number[], url: URL): Buffer {
  const p = (k: string, d: number) => {
    const v = Number(url.searchParams.get(k));
    return Number.isFinite(v) ? v : d;
  };

  const minLat = toFixed(p('minLat', 0));
  const minLon = toFixed(p('minLon', 0));
  const maxLat = toFixed(p('maxLat', 0));
  const maxLon = toFixed(p('maxLon', 0));

  const floor = speedFloorFor(toDeg(maxLon) - toDeg(minLon));

  const found: number[] = [];
  const seen = new Set<number>();
  const shape: number[] = [];
  let count = 0;

  const look = (e: number) => {
    if (speedOf(csr, e) < floor) return;
    const road = eitherWay(csr, e);
    if (seen.has(road)) return;

    shape.length = 0;
    csr.edgeShape(e, shape);
    const box = boxOf(shape);
    if (box.maxLat < minLat || box.minLat > maxLat || box.maxLon < minLon || box.minLon > maxLon) return;

    seen.add(road);
    found.push(e);
    count += csr.geomCount[e] + 1;
  };

  long.forEach(look);
  csr.forEachVertexInBox(minLat - MARGIN, minLon - MARGIN, maxLat + MARGIN, maxLon + MARGIN, (v) => {
    for (let e = csr.offset[v]; e < csr.offset[v + 1]; e++) look(e);
  });

  if (count > MAX_SEGMENTS) {
    // Leave out the slowest roads. Shuffle the ones with the same speed, so the
    // gaps are spread over the window instead of leaving one side empty.
    const shuffled = (e: number) => Math.imul(e, 0x9e3779b1) >>> 0;
    found.sort((a, b) => speedOf(csr, b) - speedOf(csr, a) || shuffled(a) - shuffled(b));
    while (count > MAX_SEGMENTS) count -= csr.geomCount[found.pop()!] + 1;
  }

  const out = Buffer.alloc(4 + count * 16 + count);
  out.writeUInt32LE(count, 0);
  const coords = new Float32Array(out.buffer, out.byteOffset + 4, count * 4);
  let at = 0;
  for (const e of found) {
    shape.length = 0;
    csr.edgeShape(e, shape);
    for (let i = 0; i + 3 < shape.length; i += 2) {
      for (let k = 0; k < 4; k++) coords[at * 4 + k] = toDeg(shape[i + k]);
      out[4 + count * 16 + at] = classify(speedOf(csr, e));
      at++;
    }
  }
  return out;
}

function classify(kph: number): number {
  if (kph >= 90) return 0;
  if (kph >= 70) return 1;
  if (kph >= 55) return 2;
  if (kph >= 40) return 3;
  if (kph >= 25) return 4;
  return 5;
}

function route(csr: Csr, router: TurnAwareRouter, url: URL): object {
  const from = parseLatLon(url.searchParams.get('from') ?? '');
  const to = parseLatLon(url.searchParams.get('to') ?? '');
  if (!from || !to) return { ok: false, error: 'expected from=lat,lon and to=lat,lon' };

  const start = csr.snap(from);
  const end = csr.snap(to);
  if (!start || !end) return { ok: false, error: `The ${start ? 'destination' : 'start'} is not on the loaded map.` };

  const started = performance.now();
  const r = router.route(start.vertex, end.vertex);
  const queryMs = performance.now() - started;

  if (!r) return { ok: false, error: 'no route found (disconnected road network)' };

  const coords: number[] = [];
  const shape: number[] = [];
  for (const e of r.edges) {
    shape.length = 0;
    csr.edgeShape(e, shape);
    const skip = coords.length > 0 ? 2 : 0;
    for (let i = skip; i < shape.length; i += 2) {
      coords.push(
        Math.round(toDeg(shape[i]) * 1e6) / 1e6,
        Math.round(toDeg(shape[i + 1]) * 1e6) / 1e6,
      );
    }
  }

  let metres = 0;
  let seconds = 0;
  for (const e of r.edges) { metres += csr.length[e]; seconds += csr.time[e]; }

  const steps = buildInstructions(csr, r.edges).map((m) => ({
    type: m.type, modifier: m.modifier, name: m.name,
    metres: Math.round(m.metres), seconds: Math.round(m.seconds), exit: m.exit,
  }));

  return {
    ok: true,
    coords,
    steps,
    km: metres / 1000,
    seconds,
    queryMs,
    settled: r.settled,
    segments: r.edges.length,
    snapFrom: start.metres,
    snapTo: end.metres,
  };
}
