import { buildInstructions, formatDuration, formatInstructions } from '../src/route/instructions.ts';
import { load, map } from './small_map.ts';
import type { OsmData } from './osm_writer.ts';
import type { Road } from './small_map.ts';
import { check, finish } from './check.ts';

async function say(roads: Road[] | OsmData, from: number, to: number): Promise<string[]> {
  const { csr, turn } = await load(Array.isArray(roads) ? map(roads) : roads);
  const r = turn.route(csr.osmId.indexOf(from), csr.osmId.indexOf(to));
  if (!r) return ['no route'];

  const steps = buildInstructions(csr, r.edges);
  const total = Array.from(r.edges, e => csr.length[e]).reduce((a, b) => a + b, 0);
  const spoken = steps.reduce((a, s) => a + s.metres, 0);
  return [...formatInstructions(steps), ...(Math.abs(total - spoken) < 0.01 ? [] : ['distances do not add up'])];
}

console.log('\nTurns\n');

// Nodes are on a grid, 200 m apart. Node 23 is in row 2, column 3.
const WEST: Road = [1, [11, 12], { name: 'West Rd' }];
const STUB: Road = [9, [12, 22], { name: 'Stub Rd' }];

check('a plain left turn', await say([WEST, STUB, [2, [12, 2], { name: 'North Rd' }]], 11, 2),
  ['Head out on West Rd  (200 m)', 'Turn left onto North Rd  (200 m)', 'Arrive at your destination']);

// Hook Rd starts north and then curves around to the south east.
check('a road that starts left and ends up on the right',
  await say([WEST, STUB, [2, [12, 2, 3, 13, 23, 33], { name: 'Hook Rd' }]], 11, 33),
  ['Head out on West Rd  (200 m)', 'Turn left onto Hook Rd  (1.0 km)', 'Arrive at your destination']);

// The same street curves before the junction and goes straight through it.
check('no turn on a curve before a junction',
  await say([[1, [1, 11, 12], { name: 'Main St' }], STUB, [2, [12, 13], { name: 'Main St' }]], 1, 13),
  ['Head out on Main St  (590 m)', 'Arrive at your destination']);

console.log('\nRoundabouts\n');

//   11 -- 12    13 -- 14
//          |    |
//         22 -- 23 -- 24      one way: 12, 22, 23, 13
const RING: Road[] = [
  WEST,
  [2, [12, 22, 23, 13, 12], { junction: 'roundabout' }],
  [3, [23, 24], { name: 'South Rd' }],
  [4, [13, 14], { name: 'East Rd' }],
];

check('drive through', await say(RING, 11, 14),
  ['Head out on West Rd  (800 m)', 'At the roundabout, take exit 2 onto East Rd  (200 m)', 'Arrive at your destination']);
// Two more roads meet the roundabout where West Rd does. Coming from West Rd, the
// one to the south is the first exit and the one to the north is the last.
const SHARED: Road[] = [...RING, [5, [12, 21], { name: 'Mill Rd' }], [6, [12, 2], { name: 'North Rd' }]];
check('an exit right next to the entry', (await say(SHARED, 11, 14))[1],
  'At the roundabout, take exit 3 onto East Rd  (200 m)');
check('two exits at the same junction', (await say(SHARED, 14, 21))[1],
  'At the roundabout, take exit 3 onto Mill Rd  (280 m)');
check('a two way roundabout, driven clockwise',
  (await say([...RING.map(([id, refs, tags]): Road => [id, refs, { oneway: 'no', ...tags }]), [6, [12, 2]], [7, [13, 3]]], 11, 14))[1],
  'At the roundabout, take exit 3 onto East Rd  (200 m)');
check('a lane through the middle is not an exit',
  (await say([...RING, [7, [12, 23], { highway: 'service', maxspeed: '5' }]], 11, 14))[1],
  'At the roundabout, take exit 2 onto East Rd  (200 m)');

{
  // Mini roundabout with a radius of 8 m. Node 6 is the south end. Two roads leave
  // from there, and one leaves from the north end.
  const at = (id: number, metres: number, compass: number, from = { lat: 42.3, lon: -83 }) => ({
    id, tags: {},
    lat: from.lat + metres * Math.cos(compass * Math.PI / 180) / 111195,
    lon: from.lon + metres * Math.sin(compass * Math.PI / 180) / 82245,
  });
  const circle = Array.from({ length: 12 }, (_, k) => at(k + 1, 8, 330 - k * 30));
  const [north, south] = [circle[11], circle[5]];
  const mini: OsmData = {
    nodes: [...circle, at(20, 100, 0, north), at(21, 100, 180, south), at(22, 100, 225, south)],
    ways: [
      { id: 1, refs: [...circle.map(n => n.id), 1], tags: { highway: 'residential', junction: 'roundabout' } },
      { id: 2, refs: [12, 20], tags: { highway: 'residential', name: 'North St' } },
      { id: 3, refs: [6, 21], tags: { highway: 'residential', name: 'South St' } },
      { id: 4, refs: [6, 22], tags: { highway: 'residential', name: 'River Rd' } },
    ],
    relations: [],
  };
  const exits = [];
  for (const [from, to] of [[20, 22], [20, 21], [21, 20], [22, 20]]) exits.push(/exit \d onto \w+/.exec((await say(mini, from, to))[1])?.[0]);
  check('a mini roundabout', exits, ['exit 1 onto River', 'exit 2 onto South', 'exit 1 onto North', 'exit 2 onto North']);
}
check('start inside', await say(RING, 23, 14),
  ['Head out on unnamed road  (200 m)', 'At the roundabout, take exit 1 onto East Rd  (200 m)', 'Arrive at your destination']);
check('end inside', await say(RING, 11, 23),
  ['Head out on West Rd  (200 m)', 'Enter the roundabout  (400 m)', 'Arrive at your destination']);
check('stay inside', await say(RING, 23, 12),
  ['Head out on unnamed road  (400 m)', 'Arrive at your destination']);

console.log('\nTravel time\n');

check('rounding', [29, 3569, 3570, 7170, 13380].map(formatDuration), ['0m', '59m', '1h 0m', '2h 0m', '3h 43m']);

finish();
