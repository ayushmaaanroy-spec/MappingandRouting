import { writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../src/graph/extract.ts';
import { Csr } from '../src/graph/csr.ts';
import { TurnTable } from '../src/graph/restrictions.ts';
import { expand } from '../src/graph/expanded.ts';
import { preprocess, ChQuery, roadSearchGraph } from '../src/route/ch.ts';
import { TurnAwareRouter } from '../src/route/ch_turn.ts';
import { dijkstra } from '../src/route/dijkstra.ts';
import { edgeDijkstra } from '../src/route/edge_dijkstra.ts';
import { mulberry32 } from '../src/route/validate.ts';
import { encodeOsm } from './osm_writer.ts';
import type { OsmData, OsmNode, OsmRelation, OsmWay } from './osm_writer.ts';
import { check, finish } from './check.ts';

interface Router {
  csr: Csr;
  turns: TurnTable;
  road: ChQuery;
  turn: TurnAwareRouter;
}

async function load(data: OsmData): Promise<Router> {
  const path = join(tmpdir(), `routing-${process.pid}.osm.pbf`);
  await writeFile(path, encodeOsm(data));
  try {
    const g = await buildGraph(path, false);
    const csr = new Csr(g);
    const turns = new TurnTable(csr, g.restrictions);
    const expanded = expand(csr, turns);
    return {
      csr,
      turns,
      road: new ChQuery(preprocess(roadSearchGraph(csr), { log: false })),
      turn: new TurnAwareRouter(csr, turns, expanded, preprocess(expanded, { log: false })),
    };
  } finally {
    await rm(path, { force: true });
  }
}

function restriction(id: number, kind: string, from: number, via: number, to: number): OsmRelation {
  return {
    id,
    tags: { type: 'restriction', restriction: kind },
    members: [
      { type: 'way', ref: from, role: 'from' },
      { type: 'node', ref: via, role: 'via' },
      { type: 'way', ref: to, role: 'to' },
    ],
  };
}

const MAIN_WEST = 101;
const MAIN_EAST = 102;
const SIDE = 103;
const LOOP = 104;

//   1 ---- 2 ---- 3     Main St
//          |       \
//          |        5   Loop Rd
//          |    /
//          4            Side St
//
// Main St is split at 2, so the rules only cover arriving from the west.
// A U-turn at 3 would get around them, which also tests the U-turn ban.
function corner(relations: OsmRelation[], sideTags: Record<string, string> = {}): OsmData {
  const at = (id: number, lat: number, lon: number): OsmNode => ({ id, lat, lon, tags: {} });
  return {
    nodes: [
      at(1, 42.300, -83.040),
      at(2, 42.300, -83.038),
      at(3, 42.300, -83.036),
      at(4, 42.298, -83.038),
      at(5, 42.297, -83.033),
    ],
    ways: [
      { id: MAIN_WEST, refs: [1, 2], tags: { highway: 'residential', name: 'Main St' } },
      { id: MAIN_EAST, refs: [2, 3], tags: { highway: 'residential', name: 'Main St' } },
      { id: SIDE, refs: [2, 4], tags: { highway: 'residential', name: 'Side St', ...sideTags } },
      { id: LOOP, refs: [3, 5, 4], tags: { highway: 'residential', name: 'Loop Rd' } },
    ],
    relations,
  };
}

function stops(csr: Csr, source: number, edges: ArrayLike<number> | undefined): number[] | null {
  if (!edges) return null;
  return [csr.osmId[source], ...Array.from(edges, e => csr.osmId[csr.target[e]])];
}

async function worked(): Promise<void> {
  console.log('\nRoutes worked out by hand\n');

  const go = (r: Router, from: number, to: number) => {
    const s = r.csr.osmId.indexOf(from);
    const t = r.csr.osmId.indexOf(to);
    return {
      road: stops(r.csr, s, r.road.run(s, t)?.edges),
      turn: stops(r.csr, s, r.turn.route(s, t)?.edges),
    };
  };

  const open = await load(corner([]));
  check('no rules: turn at the corner', go(open, 1, 4), { road: [1, 2, 4], turn: [1, 2, 4] });

  const oneway = await load(corner([], { oneway: '-1' }));
  check('one way street: go around', go(oneway, 1, 4), { road: [1, 2, 3, 4], turn: [1, 2, 3, 4] });
  check('one way street: fine the other way', go(oneway, 4, 1), { road: [4, 2, 1], turn: [4, 2, 1] });

  // The junction hierarchy ignores turn rules, so it still cuts the corner.
  const noTurn = await load(corner([restriction(1, 'no_right_turn', MAIN_WEST, 2, SIDE)]));
  check('no right turn: go around', go(noTurn, 1, 4), { road: [1, 2, 4], turn: [1, 2, 3, 4] });
  check('no right turn: fine the other way', go(noTurn, 4, 1), { road: [4, 2, 1], turn: [4, 2, 1] });

  const straight = await load(corner([restriction(1, 'only_straight_on', MAIN_WEST, 2, MAIN_EAST)]));
  check('only straight on: go around', go(straight, 1, 4), { road: [1, 2, 4], turn: [1, 2, 3, 4] });
}

const SIZE = 9; // junctions per side
const PAIRS = 400;
const RULES = 40;

function town(seed: number): OsmData {
  const rnd = mulberry32(seed);
  const pick = <T>(items: T[]): T => items[Math.floor(rnd() * items.length)];

  const nodes: OsmNode[] = [];
  const ways: OsmWay[] = [];
  const relations: OsmRelation[] = [];
  const waysAt = new Map<number, number[]>();

  const place = (lat: number, lon: number): number => {
    const id = nodes.length + 1;
    nodes.push({ id, lat, lon, tags: {} });
    return id;
  };
  const addWay = (refs: number[], tags: Record<string, string>) => {
    if (refs.length < 2) return;
    const id = 1000 + ways.length;
    ways.push({ id, refs, tags });
    for (const ref of refs) waysAt.set(ref, [...(waysAt.get(ref) ?? []), id]);
  };

  const grid: number[][] = [];
  for (let r = 0; r < SIZE; r++) {
    grid.push([]);
    for (let c = 0; c < SIZE; c++) {
      const jitter = () => (rnd() - 0.5) * 0.0012;
      grid[r].push(place(42.3 + r * 0.002 + jitter(), -83.0 + c * 0.002 + jitter()));
    }
  }

  const street = (line: number[]) => {
    const tags: Record<string, string> = {
      highway: pick(['residential', 'residential', 'tertiary', 'secondary']),
    };
    const direction = rnd();
    if (direction < 0.15) tags.oneway = 'yes';
    else if (direction < 0.3) tags.oneway = '-1';

    let refs = [line[0]];
    for (let i = 1; i < line.length; i++) {
      if (rnd() < 0.1) {
        // Leave a gap and start a new way.
        addWay(refs, tags);
        refs = [line[i]];
        continue;
      }
      if (rnd() < 0.3) {
        const a = nodes[line[i - 1] - 1];
        const b = nodes[line[i] - 1];
        refs.push(place((a.lat + b.lat) / 2 + 0.0005, (a.lon + b.lon) / 2 + 0.0005));
      }
      refs.push(line[i]);
    }
    addWay(refs, tags);
  };

  for (let i = 0; i < SIZE; i++) {
    street(grid[i]);
    street(grid.map(row => row[i]));
  }

  addWay([grid[0][0], grid[SIZE - 1][SIZE - 1]], { highway: 'primary' });
  addWay([place(42.4, -83.2), place(42.41, -83.2)], { highway: 'residential' });

  // The rule names won't match the real angles, but the router doesn't check.
  while (relations.length < RULES) {
    const via = pick(pick(grid));
    const here = waysAt.get(via) ?? [];
    if (here.length < 2) continue;
    const from = pick(here);
    const to = pick(here);
    if (from === to) continue;
    const kind = pick(['no_left_turn', 'no_right_turn', 'no_straight_on', 'only_right_turn']);
    relations.push(restriction(1 + relations.length, kind, from, via, to));
  }

  return { nodes, ways, relations };
}

// Allow for rounding.
function same(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6 * Math.max(1, b);
}

// Walk the route and check that it connects, obeys the turn rules and costs
// what the search said.
function drivable(
  csr: Csr, turns: TurnTable | null,
  source: number, target: number,
  edges: number[], cost: number,
): boolean {
  let at = source;
  let total = 0;
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (csr.source[e] !== at) return false;
    if (turns !== null && i > 0 && turns.isBanned(edges[i - 1], e)) return false;
    total += csr.time[e];
    at = csr.target[e];
  }
  return at === target && same(total, cost);
}

async function randomTowns(seeds: number[]): Promise<void> {
  console.log(`\nRandom towns against Dijkstra, ${PAIRS} trips each\n`);

  let detours = 0;
  let noRoute = 0;

  for (const seed of seeds) {
    const { csr, turns, road, turn } = await load(town(seed));
    const rnd = mulberry32(seed + 1000);
    const wrong = { road: 0, turn: 0, undrivable: 0 };

    for (let i = 0; i < PAIRS; i++) {
      const s = Math.floor(rnd() * csr.vertexCount);
      const t = Math.floor(rnd() * csr.vertexCount);
      if (s === t) continue;

      const roadSlow = dijkstra(csr, s, t);
      const roadFast = road.run(s, t);
      const turnSlow = edgeDijkstra(csr, s, t, 'time', turns);
      const turnFast = turn.route(s, t);

      if (roadFast && roadSlow) {
        if (!same(roadFast.cost, roadSlow.cost)) wrong.road++;
        if (!drivable(csr, null, s, t, roadFast.edges, roadFast.cost)) wrong.undrivable++;
      } else if (roadFast || roadSlow) wrong.road++;

      if (turnFast && turnSlow) {
        if (!same(turnFast.cost, turnSlow.cost)) wrong.turn++;
        if (!drivable(csr, turns, s, t, turnFast.edges, turnFast.cost)) wrong.undrivable++;
      } else if (turnFast || turnSlow) wrong.turn++;

      if (!turnSlow) noRoute++;
      else if (roadSlow && !same(turnSlow.cost, roadSlow.cost)) detours++;
    }

    check(`town ${seed}: ${csr.vertexCount} junctions, ${turns.stats.applied} turn rules`,
      wrong, { road: 0, turn: 0, undrivable: 0 });
  }

  // If either is zero, the towns are too easy.
  check(`turn rules changed some routes (${detours})`, detours > 0, true);
  check(`some trips had no route (${noRoute})`, noRoute > 0, true);
}

await worked();
await randomTowns([1, 2, 3, 4, 5]);
finish();
