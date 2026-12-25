import type { OsmData, OsmRelation } from './osm_writer.ts';
import { load, restriction, stops } from './small_map.ts';
import type { Router } from './small_map.ts';
import { check, finish } from './check.ts';

type Tags = Record<string, string>;
type Road = [id: number, refs: number[], tags?: Tags];

// Node 23 is in row 2, column 3 of a grid with 200 m steps.
function map(roads: Road[], relations: OsmRelation[] = [], nodeTags: Record<number, Tags> = {}): OsmData {
  const used = [...new Set(roads.flatMap(([, refs]) => refs))].filter(id => id < 100);
  return {
    nodes: used.map(id => ({
      id,
      lat: 42.3 - Math.floor(id / 10) * 0.0018,
      lon: -83.0 + (id % 10) * 0.0024,
      tags: nodeTags[id] ?? {},
    })),
    ways: roads.map(([id, refs, tags]) => ({ id, refs, tags: { highway: 'residential', ...tags } })),
    relations,
  };
}

function trip(r: Router, from: number, to: number): number[] | null {
  const s = r.csr.osmId.indexOf(from);
  return stops(r.csr, s, r.turn.route(s, r.csr.osmId.indexOf(to))?.edges);
}

function ways(r: Router): number[] {
  return [...new Set(r.csr.way)].sort((a, b) => a - b);
}

console.log('\nLoops and map edges\n');

{
  //  11 -- 12 -- 13     12 -- 22 -- 23 -- 13 is a crescent on way 2,
  //         |    |      and way 3 is a circle that only touches 11.
  const r = await load(map([[1, [11, 12, 13]], [2, [12, 22, 23, 13]], [3, [11, 21, 31, 30, 20, 11]]]));
  check('a circle on one junction is kept', ways(r), [1, 2, 3]);
  check('drive around the circle', trip(r, 11, 31), [11, 31]);
}

{
  // A street with a turning circle at the end, and no left turn from it at 12.
  const street = (circle: number[]) => load(map(
    [[1, [11, 12]], [2, [12, 13]], [3, [12, 22]], [4, circle]],
    [restriction(1, 'no_left_turn', 1, 12, 2), restriction(2, 'no_u_turn', 3, 12, 3)],
  ));
  for (const circle of [[22, 31, 42, 33, 22], [42, 33, 22, 31, 42]]) {
    const r = await street(circle);
    const path = trip(r, 11, 13);
    check(`turn around in the circle drawn from ${circle[0]}`,
      [path?.slice(0, 3), path?.slice(-3)], [[11, 12, 22], [22, 12, 13]]);
  }
}

{
  // Nodes over 100 are outside the map.
  const r = await load(map([[1, [11, 12, 13, 101, 102]], [2, [103, 21, 22, 23]], [3, [11, 21]]]));
  check('a road leaving the map ends at its last node', trip(r, 11, 13), [11, 13]);
  check('a road entering the map starts at its first node', trip(r, 23, 13), [23, 21, 11, 13]);
}

{
  // Only node 33 of way 2 is on the map, so there is nowhere to go from it.
  const { csr } = await load(map([[1, [11, 12, 13]], [2, [101, 102, 33, 103, 104]]]));
  const v = csr.osmId.indexOf(33);
  check('a single node of a road is not a place to start',
    v === -1 || csr.osmId[csr.nearest(csr.lat[v], csr.lon[v])] === 13, true);
}

console.log('\nWho can use a road\n');

// 11 -- 12 -- 13 is the short way, and way 2 is the detour through 21 and 23.
const SHORT = [11, 12, 13];
const DETOUR = [11, 13];

async function pick(tags: Tags, middle: Tags = {}, back = false): Promise<number[] | null> {
  const r = await load(map([[1, SHORT, tags], [2, [11, 21, 22, 23, 13]], [3, [12, 2]]], [], { 12: middle }));
  return back ? trip(r, 13, 11)?.reverse() ?? null : trip(r, 11, 13);
}

const CLOSED: Tags[] = [
  { vehicle: 'no' }, { access: 'yes', vehicle: 'private' }, { access: 'emergency' },
  { motor_vehicle: 'agricultural; forestry' }, { service: 'emergency_access' }, { oneway: 'reversible' },
];
const OPEN: Tags[] = [
  { access: 'no', vehicle: 'yes' }, { vehicle: 'no', motor_vehicle: 'yes' }, { access: 'private;destination' },
  { service: 'emergency_access', motorcar: 'yes' },
];
for (const tags of CLOSED) check(`closed: ${JSON.stringify(tags)}`, await pick(tags), DETOUR);
for (const tags of OPEN) check(`open: ${JSON.stringify(tags)}`, await pick(tags), SHORT);

const WALLS: Tags[] = [
  { barrier: 'bollard' }, { barrier: 'planter' }, { barrier: 'gate', access: 'private' }, { barrier: 'gate', locked: 'yes' },
];
const GATES: Tags[] = [
  { barrier: 'gate' }, { barrier: 'toll_booth' }, { barrier: 'bollard', motor_vehicle: 'yes' }, { access: 'no' },
];
for (const tags of WALLS) check(`blocked by ${JSON.stringify(tags)}`, await pick({}, tags), DETOUR);
for (const tags of GATES) check(`not blocked by ${JSON.stringify(tags)}`, await pick({}, tags), SHORT);

check('one way for cars', [await pick({ 'oneway:motor_vehicle': 'yes' }), await pick({ 'oneway:motor_vehicle': 'yes' }, {}, true)],
  [SHORT, DETOUR]);
check('one way, but not for cars', await pick({ oneway: 'yes', 'oneway:motor_vehicle': 'no' }, {}, true), SHORT);

{
  // The bollard is in the middle of the street, not at a junction.
  const r = await load(map([[1, [11, 12, 13, 14]]], [], { 12: { barrier: 'bollard' } }));
  check('a bollard cuts the street', trip(r, 11, 14), null);
  check('both sides are still there', [trip(r, 14, 12), trip(r, 11, 12)], [[14, 12], [11, 12]]);
}

{
  const { csr } = await load(map([[1, [11, 12], { maxspeed: '60', 'maxspeed:backward': '90' }]]));
  const kph = (from: number) => {
    const e = csr.offset[csr.osmId.indexOf(from)];
    return Math.round(csr.length[e] / csr.time[e] * 3.6);
  };
  check('a speed limit for each direction', [kph(11), kph(12)], [60, 90]);
}

console.log('\nTurn rules\n');

// Four roads meet at 12: 1 from the west, 2 from the south, 3 to the east, 4 to the north.
const CROSS: Road[] = [[1, [11, 12]], [2, [22, 12]], [3, [12, 13]], [4, [12, 2]]];

function rule(tags: Tags, from: number[], to: number[]): OsmRelation {
  const way = (role: string) => (ref: number) => ({ type: 'way' as const, ref, role });
  return {
    id: 1, tags: { type: 'restriction', ...tags },
    members: [...from.map(way('from')), { type: 'node', ref: 12, role: 'via' }, ...to.map(way('to'))],
  };
}

async function banned(roads: Road[], ...relations: OsmRelation[]): Promise<string[]> {
  const { csr, turns } = await load(map(roads, relations));
  const via = csr.osmId.indexOf(12);
  const out: string[] = [];
  for (let e = 0; e < csr.edgeCount; e++) {
    if (csr.target[e] !== via) continue;
    for (let f = csr.offset[via]; f < csr.offset[via + 1]; f++) {
      const [a, b] = [csr.osmId[csr.source[e]], csr.osmId[csr.target[f]]];
      if (a !== b && turns.isBanned(e, f)) out.push(`${a}>${b}`);
    }
  }
  return out.sort();
}

check('no entry from two roads', await banned(CROSS, rule({ restriction: 'no_entry' }, [1, 2], [3])), ['11>13', '22>13']);
check('no exit to two roads', await banned(CROSS, rule({ restriction: 'no_exit' }, [1], [3, 4])), ['11>13', '11>2']);
check('an only rule', await banned(CROSS, rule({ restriction: 'only_straight_on' }, [1], [3])), ['11>2', '11>22']);
check('two only rules allow both roads', await banned(CROSS,
  rule({ restriction: 'only_straight_on' }, [1], [3]), rule({ restriction: 'only_right_turn' }, [1], [2])), ['11>2']);
check('no turn on red is not a ban', await banned(CROSS, rule({ restriction: 'no_right_turn_on_red' }, [1], [2])), []);
check('a rule just for cars',
  await banned(CROSS, rule({ 'restriction:motorcar': 'no_left_turn' }, [1], [4])), ['11>2']);
check('a rule that is not a turn rule', await banned(CROSS, rule({ restriction: 'yes' }, [1], [4])), []);

// Way 1 runs through the junction here instead of stopping at it.
const THROUGH: Road[] = [[1, [11, 12, 13]], [2, [22, 12]]];
check('no U-turn still allows straight on',
  await banned(THROUGH, rule({ restriction: 'no_u_turn' }, [1], [1])), []);
check('an unclear rule is skipped', await banned(THROUGH, rule({ restriction: 'no_left_turn' }, [2], [1])), []);
check('an unclear only rule is skipped',
  await banned(THROUGH, rule({ restriction: 'only_straight_on' }, [1], [1])), []);

check('a clear only rule next to an unclear one', await banned([[1, [22, 12]], [2, [12, 2]], [3, [11, 12, 13]]],
  rule({ restriction: 'only_straight_on' }, [1], [2]), rule({ restriction: 'only_right_turn' }, [1], [3])), []);

{
  // Nobody can turn from way 1 into way 2, or go straight on at 12.
  const roads: Road[] = [[1, [1, 11], { oneway: 'yes' }], [2, [11, 21], { oneway: 'yes' }], [3, [11, 12]], [4, [12, 13]]];
  const r = await load(map(roads, [restriction(1, 'no_right_turn', 1, 11, 2), restriction(2, 'no_straight_on', 3, 12, 4)]));
  check('turn around when every other way is banned', trip(r, 1, 21), [1, 11, 12, 11, 21]);
}

check('no roads is an error', await load(map([[1, [11, 12], { highway: 'footway' }]])).catch(() => 'error'), 'error');

finish();
