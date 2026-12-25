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

finish();
