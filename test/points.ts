import { haversine, parseLatLon, toFixed } from '../src/util/geo.ts';
import { mulberry32 } from '../src/route/validate.ts';
import { load, map } from './small_map.ts';
import type { OsmNode, OsmWay } from './osm_writer.ts';
import { check, finish } from './check.ts';

console.log('\nCoordinates\n');

const GOOD: [string, number, number][] = [
  ['42.3149,-83.0364', 42.3149, -83.0364],
  [' 42.3149 , -83.0364 ', 42.3149, -83.0364],
  ['51.48N,0.04W', 51.48, -0.04],
  ['33.9 s, 18.4 e', -33.9, 18.4],
];
for (const [text, lat, lon] of GOOD) check(`"${text}"`, parseLatLon(text), [lat, lon]);

const BAD = ['', '42.3', '42.3,', ',-83', '42.3,-83,1', '42.3x,-83', '91,0', '0,181', '4623820,-6313110', 'NaN,0'];
check('nonsense is refused', BAD.filter(text => parseLatLon(text) !== null), []);

console.log('\nNearest junction\n');

const rnd = mulberry32(7);
const wrap = (lon: number) => lon > 180 ? lon - 360 : lon;

// Short roads in a few clusters, with a lot of empty space around them.
async function wrongPicks(south: number, west: number): Promise<number> {
  const nodes: OsmNode[] = [];
  const ways: OsmWay[] = [];
  for (let cluster = 0; cluster < 8; cluster++) {
    const lat = south + rnd() * 4;
    const lon = west + rnd() * 8;
    for (let i = 0; i < 40; i++) {
      const id = nodes.length + 1;
      const at = () => ({ lat: lat + rnd() * 0.05, lon: wrap(lon + rnd() * 0.05), tags: {} });
      nodes.push({ id, ...at() }, { id: id + 1, ...at() });
      ways.push({ id, refs: [id, id + 1], tags: { highway: 'residential' } });
    }
  }
  const { csr } = await load({ nodes, ways, relations: [] });

  let wrong = 0;
  for (let i = 0; i < 2000; i++) {
    const lat = toFixed(south - 4 + rnd() * 12);
    const lon = toFixed(wrap(west - 10 + rnd() * 28));
    let closest = Infinity;
    for (let v = 0; v < csr.vertexCount; v++) closest = Math.min(closest, haversine(lat, lon, csr.lat[v], csr.lon[v]));
    const v = csr.nearest(lat, lon);
    if (v === -1 || haversine(lat, lon, csr.lat[v], csr.lon[v]) !== closest) wrong++;
  }
  return wrong;
}

// This far north, a degree of longitude is less than half as long as one of latitude.
check('same answer as checking every junction', await wrongPicks(62, 20), 0);
check('same, on both sides of the 180 degree line', await wrongPicks(-19, 176), 0);

const { csr } = await load(map([[1, [11, 12]]]));
const [lat, lon] = [42.2982, -82.9976];
check('a point next to a road', (csr.snap([lat, lon + 0.0001])?.metres ?? Infinity) < 10, true);
check('a point on another continent', csr.snap([46.2382, -63.1311]), null);

{
  // Lines of longitude meet at the pole, so roads all around it are close by.
  const at = [[89, 10], [89.01, 10], [89.2, -133.5], [89.21, -133.5], [89.95, 72.6], [89.96, 72.6]];
  const { csr } = await load({
    nodes: at.map(([lat, lon], i) => ({ id: i + 1, lat, lon, tags: {} })),
    ways: [1, 3, 5].map(id => ({ id, refs: [id, id + 1], tags: { highway: 'residential' } })),
    relations: [],
  });
  check('a point next to the north pole', csr.osmId[csr.snap([89.9, 5])?.vertex ?? -1] >= 5, true);
}
check('a point far off the scale', csr.nearest(1e27, 1e27) >= 0, true);

finish();
