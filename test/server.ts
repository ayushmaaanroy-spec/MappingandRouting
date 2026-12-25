import type { AddressInfo } from 'node:net';
import { viewer } from '../src/server.ts';
import { load, map } from './small_map.ts';
import type { OsmData } from './osm_writer.ts';
import { check, finish } from './check.ts';

interface Box { minLat: number; minLon: number; maxLat: number; maxLon: number }

async function roads(base: string, box: Box): Promise<{ count: number; coords: Float32Array }> {
  const q = new URLSearchParams(Object.entries(box).map(([k, v]) => [k, String(v)]));
  const answer = await (await fetch(`${base}/api/roads?${q}`)).arrayBuffer();
  const count = new DataView(answer).getUint32(0, true);
  return { count, coords: new Float32Array(answer, 4, count * 4) };
}

async function serve(data: OsmData) {
  const { csr, turn } = await load(data);
  const server = viewer(csr, turn);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    async lines(box: Box): Promise<number> {
      return (await roads(base, box)).count;
    },
    // Latitudes of the streets that were sent, if they run east to west.
    async streets(box: Box): Promise<number[]> {
      const { count, coords } = await roads(base, box);
      return [...new Set(Array.from({ length: count }, (_, i) => Math.round(coords[i * 4] * 1e4) / 1e4))];
    },
    async route(from: string, to: string) {
      return (await fetch(`${base}/api/route?${new URLSearchParams({ from, to })}`)).json();
    },
    fetch: (path: string, init?: RequestInit) => fetch(base + path, init),
    close: () => server.close(),
  };
}

function around(lat: number, lon: number, size: number): Box {
  return { minLat: lat - size / 2, maxLat: lat + size / 2, minLon: lon - size / 2, maxLon: lon + size / 2 };
}

console.log('\nRoads on the map\n');

{
  const s = await serve(map([
    [1, [11, 12], { oneway: 'yes' }], [2, [12, 13], { oneway: '-1' }], [3, [13, 23]], [4, [23, 33, 34, 23]],
  ]));
  check('one way, two way and loop roads are each sent once', await s.lines(around(42.295, -82.99, 0.05)), 6);
  s.close();
}

{
  // Straight roads of 200 m and 20 km, with no junctions on the way.
  const node = (id: number, lat: number, lon: number) => ({ id, lat, lon, tags: {} });
  const s = await serve({
    nodes: [node(1, 42.3, -83), node(2, 42.3, -82.9976), node(3, 42.5, -83), node(4, 42.5, -82.76)],
    ways: [[1, 2], [3, 4]].map((refs, i) => ({ id: i + 1, refs, tags: { highway: 'residential' } })),
    relations: [],
  });
  check('zoomed in on the middle of a road', await s.lines(around(42.3, -82.9988, 0.0004)), 1);
  check('zoomed in on the middle of a long road', await s.lines(around(42.5, -82.88, 0.0004)), 1);
  check('zoomed in next to a road', await s.lines(around(42.301, -82.9988, 0.0004)), 0);
  s.close();
}

{
  // Only roads of 80 km/h and up are drawn when zoomed out this far.
  const nodes = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, lat: 42 + i * i * 0.0003, lon: -83, tags: {} }));
  const refs = nodes.map(n => n.id);
  const s = await serve({
    nodes,
    ways: refs.slice(1).map(id => ({ id, refs: [id - 1, id], tags: { highway: 'primary', maxspeed: '80' } })),
    relations: [],
  });
  check('roads at exactly the speed limit for the zoom level', await s.lines(around(42.5, -83, 3.5)), 59);
  s.close();
}

{
  // A city with more streets than fit in one answer, 50 from south to north and
  // 2,000 pieces each. The most northern one is faster.
  const nodes: OsmData['nodes'] = [];
  const ways: OsmData['ways'] = [];
  for (let street = 0; street < 50; street++) {
    const refs: number[] = [];
    for (let i = 0; i <= 2000; i++) {
      refs.push(nodes.length + 1);
      nodes.push({ id: nodes.length + 1, lat: 42.3 + street * 0.0004, lon: -83 + i * 0.00001, tags: {} });
    }
    ways.push({ id: street + 1, refs, tags: { highway: 'residential', maxspeed: street === 49 ? '60' : '30' } });
  }
  const s = await serve({ nodes, ways, relations: [] });
  const sent = await s.streets(around(42.31, -82.99, 0.06));
  check('too many roads: send as many as fit', sent.length, 45);
  check('too many roads: keep the fast one', sent.includes(42.3196), true);
  check('too many roads: gaps on both sides', [sent.some(lat => lat < 42.302), sent.some(lat => lat > 42.317 && lat < 42.3195)], [true, true]);
  s.close();
}

console.log('\nRequests\n');

{
  const s = await serve(map([[1, [11, 12, 13]]]));
  const start = '42.2982, -82.9976';
  check('a route', (await s.route(start, '42.2982, -82.9928')).ok, true);
  check('a point off the map', await s.route(start, '43.6534, -79.3841'),
    { ok: false, error: 'The destination is not on the loaded map.' });
  check('a bad point', (await s.route(start, '42.2982,')).ok, false);
  check('nothing can be uploaded', (await s.fetch('/api/snapshot', { method: 'POST', body: 'aGk=' })).status, 404);
  s.close();
}

finish();
